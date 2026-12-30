import { describe, expect, it } from 'vitest'
import type { GraphSimulationConfig } from '@cosmos.gl/graph'
import { createContractSimulation, type ContractSimulation } from '../simulation-contract'

const config: GraphSimulationConfig = {
  spaceSize: 4096,
  rescalePositions: false,
  simulationGravity: 0.5,
  simulationRepulsion: 0.1,
  simulationLinkSpring: 0,
  simulationFriction: 0.7,
}

const positions = Float32Array.of(1000, 1000, 3000, 1000, 1000, 3000, 3000, 3000)

function setPositions (simulation: ContractSimulation, value: Float32Array): void {
  simulation.setPointPositions(value)
  simulation.applyData()
}

type Tracker = ReturnType<ContractSimulation['trackPoints']>

function readPositions (tracker: Tracker): Promise<ReadonlyMap<number, [number, number]> | null> {
  return tracker.positionsAsync!()
}

describe('point trackers on a standalone simulation', () => {
  it('reports the current coordinates as a map and in index order', async () => {
    const simulation = createContractSimulation(config)
    try {
      setPositions(simulation, positions.slice())
      await simulation.ready
      const tracker = simulation.trackPoints([2, 0])
      simulation.step()
      const snapshot = await simulation.getPointPositionsAsync()
      const map = await readPositions(tracker)
      expect(tracker.indices).toEqual([2, 0])
      expect([...map!.keys()]).toEqual([2, 0])
      expect(map!.get(2)).toEqual([snapshot[4], snapshot[5]])
      expect(map!.get(0)).toEqual([snapshot[0], snapshot[1]])
      expect(tracker.positionsArray()).toEqual([snapshot[4], snapshot[5], snapshot[0], snapshot[1]])
    } finally {
      simulation.destroy()
    }
  })

  it('changes or disposes one tracker without affecting another', async () => {
    const simulation = createContractSimulation(config)
    try {
      setPositions(simulation, positions.slice())
      await simulation.ready
      const first = simulation.trackPoints([0])
      const second = simulation.trackPoints([2, 3])
      expect(second).not.toBe(first)
      simulation.step()
      expect([...(await readPositions(first))!.keys()]).toEqual([0])
      expect([...(await readPositions(second))!.keys()]).toEqual([2, 3])

      simulation.step()
      const oldSet = readPositions(first)
      first.setIndices([1])
      await expect(oldSet).resolves.toBeNull()
      const snapshot = await simulation.getPointPositionsAsync()
      expect((await readPositions(first))!.get(1)).toEqual([snapshot[2], snapshot[3]])
      expect([...(await readPositions(second))!.keys()]).toEqual([2, 3])

      first.destroy()
      simulation.step()
      expect((await readPositions(first))!.size).toBe(0)
      expect(first.positionsArray()).toEqual([])
      expect([...(await readPositions(second))!.keys()]).toEqual([2, 3])
    } finally {
      simulation.destroy()
    }
  })

  it('starts tracking after the device is ready and stops when the simulation is destroyed', async () => {
    const simulation = createContractSimulation(config)
    try {
      const tracker = simulation.trackPoints([1])
      const discarded = simulation.trackPoints([0])
      discarded.destroy()
      discarded.destroy()
      expect(tracker.positions().size).toBe(0)

      setPositions(simulation, positions.slice())
      await simulation.ready
      simulation.step()
      const snapshot = await simulation.getPointPositionsAsync()
      expect((await readPositions(tracker))!.get(1)).toEqual([snapshot[2], snapshot[3]])
      expect(discarded.positions().size).toBe(0)
      expect(discarded.positionsArray()).toEqual([])

      simulation.destroy()
      expect(tracker.positions().size).toBe(0)
      const late = simulation.trackPoints([0])
      expect(late.positions().size).toBe(0)
      expect(late.positionsArray()).toEqual([])
    } finally {
      simulation.destroy()
    }
  })

  it('follows indices as the point count grows and shrinks', async () => {
    const simulation = createContractSimulation(config)
    try {
      setPositions(simulation, positions.slice())
      await simulation.ready
      const tracker = simulation.trackPoints([0, 5])
      expect([...(await readPositions(tracker))!.keys()]).toEqual([0])

      setPositions(simulation, Float32Array.of(...positions, 500, 500, 2000, 2000))
      expect((await readPositions(tracker))!.get(5)).toEqual([2000, 2000])
      expect(tracker.positionsArray()).toEqual([1000, 1000, 2000, 2000])

      setPositions(simulation, Float32Array.of(1000, 1000, 3000, 1000))
      expect([...(await readPositions(tracker))!.keys()]).toEqual([0])
      expect(tracker.positionsArray()).toEqual([1000, 1000, NaN, NaN])
    } finally {
      simulation.destroy()
    }
  })

  it('accepts an empty set and follows indices supplied later', async () => {
    const simulation = createContractSimulation(config)
    try {
      setPositions(simulation, positions.slice())
      await simulation.ready
      const tracker = simulation.trackPoints([0, 1])
      simulation.step()
      tracker.setIndices([])
      expect(tracker.positions().size).toBe(0)
      expect(tracker.positionsArray()).toEqual([])

      tracker.setIndices([3])
      const snapshot = await simulation.getPointPositionsAsync()
      expect((await readPositions(tracker))!.get(3)).toEqual([snapshot[6], snapshot[7]])
      tracker.setIndices(tracker.indices)
      expect((await readPositions(tracker))!.get(3)).toEqual([snapshot[6], snapshot[7]])

      const empty = simulation.trackPoints([])
      expect(empty.positions().size).toBe(0)
      empty.setIndices([2])
      expect((await readPositions(empty))!.get(2)).toEqual([snapshot[4], snapshot[5]])
    } finally {
      simulation.destroy()
    }
  })
})

