import { describe, expect, it, vi } from 'vitest'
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
    try {
      graph.setPointStrokeWidths(Float32Array.of(4))
      graph.setPointStrokeColors(Float32Array.of(0, 0, 1, 1))
      graph.render(undefined, 0)
      expectColor(await pixelAt(2048, 109), [0, 0, 255, 255])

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

      clock.mockReturnValue(11000)
      graph.renderOneFrame()
      expectColor(await pixelAt(2048, 109), [255, 0, 0, 255])
    } finally {
      clock.mockRestore()
      destroy()
    }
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
