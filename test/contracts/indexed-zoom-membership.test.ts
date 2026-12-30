import type { Graph } from '@cosmos.gl/graph'
import { expect, it } from 'vitest'
import { waitForFrames } from '../canvas-frames'
import { createContractGraph } from '../graph-contract'

async function withIndexedPoints (
  check: (
    graph: Graph<boolean>, positions: Float32Array, stops: number[], afterNextZoom: (callback: () => void) => void
  ) => Promise<void>
): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:256px;height:256px'
  document.body.append(host)
  const stops: number[] = []
  let onNextZoom: (() => void) | undefined
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    onZoom: () => {
      const callback = onNextZoom
      onNextZoom = undefined
      callback?.()
    },
    onZoomEnd: event => stops.push(event.transform.k),
  })
  try {
    await graph.ready
    const positions = Float32Array.of(2048, 2048, 3300, 2048, NaN, NaN)
    graph.setPointPositions(positions, true)
    graph.render(0, 0)
    graph.renderOneFrame()
    await waitForFrames(2)
    stops.length = 0
    await check(graph, positions, stops, callback => { onNextZoom = callback })
  } finally {
    graph.destroy()
    host.remove()
  }
}

it('can zoom to a displayed point after its removal has been queued in the reused input', async () => {
  await withIndexedPoints(async (graph, positions, stops) => {
    expect((await graph.getPointPositionsAsync())[2]).toBe(3300)
    positions[2] = NaN
    graph.setPointPositions(positions, true)
    expect((await graph.getPointPositionsAsync())[2]).toBe(3300)

    graph.zoomToPointByIndex(1, 0, 3)
    await expect.poll(() => stops.at(-1)).toBe(3)
    expect(graph.spaceToScreenPosition([3300, 2048])[0]).toBeCloseTo(128, 6)

    graph.render(0, 0)
    expect((await graph.getPointPositionsAsync())[2]).toBeNaN()
    stops.length = 0
    graph.zoomToPointByIndex(1, 0, 4)
    await waitForFrames(3)
    expect(graph.getZoomLevel()).toBe(3)
    expect(stops).toEqual([])
  })
})

it('leaves an active flight alone when a still-absent point has been queued for insertion', async () => {
  await withIndexedPoints(async (graph, positions, stops, afterNextZoom) => {
    expect((await graph.getPointPositionsAsync())[4]).toBeNaN()
    afterNextZoom(() => {
      positions.set([2050, 2020], 4)
      graph.setPointPositions(positions, true)
      graph.zoomToPointByIndex(2, 0, 8)
    })
    graph.zoomToPointByIndex(1, 160, 5)
    await expect.poll(() => stops.at(-1)).toBe(5)
    expect(graph.getZoomLevel()).toBe(5)
    expect(stops).not.toContain(8)
  })
})
