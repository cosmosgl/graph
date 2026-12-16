import { describe, expect, it } from 'vitest'
import { defaultConfigValues, type Graph, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createContractSimulation } from '../simulation-contract'

const isolatedSpring: GraphConfig = {
  simulationLinkSpring: 1,
  simulationLinkDistance: 2,
  simulationLinkDistRandomVariationRange: [1, 1],
}

async function withSimulation<T> (
  config: GraphConfig,
  check: (graph: Graph<boolean>) => Promise<T>
): Promise<T> {
  const graph = createContractGraph(null, {
    spaceSize: 4096,
    enableRenderLoop: false,
    rescalePositions: false,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationLinkSpring: 0,
    simulationCluster: 0,
    simulationAttractor: 0,
    simulationCollision: 0,
    simulationFriction: 1,
    randomSeed: 3,
    ...config,
  })
  try {
    return await check(graph)
  } finally {
    graph.destroy()
  }
}

function seededRandom (seed: number): () => number {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
}

function clusteredPositions (count: number, clusterRadius: number): Float32Array {
  const random = seededRandom(777)
  const positions = new Float32Array(count * 2)
  for (let i = 0; i < count; i += 1) {
    const cluster = i % 25
    const angle = random() * 2 * Math.PI
    const radius = Math.sqrt(random()) * clusterRadius
    positions[i * 2] = 1000 + (cluster % 5) * 500 + Math.cos(angle) * radius
    positions[i * 2 + 1] = 1000 + Math.floor(cluster / 5) * 500 + Math.sin(angle) * radius
  }
  return positions
}

async function stepWithRepulsionQuality (
  count: number,
  quality: GraphConfig['simulationRepulsionQuality'],
  nextQuality?: GraphConfig['simulationRepulsionQuality']
): Promise<Float32Array> {
  const positions = clusteredPositions(count, 80)
  return await withSimulation({ simulationRepulsion: 1, simulationRepulsionQuality: quality }, async graph => {
    graph.setPointPositions(positions)
    graph.render(1, 0)
    await graph.ready
    graph.step()
    if (nextQuality !== undefined) {
      graph.setConfigPartial({ simulationRepulsionQuality: nextQuality })
      graph.step()
    }
    return await graph.getPointPositionsAsync()
  })
}