describe('non-blocking reads on a standalone simulation', () => {
  it('collects the last tracker copy after the simulation stops stepping', async () => {
    const simulation = createContractSimulation(config)
    try {
      setPositions(simulation, positions.slice())
      await simulation.ready
      const tracker = simulation.trackPoints([0])
      const read = (): [number, number] | undefined => tracker.positions({ nonBlocking: true }).get(0)
      await expect.poll(read).toEqual([positions[0], positions[1]])
      for (let i = 0; i < 3; i += 1) {
        simulation.step()
        read()
      }
      const final = (await simulation.getPointPositionsAsync()).slice(0, 2)
      expect(final).not.toEqual(positions.slice(0, 2))
      await expect.poll(read).toEqual([...final])
    } finally {
      simulation.destroy()
    }
  })

  it('reads the updated cluster centroids after a simulation step', async () => {
    const simulation = createContractSimulation(config)
    try {
      simulation.setPointClusters([0, 0, 1, 1])
      setPositions(simulation, positions.slice())
      await simulation.ready
      const read = (): readonly number[] => simulation.getClusterPositions({ nonBlocking: true })
      await expect.poll(read).toEqual([2000, 1000, 2000, 3000])
      simulation.step()
      const xy = await simulation.getPointPositionsAsync()
      const centroids = [
        (xy[0]! + xy[2]!) / 2, (xy[1]! + xy[3]!) / 2,
        (xy[4]! + xy[6]!) / 2, (xy[5]! + xy[7]!) / 2,
      ]
      expect(centroids).not.toEqual([2000, 1000, 2000, 3000])
      await expect.poll(() => read().map((value, i) => value - centroids[i]!)).toEqual(centroids.map(() => expect.closeTo(0, 3)))
    } finally {
      simulation.destroy()
    }
  })
})

/**
 * A non-blocking read may be behind on coordinates, never on which points exist.
 * Every scenario starts the same way: a paused simulation, a tracker that has a
 * cache, and a copy of the old point list in flight.
 */
