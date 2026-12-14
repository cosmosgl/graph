import { Buffer, luma } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { describe, expect, it, vi } from 'vitest'
import { getFinestGridSize } from '@/graph/modules/Shared/cell-slots'
import { createSpringKernel } from '@/graph/webgpu/modules/ForceLink'
import { defaultConfigValues, GraphSimulation, type GraphSimulationConfig } from '@/graph/webgpu'
import { createRepulsionGrid } from '@/graph/webgpu/modules/ForceManyBody/repulsion-grid'
import { createNearField } from '@/graph/webgpu/modules/ForceManyBody/near-field'
import { upload } from '@/graph/webgpu/modules/Shared/compute'
import { resourceScope } from '@/graph/webgpu/modules/Shared/resource-scope'

const isolated: GraphSimulationConfig = {
  simulationGravity: 0,
  simulationCenter: 0,
  simulationRepulsion: 0,
  simulationLinkSpring: 0,
  simulationFriction: 1,
  rescalePositions: false,
  randomSeed: 3,
}

describe('WebGPU simulation forces', () => {
  it('uses the default for non-finite friction on both simulation steps and pointer impulses', async () => {
    const sim = new GraphSimulation({ ...isolated, simulationGravity: 0.25 })
    const positions = Float32Array.of(2048, 2048, 2008, 2048)
    const fallback = defaultConfigValues.simulationFriction
    const cases = [[NaN, fallback], [Infinity, fallback], [-Infinity, fallback], [0, 0], [-0.5, -0.5]] as const
    try {
      await sim.ready
      sim.config.simulationRepulsionFromMouse = 16
      // At the world origin the first point stays still. Forty units to its left,
      // gravity gives the second point a +1 x correction and the pointer gives it -1.
      for (const [friction, expected] of cases) {
        sim.setConfig({ simulationFriction: friction })
        sim.setPointPositions(positions)
        sim.applyData(1)
        sim.step()
        expect(await sim.getPointPositionsAsync(), `gravity with friction ${friction}`).toEqual(
          Float32Array.of(2048, 2048, 2008 + expected, 2048)
        )

        sim.setPointPositions(positions)
        sim.applyData(1)
        sim.pause()
        sim.applyMouseRepulsion(2048, 2048)
        expect(await sim.getPointPositionsAsync(), `pointer with friction ${friction}`).toEqual(
          Float32Array.of(2048, 2048, 2008 - expected, 2048)
        )
      }
    } finally { sim.destroy() }
  })

  it.each([6, 512 ** 2 + 1])('resamples dense cells, excludes self and adds sparse neighbors to the far force at %i slots', async count => {
    const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
    const scope = resourceScope()
    try {
      const buffer = (values: Uint32Array | Float32Array): ReturnType<typeof upload> => scope.own(upload(device, values))
      const grid = scope.own(createRepulsionGrid(device, count))
      const near = scope.own(createNearField(device, count))
      // Bounds grow by 8/7, giving eight-unit cells on either grid. Four points share
      // cell (1,1), the highest ID is in (2,1), and point 4 is in the far field.
      const extent = 7 * getFinestGridSize(count)
      const bounds = buffer(Float32Array.of(0, 0, extent, extent))
      const points = new Float32Array(count * 4).fill(1) // Start with every slot absent.
      for (const [id, x] of [10, 11, 13, 15, 25].entries()) points.set([x, 12, 0, 0], 4 * id)
      points.set([18, 12, 1, 0], 4 * (count - 1))
      const positions = buffer(points)
      const samples = buffer(new Float32Array(count * 2))
      const forces = buffer(new Float32Array(count * 4))
      async function firstForce (seed: number, slotCount: number): Promise<number> {
        const pass = device.beginComputePass()
        const slots = grid.encode(pass, positions, bounds, 1, 1, 0, 0, true, forces, seed, slotCount)
        near.encode(pass, positions, grid, slots, samples, forces, 1, 1, 8, slotCount)
        pass.end()
        device.submit()
        const bytes = await forces.readAsync(0, 4)
        return new DataView(bytes.buffer, bytes.byteOffset).getFloat32(0, true)
      }
      // The reference's lowbias32 order selects IDs 1,3 at seed 1/8, and IDs 0,2 at 1/4.
      const sparseAndFar = -1 / 8 - 1 / 15
      expect(await firstForce(1 / 8, 2)).toBeCloseTo(sparseAndFar - 3 / 2 * (1 + 1 / 5), 5)
      expect(await firstForce(1 / 4, 2)).toBeCloseTo(sparseAndFar - 3 * (1 / 3), 5)
      expect(await firstForce(1 / 4, 4)).toBeCloseTo(sparseAndFar - (1 + 1 / 3 + 1 / 5), 5)

      // Empty the neighboring cells, then bring one pinned neighbor back into the
      // probe's own cell. A list or sum left over from an earlier tick changes its force.
      points.fill(1, 4)
      positions.write(points)
      expect(await firstForce(1 / 4, 2)).toBe(0)
      positions.write(Float32Array.of(11.25, 12, 1, 0), 16 * (count - 1))
      expect(await firstForce(1 / 4, 2)).toBeCloseTo(-1 / 1.25, 6)
    } finally { scope.destroy(); device.destroy() }
  })

  it('applies weighted incoming and outgoing springs in sequence and updates weights without resetting positions', async () => {
    const sim = new GraphSimulation({
      ...isolated,
      simulationLinkSpring: 1,
      simulationLinkDistance: 2,
      simulationLinkDistRandomVariationRange: [1, 1],
    })
    try {
      sim.setPointPositions(new Float32Array([0, 0, 10, 0]))
      sim.setLinks(new Float32Array([0, 1]))
      sim.setLinkStrength(new Float32Array([0.25]))
      sim.applyData(1)
      await sim.ready
      sim.step()
      const xy = new Float32Array([2, 0, 8.5, 0])
      expect(await sim.getPointPositionsAsync()).toEqual(xy)
      sim.setLinkStrength(new Float32Array([0]))
      sim.applyData(1)
      sim.step()
      expect(await sim.getPointPositionsAsync()).toEqual(xy)
    } finally { sim.destroy() }
  })

  it('writes zero spring force to pinned and absent destinations while keeping pinned anchors', async () => {
    const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
    const scope = resourceScope()
    try {
      const spring = createSpringKernel(device, scope)
      const count = 4
      const positions = scope.own(upload(device, Float32Array.of(
        0, 0, 1, 0, 10, 0, 0, 0,
        20, 0, 0, 1, 30, 0, 0, 0
      )))
      // Each destination has one edge. The absent slot retains finite coordinates.
      const offsets = scope.own(upload(device, Uint32Array.of(0, 1, 2, 3, 4)))
      const records = new Uint32Array(count * 4)
      const values = new Float32Array(records.buffer)
      for (const [point, neighbor] of [1, 0, 3, 2].entries()) {
        records[point * 4] = neighbor
        values.set([0.5, 0.5, 0], point * 4 + 1) // Bias, square root of strength, distance sample.
      }
      const edges = scope.own(upload(device, records))
      const sizes = scope.own(upload(device, new Float32Array(count)))
      const params = scope.own(upload(device, Float32Array.of(1, 2, 1, 1, 1, 0, 0, 0, count, 0, 0, 0), Buffer.UNIFORM))
      const forces = scope.own(upload(device, new Float32Array(count * 4).fill(99)))
      const pass = device.beginComputePass()
      try {
        spring.dispatch(pass, { x: 1, bindings: { positions, offsets, edges, sizes, params, forces } })
      } finally { pass.end() }
      device.submit()
      const bytes = await forces.readAsync()
      const result = new Float32Array(bytes.buffer, bytes.byteOffset, count * 4)
      expect(result).toEqual(Float32Array.of(0, 0, 0, 0, -2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))
    } finally { scope.destroy(); device.destroy() }
  })

  it('excludes absent slots from live centroids, applies per-point attraction weights and repels from a world-space cursor', async () => {
    const sim = new GraphSimulation({ ...isolated, simulationCluster: 0.5, simulationAttractor: 0 })
    try {
      sim.setPointPositions(new Float32Array([0, 0, 10, 0, NaN, NaN]))
      sim.setPinnedPoints([0])
      sim.setPointClusters([0, 0, 0])
      sim.setPointClusterStrength(new Float32Array([1, 1, 1]))
      sim.applyData(1)
      await sim.ready
      expect(await sim.getClusterPositionsAsync()).toEqual([5, 0])
      sim.step()
      expect(await sim.getPointPositionsAsync()).toEqual(new Float32Array([0, 0, 7.5, 0, NaN, NaN]))
      sim.setConfig({ simulationCluster: 0, simulationAttractor: 0.5 })
      sim.setPointAttractors(new Float32Array([NaN, NaN, 11.5, 0, NaN, NaN]))
      sim.setPointAttractorStrength(new Float32Array([1, 0.5, 1]))
      sim.applyData(1)
      sim.step()
      expect(await sim.getPointPositionsAsync()).toEqual(new Float32Array([0, 0, 8.5, 0, NaN, NaN]))
      sim.config.simulationRepulsionFromMouse = 10
      sim.pause()
      sim.applyMouseRepulsion(0, 0)
      expect(await sim.getPointPositionsAsync()).toEqual(new Float32Array([0, 0, 18.5, 0, NaN, NaN]))
      expect(await sim.getClusterPositionsAsync()).toEqual([9.25, 0])
      const previousCentroids = sim.getClusterPositionsAsync()
      sim.setPointClusters([2, 0, undefined])
      sim.applyData()
      expect(await previousCentroids).toEqual([])
      expect(await sim.getClusterPositionsAsync()).toEqual([18.5, 0, NaN, NaN, 0, 0])
    } finally { sim.destroy() }
  })

  it.each([3, 8192])('resolves the same pinned contact across two iterations at %i points', async count => {
    const sim = new GraphSimulation({
      ...isolated,
      simulationCollision: 1,
      simulationCollisionRadius: 5,
      simulationCollisionIterations: 2,
      simulationFriction: 0,
    })
    try {
      const xy = Float32Array.from({ length: count * 2 }, (_, i) => i % 2 === 0 ? i * 100 : 0)
      xy[2] = 2
      sim.setPointPositions(xy)
      sim.setPinnedPoints([0])
      sim.applyData(1)
      await sim.ready
      sim.step()
      expect(await sim.getPointPositionsByIndicesAsync([0, 1, 2])).toEqual(new Float32Array([0, 0, 8, 0, 400, 0]))
    } finally { sim.destroy() }
  })

  it('keeps explicit zero sizes after a failed simulation enable and retries the upload', async () => {
    const sim = new GraphSimulation({ ...isolated, enableSimulation: false, simulationCollision: 1, simulationCollisionPadding: 3, pointDefaultSize: 40 })
    try {
      await sim.ready
      const positions = Float32Array.of(2048, 2048, 2052, 2048)
      sim.setPointPositions(positions)
      sim.setPointSizes(Float32Array.of(0, 0))
      sim.applyData(1)
      const failure = new Error('injected force allocation failure')
      const allocate = vi.spyOn(sim.device!, 'createBuffer').mockImplementationOnce(() => { throw failure })
      try {
        expect(() => sim.setConfig({ enableSimulation: true })).toThrow(failure)
      } finally { allocate.mockRestore() }

      sim.step()
      expect(await sim.getPointPositionsAsync()).toEqual(positions)

      sim.applyData(1)
      sim.step()
      // With the zero diameters installed, padding alone gives six units of separation.
      expect(await sim.getPointPositionsAsync()).toEqual(Float32Array.of(2047, 2048, 2053, 2048))
    } finally { sim.destroy() }
  })

  it('retries a failed collision enable from the already applied sizes', async () => {
    const sim = new GraphSimulation({ ...isolated, simulationCollision: 0, pointDefaultSize: 40 })
    try {
      await sim.ready
      sim.setPointPositions(Float32Array.of(2048, 2048, 2052, 2048))
      const sizes = Float32Array.of(8, 8)
      sim.setPointSizes(sizes)
      sim.applyData(1)
      sizes.fill(2)
      sim.setPointSizes(sizes)

      const failure = new Error('injected collision size allocation failure')
      const allocate = vi.spyOn(sim.device!, 'createBuffer').mockImplementationOnce(() => { throw failure })
      try {
        expect(() => sim.setConfig({ simulationCollision: 1 })).toThrow(failure)
      } finally { allocate.mockRestore() }

      sim.step()
      const retried = await sim.getPointPositionsAsync()
      expect(retried[2]! - retried[0]!).toBe(8)

      sim.applyData(1)
      sim.setPointPositionsByIndices([0, 1], [2048, 2048, 2049, 2048])
      sim.step()
      const updated = await sim.getPointPositionsAsync()
      expect(updated[2]! - updated[0]!).toBe(2)
    } finally { sim.destroy() }
  })

  it('reuses the collision diameter buffer across ticks with an unchanged NaN default', async () => {
    const count = 67
    const sim = new GraphSimulation({ ...isolated, simulationCollision: 1, pointDefaultSize: NaN })
    try {
      await sim.ready
      sim.setPointPositions(Float32Array.from({ length: 2 * count }, (_, i) => 100 + i * 11))
      sim.setPointSizes(new Float32Array(count).fill(7))
      const allocations = vi.spyOn(sim.device!, 'createBuffer')
      const diameterBuffers = (): Buffer[] => allocations.mock.results.flatMap(result =>
        result.type === 'return' && result.value.byteLength === 4 * count && (result.value.usage & Buffer.STORAGE)
          ? [result.value]
          : [])
      try {
        sim.applyData(1)
        const diameters = diameterBuffers()
        expect(diameters).toHaveLength(1)
        const diameter = diameters[0]!
        allocations.mockClear()

        const writes = vi.spyOn(diameter, 'write')
        try {
          for (let i = 0; i < 3; i++) sim.step()
          expect(writes).not.toHaveBeenCalled()
          expect(diameterBuffers(), 'replacement diameter buffer allocations').toHaveLength(0)
        } finally { writes.mockRestore() }
      } finally { allocations.mockRestore() }
    } finally { sim.destroy() }
  })

  it('sizes the sampled collision grid from resolved diameters', async () => {
    const count = 4097 // First point count that uses sampled cells.
    const positions = new Float32Array(count * 2)
    for (let i = 0; i < count - 2; i++) {
      positions[2 * i] = 2048 + (i % 64) * 1.25
      positions[2 * i + 1] = 2048 + Math.floor(i / 64) * 1.25
    }
    // This pair is isolated from the lattice. Only a larger diameter brings it into contact.
    positions.set([2500, 2500, 2505, 2500], 2 * (count - 2))
    const sizes = new Float32Array(count).fill(2)
    const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
    async function firstStep (pointDefaultSize: number): Promise<Float32Array> {
      const sim = new GraphSimulation({ ...isolated, simulationCollision: 1, pointDefaultSize }, Promise.resolve(device))
      try {
        sim.setPointPositions(positions)
        sim.setPointSizes(sizes)
        sim.applyData(1)
        await sim.ready
        sim.step()
        return await sim.getPointPositionsAsync()
      } finally { sim.destroy() }
    }
    try {
      const explicit = await firstStep(2)
      expect(await firstStep(20)).toEqual(explicit)
      expect(explicit[2 * (count - 2)]).toBe(2500)

      sizes[count - 1] = NaN // Resolve this point's diameter from the default.
      const fallback = await firstStep(20)
      expect(fallback[2 * (count - 2)]).toBe(2499)
    } finally { device.destroy() }
  })

  it('rebuilds large-graph repulsion from moving world bounds and preserves pins and absent slots', async () => {
    const sim = new GraphSimulation({ ...isolated, simulationRepulsion: 1 })
    try {
      const count = 10_000
      const input = Float32Array.from({ length: count * 2 }, (_, i) => 2000 + Math.sin(i * 1.313) * 200)
      const last = count - 1
      input.set([NaN, NaN], 2 * last)
      sim.setPointPositions(input)
      sim.setPinnedPoints([0])
      sim.applyData(1)
      await sim.ready
      sim.step()
      const xy = await sim.getPointPositionsAsync()
      expect(xy[0]).toBe(input[0])
      expect(xy[1]).toBe(input[1])
      expect(xy[8]).not.toBe(input[8])
      expect(xy.subarray(0, 2 * last).every(Number.isFinite)).toBe(true)
      expect(xy[2 * last]).toBeNaN()
      sim.setConfig({ simulationRepulsionSamples: 2 })
      sim.setPointPosition(0, -10000, -10000)
      sim.step()
      const next = await sim.getPointPositionsAsync()
      expect(Number.isFinite(next[8])).toBe(true)
      // In this seeded layout the expanded grid sends point 4 right. Reusing
      // the first grid's bounds sends it left, even though the point still moves.
      expect(next[8]).toBeGreaterThan(xy[8]!)
      expect((await sim.getBoundsAsync())?.slice(0, 2)).toEqual([-10000, -10000])
    } finally { sim.destroy() }
  })
})