describe('Graph simulation forces', () => {
  it('applies point attraction weights and ignores non-finite targets', async () => {
    await withSimulation({ simulationAttractor: 0.5 }, async graph => {
      const strengths = Float32Array.of(0.5, 1, 0, Infinity)
      graph.setPointPositions(Float32Array.of(1000, 1000, 2000, 2000, 3000, 3000, 3500, 3500))
      graph.setPointAttractors(Float32Array.of(1200, 1000, 2000, -Infinity, 3200, 3000, 3700, 3500))
      graph.setPointAttractorStrength(strengths)
      graph.render(1, 0)
      await graph.ready
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1050, 1000, 2000, 2000, 3000, 3000, 3600, 3500))
      expect(strengths).toEqual(Float32Array.of(0.5, 1, 0, Infinity))
    })
  })

  it('ignores stale attractor data after a point count change and accepts a matching array', async () => {
    await withSimulation({ simulationAttractor: 0.5 }, async graph => {
      graph.setPointPositions(Float32Array.of(1000, 1000))
      graph.setPointAttractors(Float32Array.of(1200, 1000))
      graph.render(1, 0)
      await graph.ready
      const positions = Float32Array.of(1000, 1000, 2000, 2000)
      graph.setPointPositions(positions)
      graph.render(1, 0)
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(positions)

      graph.setPointAttractors(Float32Array.of(1200, 1000, NaN, NaN))
      graph.render(1, 0)
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1100, 1000, 2000, 2000))

      graph.setPointPositions(positions)
      graph.setPointAttractors(new Float32Array())
      graph.render(1, 0)
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(positions)
    })
  })

  it.each(['spaceSize', 'enableSimulation'] as const)('preserves pending attraction data when %s changes', async change => {
    await withSimulation({ spaceSize: 2048, enableSimulation: change !== 'enableSimulation', simulationAttractor: 0.5 }, async graph => {
      graph.setPointPositions(Float32Array.of(1000, 1000))
      graph.render(1, 0)
      await graph.ready
      graph.setPointAttractors(Float32Array.of(1200, 1000))
      graph.setPointAttractorStrength(Float32Array.of(0.5))
      graph.setConfigPartial(change === 'spaceSize' ? { spaceSize: 4096 } : { enableSimulation: true })
      graph.render(1, 0)
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1050, 1000))
    })
  })

  it('preserves spring motion when onSimulationEnd synchronously re-enables simulation', async () => {
    await withSimulation({ ...isolatedSpring, simulationLinkDistance: 40 }, async graph => {
      await graph.ready
      graph.setPointPositions(Float32Array.of(1948, 2048, 2148, 2048), true)
      graph.setLinks(Float32Array.of(0, 1))
      graph.render(1, 0)
      const separation = async (): Promise<number> => {
        const positions = await graph.getPointPositionsAsync()
        return Math.abs(positions[2]! - positions[0]!)
      }
      expect(await separation()).toBe(200)

      const events: string[] = []
      let restart = true
      graph.setConfigPartial({
        onSimulationStart: () => events.push('start'),
        onSimulationEnd: () => {
          events.push('end')
          if (!restart) return
          restart = false
          graph.setConfigPartial({ enableSimulation: true })
        },
      })
      graph.setConfigPartial({ enableSimulation: false })
      expect(graph.config.enableSimulation).toBe(true)
      expect(graph.isSimulationRunning).toBe(true)
      expect(events).toEqual(['end', 'start'])
      graph.step()
      expect(await separation()).toBeLessThan(100)
    })
  })

  it('pulls linked points together and applies updated link weights to live positions', async () => {
    await withSimulation(isolatedSpring, async graph => {
      graph.setPointPositions(Float32Array.of(1000, 1000, 1010, 1000, 1100, 1000))
      graph.setLinks(Float32Array.of(0, 1))
      graph.setLinkStrength(Float32Array.of(0))
      graph.render(1, 0)
      await graph.ready
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1000, 1000, 1010, 1000, 1100, 1000))

      graph.setLinkStrength(Float32Array.of(0.25))
      graph.render(1, 0)
      graph.step()
      const pulled = await graph.getPointPositionsAsync()
      expect(pulled[0]).toBeGreaterThan(1000)
      expect(pulled[2]).toBeLessThan(1010)
      expect(pulled.slice(4)).toEqual(Float32Array.of(1100, 1000))

      graph.setLinkStrength(Float32Array.of(0))
      graph.render(1, 0)
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(pulled)
    })
  })

  it.each([
    { direction: 'outgoing', links: [0, 1] },
    { direction: 'incoming', links: [1, 0] },
  ])('uses a pinned point as an $direction spring anchor and releases it before the next step', async ({ links }) => {
    await withSimulation(isolatedSpring, async graph => {
      graph.setPointPositions(Float32Array.of(1000, 1000, 1010, 1000))
      graph.setLinks(Float32Array.from(links))
      graph.setLinkStrength(Float32Array.of(0.25))
      graph.setPinnedPoints([0])
      graph.render(1, 0)
      await graph.ready

      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1000, 1000, 1008, 1000))

      graph.setPinnedPoints([])
      graph.step()
      const released = await graph.getPointPositionsAsync()
      expect(released.every(Number.isFinite)).toBe(true)
      expect(released[0]).toBeGreaterThan(1000)
      expect(released[0]).toBeLessThan(released[2]!)
    })
  })

  it('ignores springs to an absent point and resumes them when that point returns', async () => {
    await withSimulation(isolatedSpring, async graph => {
      const absentCenter = Float32Array.of(1000, 1000, NaN, NaN, 1020, 1000)
      graph.setPointPositions(absentCenter)
      graph.setLinks(Float32Array.of(0, 1, 1, 2))
      graph.setLinkStrength(Float32Array.of(0.25, 0.25))
      graph.render(1, 0)
      await graph.ready
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(absentCenter)

      graph.setPointPositions(Float32Array.of(1000, 1000, 1010, 1000, 1020, 1000))
      graph.render(1, 0)
      graph.step()
      const restored = await graph.getPointPositionsAsync()
      expect(restored.every(Number.isFinite)).toBe(true)
      expect(restored[0]).toBeGreaterThan(1000)
      expect(restored[4]).toBeLessThan(1020)
    })
  })

  it('excludes absent points from cluster centroids and keeps a pinned member fixed', async () => {
    await withSimulation({ simulationCluster: 0.5 }, async graph => {
      graph.setPointPositions(Float32Array.of(1000, 1000, 1010, 1000, NaN, NaN))
      graph.setPointClusters([0, 0, 0])
      graph.setPinnedPoints([0])
      graph.render(1, 0)
      await graph.ready
      graph.step()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(1000, 1000, 1007.5, 1000, NaN, NaN))
    })
  })

  it('separates contacting points while keeping a pinned point fixed', async () => {
    await withSimulation({
      simulationCollision: 1,
      simulationCollisionRadius: 5,
      simulationCollisionIterations: 2,
      simulationFriction: 0,
    }, async graph => {
      graph.setPointPositions(Float32Array.of(2048, 2048, 2050, 2048, 2100, 2048))
      graph.setPinnedPoints([0])
      graph.render(1, 0)
      await graph.ready
      graph.step()
      const positions = await graph.getPointPositionsAsync()
      expect(positions.slice(0, 2)).toEqual(Float32Array.of(2048, 2048))
      expect(positions[2]).toBeGreaterThan(2050)
      expect(positions[3]).toBe(2048)
      expect(positions.slice(4)).toEqual(Float32Array.of(2100, 2048))
    })
  })

  it('scales collision correction by alpha when collision cooling is enabled', async () => {
    await withSimulation({ simulationCollision: 1, pointDefaultSize: 10 }, async graph => {
      const positions = Float32Array.of(2048, 2048, 2050, 2048)
      await graph.ready
      const separate = async (simulationCollisionCooling: number): Promise<number> => {
        graph.setConfigPartial({ simulationCollisionCooling })
        graph.setPointPositions(positions)
        graph.render(0.01, 0)
        graph.step()
        const [first, , second] = await graph.getPointPositionsAsync()
        return second! - first!
      }
      expect(await separate(0)).toBeGreaterThan(9.5)
      expect(await separate(1)).toBeLessThan(3)
    })
  })

  it('honors a declarative pin when the graph grows to include its point', async () => {
    await withSimulation({ simulationGravity: 0.25 }, async graph => {
      graph.setPointPositions(Float32Array.of(2048, 2048))
      graph.setPinnedPoints([2])
      graph.render(1, 0)
      await graph.ready
      graph.setPointPositions(Float32Array.of(2048, 2048, 2008, 2048, 2008, 2048))
      graph.render(1, 0)
      graph.step()
      expect(graph.isPointPinned(2)).toBe(true)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2048, 2048, 2009, 2048, 2008, 2048))

      graph.setPinnedPoint(2, false)
      graph.step()
      expect(graph.isPointPinned(2)).toBe(false)
      expect((await graph.getPointPositionsAsync())[4]).toBeGreaterThan(2008)
    })
  })

  it('uses the default friction for non-finite values and accepts finite values', async () => {
    await withSimulation({ simulationGravity: 0.25 }, async graph => {
      const fallback = defaultConfigValues.simulationFriction
      const cases = [[NaN, fallback], [Infinity, fallback], [-Infinity, fallback], [0, 0], [-0.5, -0.5]] as const
      const positions = Float32Array.of(2048, 2048, 2008, 2048)
      await graph.ready
      for (const [friction, expected] of cases) {
        graph.setConfigPartial({ simulationFriction: friction })
        graph.setPointPositions(positions)
        graph.render(1, 0)
        graph.step()
        const result = await graph.getPointPositionsAsync()
        expect(result, `friction ${friction}`).toEqual(Float32Array.of(2048, 2048, 2008 + expected, 2048))
      }
    })
  })

  it('validates repulsion samples at the public call site before the device is ready', () => {
    const never = new Promise<never>(() => {})
    for (const samples of [0, 1, -8, 1.5, NaN, Infinity, 65]) {
      expect(() => createContractGraph(null, { simulationRepulsionSamples: samples }, never)).toThrow(RangeError)
    }
    const graph = createContractGraph(null, { simulationRepulsionSamples: 2 }, never)
    try {
      expect(() => graph.setConfig({ simulationRepulsionSamples: -8 })).toThrow(RangeError)
      expect(() => graph.setConfigPartial({ simulationRepulsionSamples: 1.5 })).toThrow(RangeError)
      expect(() => graph.setConfigPartial({ simulationRepulsionSamples: 64 })).not.toThrow()
    } finally {
      graph.destroy()
    }
  })

  it('validates standalone simulation samples before the device is ready', () => {
    const never = new Promise<never>(() => {})
    for (const samples of [0, 1, -8, 1.5, NaN, Infinity, 65]) {
      expect(() => createContractSimulation({ simulationRepulsionSamples: samples }, never)).toThrow(RangeError)
    }
    for (const samples of [2, 64]) {
      const simulation = createContractSimulation({ simulationRepulsionSamples: samples }, never)
      try {
        expect(() => simulation.setConfig({ simulationRepulsionSamples: 0 })).toThrow(RangeError)
      } finally {
        simulation.destroy()
      }
    }
  })

  it.each([
    { count: 25_000, matching: 'precise', different: 'fast' },
    { count: 25_001, matching: 'fast', different: 'precise' },
  ] as const)('chooses $matching repulsion under auto at $count points', async ({ count, matching, different }) => {
    const auto = await stepWithRepulsionQuality(count, 'auto')
    expect(auto.every(Number.isFinite)).toBe(true)
    expect(await stepWithRepulsionQuality(count, matching)).toEqual(auto)
    const other = await stepWithRepulsionQuality(count, different)
    expect(other.every(Number.isFinite)).toBe(true)
    expect(other.some((value, index) => Math.abs(value - auto[index]!) > 0.001)).toBe(true)
  })

  it('uses an updated repulsion quality on the next step', async () => {
    const fast = await stepWithRepulsionQuality(5000, 'fast', 'fast')
    const switched = await stepWithRepulsionQuality(5000, 'fast', 'precise')
    expect(switched.every(Number.isFinite)).toBe(true)
    expect(switched.some((value, index) => Math.abs(value - fast[index]!) > 0.001)).toBe(true)
  })

  it('uses an updated explicit near-field sample count on the next step', async () => {
    const positions = clusteredPositions(5000, 1.5)
    const sample = (initial: number, next?: number): Promise<Float32Array> =>
      withSimulation({ simulationRepulsion: 1, simulationRepulsionSamples: initial }, async graph => {
        graph.setPointPositions(positions.slice())
        graph.render(1, 0)
        await graph.ready
        if (next !== undefined) graph.setConfigPartial({ simulationRepulsionSamples: next })
        graph.step()
        return await graph.getPointPositionsAsync()
      })
    const two = await sample(2)
    const sixtyFour = await sample(64)
    expect(two.every(Number.isFinite)).toBe(true)
    expect(sixtyFour.every(Number.isFinite)).toBe(true)
    expect(two).not.toEqual(sixtyFour)
    expect(await sample(2, 64)).toEqual(sixtyFour)
  })
})

