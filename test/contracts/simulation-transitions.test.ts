import { describe, expect, it, vi } from 'vitest'
import { TransitionEasing, type Graph, type GraphConfig } from '@cosmos.gl/graph'
import { observeCanvasFrames, waitForFrames } from '../canvas-frames'
import { createContractGraph } from '../graph-contract'

const config: GraphConfig = {
  enableRenderLoop: false,
  fitViewOnInit: false,
  rescalePositions: false,
  pixelRatio: 1,
  simulationGravity: 0.5,
  simulationCenter: 0,
  simulationLinkSpring: 0,
  simulationRepulsion: 0,
  transitionDuration: 0,
  pointDefaultSize: 12,
}
const positions = (): Float32Array => new Float32Array([2000, 2048, 2096, 2048, NaN, NaN])

function coolingConfig (events: string[]): GraphConfig {
  return {
    ...config,
    simulationGravity: 0,
    simulationCollision: 1,
    simulationCollisionRadius: 12,
    simulationDecay: 10,
    onSimulationTick: () => events.push('tick'),
    onSimulationEnd: () => events.push('end'),
  }
}

function mountedGraph (overrides?: GraphConfig): { host: HTMLDivElement; graph: Graph<boolean>; cleanup: () => void } {
  const host = document.createElement('div')
  host.style.cssText = 'width:320px;height:200px'
  document.body.append(host)
  const graph = createContractGraph(host, { ...config, ...overrides })
  graph.setPointPositions(positions())
  graph.setLinks(new Float32Array([0, 1]))
  graph.setPinnedPoints([0])
  graph.render(1, 0)
  graph.pause()
  return { host, graph, cleanup: (): void => { graph.destroy(); host.remove() } }
}

