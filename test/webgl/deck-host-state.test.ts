import { it, expect, inject } from 'vitest'
import { commands } from 'vitest/browser'
import { Deck, OrthographicView, type LayersList } from '@deck.gl/core'
import { luma, type Device } from '@luma.gl/core'
import { GraphSimulation, type Graph } from '@cosmos.gl/graph'
import { CosmosGraphLayer, type CosmosGraphLayerConfig } from '@cosmos.gl/deck-layers'
import { LinksLayer } from '../../integrations/deck-layers/src/stories/custom-deck-layers/links-layer'
import { PointsLayer } from '../../integrations/deck-layers/src/stories/custom-deck-layers/points-layer'

declare module 'vitest/browser' {
  interface BrowserCommands {
    crashIsolatedGpu(): Promise<void>;
    writeNativeHost(json: string): Promise<void>;
  }
}
declare module 'vitest' {
  interface ProvidedContext { nativeProductionHost: boolean }
}

const WIDTH = 200
const HEIGHT = 200
// Points at known space coordinates; the view targets (1000, 1000) at zoom 0,
// so world units map 1:1 to pixels around the canvas centre — with flipY off,
// as cosmos's space has y up
const POSITIONS = new Float32Array([1000, 1000, 1050, 1000, 1000, 1030])
const CENTER = { x: WIDTH / 2, y: HEIGHT / 2 }

/** Where the test view puts a space position: y up, as cosmos's space has it. */
const worldToScreen = (x: number, y: number): { x: number; y: number } =>
  ({ x: CENTER.x + (x - 1000), y: CENTER.y - (y - 1000) })

const waitFrames = (count: number): Promise<void> => new Promise((resolve) => {
  let remaining = count
  const tick = (): void => {
    remaining -= 1
    if (remaining <= 0) resolve()
    else requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})

// Deck initializes and updates layers on its own animation frames: wait for a
// condition instead of guessing a frame count, but stay bounded
const waitUntil = async (condition: () => boolean, what: string, maxFrames = 240): Promise<void> => {
  for (let i = 0; i < maxFrames; i += 1) {
    if (condition()) return
    await waitFrames(1)
  }
  throw new Error(`${what} did not happen within ${maxFrames} frames`)
}

// For CosmosGraphLayer tests: the layer creates and owns its own graph.
// Resolves once deck finished its async device initialization.
const createDeck = async (
  layers: LayersList
): Promise<{ deck: Deck<OrthographicView>; container: HTMLDivElement }> => {
  const container = document.createElement('div')
  container.style.width = `${WIDTH}px`
  container.style.height = `${HEIGHT}px`
  document.body.appendChild(container)
  let deck!: Deck<OrthographicView>
  await new Promise<void>((resolve) => {
    deck = new Deck({
      deviceProps: { type: 'webgl' },
      parent: container,
      width: WIDTH,
      height: HEIGHT,
      views: new OrthographicView({ flipY: false }),
      initialViewState: { target: [1000, 1000, 0], zoom: 0 },
      controller: false,
      onLoad: resolve,
      layers,
    })
  })
  return { deck, container }
}

const webGLGraph = (graph: Graph<boolean>): Graph => {
  if (graph.backend !== 'webgl') throw new Error('Expected Deck to create a WebGL Graph')
  return graph
}

// All forces off: the simulation runs but nothing moves
const STATIC: CosmosGraphLayerConfig = {
  rescalePositions: false,
  simulationGravity: 0,
  simulationCenter: 0,
  simulationRepulsion: 0,
  simulationLinkSpring: 0,
}
it.skipIf(!inject('nativeProductionHost'))('restores the native production Graph and Deck host after GPU process loss', async () => {
  expect(document.visibilityState).toBe('visible')
  expect(navigator.userAgent).not.toContain('HeadlessChrome')
  const mount = async (positions: Float32Array): Promise<Awaited<ReturnType<typeof createDeck>> & { graph: Graph; device: Device }> => {
    let graph: Graph | undefined
    const host = await createDeck([new CosmosGraphLayer({
      id: 'recovery',
      points: { length: positions.length / 2, initialPositions: positions },
      links: new Float32Array([0, 1]),
      config: { ...STATIC, pointDefaultSize: 10, linkDefaultWidth: 6 },
      onGraphCreated: (created): void => { graph = webGLGraph(created) },
      pickable: true,
    })])
    try {
      await waitUntil(() => graph?.getPointPositionTexture() !== undefined, 'production graph data')
      const device = graph!.simulation.device!
      expect(device).toBe((host.deck as unknown as { device: Device }).device)
      expect(device.info.renderer).toContain('Apple M3')
      await waitFrames(2)
      expect(host.deck.pickObject(CENTER)).toMatchObject({ elementType: 'point', index: 0 })
      expect(host.deck.pickObject(worldToScreen(1025, 1000))).toMatchObject({ elementType: 'link', index: 0 })
      return { ...host, graph: graph!, device }
    } catch (error) { host.deck.finalize(); host.container.remove(); throw error }
  }

  const webgpu = Object.getOwnPropertyDescriptor(navigator, 'gpu')
  Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true })
  let original: Awaited<ReturnType<typeof mount>> | undefined
  let recovered: Awaited<ReturnType<typeof mount>> | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    original = await mount(POSITIONS)
    const { graph, device, deck } = original
    const checkpoint = await graph.getPointPositionsAsync()
    expect(checkpoint).toEqual(POSITIONS)
    const canvas = device.canvasContext!.canvas
    const contextLoss = new Promise<Event>((resolve) => {
      canvas.addEventListener('webglcontextlost', resolve, { once: true })
    })
    const version = graph.getPointPositionTexture()!.version
    graph.setConfigPartial({ simulationGravity: 0.1 })
    graph.step()
    deck.redraw('GPU loss replay')
    expect(graph.getPointPositionTexture()!.version).toBeGreaterThan(version)

    await commands.crashIsolatedGpu()
    const [loss, event] = await Promise.race([
      Promise.all([device.lost, contextLoss]),
      new Promise<never>((resolve, reject) => { timeout = setTimeout(() => reject(new Error('No production WebGL loss event')), 12000) }),
    ])
    expect(event.isTrusted).toBe(true)
    expect(device.isLost).toBe(true)
    deck.finalize()
    original.container.remove()
    original = undefined
    expect(graph.getPointPositionTexture()).toBeUndefined()

    recovered = await mount(checkpoint)
    expect(recovered.device).not.toBe(device)
    expect((await recovered.graph.getPointPositionsAsync())).toEqual(checkpoint)
    expect(recovered.device.isLost).toBe(false)
    await commands.writeNativeHost(JSON.stringify({
      browser: navigator.userAgent,
      luma: luma.VERSION,
      originalDevice: device.info,
      recoveredDevice: recovered.device.info,
      webgpuUnavailable: Reflect.get(navigator, 'gpu') === undefined,
      loss,
      trustedLoss: event.isTrusted,
      pickedPoint: 0,
      pickedLink: 0,
    }))
  } finally {
    clearTimeout(timeout)
    for (const host of [original, recovered]) { host?.deck.finalize(); host?.container.remove() }
    if (webgpu) Object.defineProperty(navigator, 'gpu', webgpu)
    else Reflect.deleteProperty(navigator, 'gpu')
  }
})

