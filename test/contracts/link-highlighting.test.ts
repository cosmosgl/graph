import { TransitionEasing, type GraphConfig, type GraphDrawOptions } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

const config: GraphConfig = {
  pixelRatio: 1,
  enableSimulation: false,
  enableRenderLoop: false,
  fitViewOnInit: false,
  rescalePositions: false,
  pointDefaultSize: 12,
  pointDefaultColor: '#ff0000',
  pointGreyoutColor: '#0000ff',
  pointGreyoutOpacity: 1,
  linkDefaultColor: '#00ff00',
  linkDefaultWidth: 8,
  linkDefaultArrows: false,
  linkVisibilityMinTransparency: 1,
  linkGreyoutOpacity: 0.25,
  linkBlending: true,
}

const size = 128
const rows = [32, 64, 96]
const green = [0, 255, 0, 255]
const empty = [0, 0, 0, 0]
const hostPicking = { alpha: 7 / 255, linkIndexOffset: 6 }

async function createScene (overrides?: GraphConfig, mounted = false): Promise<{
  graph: ReturnType<typeof createContractGraph>;
  target: ReturnType<typeof createRenderTarget>;
  draw: (options?: GraphDrawOptions) => Promise<void>;
  destroy: () => void;
}> {
  const canvas = mounted ? document.createElement('canvas') : undefined
  const { device, destroy: destroyDevice } = await createContractDevice(canvas ? { createCanvasContext: { canvas } } : undefined)
  const host = mounted ? document.createElement('div') : null
  if (host) {
    host.style.cssText = 'width:128px;height:128px'
    document.body.append(host)
  }
  const graph = createContractGraph(host, { ...config, ...overrides }, Promise.resolve(device))
  const target = createRenderTarget(device, size)
  const destroy = (): void => {
    graph.destroy()
    target.destroy()
    destroyDevice()
    host?.remove()
  }
  try {
    graph.setPointPositions(Float32Array.of(2008, 2080, 2088, 2080, 2008, 2048, 2088, 2048, 2008, 2016, 2088, 2016))
    graph.setLinks(Float32Array.of(0, 1, 2, 3, 4, 5))
    graph.render(undefined, 0)
    await graph.ready
    graph.setViewTransform({ k: 1, x: 0, y: 0.5 }, [size, size])
    return { graph, target, draw: options => target.draw(graph, options), destroy }
  } catch (error) {
    destroy()
    throw error
  }
}

it('sets, replaces and clears link highlighting in host draws without rendering a new layout', async () => {
  const { graph, target, draw, destroy } = await createScene()
  const expectLinks = async (alphas: number[], picks?: number[]): Promise<void> => {
    await draw()
    for (const [i, alpha] of alphas.entries()) {
      const actual = target.pixel(64, rows[i]!)
      // Source-over against a transparent host target stores premultiplied green.
      expect(actual[0]).toBe(0)
      expect(actual[2]).toBe(0)
      expect(Math.abs(actual[1]! - alpha)).toBeLessThanOrEqual(1)
      expect(Math.abs(actual[3]! - alpha)).toBeLessThanOrEqual(1)
    }
    if (!picks) return
    await draw({ picking: hostPicking })
    expect(rows.map(y => target.pixel(64, y))).toEqual(picks.map(id => id ? [id, 0, 0, 7] : empty))
  }

  try {
    await expectLinks([255, 255, 255], [7, 8, 9])
    graph.setConfigPartial({ highlightedLinkIndices: [1, 1, -1, 1.5, 3], highlightedPointIndices: [0] })
    await expectLinks([64, 255, 64])
    expect(target.pixel(24, 32)).toEqual([255, 0, 0, 255])
    expect(target.pixel(104, 32)).toEqual([0, 0, 255, 255])

    graph.setConfigPartial({ highlightedLinkIndices: [0] })
    await expectLinks([255, 64, 64], [7, 8, 9])
    graph.setConfigPartial({ linkGreyoutOpacity: 0.5 })
    await expectLinks([255, 128, 128])
    graph.setConfigPartial({ linkGreyoutOpacity: 0 })
    await expectLinks([255, 0, 0], [7, 0, 0])

    graph.setConfigPartial({ linkBlending: false, linkGreyoutOpacity: 0.5 })
    await expectLinks([255, 0, 0], [7, 0, 0])
    graph.setConfigPartial({ highlightedLinkIndices: [] })
    await expectLinks([0, 0, 0], [0, 0, 0])
    graph.setConfigPartial({ highlightedLinkIndices: undefined })
    await expectLinks([255, 255, 255], [7, 8, 9])

    graph.setConfigPartial({ highlightedLinkIndices: [2] })
    await expectLinks([0, 0, 255])
    graph.setConfig(config)
    await expectLinks([255, 255, 255], [7, 8, 9])
  } finally { destroy() }
})

it('keeps queued links pending and applies highlights to their indices when the topology is replaced', async () => {
  const { graph, target, draw, destroy } = await createScene({ linkBlending: false, highlightedLinkIndices: [1] })
  try {
    await draw()
    expect(rows.map(y => target.pixel(64, y))).toEqual([empty, green, empty])

    graph.setLinks(Float32Array.of(4, 5, 0, 1))
    graph.setConfigPartial({ highlightedLinkIndices: [0] })
    await draw()
    expect(rows.map(y => target.pixel(64, y))).toEqual([green, empty, empty])

    graph.render(undefined, 0)
    await draw()
    expect(rows.map(y => target.pixel(64, y))).toEqual([empty, empty, green])
    await draw({ picking: hostPicking })
    expect(rows.map(y => target.pixel(64, y))).toEqual([empty, empty, [7, 0, 0, 7]])
  } finally { destroy() }
})

it('reveals the current animated link width when highlights are cleared', async () => {
  const ended = vi.fn()
  const { graph, target, draw, destroy } = await createScene({
    linkDefaultWidth: 4,
    linkBlending: false,
    transitionEasing: TransitionEasing.Linear,
    onTransitionEnd: ended,
  }, true)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const frame = async (time: number): Promise<void> => {
    clock.mockReturnValue(time)
    graph.renderOneFrame()
    await draw()
  }
  try {
    graph.setLinkWidths(Float32Array.of(12, 12, 12))
    graph.render(undefined, 1000)
    await frame(1000)
    expect(target.pixel(64, 67)).toEqual(empty)

    graph.setConfigPartial({ highlightedLinkIndices: [0] })
    await frame(1500)
    expect(target.pixel(64, 35)).toEqual(green)
    expect(target.pixel(64, 67)).toEqual(empty)
    expect(ended).not.toHaveBeenCalled()

    graph.setConfigPartial({ highlightedLinkIndices: undefined })
    await frame(1750)
    expect(target.pixel(64, 68)).toEqual(green)
    expect(target.pixel(64, 70)).toEqual(empty)
    expect(graph.getLinkWidthByIndex(1)).toBe(10)
    expect(ended).not.toHaveBeenCalled()

    await frame(2000)
    expect(target.pixel(64, 69)).toEqual(green)
    expect(ended.mock.calls).toEqual([[false]])
  } finally {
    clock.mockRestore()
    destroy()
  }
})
