import { describe, expect, it, vi } from 'vitest'
import { LinkStyle, type Graph, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createContractDevice, createHostTarget } from '../host-target'

const FOOTPRINT_CONFIG: GraphConfig = {
  pixelRatio: 1,
  enableSimulation: false,
  rescalePositions: false,
  pointDefaultSize: 8,
  pointDefaultColor: '#ff0000',
  pointSelectionMode: 'touch',
}
const FOOTPRINT_POSITION = Float32Array.of(2048, 2048)
const NO_PIXEL = [0, 0, 0, 0]
const MISSED_FOOTPRINT = { color: NO_PIXEL, pick: NO_PIXEL, rect: [], lasso: [] }
const PICKED_FOOTPRINT = { pick: [1, 0, 0, 7], rect: [0], lasso: [0] }
const POINT_FOOTPRINT = { color: [255, 0, 0, 255], ...PICKED_FOOTPRINT }
const IMAGE_FOOTPRINT = { color: [0, 255, 0, 255], ...PICKED_FOOTPRINT }

type FootprintSample = { color: number[]; pick: number[]; rect: number[] | null; lasso: number[] | null }

async function createFootprintGraph (x = 76): Promise<{
  graph: Graph<boolean>;
  sample: () => Promise<FootprintSample>;
  cleanup: () => void;
}> {
  const { device, destroy } = await createContractDevice()
  const graph = createContractGraph(null, FOOTPRINT_CONFIG, Promise.resolve(device))
  const target = createHostTarget(device, 128, 128)
  graph.setPointPositions(FOOTPRINT_POSITION.slice())
  graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])

  const pixel = async (picking?: { alpha: number }): Promise<number[]> => {
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass, { picking }) } finally { pass.end() }
    return target.pixel(await target.read(), x, 64)
  }
  const sample = async (): Promise<FootprintSample> => ({
    color: await pixel(),
    pick: await pixel({ alpha: 7 / 255 }),
    rect: await graph.findPointsInRectAsync([[x - 2, 62], [x + 2, 66]]),
    lasso: await graph.findPointsInPolygonAsync([[x - 2, 62], [x + 2, 62], [x + 2, 66], [x - 2, 66]]),
  })
  const cleanup = (): void => {
    graph.destroy()
    target.destroy()
    destroy()
  }
  return { graph, sample, cleanup }
}

it.each(['new', 'reused'])('refreshes the default point size with a %s size array queued', async source => {
  const { graph, sample, cleanup } = await createFootprintGraph()
  try {
    await graph.ready
    const initialSizes = Float32Array.of(NaN)
    graph.setPointSizes(initialSizes)
    graph.render(undefined, 0)
    await expect(sample()).resolves.toEqual(MISSED_FOOTPRINT)

    const appliedSizes = graph.graph.pointSizes
    graph.render(undefined, 0)
    expect(graph.graph.pointSizes).toBe(appliedSizes)

    const pendingPositions = Float32Array.of(2088, 2048)
    const pendingSizes = source === 'reused' ? initialSizes : new Float32Array(1)
    pendingSizes[0] = 4
    graph.setPointPositions(pendingPositions)
    graph.setPointSizes(pendingSizes)
    graph.setConfig({ ...FOOTPRINT_CONFIG, pointDefaultSize: 40 })
    expect(graph.getPointSizes()).toEqual(Float32Array.of(40))
    await expect(sample()).resolves.toEqual(POINT_FOOTPRINT)

    graph.setConfigPartial({ pointDefaultSize: 8 })
    expect(graph.getPointSizes()).toEqual(Float32Array.of(8))
    await expect(sample()).resolves.toEqual(MISSED_FOOTPRINT)
    await expect(graph.getPointPositionsAsync()).resolves.toEqual(FOOTPRINT_POSITION)
    graph.render(undefined, 0)
    expect(graph.getPointSizes()).toEqual(pendingSizes)
    await expect(graph.getPointPositionsAsync()).resolves.toEqual(pendingPositions)
  } finally { cleanup() }
})