it('picks the correct point and link indices in the custom Deck layers', async () => {
  const { deck, container } = await createDeck([])
  const device = (deck as unknown as { device: Device }).device
  const simulation = new GraphSimulation(STATIC, Promise.resolve(device))
  try {
    const links = new Float32Array([0, 1, 0, 2])
    simulation.setPointPositions(POSITIONS)
    simulation.setLinks(links)
    simulation.applyData()
    await simulation.ready

    let rendered = false
    deck.setProps({
      layers: [
        new LinksLayer({
          id: 'links',
          positionSource: simulation,
          data: {
            length: links.length / 2,
            attributes: {
              getLinkSource: { value: links, size: 1, stride: 8 },
              getLinkTarget: { value: links, size: 1, offset: 4, stride: 8 },
            },
          },
          getLinkWidth: 6,
          pickable: true,
        }),
        new PointsLayer({
          id: 'points',
          positionSource: simulation,
          data: { length: POSITIONS.length / 2 },
          getPointSize: 10,
          pickable: true,
        }),
      ],
      onAfterRender: () => { rendered = true },
    })
    await waitUntil(() => rendered, 'the custom layers to render')

    const pickAt = (x: number, y: number): { layer: string | undefined; index: number } | null => {
      const info = deck.pickObject({ ...worldToScreen(x, y), radius: 0 })
      return info && { layer: info.layer?.id, index: info.index }
    }
    expect({
      firstPoint: pickAt(1000, 1000),
      secondPoint: pickAt(1050, 1000),
      firstLink: pickAt(1025, 1000),
      secondLink: pickAt(1000, 1015),
      background: pickAt(1050, 1050),
    }).toEqual({
      firstPoint: { layer: 'points', index: 0 },
      secondPoint: { layer: 'points', index: 1 },
      firstLink: { layer: 'links', index: 0 },
      secondLink: { layer: 'links', index: 1 },
      background: null,
    })
  } finally {
    simulation.destroy()
    deck.finalize()
    container.remove()
  }
})

it('leaves deck the blending and depth testing its own layers draw with', async () => {
  const ticks = { count: 0 }
  const { deck, container } = await createDeck([
    new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) },
      links: new Float32Array([0, 1]),
      config: { ...STATIC, onSimulationTick: (): void => { ticks.count += 1 } },
    }),
  ])
  try {
    await waitUntil(() => ticks.count >= 5, 'five steps')
    await waitFrames(2)
    // deck enables both once, when it creates the device, and a text or path layer
    // declares neither: with them off, glyph edges overwrite the canvas alpha
    const gl = (deck as unknown as { device: Device & { gl: WebGL2RenderingContext } }).device.gl
    expect(gl.isEnabled(gl.BLEND)).toBe(true)
    expect(gl.isEnabled(gl.DEPTH_TEST)).toBe(true)
  } finally {
    deck.finalize()
    container.remove()
  }
})
