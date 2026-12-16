import { describe, it, expect } from 'vitest'
import { luma, type Device } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'

import { Graph, GraphSimulation, type GraphConfig } from '@cosmos.gl/graph'

/**
 * WebGL point trackers, non-blocking reads, and standalone simulation coverage.
 */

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

const createHeadlessGraph = async (positions: Float32Array = POSITIONS): Promise<Graph> => {
  const graph = new Graph(null, SIMULATION_CONFIG)
  graph.setPointPositions(positions)
  graph.render()
  await graph.ready
  return graph
}

/** Lets the GPU pass a fence between steps. */
const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 20) })
// How long a poll waits for a non-blocking copy to land: a generous 20 s of ticks. The
// suite's files run in parallel in one SwiftShader process, so a fence can sit behind
// another file's burst of steps for seconds; the mechanism under test is that the copy
// lands at all, not how soon. A loop that finds what it waits for leaves at once.
const MAX_POLLS = 1000

const createSimulation = async (): Promise<GraphSimulation> => {
  const simulation = new GraphSimulation(SIMULATION_CONFIG)
  simulation.setPointPositions(POSITIONS.slice())
  simulation.applyData()
  await simulation.ready
  return simulation
}

it('invalidates a pending Graph tracker read as soon as a replacement layout is set', async () => {
  const graph = await createHeadlessGraph()
  try {
    graph.trackPointPositionsByIndices([0])
    graph.step()
    const pending = graph.getTrackedPointPositionsMapAsync()
    graph.setPointPositions(POSITIONS.slice())
    await expect(pending).resolves.toBeNull()
  } finally {
    graph.destroy()
  }
})

describe('non-blocking reads while the set or the data changes', () => {
  it('a set changed while a copy is in flight reports only the new points', async () => {
    const simulation = await createSimulation()
    try {
      const tracker = simulation.trackPoints([0])
      tracker.positions({ nonBlocking: true })
      simulation.step()
      tracker.positions({ nonBlocking: true }) // issues a copy of point 0
      tracker.setIndices([2, 3])
      simulation.step()
      const snapshot = simulation.getPointPositionsArray()
      let tracked = tracker.positions({ nonBlocking: true })
      expect([...tracked.keys()]).toEqual([2, 3])
      for (let i = 0; i < MAX_POLLS && tracked.get(2)?.[0] !== snapshot[4]; i += 1) {
        await tick()
        tracked = tracker.positions({ nonBlocking: true })
      }
      expect(tracked.get(2)).toEqual([snapshot[4], snapshot[5]])
      expect(tracked.get(3)).toEqual([snapshot[6], snapshot[7]])
    } finally {
      simulation.destroy()
    }
  })
})

it('a blocking read reports a newly added point while a copy is pending', async () => {
  const simulation = await createSimulation()
  try {
    simulation.pause()
    const tracker = simulation.trackPoints([0, 5])
    tracker.positions({ nonBlocking: true })
    simulation.setPointPosition(0, 1500, 1500)
    tracker.positions({ nonBlocking: true })
    simulation.setPointPositions(Float32Array.of(...POSITIONS, 500, 500, 700, 700))
    simulation.applyData()

    // The non-blocking read trims its old cache. A blocking read must obtain fresh data.
    expect(tracker.positions({ nonBlocking: true }).has(5)).toBe(false)
    expect(tracker.positions().get(5)).toEqual([700, 700])
  } finally {
    simulation.destroy()
  }
})

