import { describe, expect, it, vi } from 'vitest'
import { TransitionEasing, type Graph, type GraphConfig, type GraphDrawOptions } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createHostTarget } from '../host-target'

const config: GraphConfig = {
  spaceSize: 2048,
  enableRenderLoop: false,
  enableSimulation: false,
  fitViewOnInit: false,
  rescalePositions: false,
  pixelRatio: 1,
  linkVisibilityMinTransparency: 1,
  linkDefaultArrows: false,
}
const rebuilds = [
  { name: 'spaceSize', change: { spaceSize: 4096 } },
  { name: 'enableSimulation', change: { enableSimulation: true } },
]
const positions = Float32Array.of(1000, 1000, 1064, 1000)
const colors = Float32Array.of(1, 0, 0, 1, 0, 1, 0, 1)
const sizes = Float32Array.of(24, 8)
const widths = Float32Array.of(12)

async function expectUploadedPixels (graph: Graph<boolean>): Promise<void> {
  const device = graph.simulation.device!
  const width = 96
  const height = 64
  const size = graph.config.spaceSize
  graph.setViewTransform({
    k: 1,
    x: 16 - (1000 + (width - size) / 2),
    y: 32 - (size - 1000 + (height - size) / 2),
  }, [width, height])
  expect(graph.spaceToScreenPosition([1000, 1000])).toEqual([16, 32])
  const target = createHostTarget(device, width, height)
  const draw = async (options?: GraphDrawOptions): Promise<Uint8Array> => {
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass, options) } finally { pass.end() }
    return await target.read()
  }
  try {
    const bytes = await draw()
    const pixel = (x: number, y: number): number[] => target.pixel(bytes, x, y)
    expect(pixel(16, 22)).toEqual([255, 0, 0, 255]) // inside the enlarged first point
    expect(pixel(80, 32)).toEqual([0, 255, 0, 255])
    expect(pixel(48, 35)).toEqual([0, 0, 255, 255]) // inside the widened link
    expect(pixel(48, 43)).toEqual([0, 0, 0, 0])

    const picks = await draw({ picking: { alpha: 7 / 255, linkIndexOffset: 2 } })
    expect(target.pixel(picks, 16, 32)).toEqual([1, 0, 0, 7])
    expect(target.pixel(picks, 80, 32)).toEqual([2, 0, 0, 7])
    expect(target.pixel(picks, 48, 32)).toEqual([3, 0, 0, 7])
  } finally { target.destroy() }
}

