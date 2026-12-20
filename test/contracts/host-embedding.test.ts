import { describe, expect, it, vi } from 'vitest'
import type { Graph, GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createContractDevice } from '../host-target'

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

const createHeadlessGraph = async (
  config: GraphConfig = SIMULATION_CONFIG,
  positions: Float32Array = POSITIONS
): Promise<Graph<boolean>> => {
  const graph = createContractGraph(null, config)
  graph.setPointPositions(positions.slice())
  graph.render()
  await graph.ready
  return graph
}

describe('headless lifecycle', () => {
  it('applies queued headless data and steps before ready resolves', async () => {
    const graph = createContractGraph(null, { ...SIMULATION_CONFIG, rescalePositions: false })
    try {
      expect(graph.isReady).toBe(false)
      const positionsAtReady = graph.ready.then(() => graph.getPointPositionsAsync())
      graph.setPointPositions(POSITIONS.slice())
      graph.render()
      for (let i = 0; i < 20; i += 1) graph.step()
      const after = await positionsAtReady
      expect(after.length).toBe(POSITIONS.length)
      for (let index = 0; index < POSITIONS.length; index += 2) {
        const dx = (after[index] as number) - (POSITIONS[index] as number)
        const dy = (after[index + 1] as number) - (POSITIONS[index + 1] as number)
        expect(Math.hypot(dx, dy)).toBeGreaterThan(1)
      }
      for (const value of after) {
        expect(Number.isFinite(value)).toBe(true)
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThanOrEqual(4096)
      }
    } finally {
      graph.destroy()
    }
  })

  it('fires onSimulationEnd from step() — no render loop performs the alpha-floor check', async () => {
    const onSimulationEnd = vi.fn()
    const graph = await createHeadlessGraph({ ...SIMULATION_CONFIG, simulationDecay: 50, onSimulationEnd })
    try {
      let steps = 0
      while (graph.isSimulationRunning && steps < 2000) {
        graph.step()
        steps += 1
      }
      expect(graph.isSimulationRunning).toBe(false)
      expect(onSimulationEnd).toHaveBeenCalledTimes(1)
      expect(graph.progress).toBe(1)
    } finally {
      graph.destroy()
    }
  })
})

describe('headless queries', () => {
  it('samples points after a headless host sets its viewport', async () => {
    const graph = await createHeadlessGraph(
      { spaceSize: 4096, enableSimulation: false, rescalePositions: false },
      new Float32Array([2048, 2048])
    )
    try {
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      const options = { nonBlocking: true }
      expect(graph.getSampledPoints(options).indices).toEqual([])
      await expect.poll(() => graph.getSampledPoints(options)).toEqual({ indices: [0], positions: [2048, 2048] })
    } finally {
      graph.destroy()
    }
  })

  it('an absent (NaN) point reads back as NaN after stepping', async () => {
    const positions = new Float32Array([1000, 1000, NaN, NaN, 3000, 3000])
    const graph = await createHeadlessGraph(SIMULATION_CONFIG, positions)
    try {
      graph.step()
      const snapshot = await graph.getPointPositionsAsync()
      expect(Number.isNaN(snapshot[2])).toBe(true)
      expect(Number.isNaN(snapshot[3])).toBe(true)
      expect(Number.isFinite(snapshot[0])).toBe(true)
      expect(Number.isFinite(snapshot[4])).toBe(true)
    } finally {
      graph.destroy()
    }
  })

  it('reuses a supplied snapshot destination and leaves its extra values untouched', async () => {
    const graph = await createHeadlessGraph({ enableSimulation: false, rescalePositions: false })
    try {
      const destination = new Float32Array(POSITIONS.length + 2).fill(-1)
      expect(await graph.getPointPositionsAsync(destination)).toBe(destination)
      expect(Array.from(destination)).toEqual([...POSITIONS, -1, -1])
      expect(await graph.getPointPositionsAsync(new Float32Array(2))).toEqual(POSITIONS)
    } finally {
      graph.destroy()
    }
  })

  it('captures the current positions before an immediate step on a ready graph', async () => {
    const graph = await createHeadlessGraph({ ...SIMULATION_CONFIG, rescalePositions: false })
    try {
      const before = graph.getPointPositionsAsync()
      graph.step()
      expect(await before).toEqual(POSITIONS)
      expect(await graph.getPointPositionsAsync()).not.toEqual(POSITIONS)
    } finally {
      graph.destroy()
    }
  })

  it('getPointPositionsAsync returns empty when the point count changed mid-flight, texture size or not', async () => {
    // Four points: a 2×2 texture
    const graph = await createHeadlessGraph()
    try {
      graph.step()
      const snapshot = graph.getPointPositionsAsync()
      // Three points still fit the 2×2 texture: only the count tells the datasets apart
      graph.setPointPositions(new Float32Array([1000, 1000, 3000, 1000, 1000, 3000]))
      graph.render()
      expect((await snapshot).length).toBe(0)
      // The next read describes the new dataset
      expect((await graph.getPointPositionsAsync()).length).toBe(6)
    } finally {
      graph.destroy()
    }
  })
})

