import { TransitionEasing, type GraphConfig } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

async function createScopeScene (config?: GraphConfig): Promise<{
  graph: ReturnType<typeof createContractGraph>;
  target: ReturnType<typeof createRenderTarget>;
  destroy: () => void;
}> {
  const { device, destroy: destroyDevice } = await createContractDevice({
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.appendChild(host)
  const graph = createContractGraph(host, {
    spaceSize: 4096,
    pixelRatio: 1,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    scaleLinksOnZoom: false,
    pointDefaultSize: 24,
    pointDefaultColor: '#ff0000',
    pointDefaultStrokeWidth: 4,
    linkDefaultArrows: false,
    linkDefaultWidth: 6,
    linkOpacity: 1,
    linkVisibilityMinTransparency: 1,
    transitionEasing: TransitionEasing.Linear,
    ...config,
  }, Promise.resolve(device))
  try {
    graph.setPointPositions(Float32Array.of(2016, 2048, 2080, 2048))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(undefined, 0)
    await graph.ready
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    const target = createRenderTarget(device, 128)
    return {
      graph,
      target,
      destroy: (): void => { graph.destroy(); target.destroy(); destroyDevice(); host.remove() },
    }
  } catch (error) {
    graph.destroy()
    destroyDevice()
    host.remove()
    throw error
  }
}

function expectColor (actual: number[], expected: number[]): void {
  expect(Math.max(...actual.map((channel, i) => Math.abs(channel - expected[i]!))), `${actual} should match ${expected}`).toBeLessThanOrEqual(1)
}

it('interpolates point fill, stroke and link color on the same clock', async () => {
  const { graph, target, destroy } = await createScopeScene()
  try {
    graph.setPointStrokeColors(Float32Array.of(1, 0, 1, 1, 1, 0, 1, 1))
    graph.setLinkColors(Float32Array.of(1, 1, 0, 1))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    await target.draw(graph)
    expect(target.pixel(41, 64)).toEqual([255, 0, 255, 255])
    expect(target.pixel(64, 64)).toEqual([255, 255, 0, 255])

    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
    try {
      graph.setPointColors(Float32Array.of(0, 0, 1, 1, 1, 0, 0, 1))
      graph.setPointStrokeColors(Float32Array.of(0, 1, 0, 1, 1, 0, 1, 1))
      graph.setLinkColors(Float32Array.of(0, 1, 1, 1))
      graph.render(undefined, 1000)
      clock.mockReturnValue(1500)
      graph.renderOneFrame()
      await target.draw(graph)
      expectColor(target.pixel(32, 64), [128, 0, 128, 255])
      expectColor(target.pixel(41, 64), [128, 128, 128, 255])
      expectColor(target.pixel(64, 64), [128, 255, 128, 255])

      clock.mockReturnValue(2000)
      graph.renderOneFrame()
      await target.draw(graph)
      expect(target.pixel(41, 64)).toEqual([0, 255, 0, 255])
      expect(target.pixel(64, 64)).toEqual([0, 255, 255, 255])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it('retargets link color and width from the displayed sample', async () => {
  const ended = vi.fn()
  const { graph, target, destroy } = await createScopeScene({ onTransitionEnd: ended })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    graph.setLinkWidths(Float32Array.of(4))
    graph.setLinkColors(Float32Array.of(1, 0, 0, 1))
    graph.render(undefined, 0)
    graph.setLinkWidths(Float32Array.of(12))
    graph.setLinkColors(Float32Array.of(0, 0, 1, 1))
    graph.render(undefined, 1000)

    const sample = async (time: number, width: number, color: number[]): Promise<void> => {
      clock.mockReturnValue(time)
      graph.renderOneFrame()
      await target.draw(graph)
      expect(graph.getLinkWidthByIndex(0)).toBe(width)
      expectColor(target.pixel(64, 64), color)
    }
    await sample(1500, 8, [128, 0, 128, 255])
    graph.setLinkWidths(Float32Array.of(16))
    graph.setLinkColors(Float32Array.of(0, 1, 0, 1))
    graph.render(undefined, 800)
    expect(ended.mock.calls).toEqual([[true]])
    await sample(1500, 8, [128, 0, 128, 255])
    await sample(1900, 12, [64, 128, 64, 255])
    await sample(2300, 16, [0, 255, 0, 255])
    expect(ended.mock.calls).toEqual([[true], [false]])
  } finally { clock.mockRestore(); destroy() }
})

it('resumes an interrupted stroke tween from its displayed color', async () => {
  const ended = vi.fn()
  const { graph, target, destroy } = await createScopeScene({
    pointDefaultStrokeColor: 'darken', pointStrokeContrast: 0.15, onTransitionEnd: ended,
  })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    const drawStroke = async (): Promise<number[]> => {
      graph.renderOneFrame()
      await target.draw(graph)
      return target.pixel(41, 64)
    }
    const derived = await drawStroke()
    const blue = [0, 0, 255, 255]
    const green = [0, 255, 0, 255]
    graph.setPointStrokeColors(Float32Array.of(...blue.map(value => value / 255), NaN, NaN, NaN, NaN))
    graph.render(undefined, 1000)
    clock.mockReturnValue(1500)
    const displayed = await drawStroke()
    expectColor(displayed, derived.map((value, i) => (value + blue[i]!) / 2))

    graph.setPointStrokeColors(Float32Array.of(...green.map(value => value / 255), NaN, NaN, NaN, NaN))
    graph.render(undefined, 1000)
    expectColor(await drawStroke(), displayed)
    clock.mockReturnValue(2000)
    expectColor(await drawStroke(), displayed.map((value, i) => (value + green[i]!) / 2))
    clock.mockReturnValue(2500)
    expect(await drawStroke()).toEqual(green)
    expect(ended.mock.calls).toEqual([[true], [false]])
  } finally { clock.mockRestore(); destroy() }
})

it.each([false, true])('keeps prepared point styles through a nested link snap with pending link animation: %s', async animateLink => {
  const ended = vi.fn((interrupted: boolean) => {
    if (!interrupted) return
    graph.setLinkWidths(Float32Array.of(8))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    expect(graph.getPointRadiusByIndex(0)).toBe(32)
  })
  const { graph, target, destroy } = await createScopeScene({ pointDefaultStrokeWidth: 0, onTransitionEnd: ended })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    graph.setPointColors(Float32Array.of(0, 0, 1, 1, 1, 0, 0, 1))
    graph.setPointSizes(Float32Array.of(40, 24))
    graph.render(undefined, 1000)
    clock.mockReturnValue(1500)
    graph.renderOneFrame()
    await target.draw(graph)
    expectColor(target.pixel(32, 64), [128, 0, 128, 255])

    graph.setPointColors(Float32Array.of(0, 1, 0, 1, 1, 0, 0, 1))
    graph.setPointSizes(Float32Array.of(56, 24))
    if (animateLink) graph.setLinkWidths(Float32Array.of(12))
    graph.render(undefined, 1000)
    expect(ended.mock.calls).toEqual([[true]])
    expect(graph.getLinkWidthByIndex(0)).toBe(8)
    await target.draw(graph)
    expectColor(target.pixel(32, 64), [128, 0, 128, 255])

    clock.mockReturnValue(2000)
    graph.renderOneFrame()
    await target.draw(graph)
    expectColor(target.pixel(32, 64), [64, 128, 64, 255])
    expect(graph.getPointRadiusByIndex(0)).toBe(44)
    expect(graph.getLinkWidthByIndex(0)).toBe(8)
    expect(ended.mock.calls).toEqual([[true]])

    clock.mockReturnValue(2500)
    graph.renderOneFrame()
    await target.draw(graph)
    expect(target.pixel(32, 64)).toEqual([0, 255, 0, 255])
    expect(ended.mock.calls).toEqual([[true], [false]])
  } finally { clock.mockRestore(); destroy() }
})

it.each([false, true])('honors a newer size snap during interruption with pending movement: %s', async animatePositions => {
  const started = vi.fn()
  const ended = vi.fn()
  const { graph, destroy } = await createScopeScene({ onTransitionStart: started, onTransitionEnd: ended })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    graph.setPointSizes(Float32Array.of(40, 24))
    graph.render(undefined, 1000)
    clock.mockReturnValue(1500)
    graph.renderOneFrame()

    ended.mockImplementationOnce((interrupted: boolean) => {
      expect(interrupted).toBe(true)
      graph.setPointSizes(Float32Array.of(50, 24))
      graph.render(undefined, 0)
      expect(graph.getPointRadiusByIndex(0)).toBe(50)
    })
    if (animatePositions) graph.setPointPositions(Float32Array.of(2048, 2048, 2080, 2048))
    graph.setPointSizes(Float32Array.of(80, 24))
    graph.render(undefined, 1000)
    expect(started).toHaveBeenCalledTimes(animatePositions ? 2 : 1)

    clock.mockReturnValue(2000)
    graph.renderOneFrame()
    expect(graph.getPointRadiusByIndex(0)).toBe(50)
    expect((await graph.getPointPositionsAsync())[0]).toBe(animatePositions ? 2032 : 2016)

    clock.mockReturnValue(2500)
    graph.renderOneFrame()
    expect(ended.mock.calls).toEqual(animatePositions ? [[true], [false]] : [[true]])
    expect((await graph.getPointPositionsAsync())[0]).toBe(animatePositions ? 2048 : 2016)
  } finally { clock.mockRestore(); destroy() }
})

it.each([false, true])('animates a newer size update during interruption with pending movement: %s', async animatePositions => {
  const started = vi.fn()
  const ended = vi.fn()
  const { graph, destroy } = await createScopeScene({ onTransitionStart: started, onTransitionEnd: ended })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    graph.setPointSizes(Float32Array.of(40, 24))
    graph.render(undefined, 1000)
    clock.mockReturnValue(1500)
    graph.renderOneFrame()
    expect(graph.getPointRadiusByIndex(0)).toBe(32)

    ended.mockImplementationOnce((interrupted: boolean) => {
      expect(interrupted).toBe(true)
      graph.setPointSizes(Float32Array.of(50, 24))
      graph.render(undefined, 800)
    })
    if (animatePositions) graph.setPointPositions(Float32Array.of(2048, 2048, 2080, 2048))
    graph.setPointSizes(Float32Array.of(80, 24))
    graph.render(undefined, 1000)
    expect(graph.getPointRadiusByIndex(0)).toBe(32)
    expect(started).toHaveBeenCalledTimes(2)

    clock.mockReturnValue(1900)
    graph.renderOneFrame()
    expect(graph.getPointRadiusByIndex(0)).toBe(41)
    expect((await graph.getPointPositionsAsync())[0]).toBe(2016)
    expect(ended.mock.calls).toEqual([[true]])

    clock.mockReturnValue(2300)
    graph.renderOneFrame()
    expect(graph.getPointRadiusByIndex(0)).toBe(50)
    expect((await graph.getPointPositionsAsync())[0]).toBe(2016)
    expect(ended.mock.calls).toEqual([[true], [false]])
  } finally { clock.mockRestore(); destroy() }
})
