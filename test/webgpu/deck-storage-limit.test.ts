import { Deck, OrthographicView } from '@deck.gl/core'
import { luma, type Device } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, it, vi } from 'vitest'
import { type Graph, WebGPUCapacityError } from '@cosmos.gl/graph'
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

    const error = onError.mock.calls[0]![0]
    expect(error.message).toMatch(/Point position buffer requires 65552 bytes of storage .*65536/)
    expect(error.cause).toBeInstanceOf(WebGPUCapacityError)
    expect(error.cause).toBeInstanceOf(RangeError)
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