describe('Graph simulation and position transitions', () => {
  it.each([
    [0, false], [0.000999, false], [0.001, true],
  ] as const)('checks heat %s before an ordinary frame', async (heat, runsTick) => {
    const events: string[] = []
    const { graph, cleanup } = mountedGraph(coolingConfig(events))
    try {
      await graph.ready
      const before = Float32Array.of(80, 100, 90, 100)
      const separated = Float32Array.of(73, 100, 97, 100)
      graph.setPinnedPoints([])
      graph.setPointPositions(before, true)
      graph.render(heat, 0)
      graph.start(heat)
      graph.renderOneFrame()
      expect(events).toEqual(runsTick ? ['tick'] : ['end'])
      expect(graph.isSimulationRunning).toBe(runsTick)
      expect(await graph.getPointPositionsAsync()).toEqual(runsTick ? separated : before)

      // A tick crossing the floor ends on the next frame. Idle frames keep its last positions.
      graph.renderOneFrame()
      graph.renderOneFrame()
      expect(events).toEqual(runsTick ? ['tick', 'end'] : ['end'])
      expect(graph.isSimulationRunning).toBe(false)
      expect(await graph.getPointPositionsAsync()).toEqual(runsTick ? separated : before)
    } finally { cleanup() }
  })

  it.each(['manual canvas', 'automatic canvas', 'headless Graph'])('forces a cold step with %s', async driver => {
    const events: string[] = []
    const options = { ...coolingConfig(events), enableRenderLoop: driver !== 'manual canvas' }
    const container = document.createElement('div')
    container.style.cssText = 'width:120px;height:80px'
    document.body.append(container)
    const graph = createContractGraph(driver === 'headless Graph' ? null : container, options)
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(80, 100, 90, 100), true)
      graph.render(0, 0)
      graph.start(0)
      graph.step()
      expect(events).toEqual(driver === 'automatic canvas' ? ['tick'] : ['tick', 'end'])
      graph.renderOneFrame()
      expect(events).toEqual(['tick', 'end'])
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(73, 100, 97, 100))
      graph.step()
      expect(events).toEqual(['tick', 'end', 'tick'])
      expect(graph.isSimulationRunning).toBe(false)
    } finally { graph.destroy(); container.remove() }
  })

  it.each(['start', 'unpause'] as const)('preserves a position transition when %s is disabled', async method => {
    const events: string[] = []
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      transitionEasing: TransitionEasing.Linear,
      onTransitionStart: () => events.push('transition start'),
      onTransitionEnd: interrupted => events.push(interrupted ? 'interrupted' : 'completed'),
      onSimulationStart: () => events.push('simulation start'),
      onSimulationUnpause: () => events.push('unpause'),
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(90, 100), true)
      graph.render(0, 0)
      let now = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => now)
      graph.setPointPositions(Float32Array.of(110, 100), true)
      graph.render(0, 1000)
      for (const x of [90, 100]) {
        graph.renderOneFrame()
        graph[method]()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(x, 100))
        expect(events).toEqual(['transition start'])
        expect(graph.isSimulationRunning).toBe(false)
        now += 500
      }
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(110, 100))
      expect(events).toEqual(['transition start', 'completed'])
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it.each(['start', 'unpause'] as const)('respects %s from onSimulationPause before a position transition starts', async method => {
    const tick = vi.fn()
    const started = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick: tick, onTransitionStart: started })
    try {
      await graph.ready
      graph.setConfigPartial({ onSimulationPause: () => graph[method]() })
      graph.start()
      graph.setPointPositions(Float32Array.of(1990, 2048, 2106, 2048, NaN, NaN), true)
      graph.render(undefined, 1000)
      graph.renderOneFrame()
      expect(graph.isSimulationRunning).toBe(true)
      expect(tick).toHaveBeenCalledOnce()
      expect(started).not.toHaveBeenCalled()
    } finally { cleanup() }
  })

  it.each(['start', 'unpause', 'enable'] as const)('keeps a replacement layout paused when %s interrupts a transition', async method => {
    const target = Float32Array.of(1980, 2048, 2116, 2048, NaN, NaN)
    const { graph, cleanup } = mountedGraph({
      enableSimulation: method !== 'enable',
      onTransitionEnd: interrupted => {
        if (!interrupted) return
        graph.setPointPositions(target, true)
        graph.render(undefined, 1000)
      },
    })
    try {
      await graph.ready
      const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
      graph.setPointPositions(Float32Array.of(1990, 2048, 2106, 2048, NaN, NaN), true)
      graph.render(undefined, 1000)
      if (method === 'enable') graph.setConfigPartial({ enableSimulation: true })
      else graph[method]()
      expect(graph.isSimulationRunning).toBe(false)
      clock.mockReturnValue(2000)
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(target)
      graph.unpause()
      graph.renderOneFrame()
      expect((await graph.getPointPositionsAsync())[2]).toBeLessThan(target[2]!)
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it.each(['start', 'start and pause'])('respects %s in onTransitionEnd during simulation enable', async action => {
    const pause = action === 'start and pause'
    const events: string[] = []
    const tick = vi.fn()
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      onTransitionEnd: interrupted => {
        if (!interrupted) return
        if (pause) {
          graph.start()
          graph.pause()
        } else graph.start(0.25)
      },
      onSimulationStart: () => events.push('start'),
      onSimulationPause: () => events.push('pause'),
      onSimulationTick: tick,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(1990, 2048, 2106, 2048, NaN, NaN), true)
      graph.render(undefined, 1000)
      graph.setConfigPartial({ enableSimulation: true })
      expect(events).toEqual(pause ? ['start', 'pause'] : ['start'])
      expect(graph.isSimulationRunning).toBe(!pause)
      if (pause) graph.unpause()
      graph.renderOneFrame()
      expect(tick.mock.calls[0]?.[0]).toBeCloseTo(pause ? 1 : 0.25)
      expect((await graph.getPointPositionsAsync())[2]).toBeLessThan(2096)
    } finally { cleanup() }
  })

  it.each([false, true])('finishes position updates without a manual frame, headless: %s', async headless => {
    const host = document.createElement('div')
    host.style.cssText = 'width:320px;height:200px'
    document.body.append(host)
    const started = vi.fn()
    const ended = vi.fn()
    const graph = createContractGraph(headless ? null : host, {
      ...config,
      enableSimulation: false,
      enableRenderLoop: true,
      transitionDuration: 80,
      onTransitionStart: started,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      const canvas = host.querySelector('canvas')
      const frames = canvas ? observeCanvasFrames(graph.simulation.device!, canvas) : undefined
      try {
        const initial = Float32Array.of(90, 100)
        graph.setPointPositions(initial, true)
        graph.render()
        expect(await graph.getPointPositionsAsync()).toEqual(initial)
        expect(started).not.toHaveBeenCalled()
        expect(ended).not.toHaveBeenCalled()

        const target = Float32Array.of(110, 100)
        graph.setPointPositions(target, true)
        graph.render()
        if (frames) {
          expect(started).toHaveBeenCalledOnce()
          await expect.poll(() => ended.mock.calls).toEqual([[false]])
          await waitForFrames(4)
          const settled = frames.count
          expect(settled).toBeGreaterThan(0)
          await waitForFrames(4)
          expect(frames.count).toBe(settled)
        } else {
          expect(started).not.toHaveBeenCalled()
          expect(ended).not.toHaveBeenCalled()
        }
        expect(await graph.getPointPositionsAsync()).toEqual(target)
      } finally { frames?.restore() }
    } finally { graph.destroy(); host.remove() }
  })

  it('pauses once and uses the configured duration after a one-render override', async () => {
    const paused = vi.fn()
    const started = vi.fn()
    const ended = vi.fn()
    const { graph, cleanup } = mountedGraph({
      transitionDuration: 800,
      transitionEasing: TransitionEasing.Linear,
      onSimulationPause: paused,
      onTransitionStart: started,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      const initial = Float32Array.of(90, 100)
      graph.setPointPositions(initial, true)
      graph.render(undefined, 0)
      graph.unpause()
      expect(graph.isSimulationRunning).toBe(true)
      paused.mockClear()

      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        const first = Float32Array.of(110, 100)
        graph.setPointPositions(first, true)
        expect(started).not.toHaveBeenCalled()
        graph.render(undefined, 400)
        expect(await graph.getPointPositionsAsync()).toEqual(initial)
        expect(paused).toHaveBeenCalledOnce()
        expect(graph.isSimulationRunning).toBe(false)
        time += 200
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(100, 100))
        time += 200
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(first)
        expect(ended.mock.calls).toEqual([[false]])
        expect(graph.isSimulationRunning).toBe(false)

        const second = Float32Array.of(190, 100)
        graph.setPointPositions(second, true)
        graph.render()
        time += 400
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(150, 100))
        time += 400
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(second)
        expect(paused).toHaveBeenCalledOnce()
        expect(ended.mock.calls).toEqual([[false], [false]])
        expect(graph.isSimulationRunning).toBe(false)
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('interrupts the active position transition on clear and snaps the next layout', async () => {
    const started = vi.fn()
    const ended = vi.fn()
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      onTransitionStart: started,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(90, 100, 150, 100), true)
      graph.render(undefined, 1000)
      expect(ended).not.toHaveBeenCalled()

      graph.setPointPositions(new Float32Array())
      graph.setLinks(new Float32Array())
      graph.render()
      expect(await graph.getPointPositionsAsync()).toEqual(new Float32Array())
      expect(ended.mock.calls).toEqual([[true]])
      graph.renderOneFrame()
      expect(ended.mock.calls).toEqual([[true]])

      const refilled = Float32Array.of(200, 100)
      graph.setPointPositions(refilled, true)
      graph.render(undefined, 1000)
      expect(await graph.getPointPositionsAsync()).toEqual(refilled)
      expect(started).toHaveBeenCalledOnce()
    } finally { cleanup() }
  })

  it('stops frame work when a transition progress callback destroys Graph', async () => {
    const ended = vi.fn()
    const progress = vi.fn()
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      onTransition: progress,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(90, 100, 150, 100), true)
      graph.render(undefined, 1000)
      const renderPass = vi.spyOn(graph.simulation.device!, 'beginRenderPass')
      progress.mockImplementation(() => {
        graph.destroy()
        // Ignore the canvas clear done by device teardown itself.
        renderPass.mockClear()
      })
      try {
        graph.renderOneFrame()
        expect(host.querySelector('canvas')).toBeNull()
        expect(renderPass).not.toHaveBeenCalled()
        graph.renderOneFrame()
        expect(progress).toHaveBeenCalledOnce()
        expect(ended).not.toHaveBeenCalled()
      } finally { renderPass.mockRestore() }
    } finally { cleanup() }
  })

  const rebuildEdits = ['positions', 'stroke color', 'stroke width', 'link color', 'link width'] as const
  it.each(rebuildEdits)('applies a callback position edit during a config rebuild with pending %s', async pending => {
    const callbackTarget = Float32Array.of(170, 100, 190, 100)
    const onTransitionEnd = vi.fn((interrupted: boolean) => {
      if (interrupted) graph.setPointPositions(callbackTarget, true)
    })
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      spaceSize: 2048,
      pointDefaultStrokeWidth: pending === 'stroke color' ? 2 : 0,
      transitionEasing: TransitionEasing.Linear,
      onTransitionEnd,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(90, 100, 190, 100), true)
      graph.setLinks(Float32Array.of(0, 1))
      graph.render(undefined, 0)
      const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
      try {
        graph.setPointPositions(Float32Array.of(110, 100, 190, 100), true)
        graph.render(undefined, 1000)
        clock.mockReturnValue(1500)
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(100, 100, 190, 100))

        if (pending === 'stroke color') graph.setPointStrokeColors(Float32Array.of(1, 0, 0, 1, 0, 0, 1, 1))
        else if (pending === 'stroke width') graph.setPointStrokeWidths(Float32Array.of(4, 2))
        else if (pending === 'link color') graph.setLinkColors(Float32Array.of(0, 0, 1, 1))
        else if (pending === 'link width') graph.setLinkWidths(Float32Array.of(6))
        else graph.setPointPositions(Float32Array.of(120, 100, 190, 100), true)
        graph.setConfigPartial({ spaceSize: 4096 })
        expect(onTransitionEnd.mock.calls).toEqual([[true]])
        expect(await graph.getPointPositionsAsync()).toEqual(callbackTarget)
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it.each(['final progress', 'interruption'])('finishes a replacement transition started from the %s callback', async callback => {
    const target = Float32Array.of(130, 100)
    const ended = vi.fn()
    let replaced = false
    const replace = (): void => {
      if (replaced) return
      replaced = true
      graph.setPointPositions(target, true)
      graph.render(undefined, 1000)
    }
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      transitionEasing: TransitionEasing.Linear,
      onTransitionEnd: interrupted => {
        ended(interrupted)
        if (interrupted && callback === 'interruption') replace()
      },
      onTransition: progress => {
        if (progress === 1 && callback === 'final progress') replace()
      },
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(90, 100), true)
      graph.render(undefined, 0)
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        graph.setPointPositions(Float32Array.of(110, 100), true)
        graph.render(undefined, 1000)
        if (callback === 'final progress') {
          time += 1000
          graph.renderOneFrame()
        } else {
          graph.setPointPositions(Float32Array.of(120, 100), true)
          graph.render(undefined, 1000)
        }
        expect(ended.mock.calls).toEqual([[true]])
        time += 1000
        graph.renderOneFrame()
        expect(ended.mock.calls).toEqual([[true], [false]])
        expect(await graph.getPointPositionsAsync()).toEqual(target)
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('publishes final positions before the transition completion callback', async () => {
    const events: string[] = []
    let finalRead: Promise<Float32Array> | undefined
    let finalTracked: Promise<ReadonlyMap<number, [number, number]> | null> | undefined
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      transitionEasing: TransitionEasing.Linear,
      onTransition: progress => {
        if (progress !== 1) return
        events.push('progress')
        graph.setPointPosition(0, 105, 115)
      },
      onTransitionEnd: interrupted => {
        events.push(interrupted ? 'interrupt' : 'complete')
        finalRead = graph.getPointPositionsAsync()
        finalTracked = graph.getTrackedPointPositionsMapAsync()
      },
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(90, 100, 140, 100), true)
      graph.render(undefined, 0)
      graph.trackPointPositionsByIndices([0, 1])
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        graph.setPointPositions(Float32Array.of(110, 100, 160, 100), true)
        graph.render(undefined, 1000)
        time += 500
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(100, 100, 150, 100))
        time += 500
        graph.renderOneFrame()
        expect(events).toEqual(['progress', 'complete'])
        expect(await finalRead).toEqual(Float32Array.of(105, 115, 160, 100))
        expect(await finalTracked).toEqual(new Map([[0, [105, 115]], [1, [160, 100]]]))
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('starts a transition from the final position published to the previous completion callback', async () => {
    const first = Float32Array.of(110, 100)
    const second = Float32Array.of(130, 100)
    let readAtCompletion: Promise<Float32Array> | undefined
    const ended = vi.fn((interrupted: boolean) => {
      if (interrupted || readAtCompletion) return
      readAtCompletion = graph.getPointPositionsAsync()
      graph.setPointPositions(second, true)
      graph.render(undefined, 1000)
    })
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      transitionEasing: TransitionEasing.Linear,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      const initial = Float32Array.of(90, 100)
      graph.setPointPositions(initial, true)
      graph.render(undefined, 0)
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        graph.setPointPositions(first, true)
        graph.render(undefined, 1000)
        expect(await graph.getPointPositionsAsync()).toEqual(initial)
        time += 500
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(100, 100))
        time += 500
        graph.renderOneFrame()
        expect(ended.mock.calls).toEqual([[false]])
        expect(await readAtCompletion).toEqual(first)
        expect(await graph.getPointPositionsAsync()).toEqual(first)
        time += 500
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(120, 100))
        time += 500
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(second)
        expect(ended.mock.calls).toEqual([[false], [false]])
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('fits the current position destinations through an interruption and live positions after completion', async () => {
    let didFit: (() => void) | undefined
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      rescalePositions: true,
      spaceSize: 2560,
      transitionEasing: TransitionEasing.Linear,
      onZoomEnd: (): void => didFit?.(),
    })
    const subset = [2, 3, 4, 8, 0] // Slot 3 is absent and slot 8 is out of range.
    async function expectFit (zoom: number, centerX: number, centerY: number, ids?: number[]): Promise<void> {
      const finished = new Promise<void>(resolve => { didFit = resolve })
      if (ids) graph.fitViewByPointIndices(ids, 0, 0.1)
      else graph.fitView(0, 0.1)
      await finished
      expect(graph.getZoomLevel()).toBeCloseTo(zoom, 8)
      const [x, y] = graph.screenToSpacePosition([160, 100])
      expect(x).toBeCloseTo(centerX, 8)
      expect(y).toBeCloseTo(centerY, 8)
    }

    try {
      await graph.ready
      const initial = Float32Array.of(2040, 2040, 2064, 2064, 2056, 2056, NaN, NaN, NaN, NaN)
      const first = Float32Array.of(8, 4, 136, 68, 40, 20, NaN, NaN, NaN, NaN)
      // A sparse layout's longest axis spans 10% of spaceSize, centered at (1280, 1280).
      const rescaled = Float32Array.of(1152, 1216, 1408, 1344, 1216, 1248, NaN, NaN, NaN, NaN)
      const halfway = initial.map((value, i) => (value + rescaled[i]!) / 2)
      graph.setPointPositions(initial, true)
      graph.render(undefined, 0)
      let now = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => now)
      graph.setPointPositions(first)
      graph.render(undefined, 1000)
      expect(await graph.getPointPositionsAsync()).toEqual(initial)
      // The 320 × 200 viewport has 256 × 160 pixels available after padding.
      await expectFit(1, 1280, 1280)
      await expectFit(4, 1184, 1232, subset)

      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(halfway)
      graph.setPointPosition(2, 3300, 3100)
      halfway.set([3300, 3100], 4)
      expect(await graph.getPointPositionsAsync()).toEqual(halfway)

      // WebGPU snapshots fit targets, so the caller can reuse the first array.
      // WebGL still reads that array until the next render.
      const second = graph.backend === 'webgpu' ? first : new Float32Array(first.length)
      second.set([2032, 2000, 2104, 1940, 2064, 2020, NaN, NaN, Infinity, 2048])
      const completed = second.slice()
      completed[8] = 2560
      graph.setPointPositions(second, true)
      await expectFit(1, 1280, 1280)
      await expectFit(4, 1184, 1232, subset)

      graph.render(undefined, 1000)
      expect(graph.getScaleX()?.(8)).toBe(1152) // dontRescale preserves the previous public scale.
      // WebGL places the new point on its first frame. WebGPU publishes it immediately.
      if (graph.backend === 'webgl') graph.renderOneFrame()
      // The point lands at the world edge. The active fit skips the infinite target.
      halfway.set([2560, 2048], 8)
      expect(await graph.getPointPositionsAsync()).toEqual(halfway)
      await expectFit(2, 2068, 1980)
      await expectFit(8, 2048, 2010, subset)

      now += 1000
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(completed)
      graph.setPointPosition(2, 2160, 2100)
      await expectFit(256 / 528, 2296, 2020)
      await expectFit(1.6, 2096, 2050, [0, 2])
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it('interpolates live positions, keeps pin edits and snaps sparse updates while other points finish their tween', async () => {
    const ended = vi.fn()
    const { graph, cleanup } = mountedGraph({ onTransitionEnd: ended })
    try {
      await graph.ready
      let clock = performance.now()
      const time = vi.spyOn(performance, 'now').mockImplementation(() => clock)
      try {
        graph.setPointPositions(new Float32Array([2010, 2048, 2196, 2048, NaN, NaN]), true)
        graph.render(undefined, 100)
        graph.setPinnedPoint(1, true)
        clock += 50
        graph.renderOneFrame()
        expect((await graph.getPointPositionsAsync())[2]).toBeCloseTo(2146)
        clock += 50
        graph.renderOneFrame()
        expect((await graph.getPointPositionsAsync())[2]).toBe(2196)
        expect(ended).toHaveBeenCalledWith(false)
        graph.step()
        expect((await graph.getPointPositionsAsync())[2]).toBe(2196)
        graph.setPointPositions(positions(), true)
        graph.render(undefined, 100)
        ended.mockClear()
        graph.setPointPositionsByIndices([1, 2, 0], [2077, 2055, 12, 12, NaN, 27])
        clock += 50
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(new Float32Array([2005, 2048, 2077, 2055, NaN, NaN]))
        expect(ended).not.toHaveBeenCalled()
        clock += 50
        graph.renderOneFrame()
        expect(ended).toHaveBeenCalledExactlyOnceWith(false)
        expect(await graph.getPointPositionsAsync()).toEqual(new Float32Array([2000, 2048, 2077, 2055, NaN, NaN]))
      } finally { time.mockRestore() }
    } finally { cleanup() }
  })
})