describe('rebuilding Graph configuration', () => {
  describe.each(rebuilds)('rebuilding for $name', ({ change }) => {
    it.each([true, false])('commits pending locations, topology and styles, queued before ready: %s', async beforeReady => {
      const graph = createContractGraph(null, config)
      try {
        if (!beforeReady) await graph.ready
        graph.setPointPositions(Float32Array.of(960, 1000))
        graph.render(undefined, 0)
        graph.setPointPositions(positions.slice())
        graph.setLinks(Float32Array.of(0, 1))
        graph.setPointColors(colors)
        graph.setLinkColors(Float32Array.of(0, 0, 1, 1))
        graph.setPointSizes(sizes)
        graph.setLinkWidths(widths)
        graph.setConfigPartial(change)
        await graph.ready

        expect(await graph.getPointPositionsAsync()).toEqual(positions)
        expect(graph.getConnectedPointIndices(0)).toEqual([0, 1])
        expect(graph.getPointColors()).toEqual(colors)
        expect(graph.getPointSizes()).toEqual(sizes)
        expect(graph.getLinkWidths()).toEqual(widths)
        await expectUploadedPixels(graph)
        graph.render(undefined, 0)
        await expectUploadedPixels(graph)
      } finally { graph.destroy() }
    })

    it('leaves setters made after the rebuild pending for the next render', async () => {
      const host = document.createElement('div')
      host.style.cssText = 'width:200px;height:200px'
      document.body.append(host)
      const starts = vi.fn()
      const graph = createContractGraph(host, { ...config, pointDefaultSize: 8, linkDefaultWidth: 1, onTransitionStart: starts })
      try {
        graph.setPointPositions(positions.slice())
        graph.setLinks(Float32Array.of(0, 1))
        graph.render(undefined, 0)
        graph.setConfigPartial(change)
        graph.setPointSizes(sizes)
        graph.setLinkWidths(widths)
        await graph.ready
        expect(graph.getPointRadiusByIndex(0)).toBe(8)
        expect(graph.getLinkWidthByIndex(0)).toBe(1)
        expect(starts).not.toHaveBeenCalled()
        graph.render(undefined, 1000)
        expect(starts).toHaveBeenCalledOnce()
        expect(graph.getPointSizes()).toEqual(sizes)
        expect(graph.getLinkWidths()).toEqual(widths)
      } finally { graph.destroy(); host.remove() }
    })

    it('resolves a setter from the interrupted transition before committing the rebuild', async () => {
      const host = document.createElement('div')
      host.style.cssText = 'width:200px;height:200px'
      document.body.append(host)
      const events: string[] = []
      const callbackXY = Float32Array.of(1300, 1300)
      const graph: Graph<boolean> = createContractGraph(host, {
        ...config,
        transitionDuration: 10000,
        onTransitionStart: (): void => { events.push('start') },
        onTransitionEnd: (interrupted): void => {
          events.push(interrupted ? 'interrupt' : 'end')
          if (interrupted) graph.setPointPositions(callbackXY)
        },
        onSimulationStart: (): void => { events.push('simulation start') },
      })
      try {
        graph.setPointPositions(Float32Array.of(1000, 1000))
        graph.render(undefined, 0)
        graph.setPointColors(Float32Array.of(1, 0, 0, 1))
        graph.render()
        graph.setPointPositions(Float32Array.of(1200, 1200))
        graph.setConfigPartial(change)
        await graph.ready
        const expected = change.enableSimulation ? ['start', 'interrupt', 'simulation start'] : ['start', 'interrupt']
        expect(events).toEqual(expected)
        expect(await graph.getPointPositionsAsync()).toEqual(callbackXY)
        graph.render()
        graph.renderOneFrame()
        expect(events).toEqual(expected)
      } finally { graph.destroy(); host.remove() }
    })
  })

  it.each(['disable', 're-enable and pause'])('respects %s from onTransitionEnd during simulation enable', async action => {
    const host = document.createElement('div')
    host.style.cssText = 'width:200px;height:200px'
    document.body.append(host)
    const events: string[] = []
    const paused = action === 're-enable and pause'
    const tick = vi.fn()
    const graph: Graph<boolean> = createContractGraph(host, {
      ...config,
      simulationGravity: 0,
      simulationCenter: 0,
      simulationRepulsion: 0,
      simulationCollision: 0,
      simulationAttractor: 0,
      simulationCluster: 0,
      simulationLinkSpring: 1,
      simulationLinkDistance: 40,
      simulationLinkDistRandomVariationRange: [1, 1],
      simulationFriction: 1,
      onTransitionEnd: interrupted => {
        events.push(interrupted ? 'interrupt' : 'end')
        if (!interrupted || events.length !== 1) return
        graph.setConfigPartial({ enableSimulation: false })
        if (paused) {
          graph.setConfigPartial({ enableSimulation: true })
          graph.pause()
          graph.setPointColors(colors)
        }
      },
      onSimulationStart: () => events.push('start'),
      onSimulationPause: () => events.push('pause'),
      onSimulationTick: tick,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(924, 1024, 1124, 1024), true)
      graph.setLinks(Float32Array.of(0, 1))
      graph.render(0, 0)
      let time = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => time)
      graph.setPointPositions(Float32Array.of(964, 1024, 1164, 1024), true)
      graph.render(0, 1000)
      time += 500
      graph.renderOneFrame()
      const midpoint = await graph.getPointPositionsAsync()
      expect(midpoint).toEqual(Float32Array.of(944, 1024, 1144, 1024))

      graph.setConfigPartial(paused ? { enableSimulation: true, spaceSize: 4096 } : { enableSimulation: true })
      if (paused) expect(graph.getPointColors()).toEqual(colors)
      expect(graph.config.enableSimulation).toBe(paused)
      expect(graph.isSimulationRunning).toBe(false)
      expect(events).toEqual(paused ? ['interrupt', 'start', 'pause'] : ['interrupt'])
      graph.renderOneFrame()
      expect(tick).not.toHaveBeenCalled()
      expect(await graph.getPointPositionsAsync()).toEqual(midpoint)
      if (paused) {
        graph.unpause()
        graph.renderOneFrame()
        expect(tick).toHaveBeenCalledOnce()
        const moved = await graph.getPointPositionsAsync()
        expect(Math.abs(moved[2]! - moved[0]!)).toBeLessThan(100)
      }
    } finally { vi.restoreAllMocks(); graph.destroy(); host.remove() }
  })

  it.each(['transition end', 'simulation start'])('stops queued updates after destruction during %s', async stage => {
    const host = document.createElement('div')
    document.body.append(host)
    const started = vi.fn()
    const graph: Graph<boolean> = createContractGraph(host, {
      ...config,
      onTransitionEnd: (): void => { if (stage === 'transition end') graph.destroy() },
      onSimulationStart: (): void => { started(); graph.destroy() },
    })
    try {
      graph.setPointPositions(positions.slice())
      graph.render(undefined, 0)
      graph.setPointColors(colors)
      graph.render(undefined, 1000)
      graph.setConfigPartial({ enableSimulation: true })
      graph.setConfigPartial({ simulationGravity: 0.987 })
      await graph.ready
      expect(graph.isReady).toBe(false)
      expect(started).toHaveBeenCalledTimes(stage === 'simulation start' ? 1 : 0)
      expect(graph.config.simulationGravity).not.toBe(0.987)
    } finally { graph.destroy(); host.remove() }
  })

  it.each(['sizes', 'positions'])('continues active %s when only the space size changes', async channel => {
    const host = document.createElement('div')
    host.style.cssText = 'width:200px;height:200px'
    document.body.append(host)
    const ended = vi.fn()
    const graph = createContractGraph(host, { ...config, pointDefaultSize: 8, transitionEasing: TransitionEasing.Linear, onTransitionEnd: ended })
    try {
      graph.setPointPositions(Float32Array.of(1000, 1000))
      graph.render(undefined, 0)
      await graph.ready
      let time = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => time)
      if (channel === 'sizes') graph.setPointSizes(Float32Array.of(24))
      else graph.setPointPositions(Float32Array.of(1100, 1100))
      graph.render(undefined, 1000)
      time += 500
      graph.renderOneFrame()
      graph.setConfigPartial({ spaceSize: 4096 })
      expect(ended).not.toHaveBeenCalled()
      expect(graph.getPointRadiusByIndex(0)).toBe(channel === 'sizes' ? 16 : 8)
      expect((await graph.getPointPositionsAsync())[0]).toBe(channel === 'sizes' ? 1000 : 1050)
      time += 500
      graph.renderOneFrame()
      expect(ended.mock.calls).toEqual([[false]])
      expect(graph.getPointRadiusByIndex(0)).toBe(channel === 'sizes' ? 24 : 8)
      expect((await graph.getPointPositionsAsync())[0]).toBe(channel === 'sizes' ? 1000 : 1100)
    } finally { vi.restoreAllMocks(); graph.destroy(); host.remove() }
  })

  it('keeps the live trajectory through a style render and starts replacement positions from rest', async () => {
    const options: GraphConfig = { ...config, enableSimulation: true, randomSeed: 29, simulationGravity: 0.5, simulationFriction: 0.7 }
    const straight = createContractGraph(null, options)
    const edited = createContractGraph(null, options)
    const fresh = createContractGraph(null, options)
    try {
      for (const graph of [straight, edited, fresh]) {
        graph.setPointPositions(positions.slice())
        graph.render(1, 0)
      }
      for (let i = 0; i < 3; i++) { straight.step(); edited.step() }
      edited.setPointColors(colors)
      edited.render()
      for (let i = 0; i < 2; i++) { straight.step(); edited.step() }
      await Promise.all([straight.ready, edited.ready, fresh.ready])
      const reference = await straight.getPointPositionsAsync()
      expect(reference).not.toEqual(positions)
      expect(await edited.getPointPositionsAsync()).toEqual(reference)
      edited.setPointPositions(positions.slice())
      edited.render(1, 0)
      edited.step()
      fresh.step()
      expect(await edited.getPointPositionsAsync()).toEqual(await fresh.getPointPositionsAsync())
    } finally { straight.destroy(); edited.destroy(); fresh.destroy() }
  })
})