describe('non-blocking reads on a graph that owns a canvas', () => {
  /** A graph with nothing to animate: its render loop is idle unless something asks for a frame. */
  const createCanvasGraph = async (config: GraphConfig): Promise<{ graph: Graph; destroy: () => void }> => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const graph = new Graph(div, { ...SIMULATION_CONFIG, enableSimulation: false, fitViewOnInit: false, ...config })
    graph.setPointPositions(POSITIONS)
    graph.render()
    await graph.ready
    return { graph, destroy: (): void => { graph.destroy(); div.remove() } }
  }

  /** Moves point 0 and reads it without blocking until the read reports the move. */
  const readsCatchUp = async (graph: Graph): Promise<[number, number] | undefined> => {
    graph.trackPointPositionsByIndices([0])
    const start = graph.getPointPositions()
    expect(graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(0)).toEqual([start[0], start[1]])
    graph.setPointPosition(0, 2222, 3333)
    // Let the frame the move asked for pass, so the loop is idle when the read comes
    for (let i = 0; i < 5; i += 1) await tick()
    let latest = graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(0)
    // The read returns what it has: the move arrives with a later one
    expect(latest).toEqual([start[0], start[1]])
    for (let i = 0; i < MAX_POLLS && latest?.[0] !== 2222; i += 1) {
      await tick()
      latest = graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(0)
    }
    return latest
  }

  it('returns the cached position until the frame-scheduled copy completes', async () => {
    const { graph, destroy } = await createCanvasGraph({})
    try {
      expect(await readsCatchUp(graph)).toEqual([2222, 3333])
    } finally {
      destroy()
    }
  })

  it('a copy issued by one frame and collected after the point list grew does not report the new point at the origin', async () => {
    const { graph, destroy } = await createCanvasGraph({ rescalePositions: false })
    const frame = (): Promise<void> => new Promise((resolve) => { requestAnimationFrame(() => resolve()) })
    try {
      graph.trackPointPositionsByIndices([0, 5])
      graph.getTrackedPointPositionsMap({ nonBlocking: true })
      graph.setPointPosition(0, 1500, 1500)
      for (let i = 0; i < 5; i += 1) await tick()
      // The read asks for a frame; the end of that frame issues a copy of the four points
      graph.getTrackedPointPositionsMap({ nonBlocking: true })
      await frame()
      graph.setPointPositions(new Float32Array([...POSITIONS, 500, 500, 700, 700]))
      graph.render()
      // Every frame from here on collects first: none may decode that copy under the new list
      for (let i = 0; i < 20; i += 1) {
        await frame()
        const point = graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(5)
        if (point) expect(point).toEqual([700, 700])
      }
      expect(graph.getTrackedPointPositionsMap({ nonBlocking: true }).get(5)).toEqual([700, 700])
    } finally {
      destroy()
    }
  })
})

/**
 * A host sharing its device leaves its own GL state behind. These two settings
 * silently drop a draw, so a read that draws between steps must not inherit them.
 */
const HOST_STATES: [name: string, parameters: Record<string, unknown>][] = [
  ['a scissor', { scissorTest: true, scissor: [0, 0, 0, 0] }],
  ['a color mask', { colorMask: [false, false, false, false] }],
]

describe('reads between steps on a shared device', () => {
  for (const [name, parameters] of HOST_STATES) {
    const withSharedDevice = async (
      run: (simulation: GraphSimulation, leaveHostState: () => void) => void
    ): Promise<void> => {
      const canvas = document.createElement('canvas')
      const device = await luma.createDevice({ type: 'webgl', adapters: [webgl2Adapter], createCanvasContext: { canvas } })
      const simulation = new GraphSimulation(SIMULATION_CONFIG, Promise.resolve(device))
      simulation.setPointPositions(POSITIONS)
      simulation.setPointClusters([0, 0, 1, 1])
      simulation.applyData()
      await simulation.ready
      try {
        run(simulation, () => {
          (device as Device & { setParametersWebGL: (parameters: Record<string, unknown>) => void }).setParametersWebGL(parameters)
        })
      } finally {
        simulation.destroy()
        device.canvasContext?.destroy()
        device.destroy()
      }
    }

    it(`a new tracker reads its points when the host left ${name}`, async () => {
      await withSharedDevice((simulation, leaveHostState) => {
        for (let i = 0; i < 3; i += 1) simulation.step()
        const snapshot = simulation.getPointPositionsArray()
        leaveHostState()
        const tracker = simulation.trackPoints([0, 2])
        expect(tracker.positions().get(0)).toEqual([snapshot[0], snapshot[1]])
        expect(tracker.positions().get(2)).toEqual([snapshot[4], snapshot[5]])
      })
    })

    it(`a tracker given another set reads the new points when the host left ${name}`, async () => {
      await withSharedDevice((simulation, leaveHostState) => {
        const tracker = simulation.trackPoints([0])
        for (let i = 0; i < 3; i += 1) simulation.step()
        const snapshot = simulation.getPointPositionsArray()
        expect(tracker.positions().get(0)).toEqual([snapshot[0], snapshot[1]])
        leaveHostState()
        tracker.setIndices([1])
        expect(tracker.positions().get(1)).toEqual([snapshot[2], snapshot[3]])
      })
    })

    it(`a cluster read sees a point moved between steps when the host left ${name}`, async () => {
      await withSharedDevice((simulation, leaveHostState) => {
        for (let i = 0; i < 3; i += 1) simulation.step()
        simulation.pause()
        simulation.setPointPosition(0, 500, 500)
        const snapshot = simulation.getPointPositionsArray()
        leaveHostState()
        const clusters = simulation.getClusterPositions()
        expect(clusters[0]).toBeCloseTo(((snapshot[0] as number) + (snapshot[2] as number)) / 2, 1)
        expect(clusters[1]).toBeCloseTo(((snapshot[1] as number) + (snapshot[3] as number)) / 2, 1)
      })
    })
  }
})