it.each([
  { override: 'missing', appliedSize: undefined, x: 76 },
  { override: 'NaN', appliedSize: NaN, x: 76 },
  { override: 'explicit', appliedSize: 64, x: 90 },
])('refreshes images with a $override size override before applying queued sizes', async ({ appliedSize, x }) => {
  const { graph, sample, cleanup } = await createFootprintGraph(x)
  try {
    await graph.ready
    graph.setImageData([new ImageData(Uint8ClampedArray.of(0, 255, 0, 255), 1, 1)])
    graph.setPointImageIndices(Float32Array.of(0))
    const sizes = Float32Array.of(appliedSize ?? 4)
    if (appliedSize !== undefined) graph.setPointImageSizes(sizes)
    graph.render(undefined, 0)

    const explicitSize = Number.isFinite(appliedSize)
    await expect(sample()).resolves.toEqual(explicitSize ? IMAGE_FOOTPRINT : MISSED_FOOTPRINT)

    // Exercise the applied snapshot by resubmitting the same image-size array.
    sizes[0] = 4
    graph.setPointImageSizes(sizes)
    graph.setConfigPartial({ pointDefaultSize: 40 })
    await expect(sample()).resolves.toEqual(IMAGE_FOOTPRINT)

    graph.render(undefined, 0)
    await expect(sample()).resolves.toEqual(explicitSize ? MISSED_FOOTPRINT : POINT_FOOTPRINT)
  } finally { cleanup() }
})

it('keeps the image and its footprint after an atlas replacement is rejected', async () => {
  const { graph, sample, cleanup } = await createFootprintGraph()
  try {
    await graph.ready
    graph.setImageData([
      new ImageData(Uint8ClampedArray.of(0, 0, 255, 255), 1, 1),
      new ImageData(Uint8ClampedArray.of(0, 255, 0, 255), 1, 1),
    ])
    graph.setPointImageIndices(Float32Array.of(1))
    graph.setPointImageSizes(Float32Array.of(40))
    graph.render(undefined, 0)

    await expect(sample()).resolves.toEqual(IMAGE_FOOTPRINT)

    // ImageData itself rejects zero dimensions, so supply the unpackable list directly.
    const invalid = { width: 0, height: 0, data: new Uint8ClampedArray() } as ImageData
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      graph.setImageData([invalid])
      expect(warning).toHaveBeenCalled()
    } finally { warning.mockRestore() }

    await expect(sample()).resolves.toEqual(IMAGE_FOOTPRINT)
    graph.render(undefined, 0)
    await expect(sample()).resolves.toEqual(IMAGE_FOOTPRINT)
  } finally { cleanup() }
})

it('uses the host pixel ratio for point and link color and picking', async () => {
  const { device, destroy } = await createContractDevice()
  const graph = createContractGraph(null, {
    pixelRatio: 2,
    enableSimulation: false,
    rescalePositions: false,
    pointDefaultSize: 16,
    pointDefaultColor: '#ff0000',
    linkDefaultWidth: 6,
    linkDefaultColor: '#00ff00',
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
  }, Promise.resolve(device))
  const size = 128
  const target = createHostTarget(device, size, size)
  const render = async (pixelRatio?: number, picking?: { alpha: number; linkIndexOffset: number }): Promise<Uint8Array> => {
    const viewportSize = 64 * (pixelRatio ?? 2)
    const offset = (size - viewportSize) / 2
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try {
      pass.setParameters({ viewport: [offset, offset, viewportSize, viewportSize] })
      graph.drawToRenderPass(pass, { pixelRatio, picking })
    } finally { pass.end() }
    return await target.read()
  }
  const at = target.pixel
  try {
    graph.setPointPositions(Float32Array.of(2036, 2048, 2060, 2048))
    graph.setLinks(Float32Array.of(0, 1))
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [64, 64])
    graph.render()
    await graph.ready
    expect(graph.spaceToScreenPosition([2036, 2048])).toEqual([20, 32])

    // The small host viewport runs at 1× even though the graph is configured for 2×.
    // Probe far enough from antialiasing edges and beyond the 1× point and link.
    const color1x = await render(1)
    expect(at(color1x, 52, 64)).toEqual([255, 0, 0, 255])
    expect(at(color1x, 64, 64)).toEqual([0, 255, 0, 255])
    expect(at(color1x, 41, 64)).toEqual([0, 0, 0, 0])
    expect(at(color1x, 64, 68)).toEqual([0, 0, 0, 0])

    const pick = { alpha: 7 / 255, linkIndexOffset: 2 }
    const pick1x = await render(1, pick)
    expect(at(pick1x, 52, 64)).toEqual([1, 0, 0, 7])
    expect(at(pick1x, 64, 64)).toEqual([3, 0, 0, 7])
    expect(at(pick1x, 41, 64)).toEqual([0, 0, 0, 0])
    // Links have an additional five CSS pixels of pick width.
    expect(at(pick1x, 64, 71)).toEqual([0, 0, 0, 0])

    // When the next pass omits the override, it uses the graph's original 2× ratio.
    const color2x = await render()
    expect(at(color2x, 29, 64)).toEqual([255, 0, 0, 255])
    expect(at(color2x, 64, 68)).toEqual([0, 255, 0, 255])
    const pick2x = await render(undefined, pick)
    expect(at(pick2x, 29, 64)).toEqual([1, 0, 0, 7])
    expect(at(pick2x, 64, 71)).toEqual([3, 0, 0, 7])
    expect(graph.config.pixelRatio).toBe(2)
    expect(graph.spaceToScreenPosition([2036, 2048])).toEqual([20, 32])

    graph.setConfigPartial({ linkBlending: false })
    graph.setLinkWidths(Float32Array.of(0.125))
    graph.render()
    graph.setViewTransform({ k: 1, x: 0, y: 0.125 }, [64, 64])
    const thinLink = await render(1)
    // The nearest sample is 0.375 backing pixels from the centerline. The host's
    // 1 px floor reaches it, while a floor computed with the graph's 2× ratio misses.
    const green = [63, 64].map(y => at(thinLink, 64, y)[1])
    expect(green).toEqual(expect.arrayContaining([0, 255]))
  } finally {
    graph.destroy()
    target.destroy()
    destroy()
  }
})

