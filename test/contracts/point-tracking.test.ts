import { describe, expect, it } from 'vitest'
import type { Graph, GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'

/** Forces tuned so a few steps produce visible, bounded movement. */
const SIMULATION_CONFIG: GraphConfig = {
  spaceSize: 4096,
  simulationGravity: 0.5,
  simulationRepulsion: 0.1,
  simulationLinkSpring: 0,
  simulationFriction: 0.7,
  simulationDecay: 5000,
}

/** Four points around the space center, none at equilibrium. */
const POSITIONS = new Float32Array([1000, 1000, 3000, 1000, 1000, 3000, 3000, 3000])

const createHeadlessGraph = async (positions: Float32Array = POSITIONS): Promise<Graph<boolean>> => {
  const graph = createContractGraph(null, SIMULATION_CONFIG)
  graph.setPointPositions(positions.slice())
  graph.render()
  await graph.ready
  return graph
}

describe('tracked point positions through Graph', () => {
  it('returns the positions captured before a step and discards replaced tracking requests', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0, 2])
      graph.step()
      const snapshot = await graph.getPointPositionsAsync()
      const pending = graph.getTrackedPointPositionsMapAsync()
      graph.step()
      const first = await pending
      expect(first?.get(0)).toEqual([snapshot[0], snapshot[1]])
      expect(first?.get(2)).toEqual([snapshot[4], snapshot[5]])
      expect(await graph.getTrackedPointPositionsMapAsync()).toEqual(graph.getTrackedPointPositionsMap())

      const oldSet = graph.getTrackedPointPositionsMapAsync()
      graph.trackPointPositionsByIndices([3])
      await expect(oldSet).resolves.toBeNull()
      expect([...(await graph.getTrackedPointPositionsMapAsync())!.keys()]).toEqual([3])

      const oldPoints = graph.getTrackedPointPositionsMapAsync()
      graph.setPointPositions(POSITIONS.slice())
      graph.render(undefined, 0)
      await expect(oldPoints).resolves.toBeNull()
      expect(await graph.getTrackedPointPositionsMapAsync()).toEqual(graph.getTrackedPointPositionsMap())
    } finally { graph.destroy() }
  })

  it('reports the tracked points at their current positions', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0, 2])
      graph.step()
      const snapshot = await graph.getPointPositionsAsync()
      const tracked = (await graph.getTrackedPointPositionsMapAsync())!
      expect([...tracked.keys()]).toEqual([0, 2])
      expect(tracked.get(0)).toEqual([snapshot[0], snapshot[1]])
      expect(tracked.get(2)).toEqual([snapshot[4], snapshot[5]])
      // The array keeps the order of the tracked indices
      expect(graph.getTrackedPointPositionsArray()).toEqual([snapshot[0], snapshot[1], snapshot[4], snapshot[5]])
    } finally {
      graph.destroy()
    }
  })

  it('follows the points as they move', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0])
      graph.step()
      const before = (await graph.getTrackedPointPositionsMapAsync())?.get(0)
      for (let i = 0; i < 5; i += 1) graph.step()
      const after = (await graph.getTrackedPointPositionsMapAsync())?.get(0)
      expect(after).not.toEqual(before)
      const snapshot = await graph.getPointPositionsAsync()
      expect(after).toEqual([snapshot[0], snapshot[1]])
    } finally {
      graph.destroy()
    }
  })

  it('collects non-blocking tracking results after the last headless step', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0])
      graph.step()
      const first = (await graph.getTrackedPointPositionsMapAsync())?.get(0)
      graph.step()
      const snapshot = await graph.getPointPositionsAsync()
      const position = [snapshot[0], snapshot[1]]
      expect(position).not.toEqual(first)
      await expect.poll(() => graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(0)).toEqual(position)
    } finally {
      graph.destroy()
    }
  })

  it('omits an absent point from the map and keeps its slot as NaN in the array', async () => {
    const graph = await createHeadlessGraph(new Float32Array([1000, 1000, NaN, NaN, 1000, 3000, 3000, 3000]))
    try {
      graph.trackPointPositionsByIndices([0, 1])
      graph.step()
      expect([...(await graph.getTrackedPointPositionsMapAsync())!.keys()]).toEqual([0])
      const array = graph.getTrackedPointPositionsArray()
      expect(array).toHaveLength(4)
      expect(Number.isFinite(array[0])).toBe(true)
      expect(Number.isNaN(array[2])).toBe(true)
      expect(Number.isNaN(array[3])).toBe(true)
    } finally {
      graph.destroy()
    }
  })

  it('tracking again replaces the one set a graph follows', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0])
      graph.step()
      expect([...(await graph.getTrackedPointPositionsMapAsync())!.keys()]).toEqual([0])
      graph.trackPointPositionsByIndices([1, 2])
      graph.step()
      expect([...(await graph.getTrackedPointPositionsMapAsync())!.keys()]).toEqual([1, 2])
      expect(graph.getTrackedPointPositionsArray()).toHaveLength(4)
    } finally {
      graph.destroy()
    }
  })

  it('tracking set before the device is ready is live once it is', async () => {
    const graph = createContractGraph(null, SIMULATION_CONFIG)
    graph.trackPointPositionsByIndices([1])
    expect(graph.getTrackedPointPositionsMap().size).toBe(0)
    graph.setPointPositions(POSITIONS.slice())
    graph.render()
    await graph.ready
    try {
      const snapshot = await graph.getPointPositionsAsync()
      expect((await graph.getTrackedPointPositionsMapAsync())?.get(1)).toEqual([snapshot[2], snapshot[3]])
    } finally {
      graph.destroy()
    }
  })

  it('a missing array stops tracking instead of throwing', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0])
      graph.step()
      expect((await graph.getTrackedPointPositionsMapAsync())?.size).toBe(1)
      // Outside the type, but untyped callers have always been able to do it
      graph.trackPointPositionsByIndices(undefined as unknown as number[])
      expect(graph.getTrackedPointPositionsMap().size).toBe(0)
      expect(graph.getTrackedPointPositionsArray()).toEqual([])
    } finally {
      graph.destroy()
    }
  })

  it('reports nothing for an index with no point behind it', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.trackPointPositionsByIndices([0, 9])
      graph.step()
      expect([...(await graph.getTrackedPointPositionsMapAsync())!.keys()]).toEqual([0])
    } finally {
      graph.destroy()
    }
  })
})

describe('non-blocking tracking on a mounted Graph', () => {
  it.each([false, true])('collects the latest tracked position with enableRenderLoop: %s', async enableRenderLoop => {
    const host = document.createElement('div')
    host.style.cssText = 'width:200px;height:200px'
    document.body.append(host)
    const graph = createContractGraph(host, { enableSimulation: false, enableRenderLoop, fitViewOnInit: false, rescalePositions: false })
    try {
      graph.setPointPositions(POSITIONS.slice())
      graph.render(undefined, 0)
      await graph.ready
      graph.trackPointPositionsByIndices([0])
      expect((await graph.getTrackedPointPositionsMapAsync())?.get(0)).toEqual([1000, 1000])
      graph.setPointPosition(0, 2222, 3333)
      // Let any draw scheduled by the edit finish before asking for a fresh read.
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      await expect.poll(() => graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(0)).toEqual([2222, 3333])
    } finally {
      graph.destroy()
      host.remove()
    }
  })
})
