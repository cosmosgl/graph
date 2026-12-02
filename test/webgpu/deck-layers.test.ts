import { Deck, OrthographicView } from '@deck.gl/core'
import { luma, type Device } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, it, vi } from 'vitest'
import { Graph } from '@cosmos.gl/graph'
import { CosmosGraphLayer, type CosmosGraphLayerConfig } from '@cosmos.gl/deck-layers'

const WIDTH = 200
const HEIGHT = 200
const POSITIONS = Float32Array.of(960, 1000, 1040, 1000)
const STATIC: CosmosGraphLayerConfig = {
  enableSimulation: false,
  rescalePositions: false,
  pointDefaultSize: 16,
  linkDefaultWidth: 8,
  linkDefaultArrows: false,
  linkVisibilityMinTransparency: 1,
}

async function createDeck (): Promise<{
  deck: Deck<OrthographicView>;
  device: Device;
  errors: Error[];
  isInitialized: () => boolean;
  close: () => void;
}> {
  const canvas = document.createElement('canvas')
  document.body.appendChild(canvas)
  const errors: Error[] = []
  const device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    waitForPageLoad: false,
    createCanvasContext: { canvas, useDevicePixels: false, alphaMode: 'opaque' },
    onError: (error) => { errors.push(error); return true },
  }).catch((error: unknown) => {
    canvas.remove()
    throw error
  })
  let initialized = false
  const deck = new Deck({
    canvas,
    device,
    width: WIDTH,
    height: HEIGHT,
    useDevicePixels: false,
    controller: false,
    views: new OrthographicView({ flipY: false }),
    initialViewState: { target: [1000, 1000, 0], zoom: 0 },
    onDeviceInitialized: (received): void => { initialized = received === device },
    onError: (error): void => { errors.push(error) },
    layers: [],
  })
  return {
    deck,
    device,
    errors,
    isInitialized: (): boolean => initialized,
    close (): void {
      deck.finalize()
      device.destroy()
      canvas.remove()
    },
  }
}

it('selects WebGPU on Deck’s device, draws with two distinct picking IDs and releases its owned graph', async () => {
  const { deck, device, errors, isInitialized, close } = await createDeck()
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
    config: STATIC,
    onGraphCreated: graphCreated,
    onGraphDataLoaded: ({ graph }): void => graphLoaded(graph),
    pickable: true,
  })
  const second = new CosmosGraphLayer({
    id: 'second-graph',
    points: { length: 1, initialPositions: Float32Array.of(1000, 1040) },
    config: STATIC,
    pickable: true,
  })
  try {
    await expect.poll(isInitialized).toBe(true)
    deck.setProps({ layers: [layer, second] })
    await expect.poll(() => layer.isLoaded && second.isLoaded).toBe(true)

    expect(graphCreated).toHaveBeenCalledOnce()
    const graph = graphCreated.mock.calls[0]![0]
    expect(graph).toBeInstanceOf(Graph)
    expect(graph.backend).toBe('webgpu')
    expect(graph.simulation.device).toBe(device)
    expect(graphLoaded).toHaveBeenCalledExactlyOnceWith(graph)
    expect(await graph.getPointPositionsAsync()).toEqual(POSITIONS)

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

    deck.setProps({ layers: [] })
    await expect.poll(() => graph.isReady).toBe(false)
    expect(device.isLost).toBe(false)
    expect(errors).toEqual([])
  } finally {
    close()
  }
})

