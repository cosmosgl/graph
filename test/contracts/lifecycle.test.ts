import { defaultConfigValues } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { FPSMonitor } from '@/graph/modules/FPSMonitor'
import { observeCanvasFrames, waitForFrames } from '../canvas-frames'
import { createContractGraph } from '../graph-contract'
import { createContractDevice } from '../host-target'

it('applies a mounted pixel ratio change to the borrowed canvas before a host pass', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const { device, destroy } = await createContractDevice({
    createCanvasContext: { canvas: document.createElement('canvas'), autoResize: true },
  })
  const graph = createContractGraph(host, { pixelRatio: 1, enableRenderLoop: false, enableSimulation: false }, Promise.resolve(device))
  try {
    await graph.ready
    const context = device.canvasContext!
    await expect.poll(() => context.getCSSSize()).toEqual([120, 80])
    graph.setPointPositions(Float32Array.of(2048, 2048))
    graph.render(0, 0)
    graph.renderOneFrame()

    graph.setConfigPartial({ pixelRatio: 2 })
    // The app can open a pass on this canvas before Graph draws its next frame.
    const frame = context.getCurrentFramebuffer()!
    expect([frame.width, frame.height]).toEqual([240, 160])
    host.style.width = '150px'
    await expect.poll(() => context.getCSSSize()).toEqual([150, 80])
    const resized = context.getCurrentFramebuffer()!
    expect([resized.width, resized.height]).toEqual([300, 160])
  } finally {
    graph.destroy()
    destroy()
    host.remove()
  }
})

it.each([1, 2])('draws points and links before and after a mounted canvas resize at DPR %i', async pixelRatio => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    pixelRatio,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 100,
    backgroundColor: '#000',
    pointDefaultColor: '#f00',
    pointDefaultSize: 12,
    linkDefaultColor: '#00f',
    linkDefaultWidth: 6,
    linkVisibilityMinTransparency: 1,
  })
  try {
    graph.setPointPositions(Float32Array.of(10, 50, 90, 50))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const readFrame = (): { size: number[]; point: number[]; link: number[]; background: number[] } => {
      graph.renderOneFrame()
      const { width, height } = canvas
      const copy = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!
      copy.drawImage(canvas, 0, 0)
      const pixel = (x: number, y: number): number[] => Array.from(copy.getImageData(x, y, 1, 1).data)
      return {
        size: [width, height],
        point: pixel(width / 2 - 40 * pixelRatio, height / 2),
        link: pixel(width / 2, height / 2),
        background: pixel(5, 5),
      }
    }
    const colors = { point: [255, 0, 0, 255], link: [0, 0, 255, 255], background: [0, 0, 0, 255] }
    expect(readFrame()).toEqual({ size: [120 * pixelRatio, 80 * pixelRatio], ...colors })

    host.style.width = '150px'
    // Give the browser time to deliver the ResizeObserver notification.
    await expect.poll(readFrame).toEqual({ size: [150 * pixelRatio, 80 * pixelRatio], ...colors })
  } finally {
    graph.destroy()
    host.remove()
  }
})

