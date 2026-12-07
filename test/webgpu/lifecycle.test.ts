import { describe, expect, it, vi } from 'vitest'
import { Graph } from '@cosmos.gl/graph'
import type { Device } from '@luma.gl/core'
import { GraphSimulation } from '../../src/webgpu'
import { createContractDevice } from '../host-target'

function holdNextFrameFence (device: Device): () => void {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const createFence = device.createFence.bind(device)
  vi.spyOn(device, 'createFence').mockImplementationOnce(() => {
    const fence = createFence()
    // Delay the completion notification of this real GPU frame.
    Object.defineProperty(fence, 'signaled', { value: fence.signaled.then(() => held) })
    return fence
  })
  return release
}

describe('WebGPU graph lifecycle', () => {
  it('shares completed centroids with Graph and invalidates in-flight reads on membership edits', async () => {
    const graph = new Graph(null, { webgpu: true, rescalePositions: false })
    const simulation = graph.simulation
    try {
      graph.setPointPositions(Float32Array.of(10, 20, 30, 40))
      graph.setPointClusters([0, 1])
      graph.render(0, 0)
      await graph.ready
      const initial = await simulation.getClusterPositionsAsync()
      expect(initial).toEqual([10, 20, 30, 40])
      initial[0] = 0
      expect(graph.getClusterPositions()).toEqual([10, 20, 30, 40])
      const pending = graph.getClusterPositionsAsync()
      simulation.setPointClusters([0, 0])
      simulation.applyData(0)
      expect(await pending).toEqual([])
      expect(simulation.getClusterPositions()).toEqual([])
      await expect.poll(() => graph.getClusterPositions()).toEqual([20, 30])
      const moving = simulation.getClusterPositionsAsync()
      simulation.step()
      expect(await moving).toEqual([20, 30])
      const discarded = simulation.getClusterPositionsAsync()
      graph.destroy()
      expect(await discarded).toEqual([])
      expect(graph.getClusterPositions()).toEqual([])
    } finally { graph.destroy() }
  })

  it('replays mixed pre-ready simulation operations in order', async () => {
    const simulation = new GraphSimulation({
      simulationGravity: 1,
      simulationFriction: 1,
      simulationCenter: 0,
      simulationRepulsion: 0,
      rescalePositions: false,
      spaceSize: 100,
    })
    try {
      simulation.setPointPositions(new Float32Array([0, 0]))
      simulation.applyData(1)
      simulation.step()
      // An axis-aligned gravity step has the same exact coordinates on both adapters.
      simulation.setPointPositions(new Float32Array([20, 100]))
      simulation.applyData(1)
      simulation.setPointPosition(0, 30, 100)
      simulation.setConfig({ spaceSize: 200 })
      simulation.step()
      await simulation.ready
      expect(await simulation.getPointPositionsAsync()).toEqual(new Float32Array([37, 100]))
    } finally { simulation.destroy() }
  })

  it('exposes the live position buffer while leaving a new layout pending until a rebuild', async () => {
    const graph = new Graph(null, { webgpu: true, rescalePositions: false, spaceSize: 100 })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(0, 0, 2, 0))
      graph.render(1, 0)
      const start = graph.getPointPositionBuffer()
      expect(start?.count).toBe(2)
      graph.setPointPositions(Float32Array.of(Infinity, 0))
      graph.setConfigPartial({ backgroundColor: 'red' })
      expect(graph.getPointPositionBuffer()?.buffer).toBe(start?.buffer)
      graph.setConfigPartial({ spaceSize: 200 })
      expect(graph.getPointPositionBuffer()?.count).toBe(1)
      expect(graph.simulation.store.worldOrigin).toEqual([100, 100])
    } finally { graph.destroy() }
  })

  it('draws a manual resize before the resize observer reports', async () => {
    const host = document.createElement('div')
    host.style.cssText = 'width:120px;height:80px'
    document.body.append(host)
    const graph = new Graph(host, { webgpu: true, pixelRatio: 2, enableSimulation: false, fitViewOnInit: false })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(20, 20))
      graph.render(0, 0)
      const canvas = host.querySelector('canvas')!
      host.style.width = '150px'
      graph.renderOneFrame()
      expect([canvas.width, canvas.height]).toEqual([300, 160])
    } finally { graph.destroy(); host.remove() }
  })

  it('coalesces autonomous draws behind a busy GPU and delivers the requested redraw after a pause', async () => {
    const host = document.createElement('div')
    host.style.cssText = 'width:120px;height:80px'
    document.body.append(host)
    const tick = vi.fn()
    const graph = new Graph(host, { webgpu: true, enableRenderLoop: false, fitViewOnInit: false, onSimulationTick: tick })
    let release: (() => void) | undefined
    try {
      await graph.ready
      graph.setPointPositions(new Float32Array([20, 20]))
      graph.render(1, 0)
      const device = graph.simulation.device!
      release = holdNextFrameFence(device)
      const draw = vi.spyOn(device, 'beginRenderPass')
      graph.setConfigPartial({ enableRenderLoop: true })
      await expect.poll(() => tick).toHaveBeenCalledOnce()
      graph.pause()
      graph.setHostHoveredPoint(0)
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
      expect(draw).toHaveBeenCalledOnce()
      graph.step()
      expect(tick).toHaveBeenCalledTimes(2)
      release()
      await expect.poll(() => draw).toHaveBeenCalledTimes(2)
      expect(tick).toHaveBeenCalledTimes(2)
    } finally { release?.(); graph.destroy(); host.remove() }
  })

  it.each(['clear', 'replacement', 'manual handoff'])('resolves a held empty render with %s', async outcome => {
    const host = document.createElement('div')
    host.style.cssText = 'width:120px;height:80px'
    document.body.append(host)
    const graph = new Graph(host, {
      webgpu: true,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
      spaceSize: 100,
      pixelRatio: 1,
      backgroundColor: '#000',
      pointDefaultColor: '#f00',
      pointDefaultSize: 12,
    })
    let release: (() => void) | undefined
    try {
      await graph.ready
      const device = graph.simulation.device!
      release = holdNextFrameFence(device)
      const canvas = host.querySelector('canvas')!
      const sample = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
      const framePixels: number[][] = []
      const draw = vi.spyOn(device, 'beginRenderPass')
      const submit = device.submit.bind(device)
      const submitted = vi.spyOn(device, 'submit').mockImplementation(commandBuffer => {
        submit(commandBuffer)
        if (framePixels.length === draw.mock.calls.length) return
        sample.clearRect(0, 0, 1, 1)
        sample.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1)
        framePixels.push(Array.from(sample.getImageData(0, 0, 1, 1).data))
      })
      try {
        graph.setPointPositions(Float32Array.of(50, 50))
        graph.render(0, 0)
        graph.setConfigPartial({ enableRenderLoop: true })
        await expect.poll(() => framePixels).toEqual([[255, 0, 0, 255]])

        graph.setPointPositions(new Float32Array())
        for (let i = 0; i < 3; i++) graph.render(0, 0)
        expect(graph.getPointPositionBuffer()).toBeUndefined()
        if (outcome === 'replacement') {
          graph.setPointPositions(Float32Array.of(50, 50))
          graph.setPointColors(Float32Array.of(0, 1, 0, 1))
          graph.render(0, 0)
        }
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        expect(draw).toHaveBeenCalledOnce()

        const clearPixel = [0, 0, 0, 255]
        if (outcome === 'manual handoff') {
          graph.setConfigPartial({ enableRenderLoop: false })
          expect(framePixels[1]).toEqual(clearPixel)
          graph.render(0, 0)
          expect(framePixels[2]).toEqual(clearPixel)
        }
        release()
        const frameCount = outcome === 'manual handoff' ? 3 : 2
        await expect.poll(() => framePixels.length).toBe(frameCount)
        expect(framePixels[1]).toEqual(outcome === 'replacement' ? [0, 255, 0, 255] : clearPixel)
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        expect(draw).toHaveBeenCalledTimes(frameCount)
      } finally {
        submitted.mockRestore()
        draw.mockRestore()
      }
    } finally { release?.(); graph.destroy(); host.remove() }
  })

  it.each([true, false])('clears an emptied canvas once on reveal (resize observer: %s)', async hasResizeObserver => {
    const borrowed = hasResizeObserver
      ? undefined
      : await createContractDevice({ createCanvasContext: { canvas: document.createElement('canvas'), autoResize: false } })
    const host = document.createElement('div')
    host.style.cssText = 'width:120px;height:80px'
    document.body.append(host)
    let graph: Graph<true> | undefined
    try {
      // luma needs ResizeObserver to create the device. Hide it only while Graph mounts.
      if (borrowed) vi.stubGlobal('ResizeObserver', undefined)
      try {
        graph = new Graph(host, {
          webgpu: true,
          enableSimulation: false,
          fitViewOnInit: false,
          rescalePositions: false,
          pixelRatio: 1,
          backgroundColor: '#000',
          pointDefaultColor: '#f00',
          pointDefaultSize: 12,
        }, borrowed && Promise.resolve(borrowed.device))
        await graph.ready
      } finally {
        if (borrowed) vi.unstubAllGlobals()
      }
      const device = graph.simulation.device!
      const canvas = host.querySelector('canvas')!
      const sample = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
      const draw = vi.spyOn(device, 'beginRenderPass')
      const createFence = vi.spyOn(device, 'createFence')
      const submit = device.submit.bind(device)
      let pixel: number[] | undefined
      const submitted = vi.spyOn(device, 'submit').mockImplementation(commandBuffer => {
        submit(commandBuffer)
        sample.clearRect(0, 0, 1, 1)
        sample.drawImage(canvas, canvas.width / 2, canvas.height / 2, 1, 1, 0, 0, 1, 1)
        pixel = Array.from(sample.getImageData(0, 0, 1, 1).data)
      })
      try {
        graph.setPointPositions(Float32Array.of(2048, 2048))
        graph.render(0, 0)
        await expect.poll(() => pixel).toEqual([255, 0, 0, 255])
        const fence = device.createFence()
        try { await fence.signaled } finally { fence.destroy() }

        const paintedFrames = draw.mock.calls.length
        const fenceCount = createFence.mock.calls.length
        host.style.display = 'none'
        expect(canvas.clientWidth).toBe(0)
        graph.setPointPositions(new Float32Array())
        graph.render(0, 0)
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        expect(draw).toHaveBeenCalledTimes(paintedFrames)
        expect(createFence).toHaveBeenCalledTimes(fenceCount)

        host.style.display = ''
        await expect.poll(() => pixel).toEqual([0, 0, 0, 255])
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        expect(draw).toHaveBeenCalledTimes(paintedFrames + 1)
      } finally {
        submitted.mockRestore()
        draw.mockRestore()
        createFence.mockRestore()
      }
    } finally {
      graph?.destroy()
      borrowed?.destroy()
      host.remove()
    }
  })

  it('tears down after device loss and renders again on a fresh device', async () => {
    const host = document.createElement('div')
    host.style.cssText = 'width:120px;height:80px'
    document.body.append(host)
    const create = (): Graph<true> => new Graph(host, { webgpu: true, enableRenderLoop: false, rescalePositions: false, fitViewOnInit: false })
    const RESIZE_OBSERVER = ResizeObserver
    let deliverResize: (() => void) | undefined
    const observe = vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(function (onResize): ResizeObserver {
      const observer = new RESIZE_OBSERVER(onResize)
      deliverResize = (): void => onResize([], observer)
      return observer
    })
    const old = create()
    let next: Graph<true> | undefined
    try {
      await old.ready
      observe.mockRestore()
      old.setPointPositions(new Float32Array([20, 20]))
      old.render()
      const canvas = host.querySelector('canvas')!
      const device = old.simulation.device!
      device.destroy()
      // Deliver a resize before the asynchronous loss callback tears down Graph.
      expect(old.isReady).toBe(true)
      expect(device.canvasContext).toBeNull()
      const backingSize = [canvas.width, canvas.height]
      host.style.width = '150px'
      expect(deliverResize).toBeDefined()
      expect(() => deliverResize!()).not.toThrow()
      expect(() => old.renderOneFrame()).not.toThrow()
      expect([canvas.width, canvas.height]).toEqual(backingSize)
      await device.lost
      expect(old.isReady).toBe(false)
      expect(old.getPointPositionBuffer()).toBeUndefined()
      expect(host.querySelector('canvas')).toBeNull()
      next = create()
      next.setPointPositions(new Float32Array([40, 25]))
      next.render()
      await next.ready
      expect(host.querySelector('canvas')).not.toBeNull()
      expect(await next.getPointPositionsAsync()).toEqual(new Float32Array([40, 25]))
      expect(next.simulation.device).not.toBe(device)
    } finally {
      observe.mockRestore()
      next?.destroy()
      old.destroy()
      host.remove()
    }
  })
})
