import { describe, it, expect } from 'vitest'
import { luma, type Framebuffer } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'

import { Graph, LinkArrowPosition, LinkStyle, PointShape, type GraphConfig } from '@cosmos.gl/graph'
import { GraphData } from '@/graph/modules/GraphData'
import type { Lines } from '@/graph/modules/Lines'
import { defaultConfigValues } from '@/graph/variables'

const SIZE = 200
/** World positions: the link runs left to right, 100 units long. */
const SOURCE: [number, number] = [950, 1000]
const TARGET: [number, number] = [1050, 1000]

type Pixel = { x: number; y: number; alpha: number }

/**
 * A two-point graph with one green link, drawn into a 200×200 target. Measure the link
 * independently of the point so that a point or image cannot cover up an overshoot.
 */
const createScene = async (config: GraphConfig = {}): Promise<{
  graph: Graph;
  /** Draws at zoom `k`, returning pixels relative to the target. */
  linkPixels: (k?: number) => Pixel[];
  pick: (pass: 'index' | 'host', x: number) => boolean;
  destroy: () => void;
}> => {
  const device = await luma.createDevice({
    type: 'webgl',
    adapters: [webgl2Adapter],
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const graph = new Graph(null, {
    pixelRatio: 1,
    enableSimulation: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    pointDefaultSize: 40,
    linkDefaultColor: '#00ff00',
    linkDefaultWidth: 4,
    linkDefaultArrows: true,
    linkVisibilityMinTransparency: 1,
    ...config,
  }, Promise.resolve(device))
  graph.setPointPositions(new Float32Array([...SOURCE, ...TARGET]))
  graph.setLinks(new Float32Array([0, 1]))
  graph.render()
  await graph.ready
  const texture = device.createTexture({ format: 'rgba8unorm', width: SIZE, height: SIZE })
  const framebuffer = device.createFramebuffer({ width: SIZE, height: SIZE, colorAttachments: [texture] })
  const draw = (picking?: { alpha: number }): void => {
    const pass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
    graph.drawToRenderPass(pass, { points: false, picking })
    pass.end()
    device.submit()
  }
  const linkPixels = (k = 1): Pixel[] => {
    const offset = (SIZE - graph.config.spaceSize) / 2
    graph.setViewTransform({
      k,
      x: SIZE / 2 - k * (TARGET[0] + offset),
      y: SIZE / 2 - k * (graph.config.spaceSize - TARGET[1] + offset),
    }, [SIZE, SIZE])
    draw()
    const pixels = device.readPixelsToArrayWebGL(framebuffer) as Uint8Array
    const found: Pixel[] = []
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const alpha = pixels[(y * SIZE + x) * 4 + 3] as number
        if (alpha > 0) found.push({ x: x + 0.5 - SIZE / 2, y: y + 0.5 - SIZE / 2, alpha })
      }
    }
    return found
  }
  // Use the existing view. Setting it again would invalidate the index.
  const pick = (pass: 'index' | 'host', x: number): boolean => {
    const { lines } = graph as unknown as { lines: { linkIndexFbo: Framebuffer; updateLinkIndexBuffer: () => void } }
    if (pass === 'index') lines.updateLinkIndexBuffer()
    else draw({ alpha: 1 })
    const buffer = pass === 'index' ? lines.linkIndexFbo : framebuffer
    return device.readPixelsToArrayWebGL(buffer, {
      sourceX: buffer.width / 2 + x, sourceY: buffer.height / 2, sourceWidth: 1, sourceHeight: 1,
    }).some(value => value !== 0)
  }
  const destroy = (): void => {
    graph.destroy()
    framebuffer.destroy()
    texture.destroy()
    device.canvasContext?.destroy()
    device.destroy()
  }
  return { graph, linkPixels, pick, destroy }
}

/**
 * Distance from the view centre to the nearest pixel the link marks: where the link ends when
 * the view is centred on its target. A tenth of full coverage counts, since the tip of an
 * arrowhead is thinner than a pixel.
 */
