import { describe, expect, it, vi } from 'vitest'
import { PointShape } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

async function createScene (ringColors?: Float32Array, animated = false): Promise<{
  graph: ReturnType<typeof createContractGraph>;
  pixelAt: (spaceSize: number, x: number) => Promise<number[]>;
  destroy: () => void;
}> {
  const { device, destroy: destroyDevice } = await createContractDevice({
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const div = animated ? document.createElement('div') : null
  if (div) {
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
  }
  const graph = createContractGraph(div, {
    spaceSize: 2048,
    pixelRatio: 1,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    pointDefaultSize: 24,
    pointDefaultColor: '#ff0000',
    outlinedPointIndices: [0],
    transitionDuration: 0,
    transitionEasing: 'linear',
  }, Promise.resolve(device))
  if (ringColors) graph.setPointRingColors(ringColors)
  graph.setPointPositions(new Float32Array([1000, 1000]))
  graph.render()
  await graph.ready
  const target = createRenderTarget(device, 200)
  const pixelAt = async (spaceSize: number, x: number): Promise<number[]> => {
    graph.setViewTransform({
      k: 1, x: spaceSize / 2 - 1000 - 0.25, y: 1000 - spaceSize / 2,
    }, [200, 200])
    // Align the sampled pixel with the interior of the narrow ring.
    await target.draw(graph)
    return target.pixel(x, 100)
  }
  const destroy = (): void => {
    graph.destroy()
    target.destroy()
    destroyDevice()
    div?.remove()
  }
  return { graph, pixelAt, destroy }
}

const expectColor = (actual: number[], expected: number[]): void => {
  expect(Math.max(...actual.map((channel, i) => Math.abs(channel - expected[i]!))), `RGBA ${actual} vs. ${expected}`).toBeLessThanOrEqual(1)
}

describe('outer ring colors', () => {
  it('uses the default for non-finite contrast and clamps finite contrast', async () => {
    const { graph, pixelAt, destroy } = await createScene()
    try {
      graph.setConfigPartial({ outlinedPointRingColor: 'auto', outlinedPointRingContrast: 0.1 })
      const fallback = await pixelAt(2048, 114)
      for (const contrast of [NaN, Infinity, -Infinity]) {
        graph.setConfigPartial({ outlinedPointRingContrast: contrast })
        expectColor(await pixelAt(2048, 114), fallback)
      }
      graph.setConfigPartial({ outlinedPointRingContrast: 0 })
      const zero = await pixelAt(2048, 114)
      graph.setConfigPartial({ outlinedPointRingContrast: -1 })
      expectColor(await pixelAt(2048, 114), zero)
      graph.setConfigPartial({ outlinedPointRingContrast: 1 })
      const one = await pixelAt(2048, 114)
      graph.setConfigPartial({ outlinedPointRingContrast: 2 })
      expectColor(await pixelAt(2048, 114), one)
    } finally { destroy() }
  })

  it('shades rings from the interpolated fill during a color transition', async () => {
    const scene = await createScene(undefined, true)
    const reference = await createScene()
    let clock: ReturnType<typeof vi.spyOn> | undefined
    try {
      scene.graph.setConfigPartial({ outlinedPointRingColor: 'auto', transitionEasing: 'linear' })
      clock = vi.spyOn(performance, 'now').mockReturnValue(0)
      scene.graph.setPointColors(new Float32Array([0, 0, 1, 1]))
      scene.graph.render(undefined, 10000)
      clock.mockReturnValue(5000)
      scene.graph.renderOneFrame()
      const midRing = await scene.pixelAt(2048, 114)
      expectColor(await scene.pixelAt(2048, 100), [128, 0, 128, 255])
      scene.graph.setConfigPartial({
        backgroundColor: '#000000',
        highlightedPointIndices: [],
        pointGreyoutColor: '#00ff00',
        pointGreyoutOpacity: 0,
      })
      expectColor(await scene.pixelAt(2048, 100), [0, 0, 0, 0])
      const alpha = midRing[3]!
      // The original premultiplied shade is blended 65% toward a dark 0.2 grey.
      const dimmed = midRing.slice(0, 3).map(channel => Math.round(channel * 0.35 + alpha * 0.65 * 0.2))
      expectColor(await scene.pixelAt(2048, 114), [...dimmed, alpha])
      clock.mockRestore()
      clock = undefined
      reference.graph.setConfigPartial({ outlinedPointRingColor: 'auto' })
      reference.graph.setPointColors(new Float32Array([0.5, 0, 0.5, 1]))
      reference.graph.render()
      expectColor(midRing, await reference.pixelAt(2048, 114))
      reference.graph.setPointColors(new Float32Array([0, 0, 1, 1]))
      reference.graph.render()
      expect(midRing).not.toEqual(await reference.pixelAt(2048, 114))
    } finally {
      clock?.mockRestore()
      scene.destroy()
      reference.destroy()
    }
  })

  it('applies outline membership and defaults before committing queued ring colors', async () => {
    const { graph, pixelAt, destroy } = await createScene()
    const colors = Float32Array.of(NaN, NaN, NaN, NaN, 1, 1, 0, 1)
    try {
      graph.setPointPositions(Float32Array.of(1000, 1000, 1060, 1000))
      graph.setPointRingColors(colors)
      graph.render()
      expectColor(await pixelAt(2048, 114), [255, 255, 255, 255])
      expectColor(await pixelAt(2048, 174), [0, 0, 0, 0])

      colors.set([0, 0, 1, 1], 4)
      graph.setPointRingColors(colors)
      graph.setConfigPartial({ outlinedPointIndices: [1], outlinedPointRingColor: '#00ff00' })
      expectColor(await pixelAt(2048, 114), [0, 0, 0, 0])
      expectColor(await pixelAt(2048, 174), [255, 255, 0, 255])

      graph.setConfigPartial({ outlinedPointIndices: [0, 1], pointDefaultStrokeWidth: 1 })
      expectColor(await pixelAt(2048, 114), [0, 255, 0, 255])
      expectColor(await pixelAt(2048, 174), [255, 255, 0, 255])
      graph.render()
      expectColor(await pixelAt(2048, 174), [0, 0, 255, 255])
    } finally { destroy() }
  })

  it('applies pending ring colors on a config rebuild and revalidates them when the count changes', async () => {
    const { graph, pixelAt, destroy } = await createScene()
    const twoPoints = Float32Array.of(1000, 1000, 1060, 1000)
    try {
      graph.setPointRingColors(Float32Array.of(0, 0, 1, 1))
      graph.setConfigPartial({ spaceSize: 4096 })
      expectColor(await pixelAt(4096, 114), [0, 0, 255, 255])

      graph.setPointPositions(twoPoints)
      graph.render()
      graph.setConfigPartial({ outlinedPointIndices: [0, 1] })
      expectColor(await pixelAt(4096, 114), [255, 255, 255, 255])
      expectColor(await pixelAt(4096, 174), [255, 255, 255, 255])

      graph.setPointRingColors(Float32Array.of(0, 1, 0, 1, 0, 0, 1, 1))
      graph.render()
      expectColor(await pixelAt(4096, 114), [0, 255, 0, 255])
      expectColor(await pixelAt(4096, 174), [0, 0, 255, 255])
      graph.setPointPositions(Float32Array.of(1000, 1000))
      graph.render()
      expectColor(await pixelAt(4096, 114), [255, 255, 255, 255])

      graph.setPointPositions(twoPoints)
      graph.render()
      expectColor(await pixelAt(4096, 114), [0, 255, 0, 255])
      expectColor(await pixelAt(4096, 174), [0, 0, 255, 255])
    } finally { destroy() }
  })

  it('uses the white default, explicit RGBA, and whole-point NaN fallback without changing the fill', async () => {
    const { graph, pixelAt, destroy } = await createScene()
    try {
      expectColor(await pixelAt(2048, 114), [255, 255, 255, 255])
      graph.setPointRingColors(new Float32Array([0, 0, 1, 1]))
      graph.render()
      expectColor(await pixelAt(2048, 114), [0, 0, 255, 255])
      expectColor(await pixelAt(2048, 100), [255, 0, 0, 255])
      graph.setConfigPartial({ outlinedPointRingColor: '#00ff00' })
      expectColor(await pixelAt(2048, 114), [0, 0, 255, 255])
      graph.setPointRingColors(new Float32Array())
      graph.render()
      expectColor(await pixelAt(2048, 114), [0, 255, 0, 255])
      graph.setPointRingColors(new Float32Array([NaN, 0, 1, 1]))
      graph.render()
      expectColor(await pixelAt(2048, 114), [0, 255, 0, 255])
      graph.setConfigPartial({ outlinedPointRingColor: '#ff00ff' })
      expectColor(await pixelAt(2048, 114), [255, 0, 255, 255])
    } finally { destroy() }
  })

  it('updates ring colors with point positions and restores them after an empty layout', async () => {
    const { graph, pixelAt, destroy } = await createScene(Float32Array.of(0, 0, 1, 1))
    try {
      expectColor(await pixelAt(2048, 114), [0, 0, 255, 255])
      graph.setPointPositions(Float32Array.of(1040, 1000))
      graph.setPointRingColors(Float32Array.of(0, 1, 0, 1))
      graph.render()
      expectColor(await pixelAt(2048, 114), [0, 0, 0, 0])
      expectColor(await pixelAt(2048, 154), [0, 255, 0, 255])

      graph.setPointPositions(new Float32Array())
      graph.render()
      expectColor(await pixelAt(2048, 154), [0, 0, 0, 0])

      graph.setPointPositions(Float32Array.of(1040, 1000))
      graph.render()
      expectColor(await pixelAt(2048, 154), [0, 255, 0, 255])
    } finally { destroy() }
  })

  it('keeps an ongoing stroke transition when the ring colors are added and cleared', async () => {
    const { graph, pixelAt, destroy } = await createScene(undefined, true)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const started = vi.fn()
    const ended = vi.fn()
    try {
      graph.setPointStrokeWidths(Float32Array.of(4))
      graph.setPointStrokeColors(Float32Array.of(0, 0, 1, 1))
      graph.render(undefined, 0)
      expectColor(await pixelAt(2048, 109), [0, 0, 255, 255])

      graph.setConfigPartial({ onTransitionStart: started, onTransitionEnd: ended })
      graph.setPointStrokeWidths(Float32Array.of(0))
      graph.setPointRingColors(Float32Array.of(0, 1, 0, 1))
      graph.render(undefined, 10000)
      graph.renderOneFrame()
      expectColor(await pixelAt(2048, 114), [0, 255, 0, 255])
      expectColor(await pixelAt(2048, 109), [0, 0, 255, 255])

      clock.mockReturnValue(1000)
      graph.renderOneFrame()
      graph.setPointRingColors(new Float32Array())
      graph.render(undefined, 10000)
      graph.renderOneFrame()
      expectColor(await pixelAt(2048, 114), [255, 255, 255, 255])
      expectColor(await pixelAt(2048, 109), [0, 0, 255, 255])
      expect(started).toHaveBeenCalledOnce()
      expect(ended).not.toHaveBeenCalled()

      clock.mockReturnValue(10000)
      graph.renderOneFrame()
      expectColor(await pixelAt(2048, 109), [255, 0, 0, 255])
      expect(ended.mock.calls).toEqual([[false]])
    } finally {
      clock.mockRestore()
      destroy()
    }
  })

  it('dims explicit ring RGB from the live background without changing ring alpha', async () => {
    const { graph, pixelAt, destroy } = await createScene(Float32Array.of(0, 0, 1, 0.5))
    try {
      graph.setConfigPartial({ backgroundColor: '#000000', pointOpacity: 0 })
      expectColor(await pixelAt(2048, 100), [0, 0, 0, 0])
      const original = await pixelAt(2048, 114)
      expectColor(original, [0, 0, 128, 128])
      graph.setConfigPartial({ highlightedPointIndices: [], pointGreyoutColor: '#00ff00', pointGreyoutOpacity: 0 })
      expectColor(await pixelAt(2048, 100), [0, 0, 0, 0])
      expectColor(await pixelAt(2048, 114), [17, 17, 61, 128])

      graph.setConfigPartial({ backgroundColor: '#ffffff' })
      expectColor(await pixelAt(2048, 114), [83, 83, 128, 128])
    } finally { destroy() }
  })

  it('sizes the ring and uses the live background to grey out an image-only point', async () => {
    const { graph, pixelAt, destroy } = await createScene(Float32Array.of(0, 0, 1, 1))
    try {
      graph.setPointShapes(Float32Array.of(PointShape.None))
      graph.setImageData([new ImageData(Uint8ClampedArray.of(0, 255, 0, 255), 1, 1)])
      graph.setPointImageIndices(Float32Array.of(0))
      graph.setPointImageSizes(Float32Array.of(48))
      graph.render()
      expectColor(await pixelAt(2048, 100), [0, 255, 0, 255])
      expectColor(await pixelAt(2048, 129), [0, 0, 255, 255])
      expectColor(await pixelAt(2048, 135), [0, 0, 0, 0])

      // The opaque green image mixes 65% toward max(background RGB, 0.8).
      graph.setConfigPartial({ highlightedPointIndices: [], backgroundColor: '#ffffff' })
      expectColor(await pixelAt(2048, 100), [166, 255, 166, 255])
      graph.setConfigPartial({ backgroundColor: '#ffe6b3' })
      expectColor(await pixelAt(2048, 100), [166, 239, 133, 255])
      graph.setConfigPartial({ backgroundColor: [1, 1, 1, 0] })
      expectColor(await pixelAt(2048, 100), [166, 255, 166, 255])
    } finally { destroy() }
  })

  it('derives shades from the fill, including NaN fallback, and preserves input arrays', async () => {
    const { graph, pixelAt, destroy } = await createScene()
    try {
      const colors = new Float32Array([NaN, NaN, NaN, NaN])
      graph.setPointRingColors(colors)
      graph.render()
      graph.setConfigPartial({ outlinedPointRingColor: 'darken', outlinedPointRingContrast: 0.16 })
      const dark = await pixelAt(2048, 114)
      graph.setConfigPartial({ outlinedPointRingColor: 'lighten' })
      const light = await pixelAt(2048, 114)
      const luminance = (c: number[]): number => 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number)
      expect(luminance(light)).toBeGreaterThan(luminance(dark))
      graph.setConfigPartial({ outlinedPointRingColor: 'auto' })
      expect(await pixelAt(2048, 114)).toEqual(dark)
      expect(Array.from(colors).every(Number.isNaN)).toBe(true)
      graph.setPointRingColors(new Float32Array([0, 0, 1, 1]))
      graph.render()
      graph.setConfigPartial({ spaceSize: 4096 })
      expectColor(await pixelAt(4096, 114), [0, 0, 255, 255])
    } finally { destroy() }
  })

  it('lightens dark fills automatically and respects per-point alpha and ring visibility', async () => {
    const { graph, pixelAt, destroy } = await createScene()
    try {
      graph.setPointColors(new Float32Array([0, 0, 1, 1]))
      graph.render()
      graph.setConfigPartial({ outlinedPointRingColor: 'lighten' })
      const light = await pixelAt(2048, 114)
      graph.setConfigPartial({ outlinedPointRingColor: 'auto' })
      expect(await pixelAt(2048, 114)).toEqual(light)
      graph.setPointRingColors(new Float32Array([0, 0, 1, 0.5]))
      graph.render()
      expectColor(await pixelAt(2048, 114), [0, 0, 127, 127])
      graph.setConfigPartial({ outlinedPointIndices: undefined })
      expectColor(await pixelAt(2048, 114), [0, 0, 0, 0])
      expectColor(await pixelAt(2048, 100), [0, 0, 255, 255])
    } finally { destroy() }
  })
})