describe('host picking', () => {
  it('draws picking colors for a host pick pass: index + 1 as RGB bytes, the host alpha, hard edges', async () => {
    const { device, destroy } = await createContractDevice()
    // Two points 50 units apart, one link between them; the view puts (1000, 1000) at the
    // centre of a 200 × 200 target, one pixel per space unit, at pixel ratio 1
    const graph = createContractGraph(null, {
      spaceSize: 4096,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
      linkDefaultWidth: 6,
      linkVisibilityMinTransparency: 1,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
    graph.setLinks(new Float32Array([0, 1]))
    graph.setImageData([new ImageData(1, 1)])
    graph.setPointImageIndices(Float32Array.of(-1, 0))
    graph.setPointImageSizes(Float32Array.of(0, 32))
    graph.render()
    await graph.ready
    const target = createHostTarget(device, 200, 200)
    try {
      // setViewTransform's formula, inverted for k = 1 and (1000, 1000) → (100, 100), with
      // the world origin at the centre of the default 4096 space
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k: 1, x: 100 - (1000 - ox + 200 / 2), y: 100 - (oy - 1000 + 200 / 2) }, [200, 200])
      expect(graph.spaceToScreenPosition([1000, 1000])).toEqual([100, 100])

      const renderPass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
      graph.drawToRenderPass(renderPass, { picking: { alpha: 7 / 255, linkIndexOffset: 2 } })
      renderPass.end()
      const pixels = await target.read()
      const at = (x: number, y: number): number[] => target.pixel(pixels, x, y)

      // Point 0 at the centre, point 1 fifty pixels right: index + 1 in R, the host's alpha
      expect(at(100, 100)).toEqual([1, 0, 0, 7])
      expect(at(150, 100)).toEqual([2, 0, 0, 7])
      // Outside the circle, point 1's transparent image still picks over the link.
      expect(at(137, 100)).toEqual([2, 0, 0, 7])
      // The link between them: linkIndexOffset + 0 + 1
      expect(at(125, 100)).toEqual([3, 0, 0, 7])
      // Hard edges: just outside the 20 px point, and off the link, nothing
      expect(at(100, 113)).toEqual([0, 0, 0, 0])
      expect(at(125, 112)).toEqual([0, 0, 0, 0])
      expect(at(20, 20)).toEqual([0, 0, 0, 0])
    } finally {
      graph.destroy()
      target.destroy()
      destroy()
    }
  })
})