it('keeps headless area reads across weight edits and discards them after layout changes or destruction', async () => {
  const { device, destroy } = await createContractDevice()
  const graph = createContractGraph(null, {
    spaceSize: 128,
    rescalePositions: false,
    pixelRatio: 1,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
  }, Promise.resolve(device))
  const all = (): Promise<number[] | null> => graph.findPointsInPolygonAsync([[0, 0], [128, 0], [128, 128], [0, 128]])
  const second = (): Promise<number[] | null> => graph.findPointsInRectAsync([[100, 68], [92, 60]])
  try {
    graph.setPointPositions(Float32Array.of(32, 64, 96, 64))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(undefined, 0)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    const shortPolygon = graph.findPointsInPolygonAsync([[32, 64], [96, 64]])
    expect(await Promise.all([second(), all(), shortPolygon])).toEqual([[1], [0, 1], []])

    // Each overlapping read must use the camera active when it was requested.
    const originalView = all()
    graph.setViewTransform({ k: 1, x: 64, y: 0 }, [128, 128])
    expect(await Promise.all([originalView, second()])).toEqual([[0, 1], [0]])
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])

    const beforeLayout = all()
    graph.setPointPositions(Float32Array.of(32, 64, 96, 64, 64, 96))
    graph.render(undefined, 0)
    await expect(beforeLayout).resolves.toBeNull()
    expect(await all()).toEqual([0, 1, 2])

    const beforeLinks = second()
    graph.setLinks(Float32Array.of(1, 2))
    graph.render(undefined, 0)
    await expect(beforeLinks).resolves.toBeNull()
    expect(await second()).toEqual([1])

    const beforeGraphWeight = second()
    graph.setLinkStrength(Float32Array.of(0.5))
    graph.render(undefined, 0)
    const afterGraphWeight = await beforeGraphWeight

    const beforeSimulationWeight = second()
    graph.simulation.setLinkStrength(Float32Array.of(0.25))
    graph.simulation.applyData()
    expect([afterGraphWeight, await beforeSimulationWeight]).toEqual([[1], [1]])

    const beforeDestroy = all()
    graph.destroy()
    await expect(beforeDestroy).resolves.toBeNull()
    expect(device.isLost).toBe(false)
  } finally {
    graph.destroy()
    destroy()
  }
})

