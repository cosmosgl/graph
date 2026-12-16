import { Buffer, luma } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, expectTypeOf, it, vi } from 'vitest'

import { Graph, type GraphConfig } from '@cosmos.gl/graph'

const config: GraphConfig = {
  enableRenderLoop: false,
  enableSimulation: false,
  fitViewOnInit: false,
  rescalePositions: false,
  pixelRatio: 1,
  transitionDuration: 0,
}

function mountHost (): HTMLDivElement {
  const container = document.createElement('div')
  container.style.cssText = 'width:160px;height:120px'
  document.body.append(container)
  return container
}

it('runs independent WebGL and WebGPU canvases with the same public constructor', async () => {
  const webglHost = mountHost()
  const webgpuHost = mountHost()
  const webgl = new Graph(webglHost, config)
  const options = { ...config, webgpu: true } as const
  const webgpu = new Graph(webgpuHost, options)
  const glPositions = Float32Array.of(2000, 2015)
  const gpuPositions = Float32Array.of(2096, 2081)

  try {
    webgl.setPointPositions(glPositions)
    webgpu.setPointPositions(gpuPositions)
    webgl.render()
    webgpu.render()
    await Promise.all([webgl.ready, webgpu.ready])
    webgl.renderOneFrame()
    webgpu.renderOneFrame()

    expect(webgl.backend).toBe('webgl')
    expect(webgpu.backend).toBe('webgpu')
    expect(webglHost.querySelector('canvas')?.getContext('webgl2')).toBeTruthy()
    expect(webgpuHost.querySelector('canvas')?.getContext('webgpu')).toBeTruthy()
    expect(webgl instanceof Graph).toBe(true)
    expect(webgpu instanceof Graph).toBe(true)
    expect(webgpu.config).not.toHaveProperty('webgpu')
    expect(options.webgpu).toBe(true)
    expect(webgl.getPointPositionTexture()).toBeDefined()
    expect(webgpu.getPointPositionBuffer()?.count).toBe(1)
    expect(await webgl.getPointPositionsAsync()).toEqual(glPositions)
    expect(await webgpu.getPointPositionsAsync()).toEqual(gpuPositions)

    webgl.destroy()
    webgpu.setPointPositions(Float32Array.of(2100, 2081))
    webgpu.render()
    expect(await webgpu.getPointPositionsAsync()).toEqual(Float32Array.of(2100, 2081))
  } finally {
    webgl.destroy()
    webgpu.destroy()
    webglHost.remove()
    webgpuHost.remove()
  }
})

it('keeps backend selection out of config when reusing constructor options', async () => {
  const options = { webgpu: true, pointDefaultSize: 7 } as const
  const graph = new Graph(null, options)
  let copy: Graph | undefined
  try {
    await graph.ready
    graph.setConfig({ pointDefaultSize: 3 })
    graph.setConfigPartial(options)
    copy = new Graph(null, graph.config)
    await copy.ready
    expect(copy.backend).toBe('webgl')
    expect(graph.config).not.toHaveProperty('webgpu')
    expect(copy.config.pointDefaultSize).toBe(7)

    graph.setConfig({})
    expect(graph.config).not.toHaveProperty('webgpu')
    graph.setConfig(options)
    expect(graph.config).not.toHaveProperty('webgpu')
    expect(graph.config.pointDefaultSize).toBe(7)
    expect(graph.backend).toBe('webgpu')
    expect(options).toEqual({ webgpu: true, pointDefaultSize: 7 })
  } finally {
    copy?.destroy()
    graph.destroy()
  }
})

it('keeps live positions through create() and applies queued replacements on render()', async () => {
  const graph = new Graph(null, { ...config, webgpu: true })
  try {
    const initial = Float32Array.of(1000, 1000)
    graph.setPointPositions(initial)
    graph.create()
    await graph.ready
    graph.render(0, 0)
    expect(await graph.getPointPositionsAsync()).toEqual(initial)

    graph.setPointPosition(0, 1020, 1030)
    const version = graph.getPointPositionBuffer()!.version
    const replacement = Float32Array.of(1100, 1200)
    graph.setPointPositions(replacement)
    graph.create()
    expect(graph.getPointPositionBuffer()!.version).toBe(version)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1020, 1030))

    graph.render(0, 0)
    expect(await graph.getPointPositionsAsync()).toEqual(replacement)
  } finally { graph.destroy() }
})

it('selects headless WebGPU and leaves a borrowed device usable after Graph destruction', async () => {
  const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
  const useWebGPU: boolean = device.type === 'webgpu'
  const graph = new Graph(null, { ...config, webgpu: useWebGPU }, Promise.resolve(device))
  expectTypeOf(graph).toEqualTypeOf<Graph<boolean>>()

  try {
    expect(graph instanceof Graph).toBe(true)
    if (graph.backend !== 'webgpu') throw new Error('The constructor selected the wrong backend')
    expectTypeOf(graph).toEqualTypeOf<Graph<true>>()
    expectTypeOf<Extract<keyof typeof graph.simulation,
      'applyValidatedData' | 'applyPointStyleChannels' | 'applyLinkStyleUpdate' | 'markPositionsChanged' |
      'hasOnlyLinkTopologyUpdate' | 'hasPendingData' | 'hasPendingPositionUpdate' | 'hasAppliedPoint' | 'applyConfigChanges'
    >>().toBeNever()
    const positions = Float32Array.of(2048, 2048, 2055, 2056)
    graph.setPointPositions(positions)
    graph.render()
    await graph.ready
    expect(graph.simulation.device).toBe(device)
    expect(device.canvasContext).toBeNull()
    expect(graph.getPointPositionBuffer()?.count).toBe(2)
    expect(await graph.getPointPositionsAsync()).toEqual(positions)

    graph.destroy()
    const buffer = device.createBuffer({ byteLength: 4, usage: Buffer.COPY_SRC | Buffer.COPY_DST })
    try {
      const data = Uint8Array.of(1, 2, 3, 4)
      buffer.write(data)
      expect(await buffer.readAsync()).toEqual(data)
    } finally {
      buffer.destroy()
    }
  } finally {
    graph.destroy()
    device.destroy()
  }
})

it('rejects borrowed devices that do not match the selection', async () => {
  const webgl = await luma.createDevice({
    type: 'webgl',
    adapters: [webgl2Adapter],
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const webgpu = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const needsWebGL = new Graph(null, undefined, Promise.resolve(webgpu))
  const needsWebGPU = new Graph(null, { webgpu: true }, Promise.resolve(webgl))
  try {
    await Promise.all([
      expect(needsWebGL.ready).rejects.toThrow(/requires a WebGL 2 device/),
      expect(needsWebGPU.ready).rejects.toThrow(/requires a WebGPU device/),
    ])
    expect(needsWebGL.isReady).toBe(false)
    expect(needsWebGPU.isReady).toBe(false)
    expect(webgl.isLost).toBe(false)
    expect(webgpu.isLost).toBe(false)
  } finally {
    needsWebGL.destroy()
    needsWebGPU.destroy()
    webgl.destroy()
    webgpu.destroy()
    consoleError.mockRestore()
  }
})