describe('host hover', () => {
  it('draws the hover ring and hovered-link width a host sets, whatever renderHoveredPointRing says, and leaves focus alone', async () => {
    const { device, destroy } = await createContractDevice()
    // The host-picking test's scene: two points, one link, one pixel per space unit.
    // renderHoveredPointRing is off: it gates only cosmos.gl's own pointer hover
    const graph = createContractGraph(null, {
      spaceSize: 4096,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
      linkDefaultWidth: 2,
      linkVisibilityMinTransparency: 1,
      renderHoveredPointRing: false,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
    graph.setLinks(new Float32Array([0, 1]))
    graph.render()
    await graph.ready
    const target = createHostTarget(device, 200, 200)
    const draw = async (): Promise<Uint8Array> => {
      const renderPass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
      graph.drawToRenderPass(renderPass)
      renderPass.end()
      return await target.read()
    }
    const changed = (a: Uint8Array, b: Uint8Array): number => {
      let count = 0
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) count += 1
      }
      return count
    }
    const covered = (pixels: Uint8Array): number => {
      let count = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! > 0) count += 1
      return count
    }
    try {
      // (1000, 1000) on screen at (100, 100), with the world origin at the centre of the default 4096 space
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k: 1, x: 100 - (1000 - ox + 200 / 2), y: 100 - (oy - 1000 + 200 / 2) }, [200, 200])
      const plain = await draw()

      graph.setHostHoveredPoint(0)
      const ringed = await draw()
      expect(changed(plain, ringed)).toBeGreaterThan(0)
      // Hover is not focus: the config and the focus ring stay as they were
      expect(graph.config.focusedPointIndex).toBeUndefined()

      // A config update keeps the host's hover
      graph.setConfigPartial({ hoveredPointRingColor: 'white' })
      expect(changed(ringed, await draw())).toBe(0)

      graph.setHostHoveredPoint(undefined)
      expect(changed(plain, await draw())).toBe(0)

      // The hovered link draws wider, by hoveredLinkWidthIncrease
      graph.setHostHoveredLink(0)
      expect(covered(await draw())).toBeGreaterThan(covered(plain))
      expect(graph.config.focusedLinkIndex).toBeUndefined()
      graph.setHostHoveredLink(undefined)
      expect(changed(plain, await draw())).toBe(0)
    } finally {
      graph.destroy()
      target.destroy()
      destroy()
    }
  })

  it('draws no ring for a host-hovered point the data no longer has', async () => {
    const { device, destroy } = await createContractDevice()
    const graph = createContractGraph(null, {
      spaceSize: 4096,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array([60, 60, 110, 60]))
    graph.render()
    await graph.ready
    const target = createHostTarget(device, 200, 200)
    const draw = async (): Promise<Uint8Array> => {
      const renderPass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
      graph.drawToRenderPass(renderPass)
      renderPass.end()
      return await target.read()
    }
    try {
      // One pixel per space unit, with the space origin on screen at (40, 160): a ring
      // read from outside the data would land there
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k: 1, x: 40 - (200 / 2 - ox), y: 160 - (oy + 200 / 2) }, [200, 200])
      graph.setHostHoveredPoint(1)

      // The data shrinks to one point; the host has not hovered again yet
      graph.setPointPositions(new Float32Array([60, 60]))
      graph.render()
      const hovered = await draw()
      graph.setHostHoveredPoint(undefined)
      expect(Array.from(hovered)).toEqual(Array.from(await draw()))
    } finally {
      graph.destroy()
      target.destroy()
      destroy()
    }
  })
})

