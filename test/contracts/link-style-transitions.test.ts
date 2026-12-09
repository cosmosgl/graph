import { TransitionEasing } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

async function createScene (colors: Float32Array, widths: Float32Array): Promise<{
  graph: ReturnType<typeof createContractGraph>;
  ended: ReturnType<typeof vi.fn>;
  target: ReturnType<typeof createRenderTarget>;
  frame: (time: number) => Promise<void>;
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
    pixelRatio: 1,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    scaleLinksOnZoom: false,
    pointDefaultSize: 12,
    pointDefaultColor: '#ffffff',
    linkDefaultArrows: false,
    linkDefaultColor: '#ff0000',
    linkDefaultWidth: 4,
    linkOpacity: 1,
    linkBlending: false,
    linkVisibilityMinTransparency: 1,
    transitionEasing: TransitionEasing.Linear,
    onTransitionEnd: ended,
  }, Promise.resolve(device))
  graph.setPointPositions(Float32Array.of(2016, 2048, 2080, 2048))
  graph.setLinks(Float32Array.of(0, 1))
  graph.setLinkColors(colors)
  graph.setLinkWidths(widths)
  graph.render(undefined, 0)
  await graph.ready
  graph.setViewTransform({ k: 1, x: 0, y: 0.5 }, [128, 128])
  const target = createRenderTarget(device, 128)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  return {
    graph,
    ended,
    target,
    async frame (time: number): Promise<void> {
      clock.mockReturnValue(time)
      graph.renderOneFrame()
      await target.draw(graph)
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

it('keeps the link gradient when an endpoint is greyed out by live highlighting', async () => {
  const { graph, target, frame, destroy } = await createScene(Float32Array.of(1, 0, 0, 1), Float32Array.of(4))
  try {
    graph.setConfigPartial({ linkColorInterpolateFromEndpoints: true, pointGreyoutColor: '#00ff00' })
    graph.setPointColors(Float32Array.of(1, 0, 0, 1, 0, 0, 1, 1))
    graph.render(undefined, 0)
    await frame(1000)
    const left = target.pixel(48, 64)
    const right = target.pixel(80, 64)
    expect(left[0]).toBeGreaterThan(left[2]!)
    expect(right[2]).toBeGreaterThan(right[0]!)
    expect([left[1], left[3], right[1], right[3]]).toEqual([0, 255, 0, 255])

    graph.setConfigPartial({ highlightedPointIndices: [0] })
    await frame(1000)
    expectColor(target.pixel(96, 64), [0, 255, 0, 255])
    expectColor(target.pixel(48, 64), left)
    expectColor(target.pixel(80, 64), right)
  } finally { destroy() }
})

it('draws the interpolated link color and width through an unrelated point color update', async () => {
  const { graph, ended, target, frame, destroy } = await createScene(Float32Array.of(1, 0, 0, 1), Float32Array.of(4))
  try {
    const blue = [0, 0, 255, 255]
    const purple = [128, 0, 128, 255]
    graph.setLinkColors(Float32Array.of(0, 0, 1, 1))
    graph.setLinkWidths(Float32Array.of(12))
    graph.render(undefined, 1000)

    await frame(1000)
    expectColor(target.pixel(64, 64), [255, 0, 0, 255])
    expect(target.pixel(64, 67)[3]).toBe(0)

    await frame(1500)
    expect(graph.getLinkWidthByIndex(0)).toBe(8)
    expect(graph.getLinkWidths()).toEqual(Float32Array.of(12))
    expectColor(target.pixel(64, 64), purple)
    expectColor(target.pixel(64, 67), purple)
    expect(target.pixel(64, 69)[3]).toBe(0)

    graph.setConfigPartial({ pointDefaultColor: '#00ff00' })
    await frame(1500)
    expectColor(target.pixel(32, 64), [0, 255, 0, 255])
    expectColor(target.pixel(64, 67), purple)
    expect(graph.getLinkWidthByIndex(0)).toBe(8)
    expect(ended).not.toHaveBeenCalled()

    await frame(2000)
    expectColor(target.pixel(64, 64), blue)
    expectColor(target.pixel(64, 69), blue)
    expect(graph.getLinkWidthByIndex(0)).toBe(12)
    expect(ended.mock.calls).toEqual([[false]])
  } finally { destroy() }
})

it('uses current default link width and color channels at the same transition progress', async () => {
  const { graph, ended, target, frame, destroy } = await createScene(Float32Array.of(NaN, 0.25, 0, 1), Float32Array.of(NaN))
  try {
    graph.setLinkColors(Float32Array.of(0, 0.75, 1, 1))
    graph.setLinkWidths(Float32Array.of(12))
    graph.render(undefined, 1000)

    await frame(1500)
    expect(graph.getLinkWidthByIndex(0)).toBe(8)
    expectColor(target.pixel(64, 64), [128, 128, 128, 255])
    expect(target.pixel(64, 69)[3]).toBe(0)

    graph.setConfigPartial({ linkDefaultColor: '#00ff00', linkDefaultWidth: 12 })
    await frame(1500)
    expect(graph.getLinkWidthByIndex(0)).toBe(12)
    expectColor(target.pixel(64, 64), [0, 128, 128, 255])
    expectColor(target.pixel(64, 69), [0, 128, 128, 255])
    expect(ended).not.toHaveBeenCalled()

    graph.setConfigPartial({ linkDefaultWidth: 4 })
    await frame(1750)
    expect(graph.getLinkWidthByIndex(0)).toBe(10)
    expectColor(target.pixel(64, 64), [0, 159, 191, 255])

    await frame(2000)
    expectColor(target.pixel(64, 64), [0, 191, 255, 255])
    expect(graph.getLinkWidthByIndex(0)).toBe(12)
    expect(ended.mock.calls).toEqual([[false]])
  } finally { destroy() }
})
