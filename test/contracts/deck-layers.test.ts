import { describe, it, expect, vi } from 'vitest'
import { Deck, MapView, OrthographicView } from '@deck.gl/core'
import type { Device } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { Graph, defaultConfigValues } from '@cosmos.gl/graph'
import {
  CosmosGraphLayer,
  type CosmosGraphDataLoadedInfo,
  type CosmosGraphLayerConfig,
  type CosmosGraphLinks,
  type CosmosGraphPickingInfo,
} from '@cosmos.gl/deck-layers'
import type { Layer, LayersList, PickingInfo } from '@deck.gl/core'
import { createContractGraph, graphBackend } from '../graph-contract'

/**
 * Runtime contract tests for @cosmos.gl/deck-layers: the layer runs a headless
 * cosmos.gl `Graph` on deck.gl's device, loads deck-style data into it, hands it
 * deck's view before each draw and lets cosmos.gl draw into deck's render pass.
 * Covered: data loading and accessors, the view handed to cosmos, config,
 * simulation stepping, deck picking through cosmos's picking mode
 * (`deck.pickObjectAsync`), auto-highlight through the graph's host hover, and drag-to-pin.
 */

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

// A deck with no layers, plus the promise of its device for a graph to share
const createDeckDevice = (): {
  deck: Deck<OrthographicView>;
  container: HTMLDivElement;
  devicePromise: Promise<Device>;
} => {
  const container = document.createElement('div')
  container.style.width = `${WIDTH}px`
  container.style.height = `${HEIGHT}px`
  document.body.appendChild(container)

  let deck!: Deck<OrthographicView>
  const devicePromise = new Promise<Device>((resolve) => {
    deck = new Deck({
      parent: container,
      width: WIDTH,
      height: HEIGHT,
      useDevicePixels: false,
      deviceProps: { type: graphBackend, adapters: [webgpuAdapter] },
      views: new OrthographicView({ flipY: false }),
      initialViewState: { target: [1000, 1000, 0], zoom: 0 },
      controller: false,
      onDeviceInitialized: (device): void => {
        expect(device.type).toBe(graphBackend)
        resolve(device)
      },
      layers: [],
    })
  })
  return { deck, container, devicePromise }
}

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
const waitUntil = async (condition: () => boolean | Promise<boolean>, what: string, maxFrames = 240): Promise<void> => {
  for (let i = 0; i < maxFrames; i += 1) {
    if (await condition()) return
    await waitFrames(1)
  }
  throw new Error(`${what} did not happen within ${maxFrames} frames`)
}

/**
 * `getBounds` once the layer has measured positions at least as new as the graph's current
 * ones: the call starts the read, and the box is served from the frame it lands. A running
 * simulation moves the version on every frame, so the box it serves trails by one.
 */
const measuredBounds = async (live: () => CosmosGraphLayer, graph: Graph<boolean>): Promise<[number[], number[]] | null> => {
  const source = graph.backend === 'webgpu' ? graph.getPointPositionBuffer() : graph.getPointPositionTexture()
  const since = source?.version ?? 0
  let bounds = live().getBounds()
  await waitUntil(() => {
    bounds = live().getBounds()
    const measured = live().state.measuredBoundsVersion
    return measured !== undefined && measured >= since
  }, 'the bounds read')
  return bounds
}

// For CosmosGraphLayer tests: the layer creates and owns its own graph.
// Resolves once deck finished its async device initialization.
const createDeck = async (
  layers: LayersList,
  views: OrthographicView | MapView = new OrthographicView({ flipY: false }),
  initialViewState: Record<string, unknown> = { target: [1000, 1000, 0], zoom: 0 },
  errors?: Error[]
): Promise<{ deck: Deck<OrthographicView | MapView>; container: HTMLDivElement }> => {
  const container = document.createElement('div')
  container.style.width = `${WIDTH}px`
  container.style.height = `${HEIGHT}px`
  document.body.appendChild(container)
  let deck!: Deck<OrthographicView | MapView>
  await new Promise<void>((resolve) => {
    deck = new Deck({
      parent: container,
      width: WIDTH,
      height: HEIGHT,
      useDevicePixels: false,
      deviceProps: {
        type: graphBackend,
        adapters: [webgpuAdapter],
        ...(errors && { onError: (error: Error): boolean => { errors.push(error); return true } }),
      },
      ...(errors && { onError: (error: Error): void => { errors.push(error) } }),
      views,
      initialViewState,
      controller: false,
      onDeviceInitialized: (device): void => { expect(device.type).toBe(graphBackend) },
      onLoad: resolve,
      layers,
    })
  })
  return { deck, container }
}