it('composes visual and pick passes on a borrowed device', async () => {
  const errors: string[] = []
  const { device, destroy } = await createContractDevice({
    createCanvasContext: { canvas: document.createElement('canvas'), autoResize: false },
    onError: err => { errors.push(err.message); return true },
  })
  const canvasTarget = vi.spyOn(device.canvasContext!, 'getCurrentFramebuffer')
  const graph = createContractGraph(null, {
    spaceSize: 128,
    enableSimulation: false,
    rescalePositions: false,
    pixelRatio: 1,
    pointDefaultSize: 16,
    linkDefaultWidth: 2,
    linkVisibilityMinTransparency: 1,
    linkDefaultArrows: false,
    linkDashLength: 2,
    linkDashGap: 8,
    hoveredLinkWidthIncrease: 8,
    hoveredLinkColor: '#00ff00',
    renderHoveredPointRing: false,
    hoveredPointRingColor: '#ff0000',
  }, Promise.resolve(device))
  const width = 96
  const height = 64
  const target = createHostTarget(device, width, height)
  let pixels: Uint8Array
  const pixel = (x: number, y: number): number[] => target.pixel(pixels, x, y)
  const draw = async (isPicking = false, pixelRatio?: number, viewport?: [number, number, number, number]): Promise<void> => {
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try {
      if (viewport) pass.setParameters({ viewport })
      graph.drawToRenderPass(pass, {
        pixelRatio,
        picking: isPicking ? { alpha: 7 / 255, linkIndexOffset: 1000 } : undefined,
      })
    } finally { pass.end() }
    pixels = await target.read()
  }
  try {
    const swiftShader = device.info.gpuArchitecture?.toLowerCase().includes('swiftshader')
    if (device.type === 'webgpu' && import.meta.env.COSMOS_TEST_SWIFTSHADER) {
      expect(device.info.type).toBe('webgpu')
      expect(device.info.fallback).toBe(true)
      expect(swiftShader).toBe(true)
    }
    graph.setPointPositions(new Float32Array([32, 64, 96, 64]))
    graph.setLinks(new Float32Array([0, 1]))
    graph.setPointColors(new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]))
    graph.setLinkStyles(new Float32Array([LinkStyle.Dashed]))
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [width, height])
    graph.render()
    await graph.ready
    graph.renderOneFrame()
    expect(canvasTarget).not.toHaveBeenCalled()
    expect(graph.spaceToScreenPosition([32, 64])).toEqual([16, 32])

    await draw(true)
    expect(pixel(16, 32)).toEqual([1, 0, 0, 7])
    expect(pixel(80, 32)).toEqual([2, 0, 0, 7])
    // A dash gap belongs to the link in the host's picking pass.
    expect(pixel(50, 32)).toEqual([233, 3, 0, 7])
    expect(pixel(16, 46)).toEqual([0, 0, 0, 0])
    // Deck thumbnails move the render viewport inside a shared target. The
    // shader still receives framebuffer-relative fragment coordinates there.
    const thumbnail: [number, number, number, number] = [32, 16, 48, 32]
    graph.setViewTransform({ k: 0.5, x: 12, y: 8 }, [48, 32])
    expect(graph.spaceToScreenPosition([32, 64])).toEqual([8, 16])
    await draw(false, 1, thumbnail)
    expect(pixel(40, 32)).toEqual([255, 0, 0, 255])
    expect(pixel(72, 32)).toEqual([0, 255, 0, 255])
    await draw(true, 1, thumbnail)
    expect(pixel(40, 32)).toEqual([1, 0, 0, 7])
    expect(pixel(72, 32)).toEqual([2, 0, 0, 7])
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [width, height])
    await draw()
    expect(pixel(50, 32)).toEqual([0, 0, 0, 0])
    expect(pixel(16, 41)).toEqual([0, 0, 0, 0])

    graph.setHostHoveredPoint(0)
    graph.setHostHoveredLink(0)
    graph.setConfigPartial({ linkDashLength: 32 })
    await draw()
    // Subpixel coverage at this antialiased edge gives alpha 95 on Metal and 100 on SwiftShader.
    const ring = pixel(16, 41)
    const ringAlpha = ring[3]!
    expect(ringAlpha).toBeGreaterThanOrEqual(95)
    expect(ringAlpha).toBeLessThanOrEqual(100)
    expect(ring).toEqual([ringAlpha, 0, 0, ringAlpha])
    expect((pixel(32, 35))[1]).toBe(255)
    expect(graph.config.focusedPointIndex).toBeUndefined()
    await draw(true)
    expect(pixel(50, 38)).toEqual([233, 3, 0, 7]) // host pick includes the widened host-hover stroke

    // A Retina application can share a graph with a host drawing at one device pixel per CSS pixel.
    graph.setConfigPartial({ pixelRatio: 2 })
    await draw(false, 1)
    expect(pixel(16, 32)).toEqual([255, 0, 0, 255])
    expect(pixel(80, 32)).toEqual([0, 255, 0, 255])
    await draw(true, 1)
    expect(pixel(16, 32)).toEqual([1, 0, 0, 7])
    expect(pixel(80, 32)).toEqual([2, 0, 0, 7])
    expect(pixel(50, 32)).toEqual([233, 3, 0, 7])
    expect(graph.config.pixelRatio).toBe(2)

    // Put the green point directly under the red host-hover ring. The overlay
    // must paint over the green fill, while the host pick still returns point 1.
    graph.setPointPosition(1, 32, 55)
    graph.setHostHoveredPoint(undefined)
    await draw(false, 1)
    expect(pixel(16, 41)).toEqual([0, 255, 0, 255])
    graph.setHostHoveredPoint(0)
    await draw(false, 1)
    expect(pixel(16, 41)).toEqual([ringAlpha, 255 - ringAlpha, 0, 255])
    await draw(true, 1)
    expect(pixel(16, 41)).toEqual([2, 0, 0, 7])

    graph.destroy()
    // The host can keep drawing and reading its own targets after the graph releases its resources.
    await draw()
    expect(pixel(16, 32)).toEqual([0, 0, 0, 0])
    expect(errors).toEqual([])
  } finally {
    canvasTarget.mockRestore()
    graph.destroy()
    target.destroy()
    destroy()
  }
})