describe('sparse updates and pinning', () => {
  it('setPointPosition moves a point immediately and skips absent points', async () => {
    const positions = new Float32Array([1000, 1000, NaN, NaN, 3000, 3000])
    const graph = await createHeadlessGraph(SIMULATION_CONFIG, positions)
    try {
      graph.setPointPosition(0, 2000, 2100)
      const snapshot = await graph.getPointPositionsAsync()
      expect(snapshot[0]).toBe(2000)
      expect(snapshot[1]).toBe(2100)

      // An absent point is not a valid target: it must stay absent
      graph.setPointPosition(1, 500, 500)
      const after = await graph.getPointPositionsAsync()
      expect(Number.isNaN(after[2])).toBe(true)
      expect(Number.isNaN(after[3])).toBe(true)
    } finally {
      graph.destroy()
    }
  })

  it('rejects a mismatched indices/positions pair without editing points', async () => {
    const graph = await createHeadlessGraph()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const before = await graph.getPointPositionsAsync()
      graph.setPointPositionsByIndices([0, 1], [1, 2])
      expect(await graph.getPointPositionsAsync()).toEqual(before)
    } finally {
      warn.mockRestore()
      graph.destroy()
    }
  })

  it('a pinned point holds its position through simulation steps; unpinning releases it', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.setPinnedPoint(0, true)
      expect(graph.isPointPinned(0)).toBe(true)
      graph.setPointPosition(0, 3500, 3500)
      for (let i = 0; i < 30; i += 1) graph.step()
      const pinned = await graph.getPointPositionsAsync()
      expect(pinned[0]).toBeCloseTo(3500, 3)
      expect(pinned[1]).toBeCloseTo(3500, 3)

      graph.setPinnedPoint(0, false)
      expect(graph.isPointPinned(0)).toBe(false)
      for (let i = 0; i < 30; i += 1) graph.step()
      const released = await graph.getPointPositionsAsync()
      const distance = Math.hypot((released[0] as number) - 3500, (released[1] as number) - 3500)
      expect(distance).toBeGreaterThan(1)
    } finally {
      graph.destroy()
    }
  })
})

describe('host view injection', () => {
  it('setViewTransform drives spaceToScreenPosition by the documented formula', async () => {
    const graph = await createHeadlessGraph()
    try {
      const k = 2
      const x = 10
      const y = 20
      const w = 800
      const h = 600
      // The world origin: the centre of the default 4096 space
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k, x, y }, [w, h])

      const [screenX, screenY] = graph.spaceToScreenPosition([100, 100])
      expect(screenX).toBeCloseTo(k * (100 - ox + w / 2) + x, 3)
      expect(screenY).toBeCloseTo(k * (oy - 100 + h / 2) + y, 3)
      expect(graph.getZoomLevel()).toBe(k)
    } finally {
      graph.destroy()
    }
  })

  it('space → screen is an exact translation by the live world origin, through a spaceSize change', async () => {
    const graph = await createHeadlessGraph()
    try {
      const k = 1.5
      const x = 10
      const y = 20
      const w = 800
      const h = 600
      graph.setViewTransform({ k, x, y }, [w, h])
      // Whole space units land on exact screen values: the map is a plain translation with
      // nothing to round (an interpolating screen-wide scale would round 1393 in both axes)
      expect(graph.spaceToScreenPosition([1393, 1393])).toEqual([k * (1393 - 2048 + w / 2) + x, k * (2048 - 1393 + h / 2) + y])

      // A headless graph has no canvas to re-measure, and the host keeps its view — but the
      // new origin must reach space → screen as it reaches screen → space and the shaders
      // (spaceSize is used as given: origin 3000)
      graph.setConfigPartial({ spaceSize: 6000 })
      expect(graph.spaceToScreenPosition([3500, 2000])).toEqual([k * (3500 - 3000 + w / 2) + x, k * (3000 - 2000 + h / 2) + y])
      const [backX, backY] = graph.spaceToScreenPosition(graph.screenToSpacePosition([0, 0]))
      expect(backX).toBeCloseTo(0, 6)
      expect(backY).toBeCloseTo(0, 6)
    } finally {
      graph.destroy()
    }
  })
})

