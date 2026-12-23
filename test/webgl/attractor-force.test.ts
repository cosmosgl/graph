import { describe, it, expect, vi } from 'vitest'
import { GraphSimulation, type GraphSimulationConfig } from '@cosmos.gl/graph'
import type { ForceAttractor } from '@/graph/modules/ForceAttractor'

const attractorConfig: GraphSimulationConfig = {
  rescalePositions: false,
  simulationGravity: 0,
  simulationRepulsion: 0,
  simulationLinkSpring: 0,
  simulationAttractor: 0.5,
  simulationFriction: 1,
}

describe('WebGL attractor passes and textures', () => {
  it('skips the attractor pass when every target is absent', async () => {
    const simulation = new GraphSimulation(attractorConfig)
    const targets = Float32Array.of(Infinity, 1000, 2000, -Infinity, 3200, 3000, 3700, 3500)
    try {
      simulation.setPointPositions(Float32Array.of(1000, 1000, 2000, 2000, 3000, 3000, 3500, 3500))
      simulation.setPointAttractors(targets)
      simulation.applyData()
      await simulation.ready

      const { forceAttractor } = simulation as unknown as { forceAttractor: ForceAttractor }
      expect(forceAttractor.isActive).toBe(true)
      const run = vi.spyOn(forceAttractor, 'run')
      simulation.setPointAttractors(new Float32Array(8).fill(NaN))
      simulation.applyData()
      expect(forceAttractor.isActive).toBe(false)
      simulation.step()
      expect(run).not.toHaveBeenCalled()
      simulation.setPointAttractors(targets)
      simulation.applyData()
      expect(forceAttractor.isActive).toBe(true)
      simulation.setPointAttractors(new Float32Array())
      simulation.applyData()
      expect(forceAttractor.isActive).toBe(false)
    } finally {
      simulation.destroy()
    }
  })

  it('resizes the attractor texture when matching targets are uploaded for a larger graph', async () => {
    const simulation = new GraphSimulation(attractorConfig)
    try {
      simulation.setPointPositions(Float32Array.of(1000, 1000))
      simulation.setPointAttractors(Float32Array.of(1200, 1000))
      simulation.applyData()
      await simulation.ready

      const { forceAttractor } = simulation as unknown as { forceAttractor: { isActive: boolean; attractorTexture: { width: number } } }
      expect(forceAttractor.isActive).toBe(true)
      const firstTexture = forceAttractor.attractorTexture
      simulation.setPointPositions(Float32Array.of(1000, 1000, 2000, 2000, 3000, 3000, 4000, 4000, 500, 500))
      simulation.applyData()
      expect(forceAttractor.isActive).toBe(false)

      simulation.setPointAttractors(Float32Array.of(1200, 1000, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN))
      simulation.applyData()
      expect(forceAttractor.isActive).toBe(true)
      expect(forceAttractor.attractorTexture).not.toBe(firstTexture)
      expect(forceAttractor.attractorTexture.width).toBeGreaterThan(firstTexture.width)
    } finally {
      simulation.destroy()
    }
  })
})