const nearest = (pixels: Pixel[]): number => Math.min(...pixels.filter(p => p.alpha > 25).map(p => Math.hypot(p.x, p.y)))

/** A subpixel tip can miss the first pixel or two, especially without blending. */
const expectTip = (pixels: Pixel[], radius: number, tolerance = 2): void => {
  const distance = nearest(pixels)
  expect(distance).toBeGreaterThan(radius - 1)
  expect(distance).toBeLessThan(radius + tolerance)
}

/** How many pixels the link covers at least half, across the column at `x` (relative to the view centre). */
const thicknessAt = (pixels: Pixel[], x: number): number => pixels.filter(p => p.x === x + 0.5 && p.alpha > 127).length

describe('link arrow position', () => {
  it('resolves and reuses numeric arrow flags until their input changes', () => {
    const data = new GraphData({ ...defaultConfigValues, linkDefaultArrows: true })
    data.inputLinks = new Float32Array([0, 1, 1, 0])
    const flags = [true, false]
    data.linkArrowsBoolean = flags
    data.update()
    const resolved = data.linkArrows
    expect(resolved).toEqual([1, 0])
    expect(data.linkArrows).toBe(resolved)

    flags[0] = false
    data.linkArrowsBoolean = flags
    data.update()
    expect(data.linkArrows).toEqual([0, 0])

    data.linkArrowsBoolean = [false]
    data.update()
    expect(data.linkArrows).toEqual([1, 1])
  })

  it('keeps the arrowhead on the midpoint by default, with the link running to the target centre', async () => {
    const { graph, linkPixels, destroy } = await createScene()
    try {
      expect(graph.getLinkArrowPositions()).toEqual(new Float32Array([LinkArrowPosition.Midpoint]))
      const pixels = linkPixels()
      expect(nearest(pixels)).toBeLessThan(1.5)
      // The head is wider than the 4 px body just after its base at the midpoint (x = -57), not at the target
      expect(thicknessAt(pixels, -55)).toBeGreaterThan(5)
      expect(thicknessAt(pixels, -10)).toBe(4)
    } finally {
      destroy()
    }
  })

  it('ends the arrowhead on the edge of the target point', async () => {
    const { linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target' })
    try {
      const pixels = linkPixels()
      // The target is 40 px across: the tip is 20 px from its centre, and nothing is drawn inside
      expectTip(pixels, 20)
      // A 13.9 px head: wide at its base (x = -33.9), narrower than the body near the tip
      expect(thicknessAt(pixels, -32)).toBeGreaterThan(5)
      expect(thicknessAt(pixels, -23)).toBeLessThan(4)
      // No head left on the midpoint
      expect(thicknessAt(pixels, -55)).toBe(4)
    } finally {
      destroy()
    }
  })

  it('follows the target point size: per-point sizes, the size scale and the zoom level', async () => {
    const { graph, linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target' })
    try {
      graph.setPointSizes(new Float32Array([10, 60]))
      graph.render()
      expectTip(linkPixels(), 30)

      graph.setConfigPartial({ pointSizeScale: 0.5 })
      expectTip(linkPixels(), 15)

      // Points keep their on-screen size while zooming: still 15 px from the centre
      expectTip(linkPixels(2), 15)

      // Points that scale with the zoom: 30 px at zoom 2
      graph.setConfigPartial({ scalePointsOnZoom: true })
      expectTip(linkPixels(2), 30)
    } finally {
      destroy()
    }
  })

  it('moves a target arrow inward when a circle becomes a square', async () => {
    const { graph, linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target', pointDefaultSize: 80 })
    try {
      const circle = nearest(linkPixels())
      graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Square]))

      // A direct create() must leave the replacement pending.
      graph.create()
      const pending = nearest(linkPixels())

      graph.render()
      const square = nearest(linkPixels())

      // At the same size, the circle's radius is 40 px and the square's side is 32 px from the centre.
      expect(circle).toBeGreaterThan(36)
      expect(circle).toBeLessThan(44)
      expect(pending).toBeGreaterThan(36)
      expect(square).toBeGreaterThan(27)
      expect(square).toBeLessThan(circle - 4)
    } finally {
      destroy()
    }
  })

  it('ends a curved link where the curve meets the edge of the target point', async () => {
    const { linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target', curvedLinks: true })
    try {
      expectTip(linkPixels(), 20)
    } finally {
      destroy()
    }
  })

  it('draws the same curve and target arrow for 2.5 segments as for 3', async () => {
    const { graph, linkPixels, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      curvedLinks: true,
      curvedLinkSegments: 2.5,
      pointDefaultSize: 180,
    })
    try {
      const pixels = linkPixels()
      expectTip(pixels, 90)
      graph.setConfigPartial({ curvedLinkSegments: 3 })
      expect(linkPixels()).toEqual(pixels)
    } finally {
      destroy()
    }
  })

  it('keeps a short curve visible when it approaches a square near a corner', async () => {
    const { graph, linkPixels, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      curvedLinks: true,
      curvedLinkSegments: 2,
      curvedLinkWeight: 1,
      curvedLinkControlPointDistance: 0.25,
      pointDefaultSize: 54,
      pointDefaultShape: PointShape.Square,
    })
    try {
      graph.setPointPositions(new Float32Array([TARGET[0] + 15 * Math.sqrt(3), TARGET[1] - 15, ...TARGET]))
      graph.render()
      // The corner is over 30 px away, but the curve leaves the square at its side, x = 21.6.
      const pixels = linkPixels()
      expect(pixels.some(p => p.x > 22 && p.x < 25 && p.alpha > 127)).toBe(true)

      // At 66 px the side reaches x = 26.4 and covers the whole curve.
      graph.setConfigPartial({ pointDefaultSize: 66 })
      expect(linkPixels()).toHaveLength(0)

      // Both ends are still inside, but a sharper bend takes the arch past the same side.
      graph.setConfigPartial({ curvedLinkSegments: 4, curvedLinkControlPointDistance: -1.75 })
      expect(linkPixels().some(p => p.x > 27 && p.alpha > 127)).toBe(true)
    } finally {
      destroy()
    }
  })

  it('keeps a curved link visible between the arms of a cross', async () => {
    const { graph, linkPixels, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      curvedLinks: true,
      curvedLinkSegments: 2,
      curvedLinkWeight: 0.8,
      curvedLinkControlPointDistance: 1.1,
      pointDefaultSize: 100,
      pointDefaultShape: PointShape.Cross,
    })
    try {
      graph.setPointPositions(new Float32Array([TARGET[0] + 40.5, TARGET[1] - 12.5, ...TARGET]))
      graph.render()
      // A full circle would hide this link. The cross leaves room between its arms.
      expect(linkPixels().some(p => p.x > 18 && p.x < 30 && p.y > -25 && p.y < -18 && p.alpha > 127)).toBe(true)
    } finally {
      destroy()
    }
  })

  it('ends a curved link on the edge of the target point when it is drawn with few segments', async () => {
    const { graph, linkPixels, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      curvedLinks: true,
      curvedLinkControlPointDistance: 1,
    })
    try {
      for (const curvedLinkSegments of [2, 3, 4]) {
        graph.setConfigPartial({ curvedLinkSegments })
        const distance = nearest(linkPixels())
        expect(distance, `${curvedLinkSegments} segments`).toBeGreaterThan(19)
        expect(distance, `${curvedLinkSegments} segments`).toBeLessThan(22)
      }
    } finally {
      destroy()
    }
  })

  it('ends a curved link on the edge of the target point at a very high zoom level', async () => {
    // Above zoom 500 a point is drawn 5 times its size: 40 px across here
    const { linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target', curvedLinks: true, pointDefaultSize: 8 })
    try {
      expectTip(linkPixels(10000), 20)
    } finally {
      destroy()
    }
  })

  it('keeps the arch of a curved link that leaves the target circle and enters it again', async () => {
    // At zoom 0.25 the link is 25 px long and the target 60 px across, so the source lies
    // inside the target's circle; the control point distance carries the curve 44 px out
    const { linkPixels, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      curvedLinks: true,
      curvedLinkControlPointDistance: 4,
      scalePointsOnZoom: true,
      pointDefaultSize: 240,
    })
    try {
      const pixels = linkPixels(0.25)
      expect(pixels.some(p => p.alpha > 127 && Math.hypot(p.x, p.y) > 35)).toBe(true)
      // The start of the link is inside the circle, under the point; nothing runs on to the centre
      expect(nearest(pixels)).toBeGreaterThan(20)
    } finally {
      destroy()
    }
  })

  it('keeps the arch of a curved link whose corner between two segments leaves the target circle', async () => {
    // At zoom 0.31 the link is 31 px long and the target 63.2 px across: the circle covers both
    // ends of the link, and only the corner of its three segments reaches out of it, 1 px at most
    const { linkPixels, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      curvedLinks: true,
      curvedLinkSegments: 3,
      curvedLinkControlPointDistance: 2,
      scalePointsOnZoom: true,
      pointDefaultSize: 204,
    })
    try {
      const pixels = linkPixels(0.31)
      expect(pixels.some(p => p.alpha > 127 && Math.hypot(p.x, p.y) > 32.5)).toBe(true)
    } finally {
      destroy()
    }
  })

  it('discards a pending link hover pick when a new arrow position takes effect', async () => {
    const { graph, linkPixels, destroy } = await createScene({
      linkDefaultWidth: 6,
      linkArrowsSizeScale: 1.5,
      onLinkMouseOver: (): void => {},
    })
    try {
      const { lines } = graph as unknown as { lines: Lines }
      linkPixels()
      // The cursor is on the wide part of the midpoint arrow, outside the link body.
      lines.store.screenMousePosition = [SIZE / 2 - 63, SIZE / 2 + 8]
      expect(lines.pickLinkSync()).toBe(0)
      lines.requestPickLink()
      expect(lines.hasPendingPickReadback).toBe(true)

      graph.setConfigPartial({ linkDefaultArrowPosition: 'target' })
      expect(lines.hasPendingPickReadback).toBe(false)
      expect(lines.pickLinkSync()).toBeUndefined()

      // A per-link replacement only moves the arrow once render() applies it.
      lines.requestPickLink()
      graph.setLinkArrowPositions(new Float32Array([LinkArrowPosition.Midpoint]))
      expect(lines.hasPendingPickReadback).toBe(true)
      graph.render()
      expect(lines.hasPendingPickReadback).toBe(false)
      expect(lines.pickLinkSync()).toBe(0)
    } finally {
      destroy()
    }
  })

  it('refills the link index buffer when an image changes a target footprint before a draw', async () => {
    // A link handler turns link picking on
    const { graph, linkPixels, pick, destroy } = await createScene({ linkDefaultArrowPosition: 'target', onLinkMouseOver: (): void => {} })
    try {
      graph.setPointImageIndices(new Float32Array([-1, 0]))
      graph.setPointImageSizes(new Float32Array([0, 80]))
      graph.render()
      linkPixels()
      // Between the point's edge (20 px) and the image's (40 px).
      expect(pick('index', -30)).toBe(true)
      graph.setImageData([new ImageData(4, 4)])
      expect(pick('index', -30)).toBe(false)
    } finally {
      destroy()
    }
  })

  it('ends on the edge for unblended, dashed and dotted links too', async () => {
    const variants: GraphConfig[] = [
      { linkBlending: false },
      { linkDefaultStyle: LinkStyle.Dashed },
      { linkDefaultStyle: LinkStyle.Dotted },
    ]
    for (const variant of variants) {
      const { linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target', ...variant })
      try {
        // An unblended link keeps only the pixels it covers at least half, so its tip reads a little shorter
        expectTip(linkPixels(), 20, 4)
      } finally {
        destroy()
      }
    }
  })

  it('resolves per-link arrow positions across input and default changes', async () => {
    const { graph, linkPixels, destroy } = await createScene()
    try {
      const positions = new Float32Array([LinkArrowPosition.Midpoint])
      graph.setLinkArrowPositions(positions)
      graph.render()

      // Resubmitting the same array must move the rendered arrow.
      positions[0] = LinkArrowPosition.Target
      graph.setLinkArrowPositions(positions)
      graph.render()
      expectTip(linkPixels(), 20)

      // Edit an independent snapshot and submit it as the next input.
      const next = graph.getLinkArrowPositions()
      expect(next[0]).toBe(LinkArrowPosition.Target)
      next[0] = LinkArrowPosition.Midpoint
      expect(positions[0]).toBe(LinkArrowPosition.Target)
      expect(graph.getLinkArrowPositions()[0]).toBe(LinkArrowPosition.Target)

      graph.setLinkArrowPositions(next)
      graph.setConfigPartial({ linkDefaultArrowPosition: 'target' })

      // A direct create() must leave the replacement pending.
      graph.create()
      expectTip(linkPixels(), 20)
      expect(graph.getLinkArrowPositions()[0]).toBe(LinkArrowPosition.Target)
      graph.render()
      expect(graph.getLinkArrowPositions()[0]).toBe(LinkArrowPosition.Midpoint)

      graph.setConfigPartial({ linkDefaultArrowPosition: 'midpoint' })
      graph.setLinkArrowPositions(new Float32Array([7]))
      graph.render()
      expect(graph.getLinkArrowPositions()).toEqual(new Float32Array([LinkArrowPosition.Midpoint]))
      expect(nearest(linkPixels())).toBeLessThan(1.5)

      graph.setConfigPartial({ linkDefaultArrowPosition: 'target' })
      expect(graph.getLinkArrowPositions()).toEqual(new Float32Array([LinkArrowPosition.Target]))
      expectTip(linkPixels(), 20)
    } finally {
      destroy()
    }
  })

  it('leaves a link without an arrow untouched', async () => {
    const { linkPixels, destroy } = await createScene({ linkDefaultArrowPosition: 'target', linkDefaultArrows: false })
    try {
      const pixels = linkPixels()
      expect(nearest(pixels)).toBeLessThan(1.5)
      expect(thicknessAt(pixels, -32)).toBe(4)
    } finally {
      destroy()
    }
  })

  it('shortens the link and allocates the size texture only for an enabled target arrow', async () => {
    const { graph, linkPixels, pick, destroy } = await createScene({
      linkDefaultArrowPosition: 'target',
      linkDefaultArrows: false,
      onLinkMouseOver: (): void => {},
    })
    try {
      const { points } = graph as unknown as { points: { drawnSizeTexture?: unknown } }
      expect(nearest(linkPixels())).toBeLessThan(1.5)
      expect(pick('index', -10)).toBe(true)
      expect(points.drawnSizeTexture).toBeUndefined()

      // Replacing the same number of links must still apply the new arrow flags.
      graph.setLinkArrows([true])
      graph.setLinks(new Float32Array([0, 1]))
      graph.render()
      expectTip(linkPixels(), 20)
      expect(pick('index', -10)).toBe(false)
      expect(pick('host', -10)).toBe(false)
      expect(points.drawnSizeTexture).toBeDefined()

      graph.setConfigPartial({ linkDefaultArrowPosition: 'midpoint' })
      expect(pick('index', -10)).toBe(true)
      expect(pick('host', -10)).toBe(true)
      expect(nearest(linkPixels())).toBeLessThan(1.5)
      expect(points.drawnSizeTexture).toBeUndefined()
    } finally {
      destroy()
    }
  })
})
