import { TransitionEasing } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

async function createScene (): Promise<{
  graph: ReturnType<typeof createContractGraph>;
  ended: ReturnType<typeof vi.fn>;
  target: ReturnType<typeof createRenderTarget>;
  frame: (time: number) => void;
  destroy: () => void;
}> {
  const { device, destroy: destroyDevice } = await createContractDevice({
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.appendChild(host)
  const ended = vi.fn()
  const graph = createContractGraph(host, {
    spaceSize: 4096,
    pixelRatio: 1,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    pointDefaultSize: 8,
    pointDefaultColor: '#ff0000',
    transitionEasing: TransitionEasing.Linear,
    onTransitionEnd: ended,
  }, Promise.resolve(device))
  graph.setPointPositions(Float32Array.of(2048, 2048))
  graph.render(undefined, 0)
  await graph.ready
  graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
  const target = createRenderTarget(device, 128)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  return {
    graph,
    ended,
    target,
    frame (time: number): void {
      clock.mockReturnValue(time)
      graph.renderOneFrame()
    },
    destroy (): void {
      clock.mockRestore()
      graph.destroy()
      target.destroy()
      destroyDevice()
      host.remove()
    },
  }
}

function expectColor (actual: number[], expected: number[]): void {
  expect(Math.max(...actual.map((channel, i) => Math.abs(channel - expected[i]!))), `${actual} should match ${expected}`).toBeLessThanOrEqual(1)
}

it('draws interpolated point fill and size and resolves a changed size default at the same progress', async () => {
  const { graph, ended, target, frame, destroy } = await createScene()
  try {
    graph.setPointColors(Float32Array.of(0, 0, 1, 1))
    graph.setPointSizes(Float32Array.of(40))
    graph.render(undefined, 1000)

    frame(1500)
    await target.draw(graph)
    expect(graph.getPointRadiusByIndex(0)).toBe(24)
    expectColor(target.pixel(64, 64), [128, 0, 128, 255])
    expectColor(target.pixel(72, 64), [128, 0, 128, 255])
    expectColor(target.pixel(80, 64), [0, 0, 0, 0])

    graph.setConfigPartial({ pointDefaultSize: 32 })
    frame(1500)
    await target.draw(graph)
    expect(graph.getPointRadiusByIndex(0)).toBe(36)
    expectColor(target.pixel(80, 64), [128, 0, 128, 255])
    expect(ended).not.toHaveBeenCalled()

    frame(2000)
    await target.draw(graph)
    expect(graph.getPointRadiusByIndex(0)).toBe(40)
    expectColor(target.pixel(80, 64), [0, 0, 255, 255])
    expect(ended.mock.calls).toEqual([[false]])
  } finally { destroy() }
})

it('shows the new default fill when a configuration update refreshes an active color target', async () => {
  const { graph, ended, target, frame, destroy } = await createScene()
  try {
    graph.setPointColors(Float32Array.of(0, 0, 1, 1))
    graph.render(undefined, 0)
    graph.setPointColors(Float32Array.of(NaN, NaN, NaN, 1))
    graph.render(undefined, 1000)
    frame(1500)
    await target.draw(graph)
    expectColor(target.pixel(64, 64), [128, 0, 128, 255])

    graph.setConfigPartial({ pointDefaultColor: '#00ff00' })
    frame(1500)
    await target.draw(graph)
    expectColor(target.pixel(64, 64), [0, 255, 0, 255])
    expect(ended).not.toHaveBeenCalled()

    frame(2000)
    expect(ended.mock.calls).toEqual([[false]])
  } finally { destroy() }
})

it.each([
  ['fill', 'clear'], ['fill', 'replacement'], ['size', 'clear'], ['size', 'replacement'],
] as const)('interrupts a point %s tween on a position %s', async (channel, reset) => {
  const { graph, ended, target, frame, destroy } = await createScene()
  try {
    if (channel === 'fill') graph.setPointColors(Float32Array.of(0, 0, 1, 1))
    else graph.setPointSizes(Float32Array.of(40))
    graph.render(undefined, 1000)
    frame(1500)
    if (channel === 'fill') {
      await target.draw(graph)
      expectColor(target.pixel(64, 64), [128, 0, 128, 255])
    } else {
      expect(graph.getPointRadiusByIndex(0)).toBe(24)
    }
    expect(ended).not.toHaveBeenCalled()

    const positions = reset === 'clear' ? new Float32Array() : Float32Array.of(2064, 2048)
    graph.setPointPositions(positions)
    graph.render(undefined, 0)
    expect(ended.mock.calls).toEqual([[true]])
    expect(await graph.getPointPositionsAsync()).toEqual(positions)

    frame(2000)
    expect(ended.mock.calls).toEqual([[true]])
  } finally { destroy() }
})

it('keeps the displayed position when an active position tween is replaced by a point fill tween', async () => {
  const { graph, ended, target, frame, destroy } = await createScene()
  try {
    graph.setPointPositions(Float32Array.of(2080, 2048))
    graph.render(undefined, 1000)
    frame(1500)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2064, 2048))

    graph.setPointColors(Float32Array.of(0, 0, 1, 1))
    graph.render(undefined, 1000)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2064, 2048))
    frame(2000)
    await target.draw(graph)
    expectColor(target.pixel(80, 64), [128, 0, 128, 255])
    expect(ended.mock.calls).toEqual([[true]])

    frame(2500)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2064, 2048))
    expect(ended.mock.calls).toEqual([[true], [false]])
  } finally { destroy() }
})

it.each(['fill', 'size'] as const)('keeps the displayed position when a point %s update snaps', async channel => {
  const { graph, ended, target, frame, destroy } = await createScene()
  try {
    const destination = Float32Array.of(2080, 2048)
    const midpoint = Float32Array.of(2064, 2048)
    graph.setPointPositions(destination)
    graph.render(undefined, 1000)
    frame(1500)
    expect(await graph.getPointPositionsAsync()).toEqual(midpoint)

    if (channel === 'fill') graph.setPointColors(Float32Array.of(0, 0, 1, 1))
    else graph.setPointSizes(Float32Array.of(40))
    graph.render(undefined, 0)
    expect(await graph.getPointPositionsAsync()).toEqual(midpoint)

    await target.draw(graph)
    if (channel === 'fill') expectColor(target.pixel(80, 64), [0, 0, 255, 255])
    else expectColor(target.pixel(96, 64), [255, 0, 0, 255])
    expect(ended.mock.calls).toEqual([[true]])

    frame(2000)
    expect(await graph.getPointPositionsAsync()).toEqual(midpoint)
    expect(ended.mock.calls).toEqual([[true]])
  } finally { destroy() }
})