const contractGraph = (graph: Graph<boolean>): Graph<boolean> => {
  expect(graph.backend).toBe(graphBackend)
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

/** cosmos's 0..1 channels as 0..255 bytes, for exact comparisons. */
const bytes = (channels: Float32Array): number[] => Array.from(channels, (c) => Math.round(c * 255))

/** The pixel deck puts a world position at, through the deck's first viewport. */
const deckPixel = (deck: Deck<OrthographicView | MapView>, world: number[]): [number, number] => {
  const pixel = deck.getViewports()[0]!.project(world)
  return [pixel[0] as number, pixel[1] as number]
}

const HOST_POSITIONS = Float32Array.of(960, 1000, 1040, 1000)
const HOST_STATIC: CosmosGraphLayerConfig = {
  enableSimulation: false,
  rescalePositions: false,
  pointDefaultSize: 16,
  linkDefaultWidth: 8,
  linkDefaultArrows: false,
  linkVisibilityMinTransparency: 1,
}

describe('CosmosGraphLayer', () => {
  it('draws and picks a borrowed Graph and leaves it usable after detach', async () => {
    const { deck, container } = await createDeck([])
    const device = (deck as unknown as { device: Device }).device
    const graph = createContractGraph(null, {
      enableSimulation: false,
      rescalePositions: false,
      pixelRatio: 2,
      pointDefaultSize: 16,
      pointDefaultColor: '#ff0000',
    }, Promise.resolve(device))
    const onGraphCreated = vi.fn()
    const layer = new CosmosGraphLayer({ id: 'borrowed-graph', graph, pickable: true, onGraphCreated })
    const pointPixel = { x: 60, y: 100 }

    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(960, 1000, 1040, 1000))
      graph.setLinks(Float32Array.of(0, 1))
      graph.render()

      await expect.poll(() => deck.isInitialized).toBe(true)
      deck.setProps({ useDevicePixels: false, layers: [layer] })
      await expect.poll(() => layer.isLoaded).toBe(true)
      expect(layer.state.graph).toBe(graph)
      expect(graph.simulation.device).toBe(device)
      expect(onGraphCreated).not.toHaveBeenCalled()

      const readback = new OffscreenCanvas(1, 1).getContext('2d')!
      await expect.poll(() => {
        deck.redraw('borrowed graph')
        readback.drawImage(deck.getCanvas()!, -pointPixel.x, -pointPixel.y)
        return Array.from(readback.getImageData(0, 0, 1, 1).data)
      }).toEqual([255, 0, 0, 255])
      expect(await deck.pickObjectAsync({ ...pointPixel, radius: 0 })).toMatchObject({
        layer: { id: layer.id }, elementType: 'point', index: 0,
      })
      expect(await deck.pickObjectAsync({ x: 100, y: 100, radius: 0 })).toMatchObject({
        layer: { id: layer.id }, elementType: 'link', index: 0,
      })
      // Deck's 1× viewport sets the pick footprint despite the Graph's 2× configuration.
      expect(await deck.pickObjectAsync({ x: pointPixel.x, y: pointPixel.y + 12, radius: 0 })).toBeNull()
      expect(graph.config.pixelRatio).toBe(2)

      deck.setProps({ layers: [] })
      await expect.poll(() => layer.state.graph).toBeUndefined()
      expect(graph.isReady).toBe(true)
      graph.setPointPosition(0, 945, 1030)
      graph.render()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(945, 1030, 1040, 1000))
    } finally {
      graph.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('selects the Graph backend from Deck’s device, draws and picks on the same device after replacing an owned graph', async () => {
    const errors: Error[] = []
    const { deck, container } = await createDeck([], undefined, undefined, errors)
    const device = (deck as unknown as { device: Device }).device
    const points = [
      { id: 'left', position: [960, 1000] as const },
      { id: 'right', position: [1040, 1000] as const },
    ]
    const links = [{ source: 'left', target: 'right' }]
    const graphCreated = vi.fn<(graph: Graph<boolean>) => void>()
    const graphLoaded = vi.fn<(graph: Graph<boolean>) => void>()
    const layer = new CosmosGraphLayer({
      id: 'owned-graph',
      points,
      links,
      getPointId: (point): string => point.id,
      getPointPosition: (point): readonly [number, number] => point.position,
      config: { ...HOST_STATIC, pointDefaultColor: '#ff0000' },
      onGraphCreated: graphCreated,
      onGraphDataLoaded: ({ graph }): void => graphLoaded(graph),
      pickable: true,
    })
    const second = new CosmosGraphLayer({
      id: 'second-graph',
      points: { length: 1, initialPositions: Float32Array.of(1000, 1040) },
      config: HOST_STATIC,
      pickable: true,
    })
    try {
      deck.setProps({ layers: [layer, second] })
      await expect.poll(() => layer.isLoaded && second.isLoaded).toBe(true)

      expect(graphCreated).toHaveBeenCalledOnce()
      const graph = graphCreated.mock.calls[0]![0]
      expect(graph).toBeInstanceOf(Graph)
      expect(graph.backend).toBe(graphBackend)
      expect(graph.simulation.device).toBe(device)
      expect(graphLoaded).toHaveBeenCalledExactlyOnceWith(graph)
      expect(await graph.getPointPositionsAsync()).toEqual(HOST_POSITIONS)

      const readback = new OffscreenCanvas(1, 1).getContext('2d')!
      const readPixel = (x: number, y: number): number[] => {
        deck.redraw('verify owned graph draw')
        readback.drawImage(deck.getCanvas()!, -x, -y)
        return Array.from(readback.getImageData(0, 0, 1, 1).data)
      }
      await expect.poll(() => readPixel(60, 100)).toEqual([255, 0, 0, 255])
      await expect.poll(() => layer.getBounds()).toEqual([[960, 1000, 0], [1040, 1000, 0]])

      const point = await deck.pickObjectAsync({ x: 60, y: 100 })
      expect(point).toMatchObject({ layer: { id: layer.id }, elementType: 'point', index: 0 })
      expect(point?.object).toBe(points[0])
      const link = await deck.pickObjectAsync({ x: 100, y: 100 })
      expect(link).toMatchObject({ layer: { id: layer.id }, elementType: 'link', index: 0 })
      expect(link?.object).toBe(links[0])
      expect(await deck.pickObjectAsync({ x: 100, y: 60 })).toMatchObject({
        layer: { id: second.id },
        elementType: 'point',
        index: 0,
      })

      graph.setPointPosition(0, 945, 1030)
      graph.render()
      await expect.poll(() => layer.getBounds()).toEqual([[945, 1000, 0], [1040, 1030, 0]])

      deck.setProps({ layers: [] })
      await expect.poll(() => graph.isReady).toBe(false)
      expect(device.isLost).toBe(false)

      const replacement = new CosmosGraphLayer({
        id: 'replacement-graph',
        points: { length: 1, initialPositions: Float32Array.of(1000, 1000) },
        config: { ...HOST_STATIC, pointDefaultColor: '#00ff00' },
        pickable: true,
      })
      deck.setProps({ layers: [replacement] })
      await expect.poll(() => replacement.isLoaded).toBe(true)
      expect(replacement.state.graph?.simulation.device).toBe(device)
      await expect.poll(() => readPixel(100, 100)).toEqual([0, 255, 0, 255])
      expect(await deck.pickObjectAsync({ x: 100, y: 100 })).toMatchObject({
        layer: { id: replacement.id }, elementType: 'point', index: 0,
      })
      expect(errors).toEqual([])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('updates bounds when dragging an application-owned graph and restores pins on detach', async () => {
    const errors: Error[] = []
    const { deck, container } = await createDeck([], undefined, undefined, errors)
    const device = (deck as unknown as { device: Device }).device
    const graph = createContractGraph(null, HOST_STATIC, Promise.resolve(device))
    const layer = new CosmosGraphLayer({
      id: 'borrowed-graph',
      graph,
      pickable: true,
      enablePointDrag: true,
      dragReheatAlpha: null,
    })
    try {
      await graph.ready
      graph.setPointPositions(HOST_POSITIONS)
      graph.setLinks(Float32Array.of(0, 1))
      graph.render()

      deck.setProps({ layers: [layer] })
      await expect.poll(() => layer.state?.isReady).toBe(true)
      await expect.poll(() => layer.getBounds()).toEqual([[960, 1000, 0], [1040, 1000, 0]])

      const point = await deck.pickObjectAsync({ x: 60, y: 100 })
      expect(point).toMatchObject({ elementType: 'point', index: 0 })
      expect(layer.onDragStart(point!, {})).toBe(true)
      // Deck reuses its asynchronous pointer-down pick for later drag events.
      expect(layer.onDrag(point!, { offsetCenter: { x: 50, y: 80 } })).toBe(true)
      expect(graph.isPointPinned(0)).toBe(true)
      await expect.poll(() => layer.getBounds()).toEqual([[950, 1000, 0], [1040, 1020, 0]])

      deck.setProps({ layers: [] })
      await expect.poll(() => layer.state.graph).toBeUndefined()
      expect(graph.isReady).toBe(true)
      expect(graph.isPointPinned(0)).toBe(false)
      expect(errors).toEqual([])
    } finally {
      graph.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('owns a headless graph on deck\'s device: creates, loads, draws under deck\'s view, destroys it', async () => {
    let graph: Graph<boolean> | undefined
    let loaded = false
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: { length: 3, initialPositions: POSITIONS },
        links: new Float32Array([0, 1]),
        config: STATIC,
        onGraphCreated: (created): void => { graph = contractGraph(created) },
        onGraphDataLoaded: (): void => { loaded = true },
      }),
    ])
    try {
      await waitUntil(() => loaded, 'the first load')
      expect(graph).toBeInstanceOf(Graph)
      expect(graph!.graph.pointsNumber).toBe(3)
      expect(graph!.graph.linksNumber).toBe(1)
      // deck's device, nothing of cosmos's own
      expect(graph!.simulation.device).toBe((deck as unknown as { device: Device }).device)

      // The draw handed cosmos deck's view: cosmos projects where deck projects
      await waitFrames(5)
      for (const [x, y] of [[1000, 1000], [1050, 1000], [1000, 1030]]) {
        const [sx, sy] = graph!.spaceToScreenPosition([x as number, y as number])
        const [dx, dy] = deckPixel(deck, [x as number, y as number, 0])
        expect(sx).toBeCloseTo(dx, 3)
        expect(sy).toBeCloseTo(dy, 3)
      }
      const [cx, cy] = graph!.spaceToScreenPosition([1000, 1000])
      expect(cx).toBeCloseTo(CENTER.x, 3)
      expect(cy).toBeCloseTo(CENTER.y, 3)

      // Removing the layer destroys the graph it created; the handle stays safe
      const destroy = vi.spyOn(graph!, 'destroy')
      deck.setProps({ layers: [] })
      await waitFrames(5)
      expect(destroy).toHaveBeenCalledTimes(1)
      expect(() => graph!.step()).not.toThrow()
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('draws under a map view through modelMatrix: cosmos\'s view matches deck\'s projection', async () => {
    const SPACE = 4096
    const toLayout = ([lng, lat]: [number, number]): [number, number] => [
      ((lng + 180) / 360) * SPACE,
      ((Math.PI + Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / (2 * Math.PI)) * SPACE,
    ]
    const cities: [number, number][] = [[-0.13, 51.51], [139.69, 35.69], [-46.63, -23.55]]
    let graph: Graph<boolean> | undefined
    let loaded = false
    const { deck, container } = await createDeck([
      new CosmosGraphLayer<[number, number]>({
        id: 'graph',
        points: cities,
        getPointPosition: (lngLat): [number, number] => toLayout(lngLat),
        modelMatrix: [512 / SPACE, 0, 0, 0, 0, 512 / SPACE, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        config: { ...STATIC, spaceSize: SPACE },
        onGraphCreated: (created): void => { graph = contractGraph(created) },
        onGraphDataLoaded: (): void => { loaded = true },
      }),
    ], new MapView({ repeat: false }), { longitude: 20, latitude: 22, zoom: 1.4 })
    try {
      await waitUntil(() => loaded, 'the first load')
      await waitFrames(5)
      // A city drawn by cosmos lands where deck puts its longitude and latitude
      for (const lngLat of cities) {
        const [sx, sy] = graph!.spaceToScreenPosition(toLayout(lngLat))
        const [dx, dy] = deckPixel(deck, [...lngLat, 0])
        expect(sx).toBeCloseTo(dx, 2)
        expect(sy).toBeCloseTo(dy, 2)
      }
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('follows the space the engine uses, not the raw config: an invalid spaceSize still draws under deck\'s view', async () => {
    // The engine replaces a spaceSize of 0 with its default; the layer must place cosmos's
    // view by that, the world origin cosmos actually centres its screen on
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let graph: Graph<boolean> | undefined
    let loaded = false
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: { length: 3, initialPositions: POSITIONS },
        config: { ...STATIC, spaceSize: 0 },
        onGraphCreated: (created): void => { graph = contractGraph(created) },
        onGraphDataLoaded: (): void => { loaded = true },
      }),
    ])
    try {
      await waitUntil(() => loaded, 'the first load')
      await waitFrames(5)
      expect(warn.mock.calls.some(([message]) => String(message).includes('flipY'))).toBe(false)
      for (const [x, y] of [[1000, 1000], [1050, 1000], [1000, 1030]]) {
        const [sx, sy] = graph!.spaceToScreenPosition([x as number, y as number])
        const [dx, dy] = deckPixel(deck, [x as number, y as number, 0])
        expect(sx).toBeCloseTo(dx, 3)
        expect(sy).toBeCloseTo(dy, 3)
      }
    } finally {
      error.mockRestore()
      warn.mockRestore()
      deck.finalize()
      container.remove()
    }
  })

  it('does not draw a y-down view, and says so once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const isViewWarning = (message: unknown): boolean => String(message).includes('flipY')
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: { length: 3, initialPositions: POSITIONS },
        config: STATIC,
      }),
    ], new OrthographicView()) // flipY on: y down, which cosmos's view cannot express
    try {
      await waitUntil(() => warn.mock.calls.some(([message]) => isViewWarning(message)), 'the view warning')
      await waitFrames(10)
      expect(warn.mock.calls.filter(([message]) => isViewWarning(message))).toHaveLength(1)
    } finally {
      warn.mockRestore()
      deck.finalize()
      container.remove()
    }
  })

  it('converts deck accessors into cosmos\'s channels, and restyles without reloading the layout', async () => {
    type Point = { id: string; group: number }
    const points: Point[] = [{ id: 'a', group: 0 }, { id: 'b', group: 1 }]
    const links = [{ source: 'a', target: 'b' }]
    let graph: Graph<boolean> | undefined
    const graphLayer = (scheme: number): CosmosGraphLayer<Point> => new CosmosGraphLayer<Point>({
      id: 'graph',
      points,
      links,
      getPointId: (p): string => p.id,
      getPointPosition: (p): [number, number] => (p.id === 'a' ? [1000, 1000] : [1050, 1000]),
      getPointColor: (): [number, number, number, number] => (scheme === 0 ? [255, 0, 0, 255] : [0, 255, 0, 128]),
      getPointSize: (p): number => (p.group === 0 ? 10 : 20),
      getLinkColor: [0, 0, 255, 51],
      getLinkWidth: 3,
      updateTriggers: { getPointColor: scheme },
      config: STATIC,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
    })
    const { deck, container } = await createDeck([graphLayer(0)])
    try {
      await waitUntil(() => (graph?.graph.pointColors?.length ?? 0) > 0, 'the first load')
      // deck's 0..255 as cosmos's 0..1
      expect(Array.from(graph!.graph.pointColors!)).toEqual([1, 0, 0, 1, 1, 0, 0, 1])
      expect(Array.from(graph!.graph.pointSizes!)).toEqual([10, 20])
      expect(Array.from(graph!.graph.linkColors!).map((c) => Math.round(c * 255))).toEqual([0, 0, 255, 51])
      expect(Array.from(graph!.graph.linkWidths!)).toEqual([3])

      // The application moves a point; a recolor through its trigger must not undo it
      graph!.setPointPosition(0, 1000, 1030)
      await waitFrames(2)
      deck.setProps({ layers: [graphLayer(1)] })
      await waitUntil(() => graph!.graph.pointColors?.[1] === 1, 'the recolor')
      expect(Array.from(graph!.graph.pointColors!).map((c) => Math.round(c * 255))).toEqual([0, 255, 0, 128, 0, 255, 0, 128])
      expect(Array.from(await graph!.getPointPositionsAsync())).toEqual([1000, 1030, 1050, 1000])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('hands Float32Array attributes to cosmos as they are, and converts byte colors', async () => {
    const colors = new Float32Array([0.5, 0.25, 1, 1, 0, 0, 0, 1])
    const sizes = new Float32Array([6, 8])
    const byteLinkColors = new Uint8Array([255, 0, 0, 51])
    let graph: Graph<boolean> | undefined
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: {
          length: 2,
          initialPositions: new Float32Array([1000, 1000, 1050, 1000]),
          attributes: { getPointColor: { value: colors, size: 4 }, getPointSize: { value: sizes, size: 1 } },
        },
        links: { pairs: new Float32Array([0, 1]), attributes: { getLinkColor: { value: byteLinkColors, size: 4 } } },
        config: STATIC,
        onGraphCreated: (created): void => { graph = contractGraph(created) },
      }),
    ])
    try {
      await waitUntil(() => (graph?.graph.pointColors?.length ?? 0) > 0, 'the first load')
      // cosmos's own form passes through by reference: zero copies for big graphs
      expect(graph!.graph.inputPointColors).toBe(colors)
      expect(Array.from(graph!.graph.pointSizes!)).toEqual([6, 8])
      expect(Array.from(graph!.graph.linkColors!).map((c) => Math.round(c * 255))).toEqual([255, 0, 0, 51])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('passes deck\'s prop check with constant, function and unset style accessors', () => {
    const constants = new CosmosGraphLayer({
      id: 'graph',
      getPointSize: 4,
      getPointColor: [74, 92, 191, 230],
      getLinkColor: [0, 0, 255, 51],
      getLinkWidth: 1.5,
    })
    expect(() => constants.validateProps()).not.toThrow()
    const functions = new CosmosGraphLayer({ id: 'graph', getPointSize: (): number => 4, getLinkColor: (): [number, number, number] => [0, 0, 0] })
    expect(() => functions.validateProps()).not.toThrow()
    expect(() => new CosmosGraphLayer({ id: 'graph' }).validateProps()).not.toThrow()
  })

  it('leaves a style accessor that is left out to the config key, and cosmos\'s default under it', async () => {
    const points = { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) }
    const links = new Float32Array([0, 1])
    let graph: Graph<boolean> | undefined
    const graphLayer = (config: CosmosGraphLayerConfig): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      points,
      links,
      config,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
    })
    const { deck, container } = await createDeck([graphLayer(STATIC)])
    try {
      await waitUntil(() => graph?.getPointSizes().length === 2, 'the first load')
      // Nothing uploaded: cosmos's own defaults draw
      expect(graph!.graph.inputPointColors).toBeUndefined()
      expect(bytes(graph!.getPointColors())).toEqual([179, 179, 179, 255, 179, 179, 179, 255])
      expect(Array.from(graph!.getPointSizes())).toEqual([4, 4])
      expect(bytes(graph!.getLinkColors())).toEqual([102, 102, 102, 255])
      expect(Array.from(graph!.getLinkWidths())).toEqual([1])

      // The config keys draw instead, and follow their changes
      deck.setProps({
        layers: [graphLayer({
          ...STATIC,
          pointDefaultColor: '#ff0000',
          pointDefaultSize: 20,
          linkDefaultColor: '#00ff00',
          linkDefaultWidth: 3,
        })],
      })
      await waitUntil(() => graph!.getPointSizes()[0] === 20, 'the config change')
      expect(bytes(graph!.getPointColors())).toEqual([255, 0, 0, 255, 255, 0, 0, 255])
      expect(bytes(graph!.getLinkColors())).toEqual([0, 255, 0, 255])
      expect(Array.from(graph!.getLinkWidths())).toEqual([3])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('draws an accessor the app gives over the config key, and the key again once it is dropped', async () => {
    const points = { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) }
    const links = new Float32Array([0, 1])
    const config = { ...STATIC, pointDefaultSize: 20, linkDefaultColor: '#00ff00' }
    let graph: Graph<boolean> | undefined
    const { deck, container } = await createDeck([new CosmosGraphLayer({
      id: 'graph',
      points,
      links,
      // The same values as the old defaults: an accessor given is uploaded, whatever its value
      getPointSize: 4,
      getLinkColor: [0, 0, 255, 255],
      config,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
    })])
    try {
      await waitUntil(() => graph?.getPointSizes().length === 2, 'the first load')
      expect(Array.from(graph!.getPointSizes())).toEqual([4, 4])
      expect(bytes(graph!.getLinkColors())).toEqual([0, 0, 255, 255])

      // The accessors dropped: the layer clears what it uploaded, and the keys draw
      deck.setProps({ layers: [new CosmosGraphLayer({ id: 'graph', points, links, config })] })
      await waitUntil(() => graph!.getPointSizes()[0] === 20, 'the dropped accessor')
      expect(bytes(graph!.getLinkColors())).toEqual([0, 255, 0, 255])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('leaves the style arrays an app set on its own graph alone when it gives no accessor', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const provided = createContractGraph(null, STATIC, devicePromise)
    // The app styles its own graph
    provided.setPointColors(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1]))
    try {
      await provided.ready
      const layer = (initialPositions: Float32Array): CosmosGraphLayer => new CosmosGraphLayer({
        id: 'graph',
        graph: provided,
        points: { length: 2, initialPositions },
      })
      deck.setProps({ layers: [layer(new Float32Array([1000, 1000, 1050, 1000]))] })
      await waitUntil(async () => (await provided.getPointPositionsAsync()).length === 4, 'the first load')
      expect(bytes(provided.getPointColors())).toEqual([255, 0, 0, 255, 255, 0, 0, 255])

      // A reload of the same count keeps them too
      deck.setProps({ layers: [layer(new Float32Array([1000, 1030, 1050, 1030]))] })
      await waitUntil(async () => (await provided.getPointPositionsAsync())[1] === 1030, 'the reload')
      expect(bytes(provided.getPointColors())).toEqual([255, 0, 0, 255, 255, 0, 0, 255])
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }
  })

  it('rescales points it loads into a provided graph by the graph\'s own config', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const provided = createContractGraph(null, { ...STATIC, rescalePositions: true }, devicePromise)
    // The engine rescales in place, into the array it was given: compare to a snapshot
    const input = POSITIONS.slice()
    try {
      await provided.ready
      deck.setProps({
        layers: [new CosmosGraphLayer({ id: 'graph', graph: provided, points: { length: 3, initialPositions: POSITIONS.slice() } })],
      })
      await waitUntil(async () => (await provided.getPointPositionsAsync()).length === 6, 'the load')
      expect(Array.from(await provided.getPointPositionsAsync())).not.toEqual(Array.from(input))
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }
  })

  it('takes cosmos\'s config: rendering keys reach the graph, a dropped key returns to default, deck\'s keys are stripped', async () => {
    let graph: Graph<boolean> | undefined
    const graphLayer = (config: CosmosGraphLayerConfig): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) },
      config,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
    })
    const { deck, container } = await createDeck([
      // enableZoom is deck's to decide: the type forbids it, a JS caller is stripped
      graphLayer({ ...STATIC, curvedLinks: true, simulationLinkDistance: 77, ...({ enableZoom: false } as object) }),
    ])
    try {
      await waitUntil(() => Boolean(graph), 'the graph')
      expect(graph!.config.curvedLinks).toBe(true)
      expect(graph!.config.simulationLinkDistance).toBe(77)
      expect(graph!.config.enableZoom).toBe(defaultConfigValues.enableZoom)
      // cosmos sizes pixels at the ratio deck's canvas draws at
      const canvasContext = (deck as unknown as { device: Device }).device.canvasContext as { cssToDeviceRatio?: () => number } | null
      expect(graph!.config.pixelRatio).toBe(canvasContext?.cssToDeviceRatio?.() ?? window.devicePixelRatio)

      deck.setProps({ layers: [graphLayer({ ...STATIC, curvedLinks: true })] })
      await waitUntil(() => graph!.config.simulationLinkDistance === defaultConfigValues.simulationLinkDistance, 'the reset')
      expect(graph!.config.curvedLinks).toBe(true)
      expect(graph!.config.simulationGravity).toBe(0)
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('resolves array links by id, drops the ones that name no point, and reports each load with the mapping', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    type Point = { id: string; position: readonly [number, number] }
    type Link = { source: string; target: string; name: string }
    const points: Point[] = [{ id: 'a', position: [1000, 1000] }, { id: 'b', position: [1050, 1000] }, { id: 'c', position: [1000, 1030] }]
    // The middle link names no point: the graph holds the other two, in their order
    const links: Link[] = [{ source: 'a', target: 'b', name: 'ab' }, { source: 'a', target: 'nope', name: 'dropped' }, { source: 'b', target: 'c', name: 'bc' }]
    const STRENGTH: Record<string, number> = { ab: 0.25, bc: 0.75, ca: 0.5 }
    let created: Graph<boolean> | undefined
    const loads: CosmosGraphDataLoadedInfo<Link>[] = []
    const heldPairs: number[][] = []
    const graphLayer = (
      linkData: CosmosGraphLinks<Link>,
      pointColor: [number, number, number, number] = [0, 0, 255, 255]
    ): CosmosGraphLayer<Point, Link> =>
      new CosmosGraphLayer<Point, Link>({
        id: 'graph',
        points,
        links: linkData,
        getPointId: (p): string => p.id,
        getPointPosition: (p): readonly [number, number] => p.position,
        getPointColor: pointColor,
        config: STATIC,
        onGraphCreated: (graph): void => { created = contractGraph(graph) },
        onGraphDataLoaded: (info): void => {
          loads.push(info)
          heldPairs.push(Array.from(info.graph.graph.links ?? []))
          if (!info.links) return
          info.graph.setLinkStrength(Float32Array.from(info.links, (l) => STRENGTH[l.name] as number))
          info.graph.render()
        },
      })
    const { deck, container } = await createDeck([graphLayer(links)])
    try {
      await waitUntil(() => loads.length === 1, 'the first load')
      const [first] = loads
      expect(first?.graph).toBe(created)
      expect(first?.pointsLoaded).toBe(true)
      expect(first?.linksLoaded).toBe(true)
      expect(first?.pointIndexById?.get('c')).toBe(2)
      expect(first?.links?.map((l) => l.name)).toEqual(['ab', 'bc'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropped 1 of 3 links'))
      // The reported links are the ones the graph holds, in its order
      const toPairs = (info: CosmosGraphDataLoadedInfo<Link> | undefined): number[] =>
        (info?.links ?? []).flatMap((l) => [info?.pointIndexById?.get(l.source) as number, info?.pointIndexById?.get(l.target) as number])
      expect(heldPairs[0]).toEqual(toPairs(first))
      // ...so the strengths sent from it are the ones the graph applies
      expect(Array.from(created!.graph.linkStrength ?? [])).toEqual([0.25, 0.75])

      // A restyle loads nothing, so there is nothing to report
      deck.setProps({ layers: [graphLayer(links, [255, 0, 0, 255])] })
      await waitUntil(() => created!.graph.pointColors?.[0] === 1, 'the restyle')
      expect(loads).toHaveLength(1)

      // New links, same points: reported as a links load, and what it sends lines up again
      const reordered: Link[] = [{ source: 'b', target: 'c', name: 'bc' }, { source: 'c', target: 'a', name: 'ca' }, { source: 'a', target: 'b', name: 'ab' }]
      deck.setProps({ layers: [graphLayer(reordered)] })
      await waitUntil(() => loads.length === 2, 'the second load')
      expect(loads[1]?.pointsLoaded).toBe(false)
      expect(loads[1]?.linksLoaded).toBe(true)
      expect(loads[1]?.links?.map((l) => l.name)).toEqual(['bc', 'ca', 'ab'])
      expect(heldPairs[1]).toEqual(toPairs(loads[1]))
      expect(Array.from(created!.graph.linkStrength ?? [])).toEqual([0.75, 0.5, 0.25])

      // Binary links are in the caller's own order: no links to report
      deck.setProps({ layers: [graphLayer(new Float32Array([0, 1]))] })
      await waitUntil(() => loads.length === 3, 'the third load')
      expect(loads[2]?.linksLoaded).toBe(true)
      expect(loads[2]?.links).toBeNull()
    } finally {
      warn.mockRestore()
      deck.finalize()
      container.remove()
    }
  })

  it('reports a first data load failure and draws corrected data on the same graph', async () => {
    type Point = { position?: readonly [number, number] }
    const { deck, container, devicePromise } = createDeckDevice()
    const graph = createContractGraph(null, STATIC, devicePromise)
    const onGraphDataLoaded = vi.fn<(info: CosmosGraphDataLoadedInfo) => void>()
    const onError = vi.fn<(error: Error) => void>()
    const layerFor = (points: Point[]): CosmosGraphLayer<Point> => new CosmosGraphLayer<Point>({
      id: 'retry-first-load',
      graph,
      points,
      getPointPosition: (point): readonly [number, number] => {
        if (!point.position) throw new Error('Initial point has no coordinates')
        return point.position
      },
      pickable: true,
      onGraphDataLoaded,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(1050, 1000))
      graph.render()

      const rejected = layerFor([{}])
      deck.setProps({ onError, layers: [rejected] })
      await waitUntil(() => onError.mock.calls.length > 0, 'the first load error')
      expect(rejected.isLoaded).toBe(false)
      expect(onError.mock.calls[0]?.[0].message).toContain('Initial point has no coordinates')
      expect(onGraphDataLoaded).not.toHaveBeenCalled()
      // Only the layer's successfully loaded data should be pickable.
      expect(await deck.pickObjectAsync(worldToScreen(1050, 1000))).toBeNull()

      const corrected = layerFor([{ position: [1000, 1000] }])
      deck.setProps({ layers: [corrected] })
      await waitUntil(() => corrected.isLoaded, 'the corrected load')
      await waitUntil(async () => (await deck.pickObjectAsync(CENTER))?.index === 0, 'the corrected pick')
      expect(onGraphDataLoaded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ graph, pointsLoaded: true }))
      expect(onError).toHaveBeenCalledOnce()
      expect(await deck.pickObjectAsync(CENTER)).toMatchObject({ elementType: 'point', index: 0 })
    } finally {
      graph.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('reports a provided graph and an id-only remap, and survives a callback that throws', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const provided = createContractGraph(null, STATIC, devicePromise)
    type Point = { id: string; alias: string }
    const points: Point[] = [{ id: 'a', alias: 'x' }, { id: 'b', alias: 'y' }]
    // One pair array throughout: a new one would be a links load
    const pairs = new Float32Array([0, 1])
    const loads: CosmosGraphDataLoadedInfo[] = []
    const errors: Error[] = []
    const created = vi.fn()
    const graphLayer = (getPointId: (p: Point) => string, trigger: number): CosmosGraphLayer<Point> => new CosmosGraphLayer<Point>({
      id: 'graph',
      graph: provided,
      points,
      links: pairs,
      getPointId,
      getPointPosition: (_, { index }): [number, number] => [1000 + index * 50, 1000],
      updateTriggers: { getPointId: trigger },
      onGraphCreated: created,
      onGraphDataLoaded: (info): void => {
        loads.push(info)
        // An app bug on the first load must not keep the layer from becoming ready
        if (loads.length === 1) throw new Error('app bug')
      },
      onError: (error): boolean => { errors.push(error); return true },
    })
    try {
      await provided.ready
      deck.setProps({ layers: [graphLayer((p) => p.id, 0)] })
      await waitUntil(() => loads.length === 1, 'the first load')
      expect(loads[0]?.graph).toBe(provided)
      expect(created).not.toHaveBeenCalled()
      expect(errors[0]?.message).toContain('onGraphDataLoaded')
      expect(errors[0]?.message).toContain('app bug')
      // The layer is ready in spite of the throw: it draws, so cosmos has deck's view
      await waitFrames(5)
      const [cx, cy] = provided.spaceToScreenPosition([1000, 1000])
      expect(cx).toBeCloseTo(CENTER.x, 3)
      expect(cy).toBeCloseTo(CENTER.y, 3)

      // New ids over the same positions and pairs: nothing reloads, but ids reach indices anew
      deck.setProps({ layers: [graphLayer((p) => p.alias, 1)] })
      await waitUntil(() => loads.length === 2, 'the remap')
      expect(loads[1]?.pointsLoaded).toBe(false)
      expect(loads[1]?.linksLoaded).toBe(false)
      expect(loads[1]?.pointIndexById?.get('y')).toBe(1)
      expect(loads[1]?.links).toBeNull()
    } finally {
      provided.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('uses the provided graph’s config and data when the layer has no points', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const provided = createContractGraph(null, { ...STATIC, simulationLinkDistance: 77 }, devicePromise)
    const colors = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1])
    const positions = POSITIONS.slice(0, 4)
    provided.setPointPositions(positions)
    provided.setPointColors(colors)
    provided.setLinks(new Float32Array([0, 1]))
    provided.render()
    try {
      await provided.ready
      // No `points`: the layer draws what the graph holds. Its own accessors and config do not apply
      deck.setProps({
        layers: [new CosmosGraphLayer({
          id: 'graph',
          graph: provided,
          links: new Float32Array([1, 0]),
          getPointColor: [0, 0, 255, 255],
          config: { simulationLinkDistance: 5 },
        })],
      })
      await waitFrames(10)
      expect(await provided.getPointPositionsAsync()).toEqual(positions)
      expect(provided.graph.inputPointColors).toBe(colors)
      expect(Array.from(provided.graph.links ?? [])).toEqual([0, 1])
      expect(provided.config.simulationLinkDistance).toBe(77)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('`links` is ignored without `points`'))
      // It draws: cosmos has deck's view
      const [cx, cy] = provided.spaceToScreenPosition([1000, 1000])
      expect(cx).toBeCloseTo(CENTER.x, 3)
      expect(cy).toBeCloseTo(CENTER.y, 3)
    } finally {
      warn.mockRestore()
      provided.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('refuses a provided graph on another device', async () => {
    const { deck, container } = await createDeck([])
    const other = createContractGraph(null, STATIC) // its own hidden device
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const loaded = vi.fn()
    try {
      await other.ready
      deck.setProps({
        layers: [new CosmosGraphLayer({
          id: 'graph',
          graph: other,
          points: { length: 2, initialPositions: POSITIONS.slice(0, 4) },
          onGraphDataLoaded: loaded,
        })],
      })
      await waitUntil(() => error.mock.calls.length > 0, 'the device error')
      expect(error).toHaveBeenCalledWith(expect.stringContaining('different device'))
      await waitFrames(5)
      // Nothing was loaded into it
      expect(loaded).not.toHaveBeenCalled()
      expect(other.graph.pointsNumber ?? 0).toBe(0)
    } finally {
      error.mockRestore()
      other.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('steps itself from deck\'s timeline — no app render-loop wiring anywhere', async () => {
    let graph: Graph<boolean> | undefined
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) },
        links: new Float32Array([0, 1]),
        config: {
          rescalePositions: false,
          simulationGravity: 0,
          simulationCenter: 0,
          simulationRepulsion: 0,
          simulationLinkSpring: 2,
          simulationLinkDistance: 10,
          simulationFriction: 0.85,
          simulationDecay: 1000,
          randomSeed: 1,
        },
        onGraphCreated: (created): void => { graph = contractGraph(created) },
      }),
    ])
    try {
      // Nothing here calls step(): the layer's timeline animation must move the linked points
      let x0 = 1000
      await waitUntil(async () => {
        const positions = await graph?.getPointPositionsAsync()
        if (positions && positions.length >= 2) x0 = positions[0] as number
        return Math.abs(x0 - 1000) >= 8
      }, 'the points moving')
      expect(Math.abs(x0 - 1000)).toBeGreaterThanOrEqual(8)
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('steps a graph shared by two layers once per frame', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    let ticks = 0
    const provided = createContractGraph(null, { ...STATIC, simulationDecay: 100000, onSimulationTick: (): void => { ticks += 1 } }, devicePromise)
    provided.setPointPositions(POSITIONS)
    provided.render()
    try {
      await provided.ready
      deck.setProps({
        layers: [
          new CosmosGraphLayer({ id: 'main', graph: provided }),
          new CosmosGraphLayer({ id: 'mini', graph: provided }),
        ],
      })
      await waitFrames(5)
      const before = ticks
      const frames = 20
      await waitFrames(frames)
      // Two layers, one step per frame: never twice per frame. (A frame or two may pass
      // without a step while deck idles between redraws.)
      expect(ticks - before).toBeGreaterThan(frames / 2)
      expect(ticks - before).toBeLessThanOrEqual(frames + 2)
    } finally {
      provided.destroy()
      deck.finalize()
      container.remove()
    }
  })

  it('picks points and links through deck: element type, index within it, and the original object', async () => {
    type Point = { id: string; position: readonly [number, number] }
    type Link = { source: string; target: string; name: string }
    const points: Point[] = [{ id: 'a', position: [1000, 1000] }, { id: 'b', position: [1050, 1000] }, { id: 'c', position: [1000, 1030] }]
    const links: Link[] = [{ source: 'a', target: 'b', name: 'ab' }]
    let graph: Graph<boolean> | undefined
    const { deck, container } = await createDeck([
      new CosmosGraphLayer<Point, Link>({
        id: 'graph',
        points,
        links,
        getPointId: (p): string => p.id,
        getPointPosition: (p): readonly [number, number] => p.position,
        getPointSize: 10,
        getLinkWidth: 6,
        config: STATIC,
        onGraphCreated: (created): void => { graph = contractGraph(created) },
        pickable: true,
      }),
    ])
    try {
      await waitUntil(async () => await deck.pickObjectAsync({ ...CENTER, radius: 2 }) !== null, 'the first pick')
      const point = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as CosmosGraphPickingInfo
      expect(point.elementType).toBe('point')
      expect(point.index).toBe(0)
      expect(point.object).toEqual(points[0])
      expect(point.layer?.id).toBe('graph')
      const other = (await deck.pickObjectAsync({ ...worldToScreen(1000, 1030), radius: 2 })) as CosmosGraphPickingInfo
      expect(other.elementType).toBe('point')
      expect(other.index).toBe(2)

      // The link between a and b, at its middle: its own index space
      const link = (await deck.pickObjectAsync({ ...worldToScreen(1025, 1000), radius: 2 })) as CosmosGraphPickingInfo
      expect(link.elementType).toBe('link')
      expect(link.index).toBe(0)
      expect(link.object).toEqual(links[0])

      // Empty space picks nothing
      expect(await deck.pickObjectAsync({ x: 20, y: 180, radius: 2 })).toBeNull()

      // Picking follows the live positions: move a point and pick it where it went
      graph!.setPointPosition(2, 1000, 1060)
      await waitFrames(3)
      expect(((await deck.pickObjectAsync({ ...worldToScreen(1000, 1060), radius: 2 })) as CosmosGraphPickingInfo | null)?.index).toBe(2)
      expect(await deck.pickObjectAsync({ ...worldToScreen(1000, 1030), radius: 0 })).toBeNull()
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('highlights the hovered element with cosmos\'s hover ring and hovered-link width, leaving focus alone', async () => {
    let graph: Graph<boolean> | undefined
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) },
        links: new Float32Array([0, 1]),
        getPointSize: 10,
        getLinkWidth: 6,
        config: STATIC,
        onGraphCreated: (created): void => { graph = contractGraph(created) },
        pickable: true,
        autoHighlight: true,
      }),
    ])
    try {
      await waitUntil(async () => await deck.pickObjectAsync({ ...CENTER, radius: 2 }) !== null, 'the first pick')
      const store = graph!.simulation.store
      const point = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as PickingInfo
      const layer = point.layer as Layer
      layer.updateAutoHighlight({ ...point, picked: true })
      expect(store.hostHoveredPointIndex).toBe(0)
      expect(store.hostHoveredLinkIndex).toBeUndefined()

      const link = (await deck.pickObjectAsync({ ...worldToScreen(1025, 1000), radius: 2 })) as PickingInfo
      layer.updateAutoHighlight({ ...link, picked: true })
      expect(store.hostHoveredLinkIndex).toBe(0)
      expect(store.hostHoveredPointIndex).toBeUndefined()

      // Leaving clears both, and focus was never written
      layer.updateAutoHighlight({ ...link, picked: false, index: -1 })
      expect(store.hostHoveredPointIndex).toBeUndefined()
      expect(store.hostHoveredLinkIndex).toBeUndefined()
      expect(graph!.config.focusedPointIndex).toBeUndefined()
      expect(graph!.config.focusedLinkIndex).toBeUndefined()
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('keeps the app\'s focus through a hover, and the hover through a config change', async () => {
    let graph: Graph<boolean> | undefined
    const graphLayer = (config: CosmosGraphLayerConfig): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) },
      getPointSize: 10,
      config,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
      pickable: true,
      autoHighlight: true,
    })
    // The app focuses point 1 itself
    const { deck, container } = await createDeck([graphLayer({ ...STATIC, focusedPointIndex: 1 })])
    try {
      await waitUntil(async () => await deck.pickObjectAsync({ ...CENTER, radius: 2 }) !== null, 'the first pick')
      const store = graph!.simulation.store

      // Hovering point 0 rings it; the app's focus stays on point 1
      const point = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as PickingInfo
      const layer = point.layer as Layer
      layer.updateAutoHighlight({ ...point, picked: true })
      expect(graph!.config.focusedPointIndex).toBe(1)
      expect(store.hostHoveredPointIndex).toBe(0)

      // A config change mid-hover rebuilds the graph's config: the hover survives it
      deck.setProps({ layers: [graphLayer({ ...STATIC, focusedPointIndex: 1, simulationGravity: 0.5 })] })
      await waitUntil(() => graph!.config.simulationGravity === 0.5, 'the config change')
      expect(store.hostHoveredPointIndex).toBe(0)
      expect(graph!.config.focusedPointIndex).toBe(1)

      const current = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as PickingInfo
      ;(current.layer as Layer).updateAutoHighlight({ ...current, picked: false, index: -1 })
      expect(store.hostHoveredPointIndex).toBeUndefined()
      expect(graph!.config.focusedPointIndex).toBe(1)
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('hovers a provided graph without touching its focus: a click during the hover sticks', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    // The app's graph, with its own focus and data; the layer gets no config and no points
    const provided = createContractGraph(null, { ...STATIC, focusedPointIndex: 1, focusedLinkIndex: 0 }, devicePromise)
    provided.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
    provided.setLinks(new Float32Array([0, 1]))
    provided.setPointSizes(new Float32Array([10, 10]))
    provided.setLinkWidths(new Float32Array([6]))
    provided.render()
    try {
      await provided.ready
      deck.setProps({ layers: [new CosmosGraphLayer({ id: 'graph', graph: provided, pickable: true, autoHighlight: true })] })
      await waitUntil(async () => await deck.pickObjectAsync({ ...CENTER, radius: 2 }) !== null, 'the first pick')
      const store = provided.simulation.store

      // Hovering a point and then a link leaves the graph's own focus as it was
      const point = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as PickingInfo
      const layer = point.layer as Layer
      layer.updateAutoHighlight({ ...point, picked: true })
      expect(provided.config.focusedPointIndex).toBe(1)
      expect(store.hostHoveredPointIndex).toBe(0)
      const link = (await deck.pickObjectAsync({ ...worldToScreen(1025, 1000), radius: 2 })) as PickingInfo
      layer.updateAutoHighlight({ ...link, picked: true })
      expect(provided.config.focusedPointIndex).toBe(1)
      expect(provided.config.focusedLinkIndex).toBe(0)
      layer.updateAutoHighlight({ ...link, picked: false, index: -1 })
      expect(provided.config.focusedPointIndex).toBe(1)
      expect(provided.config.focusedLinkIndex).toBe(0)

      // The app selects the point under the pointer; leaving keeps the selection
      layer.updateAutoHighlight({ ...point, picked: true })
      provided.setConfigPartial({ focusedPointIndex: 0 })
      layer.updateAutoHighlight({ ...point, picked: false, index: -1 })
      expect(provided.config.focusedPointIndex).toBe(0)

      // Removing the layer mid-hover takes its hover off the app's graph
      layer.updateAutoHighlight({ ...point, picked: true })
      expect(store.hostHoveredPointIndex).toBe(0)
      deck.setProps({ layers: [] })
      await waitUntil(() => store.hostHoveredPointIndex === undefined, 'the layer\'s removal')
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }
  })

  it('keeps the hover when a layer that holds none is removed from the shared graph', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const provided = createContractGraph(null, STATIC, devicePromise)
    provided.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
    provided.setPointSizes(new Float32Array([10, 10]))
    provided.render()
    const main = new CosmosGraphLayer({ id: 'main', graph: provided, pickable: true, autoHighlight: true })
    const thumb = new CosmosGraphLayer({ id: 'thumb', graph: provided })
    try {
      await provided.ready
      // One graph, two layers: the main one highlights, the second one only draws
      deck.setProps({ layers: [main, thumb] })
      await waitUntil(async () => await deck.pickObjectAsync({ ...CENTER, radius: 2 }) !== null, 'the first pick')
      const point = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as PickingInfo
      ;(point.layer as Layer).updateAutoHighlight({ ...point, picked: true })
      expect(provided.simulation.store.hostHoveredPointIndex).toBe(0)

      deck.setProps({ layers: [main] })
      await waitUntil(() => thumb.lifecycle.startsWith('Finalized'), 'the second layer\'s removal')
      expect(provided.simulation.store.hostHoveredPointIndex).toBe(0)
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }
  })

  it.each([true, false])('pins and moves a point, then honors unpinOnDragEnd=%s on drop', async unpinOnDragEnd => {
    let graph: Graph<boolean> | undefined
    const dragEnd = vi.fn()
    const { deck, container } = await createDeck([
      new CosmosGraphLayer({
        id: 'graph',
        points: { length: 2, initialPositions: new Float32Array([1000, 1000, 1050, 1000]) },
        getPointSize: 10,
        config: STATIC,
        onGraphCreated: (created): void => { graph = contractGraph(created) },
        pickable: true,
        enablePointDrag: true,
        dragReheatAlpha: null,
        unpinOnDragEnd,
        onPointDragEnd: dragEnd,
      }),
    ])
    try {
      await waitUntil(async () => await deck.pickObjectAsync({ ...CENTER, radius: 2 }) !== null, 'the first pick')
      const info = (await deck.pickObjectAsync({ ...CENTER, radius: 2 })) as PickingInfo
      const layer = info.layer as CosmosGraphLayer
      expect(layer.onDragStart(info, {})).toBe(true)
      expect(graph!.isPointPinned(0)).toBe(true)

      // The pointer at (150, 70) is space (1050, 1030) under this view: y up
      expect(layer.onDrag({ ...info, x: 150, y: 70 }, {})).toBe(true)
      const positions = await graph!.getPointPositionsAsync()
      expect(positions[0]).toBeCloseTo(1050, 2)
      expect(positions[1]).toBeCloseTo(1030, 2)

      expect(layer.onDragEnd({ ...info, x: 150, y: 70 }, {})).toBe(true)
      expect(graph!.isPointPinned(0)).toBe(!unpinOnDragEnd)
      expect(dragEnd).toHaveBeenCalledTimes(1)

      // Off a point, a drag is the view's
      expect(layer.onDragStart({ ...info, index: -1, picked: false }, {})).toBe(false)
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('releases successive drag pins before destroying a layer-owned graph', async () => {
    const onPointDragEnd = vi.fn()
    const layer = new CosmosGraphLayer({
      id: 'graph',
      points: { length: 3, initialPositions: POSITIONS },
      config: STATIC,
      pickable: true,
      enablePointDrag: true,
      dragReheatAlpha: null,
      onPointDragEnd,
    })
    const { deck, container } = await createDeck([layer])
    try {
      await waitUntil(async () => await deck.pickObjectAsync(CENTER) !== null, 'the first pick')
      const first = (await deck.pickObjectAsync(CENTER)) as PickingInfo
      const second = (await deck.pickObjectAsync(worldToScreen(1050, 1000))) as PickingInfo
      expect(second.index).toBe(1)
      const graph = layer.state.graph!
      expect(layer.onDragStart(first, {})).toBe(true)
      expect(graph.isPointPinned(0)).toBe(true)
      expect(layer.onDragStart(second, {})).toBe(true)
      expect.soft(graph.isPointPinned(0)).toBe(false)
      expect(graph.isPointPinned(1)).toBe(true)
      let pinnedAtDestroy: boolean | undefined
      const destroy = graph.destroy.bind(graph)
      vi.spyOn(graph, 'destroy').mockImplementation(() => {
        pinnedAtDestroy = graph.isPointPinned(1)
        destroy()
      })
      deck.setProps({ layers: [] })
      await waitUntil(() => layer.lifecycle.startsWith('Finalized'), 'owned graph removal')
      expect(pinnedAtDestroy).toBe(false)
      expect(onPointDragEnd).not.toHaveBeenCalled()
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it.each([
    { release: 'removal', wasPinned: false },
    { release: 'removal', wasPinned: true },
    { release: 'swap', wasPinned: false },
    { release: 'swap', wasPinned: true },
  ])('cancels a drag on $release and restores the original pin ($wasPinned)', async ({ release, wasPinned }) => {
    const { deck, container, devicePromise } = createDeckDevice()
    const original = createContractGraph(null, STATIC, devicePromise)
    const replacement = release === 'swap' ? createContractGraph(null, STATIC, devicePromise) : undefined
    const replacementPositions = new Float32Array([980, 1040, 970, 1020])
    const onPointDrag = vi.fn()
    const onPointDragEnd = vi.fn()
    const layerFor = (graph: Graph<boolean>): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      graph,
      pickable: true,
      enablePointDrag: true,
      dragReheatAlpha: null,
      // Completing the original gesture normally would leave the opposite pin state.
      unpinOnDragEnd: wasPinned,
      onPointDrag,
      onPointDragEnd,
    })
    try {
      await Promise.all([original.ready, replacement?.ready])
      original.setPointPositions(POSITIONS)
      original.setPinnedPoints(wasPinned ? [0, 1] : [1])
      original.render()
      const layer = layerFor(original)
      deck.setProps({ layers: [layer] })
      await waitUntil(async () => await deck.pickObjectAsync(CENTER) !== null, 'the original point')
      const info = (await deck.pickObjectAsync(CENTER)) as PickingInfo
      expect(info.index).toBe(0)
      expect(layer.onDragStart(info, {})).toBe(true)
      expect(original.isPointPinned(0)).toBe(true)
      expect(layer.onDrag(info, { offsetCenter: { x: 120, y: 110 } })).toBe(true)
      const draggedPositions = await original.getPointPositionsAsync()
      expect(draggedPositions.slice(0, 2)).toEqual(new Float32Array([1020, 990]))
      expect(onPointDrag).toHaveBeenCalledTimes(1)
      onPointDrag.mockClear()

      if (replacement) {
        replacement.setPointPositions(replacementPositions)
        replacement.setPinnedPoints([0, 1])
        replacement.render()
        const next = layerFor(replacement)
        deck.setProps({ layers: [next] })
        await waitUntil(() => next.isLoaded, 'the replacement graph')
      } else {
        deck.setProps({ layers: [] })
        await waitUntil(() => layer.lifecycle.startsWith('Finalized'), 'removal during drag')
      }

      expect.soft(original.isPointPinned(0)).toBe(wasPinned)
      expect(original.isPointPinned(1)).toBe(true)
      expect(await original.getPointPositionsAsync()).toEqual(draggedPositions)
      // Deck can deliver the old pick and layer descriptor with a late gesture event.
      const event = { offsetCenter: { x: 150, y: 70 }, stopImmediatePropagation: vi.fn() }
      expect.soft(layer.onDrag(info, event)).toBe(false)
      if (replacement) expect.soft(await replacement.getPointPositionsAsync()).toEqual(replacementPositions)
      expect.soft(layer.onDragEnd(info, event)).toBe(false)
      expect(await original.getPointPositionsAsync()).toEqual(draggedPositions)
      if (replacement) {
        expect.soft(replacement.isPointPinned(0)).toBe(true)
        expect(replacement.isPointPinned(1)).toBe(true)
      }
      expect(event.stopImmediatePropagation).not.toHaveBeenCalled()
      expect(onPointDrag).not.toHaveBeenCalled()
      expect(onPointDragEnd).not.toHaveBeenCalled()
    } finally {
      deck.finalize()
      container.remove()
      original.destroy()
      replacement?.destroy()
    }
  })

  it('maps a drag through the viewport the pointer is in, not the view cosmos drew last', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const pointDrag = vi.fn()
    const provided = createContractGraph(null, STATIC, devicePromise)
    // One point, at pixel (60, 140) of the main view — outside the thumbnail's quadrant
    provided.setPointPositions(new Float32Array([960, 960]))
    provided.setPointSizes(new Float32Array([10]))
    provided.render()
    try {
      await provided.ready
      // The same graph in two views: the main one and a quarter-scale thumbnail drawn
      // after it, so the view cosmos holds at drag time is the thumbnail's
      ;(deck as unknown as Deck<OrthographicView[]>).setProps({
        views: [
          new OrthographicView({ id: 'main', flipY: false }),
          new OrthographicView({ id: 'thumb', x: 100, y: 0, width: 100, height: 100, flipY: false }),
        ],
        viewState: {
          main: { target: [1000, 1000, 0], zoom: 0 },
          thumb: { target: [1000, 1000, 0], zoom: -2 },
        },
        layerFilter: ({ layer, viewport }): boolean => layer.id === viewport.id,
        layers: [
          new CosmosGraphLayer({ id: 'main', graph: provided, pickable: true, enablePointDrag: true, dragReheatAlpha: null, onPointDrag: pointDrag }),
          new CosmosGraphLayer({ id: 'thumb', graph: provided }),
        ],
      })
      await waitUntil(async () => await deck.pickObjectAsync({ x: 60, y: 140, radius: 2 }) !== null, 'the first pick')
      const info = (await deck.pickObjectAsync({ x: 60, y: 140, radius: 2 })) as PickingInfo
      expect(info.layer?.id).toBe('main')
      const layer = info.layer as CosmosGraphLayer
      expect(layer.onDragStart(info, {})).toBe(true)
      // A frame between the grab and the move, as in any real drag: it draws the main
      // view and then the thumbnail, which leaves cosmos holding the thumbnail's view
      deck.redraw('drag')
      await waitFrames(1)

      // Async Deck picking can retain the grab's info as the gesture moves.
      expect(layer.onDrag(info, { offsetCenter: { x: 72, y: 130 } })).toBe(true)
      expect(Array.from(await provided.getPointPositionsAsync())).toEqual([972, 970])
      expect(pointDrag).toHaveBeenLastCalledWith(expect.objectContaining({ x: 72, y: 130, index: 0, pixel: [72, 130], viewport: info.viewport }))
      expect(info.x).toBe(60)

      // (80, 120) in the main view is space (980, 980); through the thumbnail's view it would be far off
      expect(layer.onDrag({ ...info, x: 80, y: 120 }, {})).toBe(true)
      const positions = await provided.getPointPositionsAsync()
      expect(positions[0]).toBeCloseTo(980, 1)
      expect(positions[1]).toBeCloseTo(980, 1)
      expect(layer.onDragEnd({ ...info, x: 80, y: 120 }, {})).toBe(true)
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }
  })

  it('bounds the layout it holds, not the space: the live positions, and before the first load the input', async () => {
    // Outside the space on every side, plus an absent point
    const positions = new Float32Array([-6000, 500, 1000, 1000, 9000, -2500, NaN, NaN])
    const expected = [[-6000, -2500, 0], [9000, 1000, 0]]
    let graph: Graph<boolean> | undefined
    let loaded = false
    const layer = new CosmosGraphLayer({
      id: 'graph',
      points: { length: 4, initialPositions: positions },
      config: STATIC,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
      onGraphDataLoaded: (): void => { loaded = true },
    })
    // Before deck has initialized it: the box of the positions it is about to load
    expect(layer.getBounds()).toEqual(expected)
    // Unseeded points start in the middle half of the space
    const spaceSize = defaultConfigValues.spaceSize
    expect(new CosmosGraphLayer({ id: 'seeded', points: { length: 5 } }).getBounds())
      .toEqual([[spaceSize * 0.25, spaceSize * 0.25, 0], [spaceSize * 0.75, spaceSize * 0.75, 0]])
    // A spaceSize the engine will not run at is resolved as the engine resolves it, before any graph exists
    expect(new CosmosGraphLayer({ id: 'unusable', points: { length: 5 }, config: { spaceSize: 0 } }).getBounds())
      .toEqual([[spaceSize * 0.25, spaceSize * 0.25, 0], [spaceSize * 0.75, spaceSize * 0.75, 0]])
    expect(new CosmosGraphLayer({ id: 'tiny', points: { length: 5 }, config: { spaceSize: 1 } }).getBounds())
      .toEqual([[0.5, 0.5, 0], [1.5, 1.5, 0]])

    const { deck, container } = await createDeck([layer])
    try {
      await waitUntil(() => loaded, 'the first load')
      const live = (): CosmosGraphLayer => layer.getCurrentLayer() as CosmosGraphLayer
      // Until the first read lands, still the input box
      expect(live().getBounds()).toEqual(expected)
      // Read from the graph: the same box, the absent point still left out
      expect(await measuredBounds(live, graph!)).toEqual(expected)
      // and it follows the layout
      graph!.setPointPosition(1, 20000, 30000)
      expect(await measuredBounds(live, graph!)).toEqual([[-6000, -2500, 0], [20000, 30000, 0]])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('bounds the space\'s square when there is nothing to measure, and places input as the engine will', () => {
    const square = (size: number): number[][] => [[0, 0, 0], [size, size, 0]]
    const spaceSize = defaultConfigValues.spaceSize
    // No points yet, every point absent, or positions the graph rescales on load: the square
    // the graph starts in — what getBounds always returned before layouts could leave it
    expect(new CosmosGraphLayer({ id: 'empty' }).getBounds()).toEqual(square(spaceSize))
    expect(new CosmosGraphLayer({ id: 'absent', points: { length: 2, initialPositions: new Float32Array([NaN, NaN, NaN, 5]) } }).getBounds())
      .toEqual(square(spaceSize))
    expect(new CosmosGraphLayer({
      id: 'rescaled',
      points: { length: 2, initialPositions: new Float32Array([-6000, 0, 9000, 0]) },
      config: { rescalePositions: true, spaceSize: 1000 },
    }).getBounds()).toEqual(square(1000))
    // Object points through getPointPosition: an infinite coordinate lands on the matching
    // edge of the space, NaN leaves the point out, and a missing position is seeded in the
    // middle half
    const objects = [{ p: [-6000, 500] }, { p: [Infinity, -Infinity] }, { p: [NaN, 7] }, { p: [1e39, 300] }]
    expect(new CosmosGraphLayer<{ p: number[] }>({
      id: 'objects',
      points: objects,
      getPointPosition: (d): [number, number] => d.p as [number, number],
      config: { spaceSize: 1000 },
    }).getBounds()).toEqual([[-6000, 0, 0], [1000, 500, 0]])
    expect(new CosmosGraphLayer<{ p: number[] | null }>({
      id: 'unseeded objects',
      points: [{ p: [100, 100] }, { p: null }],
      getPointPosition: (d): [number, number] | null => d.p as [number, number] | null,
      config: { spaceSize: 1000 },
    }).getBounds()).toEqual([[100, 100, 0], [750, 750, 0]])
  })

  it('bounds a provided graph by its live positions, and by its own space before it holds any', async () => {
    const { deck, container, devicePromise } = createDeckDevice()
    const provided = createContractGraph(null, { ...STATIC, spaceSize: 1000 }, devicePromise)
    try {
      await provided.ready
      const layer = new CosmosGraphLayer({ id: 'graph', graph: provided })
      deck.setProps({ layers: [layer] })
      const live = (): CosmosGraphLayer | null => layer.getCurrentLayer() as CosmosGraphLayer | null
      await waitUntil(() => Boolean(live()?.isLoaded), 'the layer to attach the graph')
      // The graph's spaceSize, not the default's
      expect(live()!.getBounds()).toEqual([[0, 0, 0], [1000, 1000, 0]])
      provided.setPointPositions(new Float32Array([-300, 40, 2500, -90]))
      provided.render(0)
      expect(await measuredBounds(() => live()!, provided)).toEqual([[-300, -90, 0], [2500, 40, 0]])
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }
  })

  it('bounds the space the engine runs at: a provided graph\'s before it is ready, and the default for an invalid config', async () => {
    const square = (size: number): number[][] => [[0, 0, 0], [size, size, 0]]
    const { deck, container } = createDeckDevice()
    // A device that never arrives: the graph stays before `ready` for the whole test
    const provided = createContractGraph(null, { ...STATIC, spaceSize: 8192 }, new Promise<never>(() => {}))
    try {
      const layer = new CosmosGraphLayer({ id: 'graph', graph: provided })
      deck.setProps({ layers: [layer] })
      const live = (): CosmosGraphLayer | null => layer.getCurrentLayer() as CosmosGraphLayer | null
      await waitUntil(() => Boolean(live()?.state?.graph), 'the layer to attach the graph')
      // The configured space, not the default: resolved when the graph is made, not when its device is
      expect(live()!.getBounds()).toEqual(square(8192))
    } finally {
      deck.finalize()
      container.remove()
      provided.destroy()
    }

    // An invalid spaceSize runs at the default; unseeded points are placed in its middle half
    let graph: Graph<boolean> | undefined
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const invalid = new CosmosGraphLayer({
      id: 'invalid',
      points: { length: 5 },
      config: { ...STATIC, spaceSize: 0 },
      onGraphCreated: (created): void => { graph = contractGraph(created) },
    })
    const second = await createDeck([invalid])
    try {
      await waitUntil(() => Boolean(graph), 'the graph to be created')
      const spaceSize = defaultConfigValues.spaceSize
      expect((invalid.getCurrentLayer() as CosmosGraphLayer).getBounds())
        .toEqual([[spaceSize * 0.25, spaceSize * 0.25, 0], [spaceSize * 0.75, spaceSize * 0.75, 0]])
    } finally {
      second.deck.finalize()
      second.container.remove()
      error.mockRestore()
    }
  })

  it('measures the bounds without a stall: one asynchronous read per change, none while unchanged', async () => {
    // deck's mask and collision-filter effects read getBounds every frame; a synchronous
    // readback there waits for the GPU to finish the frame's work before every frame
    let graph: Graph<boolean> | undefined
    let loaded = false
    const layer = new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: new Float32Array([0, 0, 100, 50]) },
      config: STATIC,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
      onGraphDataLoaded: (): void => { loaded = true },
    })
    const { deck, container } = await createDeck([layer])
    try {
      await waitUntil(() => loaded, 'the first load')
      // Paused: a running simulation moves the positions every frame
      graph!.pause()
      const live = (): CosmosGraphLayer => layer.getCurrentLayer() as CosmosGraphLayer
      const resolved = graph!
      const synchronous = resolved.backend === 'webgl' ? vi.spyOn(resolved, 'getPointPositionsArray') : undefined
      const asynchronous = vi.spyOn(graph!, 'getPointPositionsAsync')
      // Many calls while one read is on its way: one read
      for (let i = 0; i < 5; i += 1) live().getBounds()
      expect(await measuredBounds(live, graph!)).toEqual([[0, 0, 0], [100, 50, 0]])
      expect(asynchronous).toHaveBeenCalledTimes(1)
      // Unchanged positions: served from the box, no read
      await waitFrames(3)
      for (let i = 0; i < 5; i += 1) live().getBounds()
      expect(asynchronous).toHaveBeenCalledTimes(1)
      // A change: one more
      graph!.setPointPosition(0, -40, 0)
      expect(await measuredBounds(live, graph!)).toEqual([[-40, 0, 0], [100, 50, 0]])
      expect(asynchronous).toHaveBeenCalledTimes(2)
      if (synchronous) expect(synchronous).not.toHaveBeenCalled()
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('holds the graph\'s step while a bounds read is on its way, from every layer drawing it', async () => {
    // The read that completes a copy waits for every command queued before it: a step
    // queued behind the copy would be that wait. The read is stubbed to stay on its way —
    // on a fast GPU a real one lands before the next frame and holds nothing
    let graph: Graph<boolean> | undefined
    let loaded = false
    const layer = new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: new Float32Array([0, 0, 100, 50]) },
      config: STATIC,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
      onGraphDataLoaded: (): void => { loaded = true },
    })
    const { deck, container } = await createDeck([layer])
    try {
      await waitUntil(() => loaded, 'the first load')
      await waitUntil(() => Boolean(graph?.isSimulationRunning), 'the simulation to run')
      // A second layer draws the same graph, and would step it on its own tick
      const second = new CosmosGraphLayer({ id: 'second', graph: graph! })
      deck.setProps({ layers: [layer, second] })
      await waitUntil(() => Boolean((second.getCurrentLayer() as CosmosGraphLayer | null)?.isLoaded), 'the second layer')
      const live = (): CosmosGraphLayer => layer.getCurrentLayer() as CosmosGraphLayer
      const step = vi.spyOn(graph!, 'step')
      let land!: (positions: Float32Array) => void
      vi.spyOn(graph!, 'getPointPositionsAsync').mockImplementation(() => new Promise((resolve) => { land = resolve }))
      await waitUntil(() => step.mock.calls.length > 0, 'a step')
      live().getBounds() // starts the read, which stays on its way
      const held = step.mock.calls.length
      await waitFrames(4)
      expect(step.mock.calls.length).toBe(held)
      land(new Float32Array([0, 0, 100, 50]))
      await waitUntil(() => step.mock.calls.length > held, 'stepping to resume')
      expect(live().getBounds()).toEqual([[0, 0, 0], [100, 50, 0]])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('measures a reloaded dataset once the read on its way at the reload settles, whether it lands or fails', async () => {
    // The reload's frame finds a read on its way and starts none. That read is of the old
    // dataset: dropped when it lands, or failed. Either way it must ask for a redraw, or a
    // consumer that reads the box on frames — deck's mask effect — never has the new
    // dataset measured on an idle graph
    let graph: Graph<boolean> | undefined
    let loads = 0
    const make = (positions: Float32Array): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: positions },
      config: { ...STATIC, enableSimulation: false },
      onGraphCreated: (created): void => { graph = contractGraph(created) },
      onGraphDataLoaded: (): void => { loads += 1 },
    })
    let layer = make(new Float32Array([0, 0, 100, 50]))
    const { deck, container } = await createDeck([layer])
    try {
      await waitUntil(() => loads === 1, 'the first load')
      const live = (): CosmosGraphLayer => layer.getCurrentLayer() as CosmosGraphLayer
      const asynchronous = vi.spyOn(graph!, 'getPointPositionsAsync')
      let land!: (positions: Float32Array) => void
      let fail!: (error: Error) => void
      const holdNextRead = (): void => {
        asynchronous.mockImplementationOnce(() => new Promise((resolve, reject) => { land = resolve; fail = reject }))
      }
      // The box is read on frames only, as deck's effects read it
      holdNextRead()
      deck.setProps({ onAfterRender: (): void => { live().getBounds() } })
      await waitUntil(() => asynchronous.mock.calls.length === 1, 'the first read to start')

      const reload = async (far: number): Promise<void> => {
        const reads = asynchronous.mock.calls.length
        const loaded = loads
        layer = make(new Float32Array([far, far, far + 100, far + 50]))
        deck.setProps({ layers: [layer] })
        await waitUntil(() => loads === loaded + 1, 'the reload')
        // Idle: no read while the old one is on its way, and the input box meanwhile
        await waitFrames(3)
        expect(asynchronous).toHaveBeenCalledTimes(reads)
        expect(live().getBounds()).toEqual([[far, far, 0], [far + 100, far + 50, 0]])
      }
      const measured = async (far: number): Promise<void> => {
        const box = JSON.stringify([[far, far, 0], [far + 100, far + 50, 0]])
        await waitUntil(() => JSON.stringify(live().state.measuredBounds) === box, 'the new dataset to be measured')
      }

      // The old read lands after the reload: dropped, and the new dataset's read starts on the next frame
      await reload(5000)
      land(new Float32Array([0, 0, 100, 50]))
      await waitUntil(() => asynchronous.mock.calls.length === 2, 'a read of the new dataset')
      await measured(5000)

      // The old read fails after the reload: the same
      holdNextRead()
      graph!.setPointPosition(0, 5001, 5001)
      deck.redraw('a frame')
      await waitUntil(() => asynchronous.mock.calls.length === 3, 'a read to start')
      await reload(9000)
      fail(new Error('the copy was lost'))
      await waitUntil(() => asynchronous.mock.calls.length === 4, 'a read of the new dataset')
      await measured(9000)
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('serves a newly loaded dataset\'s input box until it is measured, never the previous dataset\'s box', async () => {
    let graph: Graph<boolean> | undefined
    let loads = 0
    const make = (positions: Float32Array): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      points: { length: 2, initialPositions: positions },
      config: STATIC,
      onGraphCreated: (created): void => { graph = contractGraph(created) },
      onGraphDataLoaded: (): void => { loads += 1 },
    })
    const layer = make(new Float32Array([0, 0, 100, 50]))
    const { deck, container } = await createDeck([layer])
    try {
      await waitUntil(() => loads === 1, 'the first load')
      graph!.pause()
      const live = (): CosmosGraphLayer => layer.getCurrentLayer() as CosmosGraphLayer
      expect(await measuredBounds(live, graph!)).toEqual([[0, 0, 0], [100, 50, 0]])
      deck.setProps({ layers: [make(new Float32Array([5000, 5000, 5100, 5050]))] })
      await waitUntil(() => loads === 2, 'the second load')
      // Before the new positions are measured: their input box, not the old dataset's
      expect(live().getBounds()).toEqual([[5000, 5000, 0], [5100, 5050, 0]])
      expect(await measuredBounds(live, graph!)).toEqual([[5000, 5000, 0], [5100, 5050, 0]])
    } finally {
      deck.finalize()
      container.remove()
    }
  })

  it('seeds unpositioned points from the graph\'s RNG, so randomSeed reproduces the layout', async () => {
    const layouts: Promise<Float32Array>[] = []
    const graphLayer = (): CosmosGraphLayer => new CosmosGraphLayer({
      id: 'graph',
      points: { length: 3 },
      config: { ...STATIC, randomSeed: 7 },
      onGraphDataLoaded: ({ graph }): void => { layouts.push(contractGraph(graph).getPointPositionsAsync()) },
    })
    const { deck, container } = await createDeck([graphLayer()])
    try {
      await waitUntil(() => layouts.length === 1, 'the first load')
      const first = await layouts[0]!
      expect(first).toHaveLength(6)
      // A second layer is a second graph with the same seed
      deck.setProps({ layers: [] })
      await waitFrames(2)
      deck.setProps({ layers: [graphLayer()] })
      await waitUntil(() => layouts.length === 2, 'the second load')
      expect(await layouts[1]!).toEqual(first)
      // In the middle half of the space, around the world origin
      const spaceSize = defaultConfigValues.spaceSize
      for (const coordinate of first) {
        expect(coordinate).toBeGreaterThanOrEqual(spaceSize * 0.25)
        expect(coordinate).toBeLessThanOrEqual(spaceSize * 0.75)
      }
    } finally {
      deck.finalize()
      container.remove()
    }
  })
})