describe('external frame scheduling', () => {
  it('enableRenderLoop: false + renderOneFrame drives a canvas-owning graph to completion', async () => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const onSimulationEnd = vi.fn()
    const graph = createContractGraph(div, {
      ...SIMULATION_CONFIG,
      simulationDecay: 50,
      enableRenderLoop: false,
      fitViewOnInit: false,
      onSimulationEnd,
    })
    graph.setPointPositions(POSITIONS.slice())
    graph.render()
    await graph.ready
    try {
      let frames = 0
      while (graph.isSimulationRunning && frames < 2000) {
        graph.renderOneFrame()
        frames += 1
      }
      expect(graph.isSimulationRunning).toBe(false)
      expect(onSimulationEnd).toHaveBeenCalledTimes(1)
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})

/**
 * A removed point fades out in place. Its former coordinates can overlap a
 * live point, so collision must check whether the point is still present.
 */
describe('collision skips removed points', () => {
  it('a removed point does not push the live points that overlap where it was', async () => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const ended = vi.fn()
    const graph = createContractGraph(div, {
      spaceSize: 4096,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
      // Collision is the only force: nothing else can move point 0.
      simulationGravity: 0,
      simulationCenter: 0,
      simulationRepulsion: 0,
      simulationLinkSpring: 0,
      simulationCollision: 1,
      simulationCollisionPadding: 1,
      simulationDecay: 100000,
      onTransitionEnd: ended,
    })
    try {
      // Point 1 starts clear of point 0 (contact distance 22).
      graph.setPointPositions(new Float32Array([2000, 2000, 2030, 2000, 3000, 3000]))
      graph.setPointSizes(new Float32Array([20, 20, 20]))
      graph.render(1, 0)
      await graph.ready
      graph.pause()
      // Overlap point 1 with point 0 while paused, then remove it with a fade.
      graph.setPointPosition(1, 2010, 2000)
      expect(Array.from((await graph.getPointPositionsAsync()).slice(0, 4))).toEqual([2000, 2000, 2010, 2000])
      graph.setPointPositions(new Float32Array([2000, 2000, NaN, NaN, 3000, 3000]))
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        graph.render(undefined, 200)
        expect(ended).not.toHaveBeenCalled()
        time += 200
        graph.renderOneFrame()
        expect(ended.mock.calls).toEqual([[false]])
      } finally {
        clock.mockRestore()
      }

      const before = await graph.getPointPositionsAsync()
      expect(Array.from(before.slice(2, 4))).toEqual([NaN, NaN])
      for (let i = 0; i < 20; i += 1) graph.step()
      const after = await graph.getPointPositionsAsync()
      const moved = Math.hypot((after[0] as number) - (before[0] as number), (after[1] as number) - (before[1] as number))
      expect(moved).toBeLessThan(0.01)
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})

/**
 * These use a mounted Graph because a headless Graph snaps without animating.
 * Advance the transition clock from the test so edits always land mid-transition.
 */
describe('sparse writes during a position transition', () => {
  const MOVED = new Float32Array([1500, 1000, 3500, 1000, 1500, 3000, 3500, 3000])

  const withAnimatedGraph = async (
    config: GraphConfig,
    run: (graph: Graph<boolean>, frame: (elapsed: number) => void, endings: boolean[]) => Promise<void>
  ): Promise<void> => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const endings: boolean[] = []
    const graph = createContractGraph(div, {
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
      ...config,
      onTransitionEnd: (interrupted: boolean): void => {
        endings.push(interrupted)
        config.onTransitionEnd?.(interrupted)
      },
    })
    try {
      graph.setPointPositions(POSITIONS.slice())
      graph.render(undefined, 0)
      await graph.ready
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        await run(graph, elapsed => {
          time += elapsed
          graph.renderOneFrame()
        }, endings)
      } finally { clock.mockRestore() }
    } finally {
      graph.destroy()
      div.remove()
    }
  }
  const pointAt = async (graph: Graph<boolean>, index: number): Promise<[number, number]> => {
    const positions = await graph.getPointPositionsAsync()
    return [positions[index * 2] as number, positions[index * 2 + 1] as number]
  }

  it('a point moved mid-transition stays where it was put, and the others finish', async () => {
    await withAnimatedGraph({}, async (graph, frame, endings) => {
      graph.setPointPositions(MOVED.slice())
      graph.render(undefined, 400)
      frame(120)
      graph.setPointPosition(0, 2222, 3333)
      expect(await pointAt(graph, 0)).toEqual([2222, 3333])
      // The next frames blend source and target again: the write must be in both
      frame(80)
      expect(await pointAt(graph, 0)).toEqual([2222, 3333])

      frame(400)
      expect(endings).toEqual([false])
      expect(await pointAt(graph, 0)).toEqual([2222, 3333])
      expect(await pointAt(graph, 1)).toEqual([3500, 1000])
      expect(await pointAt(graph, 3)).toEqual([3500, 3000])
    })
  })

  it('a point moved from the onTransition callback stays too', async () => {
    let graphInCallback: Graph<boolean> | undefined
    let hasMoved = false
    await withAnimatedGraph({
      onTransition: (): void => {
        if (hasMoved || !graphInCallback) return
        hasMoved = true
        // This frame has already decided to blend: the blend must reproduce the write
        graphInCallback.setPointPosition(1, 2500, 2600)
      },
    }, async (graph, frame, endings) => {
      graphInCallback = graph
      graph.setPointPositions(MOVED.slice())
      graph.render(undefined, 400)
      frame(400)
      expect(endings).toEqual([false])
      expect(hasMoved).toBe(true)
      expect(await pointAt(graph, 1)).toEqual([2500, 2600])
      expect(await pointAt(graph, 0)).toEqual([1500, 1000])
    })
  })

  it('a point moved from onSimulationPause, which render() fires before the transition starts, stays', async () => {
    let graphInCallback: Graph<boolean> | undefined
    let pauses = 0
    await withAnimatedGraph({
      ...SIMULATION_CONFIG,
      enableSimulation: true,
      onSimulationPause: (): void => {
        pauses += 1
        // The textures of the coming transition are built, the cycle is not active yet
        graphInCallback?.setPointPosition(0, 2222, 3333)
      },
    }, async (graph, frame, endings) => {
      graphInCallback = graph
      expect(graph.isSimulationRunning).toBe(true)
      graph.setPointPositions(MOVED.slice())
      graph.render(undefined, 400)
      // A position transition pauses a running simulation: the callback has run
      expect(pauses).toBe(1)
      frame(400)
      expect(endings).toEqual([false])
      expect(await pointAt(graph, 0)).toEqual([2222, 3333])
      expect(await pointAt(graph, 1)).toEqual([3500, 1000])
    })
  })

  it('a point moved from onTransitionEnd(true), when a new cycle interrupts the old one, stays', async () => {
    const LATER = new Float32Array([1500, 1400, 3500, 1400, 1500, 3400, 3500, 3400])
    let graphInCallback: Graph<boolean> | undefined
    let interruptions = 0
    await withAnimatedGraph({
      onTransitionEnd: (interrupted: boolean): void => {
        if (!interrupted) return
        interruptions += 1
        // The old cycle is cleared, the new one is queued with its textures in place
        graphInCallback?.setPointPosition(0, 2222, 3333)
      },
    }, async (graph, frame, endings) => {
      graphInCallback = graph
      graph.setPointPositions(MOVED.slice())
      graph.render(undefined, 600)
      frame(120)
      graph.setPointPositions(LATER)
      graph.render(undefined, 300)
      // The first ending is the interruption; the second is the new cycle completing
      expect(endings).toEqual([true])
      expect(interruptions).toBe(1)
      frame(300)
      expect(endings).toEqual([true, false])
      expect(await pointAt(graph, 0)).toEqual([2222, 3333])
      expect(await pointAt(graph, 1)).toEqual([3500, 1400])
    })
  })

  it('a point that is fading out is not brought back by a write', async () => {
    await withAnimatedGraph({}, async (graph, frame, endings) => {
      graph.setPointPositions(new Float32Array([1500, 1000, 3500, 1000, NaN, NaN, 3500, 3000]))
      graph.render(undefined, 400)
      frame(120)
      graph.setPointPosition(2, 2222, 3333)
      frame(400)
      expect(endings).toEqual([false])
      expect(Number.isNaN((await pointAt(graph, 2))[0])).toBe(true)
      expect(await pointAt(graph, 1)).toEqual([3500, 1000])
    })
  })

  it('a point moved between setPointPositions and render ends on the new data', async () => {
    await withAnimatedGraph({}, async (graph, frame, endings) => {
      graph.setPointPositions(MOVED.slice())
      // The data update is applied by render(), after this write: it wins
      graph.setPointPosition(0, 2222, 3333)
      graph.render(undefined, 400)
      frame(400)
      expect(endings).toEqual([false])
      expect(await pointAt(graph, 0)).toEqual([1500, 1000])
    })
  })
})
