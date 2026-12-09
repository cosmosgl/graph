import { describe, it, expect } from 'vitest'
import type { GraphSimulationConfig } from '@cosmos.gl/graph'
import { createContractSimulation } from '../simulation-contract'

const attractorConfig: GraphSimulationConfig = {
  rescalePositions: false,
  simulationGravity: 0,
  simulationRepulsion: 0,
  simulationLinkSpring: 0,
  simulationAttractor: 0.5,
  simulationFriction: 1,
}

describe('standalone simulation attractors', () => {
  it('applies targets and strengths, skips NaN targets, and survives recreation', async () => {
    const simulation = createContractSimulation(attractorConfig)
    try {
      simulation.setPointPositions(Float32Array.of(1000, 1000, 2000, 2000, 3000, 3000))
      simulation.setPointAttractors(Float32Array.of(1200, 1000, NaN, NaN, 3200, 3000))
      simulation.setPointAttractorStrength(Float32Array.of(1, 1, 0))
      simulation.applyData()
      await simulation.ready
      simulation.step()
      const positions = await simulation.getPointPositionsAsync()
      expect(positions[0]).toBeGreaterThan(1000)
      expect(positions[0]).toBeLessThan(1200)
      expect(positions[2]).toBe(2000)
      expect(positions[4]).toBe(3000)

      simulation.setConfig({ enableSimulation: false })
      simulation.setConfig({ enableSimulation: true })
      simulation.setPointAttractorStrength(Float32Array.of(0, 1, 1))
      simulation.applyData()
      simulation.step()
      expect((await simulation.getPointPositionsAsync())[4]).toBeGreaterThan(3000)
    } finally {
      simulation.destroy()
    }
  })

  it('rejects non-finite targets, defaults invalid strengths, and skips empty target sets', async () => {
    const simulation = createContractSimulation(attractorConfig)
    const positions = Float32Array.of(1000, 1000, 2000, 2000, 3000, 3000, 3500, 3500)
    const strengths = Float32Array.of(1, 1, Infinity, -Infinity)
    try {
      simulation.setPointPositions(positions.slice())
      simulation.setPointAttractors(Float32Array.of(Infinity, 1000, 2000, -Infinity, 3200, 3000, 3700, 3500))
      simulation.setPointAttractorStrength(strengths)
      simulation.applyData()
      await simulation.ready
      simulation.step()
      const result = await simulation.getPointPositionsAsync()
      expect(result.subarray(0, 4)).toEqual(positions.subarray(0, 4))
      expect(result[4]).toBeGreaterThan(3000)
      expect(result[6]).toBeGreaterThan(3500)
      expect(strengths).toEqual(Float32Array.of(1, 1, Infinity, -Infinity))

      for (const emptyTargets of [new Float32Array(8).fill(NaN), new Float32Array()]) {
        simulation.setPointPositions(positions.slice())
        simulation.setPointAttractors(emptyTargets)
        simulation.applyData()
        simulation.step()
        expect(await simulation.getPointPositionsAsync()).toEqual(positions)
      }
    } finally {
      simulation.destroy()
    }
  })

  it('ignores stale attractors until targets match the new point count', async () => {
    const simulation = createContractSimulation(attractorConfig)
    try {
      simulation.setPointPositions(Float32Array.of(1000, 1000))
      simulation.setPointAttractors(Float32Array.of(1200, 1000))
      simulation.applyData()
      await simulation.ready

      simulation.setPointPositions(Float32Array.of(1000, 1000, 2000, 2000, 3000, 3000, 4000, 4000, 500, 500))
      simulation.applyData()
      simulation.step()
      expect((await simulation.getPointPositionsAsync())[0]).toBe(1000)

      simulation.setPointAttractors(Float32Array.of(1200, 1000, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN))
      simulation.applyData()
      simulation.step()
      const positions = await simulation.getPointPositionsAsync()
      expect(positions[0]).toBeGreaterThan(1090)
      expect(positions[0]).toBeLessThan(1100.5)
      expect(positions[2]).toBe(2000)
    } finally {
      simulation.destroy()
    }
  })

  it.each(['spaceSize', 'enableSimulation'] as const)('applies attractors pending before %s changes', async change => {
    const simulation = createContractSimulation({ ...attractorConfig, spaceSize: 2048, enableSimulation: change !== 'enableSimulation' })
    try {
      simulation.setPointPositions(Float32Array.of(1000, 1000))
      simulation.applyData()
      await simulation.ready

      simulation.setPointAttractors(Float32Array.of(1200, 1000))
      simulation.setPointAttractorStrength(Float32Array.of(0.5))
      simulation.setConfig(change === 'spaceSize' ? { spaceSize: 4096 } : { enableSimulation: true })
      simulation.step()
      expect((await simulation.getPointPositionsAsync())[0]).toBeCloseTo(1050, 3)
    } finally {
      simulation.destroy()
    }
  })
})
