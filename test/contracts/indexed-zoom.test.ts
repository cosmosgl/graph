import type { Graph } from '@cosmos.gl/graph'
import { expect, it } from 'vitest'
import { observeCanvasFrames, waitForFrames } from '../canvas-frames'
import { createContractGraph } from '../graph-contract'

async function withIndexedGraph (
  check: (graph: Graph<boolean>, canvas: HTMLCanvasElement, stoppedAt: number[], zoomedAt: number[]) => Promise<void>
): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:256px;height:256px'
  document.body.append(host)
  const stoppedAt: number[] = []
  const zoomedAt: number[] = []
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop: false,
    rescalePositions: false,
    fitViewOnInit: false,
    initialZoomLevel: 4,
    onZoom: event => zoomedAt.push(event.transform.k),
    onZoomEnd: event => stoppedAt.push(event.transform.k),
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(2048, 2048, 3300, 2048, NaN, NaN))
    graph.render(0, 0)
    stoppedAt.length = 0
    zoomedAt.length = 0
    await check(graph, host.querySelector('canvas')!, stoppedAt, zoomedAt)
  } finally {
    graph.destroy()
    host.remove()
  }
}

it('visits the midway view for a distant live point and preserves scale when zoom-out is disabled', async () => {
  await withIndexedGraph(async (graph, _canvas, stoppedAt) => {
    graph.setPointPosition(1, 3400, 2060)
    graph.zoomToPointByIndex(1, 120, 2)
    await expect.poll(() => stoppedAt).toEqual([1, 2])
    const [x, y] = graph.spaceToScreenPosition([3400, 2060])
    expect(x).toBeCloseTo(128, 8)
    expect(y).toBeCloseTo(128, 8)

    stoppedAt.length = 0
    graph.zoomToPointByIndex(1, 0, 1, false)
    await expect.poll(() => stoppedAt).toEqual([2])

    stoppedAt.length = 0
    graph.zoomToPointByIndex(2, 0, 8) // Absent slot.
    graph.zoomToPointByIndex(99, 0, 8)
    await waitForFrames(3)
    expect(graph.getZoomLevel()).toBe(2)
    expect(stoppedAt).toEqual([])
  })
})

it('an explicit zoom interrupts a point flight before its scheduled second stage', async () => {
  await withIndexedGraph(async (graph, _canvas, stoppedAt) => {
    const flightDuration = 160
    graph.zoomToPointByIndex(1, flightDuration, 6)
    await expect.poll(() => graph.getZoomLevel()).not.toBe(4)
    graph.setZoomLevel(3, 0)
    await new Promise(resolve => setTimeout(resolve, flightDuration))
    expect(graph.getZoomLevel()).toBe(3)
    expect(stoppedAt).not.toContain(6)
  })
})

it('a wheel gesture supersedes an indexed zoom requested before that gesture', async () => {
  await withIndexedGraph(async (graph, canvas, stoppedAt) => {
    graph.zoomToPointByIndex(1, 120, 6)
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, bubbles: true, cancelable: true }))
    const wheelZoom = graph.getZoomLevel()
    expect(wheelZoom).toBeLessThan(4)
    await expect.poll(() => stoppedAt).toContain(wheelZoom)
    expect(graph.getZoomLevel()).toBe(wheelZoom)
    expect(stoppedAt).not.toContain(6)
  })
})

it('balances camera callbacks and becomes idle after an indexed zoom requested from onZoomStart', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:256px;height:256px'
  document.body.append(host)
  const callbacks: Array<'start' | 'end'> = []
  let requestIndexedZoom = false
  const graph = createContractGraph(host, {
    enableRenderLoop: true,
    enableSimulation: false,
    rescalePositions: false,
    fitViewOnInit: false,
    onZoomStart: () => {
      callbacks.push('start')
      if (!requestIndexedZoom) return
      requestIndexedZoom = false
      graph.zoomToPointByIndex(0, 0, 4)
    },
    onZoomEnd: () => { callbacks.push('end') },
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const frames = observeCanvasFrames(graph.simulation.device!, canvas)
    try {
      graph.setPointPositions(Float32Array.of(2048, 2048, 3300, 2048), true)
      graph.render(0, 0)
      await expect.poll(() => frames.count).toBeGreaterThan(0)
      await waitForFrames(3)

      callbacks.length = 0
      requestIndexedZoom = true
      graph.setZoomLevel(2, 160)
      await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(4, 8)
      await graph.getPointPositionsAsync()
      await waitForFrames(6)

      expect(callbacks.length).toBeGreaterThan(0)
      expect(callbacks).toEqual(callbacks.flatMap(callback => callback === 'start' ? ['start', 'end'] : []))
      const completedFrames = frames.count
      await waitForFrames(8)
      expect(frames.count).toBe(completedFrames)
    } finally {
      frames.restore()
    }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('centers a distant indexed point in the resized viewport', async () => {
  await withIndexedGraph(async (graph, canvas, stoppedAt) => {
    graph.renderOneFrame()
    canvas.parentElement!.style.width = '512px'
    await waitForFrames(3)
    expect(canvas.clientWidth).toBe(512)

    graph.zoomToPointByIndex(1, 320, 3)
    await expect.poll(() => graph.getZoomLevel(), { interval: 8 }).not.toBe(4)
    expect(stoppedAt).not.toContain(3)
    graph.renderOneFrame()
    await expect.poll(() => stoppedAt.at(-1)).toBe(3)

    const [x, y] = graph.spaceToScreenPosition([3300, 2048])
    expect(x).toBeCloseTo(256, 8)
    expect(y).toBeCloseTo(128, 8)
  })
})

it('stops delivering camera callbacks after destruction during an indexed flight', async () => {
  await withIndexedGraph(async (graph, _canvas, stoppedAt, zoomedAt) => {
    const duration = 360
    graph.zoomToPointByIndex(1, duration, 5)
    await expect.poll(() => zoomedAt.length, { interval: 8 }).toBeGreaterThan(0)
    graph.destroy()
    const tickCount = zoomedAt.length
    const endCount = stoppedAt.length

    await new Promise(resolve => setTimeout(resolve, duration))
    await waitForFrames(2)
    expect(zoomedAt).toHaveLength(tickCount)
    expect(stoppedAt).toHaveLength(endCount)
  })
})