describe('non-blocking reads when the point list changes', () => {
  const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 20) })
  const maxPolls = 1000

  const withCopyInFlight = async (
    positions: Float32Array,
    indices: number[],
    run: (simulation: ContractSimulation, read: () => ReadonlyMap<number, [number, number]>) => Promise<void>
  ): Promise<void> => {
    const simulation = createContractSimulation(config)
    try {
      setPositions(simulation, positions.slice())
      await simulation.ready
      simulation.pause()
      const tracker = simulation.trackPoints(indices)
      const read = (): ReadonlyMap<number, [number, number]> => tracker.positions({ nonBlocking: true })
      const initial = await readPositions(tracker)
      expect(initial).not.toBeNull()
      await expect.poll(read).toEqual(initial)
      simulation.setPointPosition(0, 1500, 1500)
      read() // issues a copy of the list as it is now
      await run(simulation, read)
    } finally {
      simulation.destroy()
    }
  }

  /** Reads until `isDone`, checking every map on the way. */
  const readUntil = async (
    read: () => ReadonlyMap<number, [number, number]>,
    isDone: (tracked: ReadonlyMap<number, [number, number]>) => boolean,
    check: (tracked: ReadonlyMap<number, [number, number]>) => void
  ): Promise<ReadonlyMap<number, [number, number]>> => {
    let tracked = read()
    check(tracked)
    for (let i = 0; i < maxPolls && !isDone(tracked); i += 1) {
      await tick()
      tracked = read()
      check(tracked)
    }
    return tracked
  }

  it('a point past a smaller count is gone from the first read', async () => {
    await withCopyInFlight(positions, [0, 3], async (simulation, read) => {
      simulation.setPointPositions(new Float32Array([100, 100, 200, 200]))
      simulation.applyData()
      const first = read()
      expect(first.has(3)).toBe(false)
      expect(first.has(0)).toBe(true)
      const settled = await readUntil(read, (tracked) => tracked.get(0)?.[0] === 100, (tracked) => {
        expect(tracked.has(3)).toBe(false)
      })
      expect([...settled.entries()]).toEqual([[0, [100, 100]]])
    })
  })

  it('a point removed with NaN is gone from the first read', async () => {
    await withCopyInFlight(positions, [0, 3], async (simulation, read) => {
      simulation.setPointPositions(new Float32Array([1000, 1000, 3000, 1000, 1000, 3000, NaN, NaN]))
      simulation.applyData()
      expect([...read().keys()]).toEqual([0])
    })
  })

  it('a point that appears is not reported before its position has been read', async () => {
    await withCopyInFlight(positions, [0, 5], async (simulation, read) => {
      simulation.setPointPositions(new Float32Array([...positions, 500, 500, 700, 700]))
      simulation.applyData()
      expect(read().has(5)).toBe(false)
      const settled = await readUntil(read, (tracked) => tracked.has(5), (tracked) => {
        // Never the zeros an index past the old count gathered
        if (tracked.has(5)) expect(tracked.get(5)).toEqual([700, 700])
      })
      expect(settled.get(5)).toEqual([700, 700])
    })
  })

  it('a revived point is not reported before its position has been read', async () => {
    await withCopyInFlight(new Float32Array([1000, 1000, NaN, NaN, 1000, 3000, 3000, 3000]), [0, 1], async (simulation, read) => {
      simulation.setPointPositions(new Float32Array([1000, 1000, 2500, 2600, 1000, 3000, 3000, 3000]))
      simulation.applyData()
      expect(read().has(1)).toBe(false)
      const settled = await readUntil(read, (tracked) => tracked.has(1), (tracked) => {
        if (tracked.has(1)) expect(tracked.get(1)).toEqual([2500, 2600])
      })
      expect(settled.get(1)).toEqual([2500, 2600])
    })
  })

  it('one point revived and another removed, the count unchanged', async () => {
    await withCopyInFlight(new Float32Array([1000, 1000, NaN, NaN, 1000, 3000, 3000, 3000]), [1, 2], async (simulation, read) => {
      simulation.setPointPositions(new Float32Array([1000, 1000, 2500, 2600, NaN, NaN, 3000, 3000]))
      simulation.applyData()
      expect([...read().keys()]).toEqual([])
      const settled = await readUntil(read, (tracked) => tracked.has(1), (tracked) => {
        expect(tracked.has(2)).toBe(false)
        if (tracked.has(1)) expect(tracked.get(1)).toEqual([2500, 2600])
      })
      expect([...settled.entries()]).toEqual([[1, [2500, 2600]]])
    })
  })

  it('no points left: every read is empty', async () => {
    await withCopyInFlight(positions, [0, 3], async (simulation, read) => {
      simulation.setPointPositions(new Float32Array(0))
      simulation.applyData()
      expect(read().size).toBe(0)
      await tick()
      expect(read().size).toBe(0)
    })
  })

  it('new coordinates for the same points keep the reads advancing', async () => {
    await withCopyInFlight(positions, [1], async (simulation, read) => {
      // An application that sends every frame its own layout: same points, new coordinates.
      // A copy in flight is still a copy of this point list.
      let latest = read().get(1)
      for (let i = 1; i <= maxPolls && latest?.[0] === 3000; i += 1) {
        const moved = new Float32Array(positions)
        moved[2] = 3000 + i
        simulation.setPointPositions(moved)
        simulation.applyData()
        await tick()
        latest = read().get(1)
      }
      expect(latest?.[0]).toBeGreaterThan(3000)
    })
  })
})
