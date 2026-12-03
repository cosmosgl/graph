import { describe, expect, it } from 'vitest'
import type { GraphSimulationConfig } from '@cosmos.gl/graph'
import { graphBackend } from '../graph-contract'
import { createContractSimulation, type ContractSimulation } from '../simulation-contract'

const rebuilds = [
  { name: 'spaceSize with simulation enabled', enableSimulation: true, change: { spaceSize: 4096 } },
  { name: 'spaceSize with simulation disabled', enableSimulation: false, change: { spaceSize: 4096 } },
  { name: 'enableSimulation', enableSimulation: false, change: { enableSimulation: true } },
]

describe.each(rebuilds)('standalone simulation rebuilds for $name', ({ enableSimulation, change }) => {
  it.each([true, false])('applies pending positions and links without applyData (queued before ready: %s)', async beforeReady => {
    const simulation = createContractSimulation({ spaceSize: 2048, rescalePositions: false, enableSimulation })
    const positions = Float32Array.of(1000, 1000, 1050, 1000)
    try {
      // The sizes only fit after the pending positions change the point count.
      simulation.setPointSizes(Float32Array.of(20, 24))
      simulation.setPointPositions(Float32Array.of(1000, 1000))
      simulation.applyData()
      if (!beforeReady) await simulation.ready

      simulation.setPointPositions(positions.slice())
      simulation.setLinks(Float32Array.of(0, 1))
      simulation.setConfig(change)
      if (beforeReady) await simulation.ready

      expect(simulation.device?.type).toBe(graphBackend)
      expect(simulation.data.getConnectedPointIndices(0)).toEqual([0, 1])
      expect(simulation.data.pointSizes).toEqual(Float32Array.of(20, 24))
      expect(await simulation.getPointPositionsAsync()).toEqual(positions)
    } finally {
      simulation.destroy()
    }
  })
})

const forces: GraphSimulationConfig = {
  spaceSize: 4096,
  rescalePositions: false,
  simulationGravity: 0.5,
  simulationRepulsion: 0.1,
  simulationLinkSpring: 0,
  simulationFriction: 0.7,
  simulationDecay: 5000,
  randomSeed: 29,
}

const fourPoints = Float32Array.of(1000, 1000, 3000, 1000, 1000, 3000, 3000, 3000)

function createRunningSimulation (): ContractSimulation {
  const simulation = createContractSimulation(forces)
  simulation.setPointPositions(fourPoints.slice())
  simulation.applyData(1)
  return simulation
}

describe('rebuilding a running standalone simulation', () => {
  it('keeps the trajectory when no data is pending', async () => {
    const straight = createRunningSimulation()
    const rebuilt = createRunningSimulation()
    try {
      await Promise.all([straight.ready, rebuilt.ready])
      for (let i = 0; i < 5; i += 1) straight.step()
      for (let i = 0; i < 3; i += 1) rebuilt.step()
      rebuilt.applyData()
      for (let i = 0; i < 2; i += 1) rebuilt.step()

      const reference = await straight.getPointPositionsAsync()
      expect(reference).not.toEqual(fourPoints)
      expect(await rebuilt.getPointPositionsAsync()).toEqual(reference)
    } finally {
      straight.destroy()
      rebuilt.destroy()
    }
  })

  it('starts replacement positions from rest', async () => {
    const fresh = createRunningSimulation()
    const reset = createRunningSimulation()
    try {
      await Promise.all([fresh.ready, reset.ready])
      for (let i = 0; i < 3; i += 1) reset.step()
      reset.setPointPositions(fourPoints.slice())
      reset.applyData(1)
      fresh.step()
      reset.step()

      expect(await reset.getPointPositionsAsync()).toEqual(await fresh.getPointPositionsAsync())
    } finally {
      fresh.destroy()
      reset.destroy()
    }
  })
})