it.each(['visible', 'hidden'])('draws automatically and clears a %s canvas when the layout is emptied', async visibility => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    pixelRatio: 1,
    backgroundColor: '#000',
    pointDefaultColor: '#f00',
    pointDefaultSize: 12,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas, pixel => pixel(canvas.width / 2, canvas.height / 2))
    const black = [0, 0, 0, 255]
    try {
      graph.setPointPositions(Float32Array.of(2048, 2048))
      graph.render(0, 0)
      await expect.poll(() => frames.samples.at(-1)).toEqual([255, 0, 0, 255])

      if (visibility === 'hidden') {
        host.style.display = 'none'
        expect(canvas.clientWidth).toBe(0)
      }
      graph.setPointPositions(new Float32Array())
      graph.render(0, 0)
      if (visibility === 'visible') {
        await expect.poll(() => frames.samples.at(-1)).toEqual(black)
        return
      }
    } finally { frames.restore() }

    await waitForFrames(3)
    host.style.display = ''

    // Read the visible result without asking Graph for another frame.
    const copy = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
    await expect.poll(async () => {
      const png = await page.screenshot({ element: canvas, save: false })
      const bytes = Uint8Array.from(atob(png), byte => byte.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      try {
        copy.clearRect(0, 0, 1, 1)
        copy.drawImage(bitmap, Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1, 0, 0, 1, 1)
        return Array.from(copy.getImageData(0, 0, 1, 1).data)
      } finally { bitmap.close() }
    }).toEqual(black)
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('redraws the background while a new layout is queued', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    pixelRatio: 1,
    backgroundColor: '#000',
    pointDefaultColor: '#f00',
    pointDefaultSize: 12,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas, pixel => {
      const x = canvas.width / 2
      const y = canvas.height / 2
      return [...pixel(4, 4), ...pixel(x, y), ...pixel(x + 24, y)]
    })
    try {
      const black = [0, 0, 0, 255]
      const white = [255, 255, 255, 255]
      const red = [255, 0, 0, 255]
      graph.setPointPositions(Float32Array.of(2048, 2048))
      graph.render(0, 0)
      await expect.poll(() => frames.samples.at(-1)).toEqual([...black, ...red, ...black])

      const nextFrame = frames.samples.length
      graph.setPointPositions(Float32Array.of(2072, 2048))
      graph.setConfigPartial({ backgroundColor: '#fff' })
      await expect.poll(() => frames.samples[nextFrame]).toEqual([...white, ...red, ...white])

      graph.render(0, 0)
      await expect.poll(() => frames.samples.at(-1)).toEqual([...white, ...white, ...red])
    } finally { frames.restore() }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('draws changed links while paused, then goes idle until unpaused', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const ticks = vi.fn()
  const graph = createContractGraph(host, {
    fitViewOnInit: false,
    rescalePositions: false,
    pixelRatio: 1,
    backgroundColor: '#000',
    pointDefaultColor: '#f00',
    linkDefaultColor: '#0f0',
    linkDefaultWidth: 6,
    linkVisibilityMinTransparency: 1,
    onSimulationTick: ticks,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas, pixel => [
      pixel(...graph.spaceToScreenPosition([2048, 2064])),
      pixel(...graph.spaceToScreenPosition([2024, 2040])),
    ])
    try {
      const green = [0, 255, 0, 255]
      const black = [0, 0, 0, 255]
      graph.setPointPositions(Float32Array.of(2024, 2064, 2072, 2064, 2024, 2016))
      graph.setLinks(Float32Array.of(0, 1))
      graph.render(1, 0)
      graph.pause()
      await expect.poll(() => frames.samples.at(-1)).toEqual([green, black])
      await waitForFrames(4)

      const beforeEdit = frames.count
      const nextFrame = frames.samples.length
      graph.setLinks(Float32Array.of(0, 2))
      graph.render(undefined, 0)
      await expect.poll(() => frames.samples[nextFrame]).toEqual([black, green])
      expect(graph.getConnectedPointIndices(0)).toEqual([0, 2])
      await waitForFrames(4)
      expect(frames.count).toBe(beforeEdit + 1)
      expect(ticks).not.toHaveBeenCalled()

      graph.unpause()
      await expect.poll(() => ticks).toHaveBeenCalled()
      await expect.poll(() => frames.count).toBeGreaterThan(beforeEdit + 1)
    } finally { frames.restore() }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('advances the mounted simulation and stops drawing after it settles', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const ticks = vi.fn()
  const ends = vi.fn()
  const graph = createContractGraph(host, {
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 100,
    simulationGravity: 0.5,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationDecay: 10,
    onSimulationTick: ticks,
    onSimulationEnd: ends,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas)
    try {
      const initialPositions = Float32Array.of(10, 50)
      graph.setPointPositions(initialPositions)
      graph.render(1, 0)
      await expect.poll(() => ends).toHaveBeenCalledOnce()

      expect(ticks.mock.calls.length).toBeGreaterThan(1)
      expect(graph.isSimulationRunning).toBe(false)
      const positions = await graph.getPointPositionsAsync() ?? []
      expect(positions).toHaveLength(2)
      expect(positions.every(Number.isFinite)).toBe(true)
      const center = graph.config.spaceSize / 2
      const initialDistance = Math.hypot(initialPositions[0]! - center, initialPositions[1]! - center)
      expect(Math.hypot(positions[0]! - center, positions[1]! - center)).toBeLessThan(initialDistance)

      // Let the final draw and any resize notification drain before counting idle frames.
      await waitForFrames(2)
      const passCount = frames.count
      await waitForFrames(4)
      expect(frames.count).toBe(passCount)
    } finally { frames.restore() }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it.each([
  { name: 'ends the simulation on an empty render with zero alpha and stays stopped on refill', endOnClear: true },
  { name: 'keeps the simulation running on an empty render with omitted alpha and resumes on refill', endOnClear: false },
])('$name', async ({ endOnClear }) => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const ticks = vi.fn()
  const ends = vi.fn()
  const graph = createContractGraph(host, {
    fitViewOnInit: false,
    rescalePositions: false,
    simulationGravity: 0.5,
    onSimulationTick: ticks,
    onSimulationEnd: ends,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas)
    try {
      graph.setPointPositions(Float32Array.of(2028, 2048))
      graph.render(1, 0)
      await expect.poll(() => ticks.mock.calls.length).toBeGreaterThan(0)
      expect(graph.isSimulationRunning).toBe(true)

      const ticksBeforeClear = ticks.mock.calls.length
      const drawsBeforeClear = frames.count
      graph.setPointPositions(new Float32Array())
      if (endOnClear) graph.render(0)
      else graph.render()
      expect(graph.isSimulationRunning).toBe(!endOnClear)
      expect(ends).toHaveBeenCalledTimes(endOnClear ? 1 : 0)
      await expect.poll(() => frames.count).toBeGreaterThan(drawsBeforeClear)
      expect(ticks).toHaveBeenCalledTimes(ticksBeforeClear)

      const refill = Float32Array.of(2068, 2048)
      graph.setPointPositions(refill)
      graph.render(undefined, 0)
      const drawsAfterUpload = frames.count
      await expect.poll(() => frames.count).toBeGreaterThan(drawsAfterUpload)
      if (endOnClear) {
        await expect(graph.getPointPositionsAsync()).resolves.toEqual(refill)
        expect(ticks).toHaveBeenCalledTimes(ticksBeforeClear)
      } else {
        await expect.poll(() => ticks.mock.calls.length).toBeGreaterThan(ticksBeforeClear)
      }
      expect(graph.isSimulationRunning).toBe(!endOnClear)
      expect(ends).toHaveBeenCalledTimes(endOnClear ? 1 : 0)
    } finally { frames.restore() }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('goes idle when the FPS monitor is hidden and resumes drawing when shown', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    enableSimulation: false,
    fitViewOnInit: false,
    showFPSMonitor: true,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas)
    try {
      graph.setPointPositions(Float32Array.of(2048, 2048))
      graph.render(0, 0)
      expect(host.querySelector('#gl-bench')).not.toBeNull()
      expect(host.querySelector('#gl-bench-style')).not.toBeNull()
      await expect.poll(() => frames.count).toBeGreaterThan(2)

      graph.setConfigPartial({ showFPSMonitor: false })
      expect(host.querySelector('#gl-bench')).toBeNull()
      expect(host.querySelector('#gl-bench-style')).toBeNull()
      // A redraw queued before the toggle may still run while the GPU finishes its work.
      await expect.poll(async () => {
        const count = frames.count
        await waitForFrames(4)
        return frames.count - count
      }).toBe(0)

      const idlePassCount = frames.count
      graph.setConfigPartial({ showFPSMonitor: true })
      expect(host.querySelectorAll('#gl-bench')).toHaveLength(1)
      expect(host.querySelectorAll('#gl-bench-style')).toHaveLength(1)
      await expect.poll(() => frames.count).toBeGreaterThan(idlePassCount + 2)
    } finally { frames.restore() }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('starts FPS timing on the next frame when enabled during a simulation tick', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    enableRenderLoop: false,
    fitViewOnInit: false,
    showFPSMonitor: false,
    onSimulationTick: () => {
      if (!graph.config.showFPSMonitor) graph.setConfigPartial({ showFPSMonitor: true })
    },
  })
  const begin = vi.spyOn(FPSMonitor.prototype, 'begin')
  const end = vi.spyOn(FPSMonitor.prototype, 'end')
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(2048, 2048))
    graph.render(1, 0)

    graph.renderOneFrame()
    expect(host.querySelector('#gl-bench')).not.toBeNull()
    expect(begin).not.toHaveBeenCalled()
    expect(end).not.toHaveBeenCalled()

    graph.renderOneFrame()
    expect(begin).toHaveBeenCalledOnce()
    expect(end).toHaveBeenCalledOnce()
    expect(begin.mock.contexts[0]).toBe(end.mock.contexts[0])
    expect(begin.mock.invocationCallOrder[0]).toBeLessThan(end.mock.invocationCallOrder[0]!)
  } finally {
    begin.mockRestore()
    end.mockRestore()
    graph.destroy()
    host.remove()
  }
})

it('applies pending inputs on space changes and simulation re-enable', async () => {
  const starts = vi.fn()
  const ends = vi.fn()
  const graph = createContractGraph(null, {
    rescalePositions: false,
    spaceSize: 100,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationFriction: 0,
    simulationCollision: 1,
    pointDefaultSize: 4,
    randomSeed: 4,
    onSimulationStart: starts,
    onSimulationEnd: ends,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(0, 0, 2, 0))
    graph.setPinnedPoints([0])
    graph.render(1, 0)
    graph.setConfigPartial({ pointDefaultSize: 10 })
    graph.step()
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(0, 0, 6, 0))
    graph.setPointPositions(Float32Array.of(Infinity, 0))
    graph.setConfigPartial({ backgroundColor: 'red' })
    expect((await graph.getPointPositionsAsync()).length).toBe(4)
    graph.setConfigPartial({ spaceSize: 200 })
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(200, 0))
    graph.setConfigPartial({ enableSimulation: false })
    expect(ends).toHaveBeenCalledOnce()
    graph.setPointPositions(Float32Array.of(20, 30))
    graph.setConfigPartial({ enableSimulation: true })
    expect(starts).toHaveBeenCalledOnce()
    expect(graph.isSimulationRunning).toBe(true)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(20, 30))
    graph.setConfig({ enableSimulation: false, randomSeed: 99 })
    expect(graph.config.spaceSize).toBe(4096)
    expect(graph.config.randomSeed).toBe(4)
  } finally {
    graph.destroy()
  }
})

it('patches and replaces the live config while preserving construction settings', async () => {
  const initial = { initialZoomLevel: 2, randomSeed: 4, attribution: 'Initial attribution' }
  const different = { initialZoomLevel: 3, randomSeed: 9, attribution: 'Runtime attribution' }
  const graph = createContractGraph(null, {
    ...initial, enableSimulation: false, pointDefaultColor: 'red', linkDefaultWidth: 7,
  })
  const config = graph.config
  try {
    await graph.ready
    graph.setConfigPartial({ ...different, pointDefaultSize: 12, pointDefaultColor: undefined })
    expect(graph.config).toBe(config)
    expect(config).toMatchObject({
      ...initial, pointDefaultSize: 12, pointDefaultColor: defaultConfigValues.pointDefaultColor, linkDefaultWidth: 7,
    })

    graph.setConfig({ ...different, enableSimulation: false, pointDefaultSize: 16 })
    expect(graph.config).toBe(config)
    expect(config).toMatchObject({
      ...initial, pointDefaultSize: 16, linkDefaultWidth: defaultConfigValues.linkDefaultWidth,
    })
  } finally {
    graph.destroy()
  }
})