it('recovers the same Deck layer and Graph after an oversized first WebGPU load', async () => {
  const { deck, device, errors, isInitialized, close } = await createDeck()
  // Limit the advertised capacity so a small fixture exercises the upload rejection.
  Object.defineProperty(device, 'limits', {
    value: Object.create(device.limits, { maxStorageBufferBindingSize: { value: 65536 } }),
  })
  const graphCreated = vi.fn<(graph: Graph<boolean>) => void>()
  const graphLoaded = vi.fn()
  const onError = vi.fn<(error: Error) => void>()
  const props = {
    id: 'recovering-graph',
    config: { ...STATIC, pointDefaultColor: '#ff0000' },
    onGraphCreated: graphCreated,
    onGraphDataLoaded: graphLoaded,
    pickable: true,
  }
  const first = new CosmosGraphLayer({
    ...props,
    points: { length: 4097, initialPositions: new Float32Array(4097 * 2).fill(1000) },
  })
  const corrected = new CosmosGraphLayer({
    ...props,
    points: { length: 2, initialPositions: POSITIONS },
    links: Float32Array.of(0, 1),
  })
  try {
    await expect.poll(isInitialized).toBe(true)
    deck.setProps({ onError, layers: [first] })
    await expect.poll(() => onError.mock.calls.length).toBe(1)

    expect(onError.mock.calls[0]![0].message).toMatch(/Point position buffer requires 65552 bytes of storage .*65536/)
    expect(graphCreated).toHaveBeenCalledOnce()
    const graph = graphCreated.mock.calls[0]![0]
    await graph.ready
    expect(first.isLoaded).toBe(false)
    expect(graphLoaded).not.toHaveBeenCalled()

    deck.setProps({ layers: [corrected] })
    await expect.poll(() => corrected.isLoaded).toBe(true)
    expect(corrected.state.graph).toBe(graph)
    expect(graphCreated).toHaveBeenCalledOnce()
    expect(graphLoaded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ graph }))
    expect(await graph.getPointPositionsAsync()).toEqual(POSITIONS)
    deck.redraw('recovered graph')
    const readback = new OffscreenCanvas(1, 1).getContext('2d')!
    await expect.poll(() => {
      readback.drawImage(deck.getCanvas()!, -60, -100)
      return Array.from(readback.getImageData(0, 0, 1, 1).data)
    }).toEqual([255, 0, 0, 255])
    expect(await deck.pickObjectAsync({ x: 60, y: 100 })).toMatchObject({
      layer: { id: corrected.id }, elementType: 'point', index: 0,
    })
    expect(await deck.pickObjectAsync({ x: 100, y: 100 })).toMatchObject({
      layer: { id: corrected.id }, elementType: 'link', index: 0,
    })

    deck.setProps({ layers: [] })
    await expect.poll(() => graph.isReady).toBe(false)
    expect(device.isLost).toBe(false)
    expect(onError).toHaveBeenCalledOnce()
    expect(errors).toEqual([])
  } finally {
    close()
  }
})

it('draws and drags an application-owned WebGPU graph and leaves it live after detach', async () => {
  const { deck, device, errors, isInitialized, close } = await createDeck()
  const graph = new Graph(null, { ...STATIC, pixelRatio: 2, webgpu: true }, Promise.resolve(device))
  const graphCreated = vi.fn()
  const layer = new CosmosGraphLayer({
    id: 'borrowed-graph',
    graph,
    pickable: true,
    enablePointDrag: true,
    dragReheatAlpha: null,
    onGraphCreated: graphCreated,
  })
  try {
    await graph.ready
    graph.setPointPositions(POSITIONS)
    graph.setLinks(Float32Array.of(0, 1))
    graph.render()

    await expect.poll(isInitialized).toBe(true)
    deck.setProps({ layers: [layer] })
    await expect.poll(() => layer.state?.isReady).toBe(true)
    expect(graphCreated).not.toHaveBeenCalled()
    expect(layer.state.graph).toBe(graph)
    expect(await deck.pickObjectAsync({ x: 100, y: 100 })).toMatchObject({
      layer: { id: layer.id },
      elementType: 'link',
      index: 0,
    })
    await expect.poll(() => layer.getBounds()).toEqual([[960, 1000, 0], [1040, 1000, 0]])

    const point = await deck.pickObjectAsync({ x: 60, y: 100 })
    expect(point).toMatchObject({ elementType: 'point', index: 0 })
    expect(await deck.pickObjectAsync({ x: 60, y: 112, radius: 0 })).toBeNull()
    expect(graph.config.pixelRatio).toBe(2)
    expect(layer.onDragStart(point!, {})).toBe(true)
    // Deck reuses its asynchronous pointer-down pick for later drag events.
    expect(layer.onDrag(point!, { offsetCenter: { x: 50, y: 80 } })).toBe(true)
    expect(graph.isPointPinned(0)).toBe(true)
    await expect.poll(() => layer.getBounds()).toEqual([[950, 1000, 0], [1040, 1020, 0]])

    deck.setProps({ layers: [] })
    await expect.poll(() => layer.state.graph).toBeUndefined()
    expect(graph.isReady).toBe(true)
    expect(graph.isPointPinned(0)).toBe(false)
    graph.setPointPosition(0, 945, 1030)
    graph.render()
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(945, 1030, 1040, 1000))
    expect(errors).toEqual([])
  } finally {
    graph.destroy()
    close()
  }
})
