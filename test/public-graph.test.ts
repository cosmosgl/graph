import { luma } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'
import { expect, expectTypeOf, it, vi } from 'vitest'

import { Graph } from '@cosmos.gl/graph'

it('keeps WebGL as the default when WebGPU is unavailable', async () => {
  const gpuProperty = Object.getOwnPropertyDescriptor(navigator, 'gpu')
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: undefined })

  const webgl = new Graph(null, { enableSimulation: false, rescalePositions: false })
  const webgpu = new Graph(null, { webgpu: true })
  // Register the rejection handler before awaiting either graph.
  const unavailable = expect(webgpu.ready).rejects.toThrow(/webgpu/i)
  try {
    await Promise.all([webgl.ready, unavailable])
    expectTypeOf(webgl).toEqualTypeOf<Graph>()
    expectTypeOf<InstanceType<typeof Graph>>().toEqualTypeOf<Graph>()
    expectTypeOf(webgpu).toEqualTypeOf<Graph<true>>()
    expect(webgl.backend).toBe('webgl')
    expect(webgpu.isReady).toBe(false)
    expect(webgpu.simulation.device).toBeUndefined()
    const positions = Float32Array.of(35, 52, 87, 60)
    webgl.setPointPositions(positions)
    webgl.render()
    expect(webgl.getPointPositionsArray()).toEqual(positions)
    expect(webgl.getPointPositionTexture()).toBeDefined()
  } finally {
    webgl.destroy()
    webgpu.destroy()
    if (gpuProperty) Object.defineProperty(navigator, 'gpu', gpuProperty)
    else Reflect.deleteProperty(navigator, 'gpu')
  }
})

it('preserves the WebGL prototype, constructor identity and derived classes', async () => {
  class CustomGraph extends Graph {
    public readonly isCustom = true
  }

  const base = new Graph(null, { webgpu: false, enableSimulation: false })
  const derived = new CustomGraph(null, { enableSimulation: false })
  try {
    await Promise.all([base.ready, derived.ready])
    expect(Object.getPrototypeOf(base)).toBe(Graph.prototype)
    expect(base.constructor).toBe(Graph)
    expect(base instanceof Graph).toBe(true)
    expect(base instanceof CustomGraph).toBe(false)
    expect(derived instanceof Graph).toBe(true)
    expect(derived instanceof CustomGraph).toBe(true)
    expect(derived.constructor).toBe(CustomGraph)
    expect(derived.isCustom).toBe(true)
    expect(base.config).not.toHaveProperty('webgpu')
  } finally {
    derived.destroy()
    base.destroy()
  }
})

it('rejects a borrowed WebGL device that is already lost', async () => {
  const device = await luma.createDevice({
    type: 'webgl',
    adapters: [webgl2Adapter],
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  device.destroy()
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const graph = new Graph(null, undefined, Promise.resolve(device))
  try {
    await expect(graph.ready).rejects.toThrow(/lost WebGL 2 device/)
    expect(graph.isReady).toBe(false)
    expect(graph.simulation.device).toBeUndefined()
  } finally {
    graph.destroy()
    consoleError.mockRestore()
  }
})