function extentOf (positions: Float32Array): number {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i]!
    const y = positions[i + 1]!
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
  }
  return Math.max(maxX - minX, maxY - minY)
}

function scatteredPositions (count: number, side: number, x: number, y: number, seed: number): Float32Array {
  const random = seededRandom(seed)
  return Float32Array.from({ length: count * 2 }, (_, i) => (i % 2 === 0 ? x : y) + (random() - 0.5) * side)
}

function overlappingPairs (positions: Float32Array, distance: number): number {
  let pairs = 0
  for (let i = 0; i < positions.length; i += 2) {
    for (let j = i + 2; j < positions.length; j += 2) {
      if (Math.hypot(positions[i]! - positions[j]!, positions[i + 1]! - positions[j + 1]!) < distance) pairs += 1
    }
  }
  return pairs
}

describe('live positions outside the initial space', () => {
  it.each([800, 5000])('puts infinite inputs at the edges and keeps all %i points finite when stepping', async count => {
    const input = scatteredPositions(count, 600, 2048, 2048, 808)
    input.set([Infinity, 2000, 1500, -Infinity])
    await withSimulation({ simulationGravity: 0.25, simulationRepulsion: 1 }, async graph => {
      graph.setPointPositions(input)
      graph.render(1, 0)
      await graph.ready
      const initial = await graph.getPointPositionsAsync()
      expect(initial.slice(0, 4)).toEqual(Float32Array.of(4096, 2000, 1500, 0))
      expect(input.slice(0, 4)).toEqual(Float32Array.of(Infinity, 2000, 1500, -Infinity))
      for (let step = 0; step < 3; step += 1) graph.step()
      const stepped = await graph.getPointPositionsAsync()
      expect(stepped).toHaveLength(input.length)
      expect(stepped.every(Number.isFinite)).toBe(true)
      expect(extentOf(stepped.subarray(4))).toBeGreaterThan(500)
      expect(stepped).not.toEqual(initial)
    })
  })

  it('preserves a moving layout when multi-point simulation friction falls back to its default', async () => {
    const input = scatteredPositions(800, 400, 2048, 2048, 515)
    const run = (simulationFriction: number): Promise<Float32Array> =>
      withSimulation({ simulationGravity: 0.25, simulationRepulsion: 1, simulationFriction }, async graph => {
        graph.setPointPositions(input.slice())
        graph.render(1, 0)
        await graph.ready
        for (let step = 0; step < 4; step += 1) graph.step()
        return await graph.getPointPositionsAsync()
      })
    const reference = await run(defaultConfigValues.simulationFriction)
    expect(reference.every(Number.isFinite)).toBe(true)
    expect(reference).not.toEqual(input)
    for (const invalid of [NaN, Infinity, -Infinity]) expect(await run(invalid)).toEqual(reference)
  })

  it('separates a coincident stack while keeping the first repulsion kick bounded', async () => {
    const count = 5000
    await withSimulation({ simulationRepulsion: defaultConfigValues.simulationRepulsion, randomSeed: 5 }, async graph => {
      graph.setPointPositions(new Float32Array(count * 2).fill(2048))
      graph.render(1, 0)
      await graph.ready
      graph.step()
      const first = await graph.getPointPositionsAsync()
      const firstExtent = extentOf(first)
      expect(firstExtent).toBeGreaterThan(16)
      expect(firstExtent).toBeLessThanOrEqual(64)
      for (let step = 1; step < 10; step += 1) graph.step()
      const result = await graph.getPointPositionsAsync()
      expect(result.every(Number.isFinite)).toBe(true)
      expect(new Set(Array.from({ length: count }, (_, i) => `${result[i * 2]},${result[i * 2 + 1]}`)).size).toBe(count)
      expect(extentOf(result)).toBeGreaterThan(firstExtent)
    })
  })

  it('lets repulsion push live positions past the initial space', async () => {
    const count = 5000
    const spaceSize = 512
    const random = seededRandom(4242)
    const input = new Float32Array(count * 2)
    for (let i = 0; i < count; i += 1) {
      const angle = random() * 2 * Math.PI
      const radius = Math.sqrt(random()) * 100
      input.set([spaceSize / 2 + Math.cos(angle) * radius, spaceSize / 2 + Math.sin(angle) * radius], i * 2)
    }
    await withSimulation({ spaceSize, simulationRepulsion: 1, simulationDecay: 1e12 }, async graph => {
      graph.setPointPositions(input)
      graph.render(1, 0)
      await graph.ready
      for (let step = 0; step < 20; step += 1) graph.step()
      const result = await graph.getPointPositionsAsync()
      expect(result.every(Number.isFinite)).toBe(true)
      expect(extentOf(result)).toBeGreaterThan(spaceSize)
    })
  })

  it('preserves repulsion trajectories after translating a dense layout', async () => {
    const count = 5000
    const random = seededRandom(4242)
    const blob = new Float64Array(count * 2)
    for (let i = 0; i < count; i += 1) {
      const angle = random() * 2 * Math.PI
      const radius = Math.sqrt(random()) * 200
      blob.set([Math.cos(angle) * radius, Math.sin(angle) * radius], i * 2)
    }
    const layoutAt = async (x: number, y: number): Promise<Float64Array> =>
      withSimulation({ simulationRepulsion: defaultConfigValues.simulationRepulsion, simulationDecay: 1e12, randomSeed: 5 }, async graph => {
        graph.setPointPositions(Float32Array.from(blob, (value, i) => value + (i % 2 === 0 ? x : y)))
        graph.render(1, 0)
        await graph.ready
        for (let step = 0; step < 30; step += 1) graph.step()
        const result = await graph.getPointPositionsAsync()
        return Float64Array.from(result, (value, i) => value - (i % 2 === 0 ? x : y))
      })
    const reference = await layoutAt(1200, 1300)
    const extent = extentOf(Float32Array.from(reference))
    expect(extent).toBeGreaterThan(400)
    for (const [x, y] of [[2900, 2750], [1203.37, 1301.71]] as const) {
      const translated = await layoutAt(x, y)
      const squareError = translated.reduce((sum, value, i) => sum + (value - reference[i]!) ** 2, 0)
      expect(Math.sqrt(squareError / count) / extent).toBeLessThan(2e-5)
    }
  })

  it('separates a coincident collision stack beside an unmoving lattice', async () => {
    const stackSize = 200
    const count = 4200
    const input = new Float32Array(count * 2)
    for (let i = 0; i < stackSize; i += 1) input.set([3000.37, 1000.37], i * 2)
    for (let i = stackSize; i < count; i += 1) {
      const slot = i - stackSize
      input.set([-30000 + (slot % 80) * 40, -30000 + Math.floor(slot / 80) * 40], i * 2)
    }
    await withSimulation({ simulationCollision: 1, pointDefaultSize: 8, randomSeed: 9 }, async graph => {
      graph.setPointPositions(input)
      graph.render(1, 0)
      await graph.ready
      graph.step()
      const result = await graph.getPointPositionsAsync()
      expect(result.every(Number.isFinite)).toBe(true)
      expect(extentOf(result.subarray(0, stackSize * 2))).toBeGreaterThan(6)
      expect(new Set(Array.from({ length: stackSize }, (_, i) => `${result[i * 2]},${result[i * 2 + 1]}`)).size).toBe(stackSize)
      expect(result.subarray(stackSize * 2)).toEqual(input.subarray(stackSize * 2))
    })
  })

  it('reduces cluster overlap inside and outside the space and with a distant outlier', async () => {
    const clusterSize = 800
    const outlier = Float32Array.of(202048, 2048)
    const run = async (x: number, y: number, includeOutlier = false): Promise<Float32Array> => {
      const cluster = scatteredPositions(clusterSize, 120, x, y, 808)
      const input = new Float32Array(cluster.length + (includeOutlier ? outlier.length : 0))
      input.set(cluster)
      if (includeOutlier) input.set(outlier, cluster.length)
      return await withSimulation({ simulationCollision: 1, pointDefaultSize: 12, randomSeed: 9, simulationDecay: 1e12 }, async graph => {
        graph.setPointPositions(input)
        graph.render(1, 0)
        await graph.ready
        for (let step = 0; step < 24; step += 1) graph.step()
        const result = await graph.getPointPositionsAsync()
        expect(result.every(Number.isFinite)).toBe(true)
        if (includeOutlier) expect(result.subarray(cluster.length)).toEqual(outlier)
        const moved = result.subarray(0, cluster.length)
        expect(overlappingPairs(moved, 10.8)).toBeLessThan(overlappingPairs(cluster, 10.8) * 0.8)
        return moved
      })
    }
    const inside = extentOf(await run(2048, 2048))
    expect(inside).toBeGreaterThan(140)
    const otherExtents = [extentOf(await run(20000, 20000)), extentOf(await run(-9000, -9000)), extentOf(await run(2048, 2048, true))]
    for (const extent of otherExtents) expect(Math.abs(extent / inside - 1)).toBeLessThan(0.05)
  })
})