/**
 * A rebuild outside render() must snap pending positions. In a graph with a canvas the
 * default 800 ms transition is armed, so a config-change rebuild would otherwise upload the
 * positions in animate mode and start nothing; a render(undefined, 0) afterwards then clears
 * the queue without ever writing the new positions into the drawn textures.
 */
describe('a config change with positions pending, in a graph that animates', () => {
  const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

  const createScene = async (): Promise<{ graph: Graph<boolean>; div: HTMLDivElement }> => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    // Not headless, transitionDuration left at its 800 ms default
    const graph = createContractGraph(div, { spaceSize: 2048, enableSimulation: false, rescalePositions: false, fitViewOnInit: false })
    graph.setPointPositions(new Float32Array([1000, 1000]))
    graph.render(undefined, 0)
    await graph.ready
    await wait(50)
    return { graph, div }
  }

  it('a moved point snaps at the spaceSize change and stays there through a snapping render', async () => {
    const { graph, div } = await createScene()
    try {
      graph.setPointPositions(new Float32Array([1200, 1200]))
      graph.setConfigPartial({ spaceSize: 4096 })
      // Applied at the config change, without animation
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual([1200, 1200])
      graph.render(undefined, 0)
      await wait(50)
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual([1200, 1200])
    } finally {
      graph.destroy()
      div.remove()
    }
  })

  it('a moved point and an added point both land when the count changes', async () => {
    const { graph, div } = await createScene()
    try {
      graph.setPointPositions(new Float32Array([1200, 1200, 1050, 1000]))
      graph.setConfigPartial({ spaceSize: 4096 })
      graph.render(undefined, 0)
      await wait(50)
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual([1200, 1200, 1050, 1000])
    } finally {
      graph.destroy()
      div.remove()
    }
  })

  it('an animated render after the config change has nothing left to animate', async () => {
    const { graph, div } = await createScene()
    try {
      graph.setPointPositions(new Float32Array([1200, 1200]))
      graph.setConfigPartial({ spaceSize: 4096 })
      graph.render()
      await wait(50)
      // Already at the target: no interpolation is in flight
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual([1200, 1200])
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})

/**
 * The other animated channels upload into a source/target pair the draw shader mixes with a
 * progress of 1 while no transition is active, so a config-change rebuild shows their new
 * value at once. The queued transition must go too, or the next render() starts it from
 * progress 0 and the channel rewinds to its old value and fades in a second time.
 */
describe('a config change with another animated channel pending, in a graph that animates', () => {
  const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

  const createScene = async (): Promise<{ graph: Graph<boolean>; div: HTMLDivElement; starts: () => number }> => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    let started = 0
    const graph = createContractGraph(div, {
      spaceSize: 2048,
      enableSimulation: false,
      rescalePositions: false,
      fitViewOnInit: false,
      onTransitionStart: (): void => { started += 1 },
    })
    graph.setPointPositions(new Float32Array([1000, 1000]))
    graph.render(undefined, 0)
    await graph.ready
    await wait(50)
    return { graph, div, starts: () => started }
  }

  it('control: colors set then rendered animate once', async () => {
    const { graph, div, starts } = await createScene()
    try {
      graph.setPointColors(new Float32Array([1, 0, 0, 1]))
      graph.render()
      await wait(50)
      expect(starts()).toBe(1)
    } finally {
      graph.destroy()
      div.remove()
    }
  })

  it('colors set before a spaceSize change show at once and do not animate on the next render', async () => {
    const { graph, div, starts } = await createScene()
    try {
      graph.setPointColors(new Float32Array([1, 0, 0, 1]))
      graph.setConfigPartial({ spaceSize: 4096 })
      graph.render()
      await wait(50)
      // Nothing left to start: the rebuild applied the colors without animation
      expect(starts()).toBe(0)
    } finally {
      graph.destroy()
      div.remove()
    }
  })

  it('sizes and link widths set before a spaceSize change do not animate on the next render either', async () => {
    const { graph, div, starts } = await createScene()
    try {
      graph.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
      graph.setLinks(new Float32Array([0, 1]))
      graph.render(undefined, 0)
      await wait(50)
      graph.setPointSizes(new Float32Array([30, 30]))
      graph.setLinkWidths(new Float32Array([4]))
      graph.setConfigPartial({ spaceSize: 4096 })
      graph.render()
      await wait(50)
      expect(starts()).toBe(0)
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})
