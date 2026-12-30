import { describe, expect, it, vi } from 'vitest'
import { LinkStyle, PointShape, TransitionEasing, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph, graphBackend } from '../graph-contract'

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
const pointShapeConfig: GraphConfig = {
  enableSimulation: false,
  renderLinks: false,
  backgroundColor: '#000',
  pointDefaultColor: '#f00',
  pointDefaultSize: 64,
  pointDefaultShape: PointShape.Circle,
}

const twoPointLink = (): { positions: Float32Array<ArrayBuffer>; links: Float32Array<ArrayBuffer> } => ({
  positions: Float32Array.of(2000, 2048, 2096, 2048),
  links: Float32Array.of(0, 1),
})

function mountedGraph (
  overrides?: GraphConfig,
  layout = { positions: positions(), links: Float32Array.of(0, 1) }
): { host: HTMLDivElement; graph: ReturnType<typeof createContractGraph>; cleanup: () => void } {
  const host = document.createElement('div')
  host.style.cssText = 'width:320px;height:200px'
  document.body.append(host)
  const graph = createContractGraph(host, { ...config, ...overrides })
  graph.setPointPositions(layout.positions)
  graph.setLinks(layout.links)
  graph.setPinnedPoints([0])
  graph.render(1, 0)
  graph.pause()
  return { host, graph, cleanup: (): void => { graph.destroy(); host.remove() } }
}

function growSimulation (graph: ReturnType<typeof createContractGraph>): void {
  graph.simulation.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2010, 2072), true)
  graph.simulation.applyData(0)
  graph.renderOneFrame()
}

function canvasPixelReader (host: HTMLDivElement): (x: number, y: number) => number[] {
  const canvas = host.querySelector('canvas')!
  const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true })!
  return (x, y) => {
    copy.clearRect(0, 0, canvas.width, canvas.height)
    copy.drawImage(canvas, 0, 0)
    return Array.from(copy.getImageData(x, y, 1, 1).data)
  }
}

describe('drawing and sampling a canvas graph', () => {
  it.each([1, 2])('draws and picks a focused point at its tracked screen position with a zoomed view, DPR %i', async pixelRatio => {
    const origin = 2048
    const clicks: number[] = []
    const hovered: number[] = []
    const { graph, host, cleanup } = mountedGraph({
      spaceSize: 2 * origin,
      pixelRatio,
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultSize: 20,
      pointDefaultColor: '#f00',
      linkDefaultColor: '#00f',
      linkDefaultWidth: 2,
      linkVisibilityMinTransparency: 1,
      focusedPointIndex: 0,
      focusedPointRingColor: '#0f0',
      onPointClick: id => { clicks.push(id) },
      onPointMouseOver: id => { hovered.push(id) },
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(origin, origin, origin - 256, origin), true)
      graph.setLinks(Float32Array.of(1, 0))
      graph.render(0, 0)
      graph.setConfigPartial({ focusedPointIndex: 0 })
      graph.trackPointPositionsByIndices([0])
      const position = (await graph.getTrackedPointPositionsMapAsync())!.get(0)!
      const zoom = 4
      graph.setViewTransform({ k: zoom, x: 163 - 160 * zoom, y: 103 - 100 * zoom }, [320, 200])
      const [x, y] = graph.spaceToScreenPosition(position)
      expect([x, y]).toEqual([163, 103])

      graph.renderOneFrame()
      const pixel = canvasPixelReader(host)
      const cx = x * pixelRatio
      const cy = y * pixelRatio
      expect(pixel(cx, cy)).toEqual([255, 0, 0, 255])
      // At this zoom the point is 20 CSS pixels wide. Sample the green
      // focus ring 12 CSS pixels from the center on both axes.
      const radius = 12 * pixelRatio
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const acrossRing = Array.from({ length: 5 }, (_, i) => pixel(cx + dx * (radius + i - 2), cy + dy * (radius + i - 2))[1]!)
        expect(Math.max(...acrossRing), `focus ring in direction ${dx},${dy}`).toBeGreaterThan(50)
      }
      // The thin blue link arrives from the left and ends under the red point.
      expect(pixel(cx - 16 * pixelRatio, cy)).toEqual([0, 0, 255, 255])
      expect(pixel(cx + 16 * pixelRatio, cy)).toEqual([0, 0, 0, 255])
      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      const mouse = { clientX: left + x, clientY: top + y, bubbles: true }
      canvas.dispatchEvent(new PointerEvent('pointermove', { ...mouse, pointerType: 'mouse', isPrimary: true }))
      canvas.dispatchEvent(new MouseEvent('mousemove', mouse))
      await expect.poll(() => {
        graph.renderOneFrame()
        return hovered
      }).toEqual([0])
      canvas.dispatchEvent(new MouseEvent('click', mouse))
      await expect.poll(() => clicks).toEqual([0])
    } finally { cleanup() }
  })

  it('refreshes edited image pixels when the same array is resubmitted', async () => {
    const { host, graph, cleanup } = mountedGraph({ enableSimulation: false })
    try {
      await graph.ready
      const image = new ImageData(Uint8ClampedArray.of(255, 0, 0, 255), 1, 1)
      const images = [image]
      graph.setImageData(images)
      graph.setPointImageIndices(Float32Array.of(0, -1, -1))
      graph.setPointImageSizes(Float32Array.of(16, 0, 0))
      graph.render(0, 0)
      graph.renderOneFrame()

      const pixel = canvasPixelReader(host)
      const center = graph.spaceToScreenPosition([2000, 2048])
      expect(pixel(...center)).toEqual([255, 0, 0, 255])

      image.data.set([0, 255, 0, 255])
      graph.setPointShapes(Float32Array.of(PointShape.None, PointShape.Circle, PointShape.Circle))
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(pixel(...center)).toEqual([255, 0, 0, 255])

      graph.setImageData(images)
      image.data.set([0, 0, 255, 255])
      graph.renderOneFrame()
      expect(pixel(...center)).toEqual([0, 255, 0, 255])
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(pixel(...center)).toEqual([0, 255, 0, 255])
    } finally { cleanup() }
  })

  it('updates image coordinates and footprints when replacing and clearing the atlas', async () => {
    const { host, graph, cleanup } = mountedGraph({
      enableSimulation: false, backgroundColor: '#000', pointDefaultColor: '#000', outlinedPointIndices: [0], outlinedPointRingColor: '#f00',
    })
    try {
      await graph.ready
      const images = [new ImageData(Uint8ClampedArray.of(255, 0, 0, 255), 1, 1)]
      graph.setImageData(images)
      graph.setPointImageIndices(Float32Array.of(0, 1, -1))
      graph.setPointImageSizes(Float32Array.of(32, 32, 0))
      graph.render(0, 0)
      graph.renderOneFrame()
      const pixel = canvasPixelReader(host)
      const [first, y] = graph.spaceToScreenPosition([2000, 2048])
      const [second] = graph.spaceToScreenPosition([2096, 2048])
      const edge = (): Promise<number[] | null> => graph.findPointsInRectAsync([[second + 10, y], [second + 11, y + 1]])
      const ring = pixel(first - 20, y)
      expect(ring[0]).toBeGreaterThan(200)
      expect(ring.slice(1)).toEqual([0, 0, 255])
      expect(await edge()).toEqual([])
      graph.setPointRingColors(Float32Array.of(0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0))

      // Adding a second image changes the first image's UVs and makes index 1 drawable.
      images.push(new ImageData(Uint8ClampedArray.of(0, 255, 0, 255, 0, 255, 0, 255), 2, 1))
      graph.setImageData(images)
      graph.renderOneFrame()
      expect(pixel(first + 10, y)).toEqual([255, 0, 0, 255])
      expect(pixel(second + 10, y)).toEqual([0, 255, 0, 255])
      expect(pixel(first - 20, y)).toEqual(ring)
      expect(graph.getPointRadiusByIndex(1)).toBe(32)
      expect(await edge()).toEqual([1])
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(pixel(first - 20, y)).toEqual([0, 0, ring[0], 255])

      const invalid = { width: 0, height: 0, data: new Uint8ClampedArray() } as ImageData
      graph.setImageData([invalid])
      graph.renderOneFrame()
      expect(pixel(second + 10, y)).toEqual([0, 255, 0, 255])
      expect(graph.getPointRadiusByIndex(1)).toBe(32)
      expect(await edge()).toEqual([1])

      images.length = 0
      graph.setImageData(images)
      graph.renderOneFrame()
      expect(pixel(second + 10, y)).toEqual([0, 0, 0, 255])
      expect(graph.getPointRadiusByIndex(1)).toBe(12)
      expect(await edge()).toEqual([])
    } finally { cleanup() }
  })

  it('keeps the frontmost sample per label cell and samples the link midpoint', async () => {
    const { graph, cleanup } = mountedGraph({ enableSimulation: false, pointSamplingDistance: 400, linkSamplingDistance: 400 })
    try {
      await graph.ready
      graph.setPointRenderOrder([1, 0])
      graph.render()
      await expect.poll(() => [...graph.getSampledPointPositionsMap()]).toEqual([[0, [2000, 2048]]])
      await expect.poll(() => graph.getSampledLinks().indices).toEqual([0])
      expect(graph.getSampledLinks().positions).toEqual([2048, 2048])
      await expect.poll(() => [...graph.getSampledLinkPositionsMap().keys()]).toEqual([0])
      expect(graph.getSampledLinkPositionsMap().get(0)?.slice(0, 2)).toEqual([2048, 2048])
    } finally { cleanup() }
  })

  it('updates default point channels immediately and keeps unrelated staged channels until render', async () => {
    const { graph, cleanup } = mountedGraph({ enableSimulation: false })
    try {
      await graph.ready
      graph.setPointSizes(Float32Array.of(8, NaN, NaN))
      graph.render(undefined, 0)
      const original = graph.getPointColors()
      const colors = Float32Array.of(NaN, 0.25, NaN, 1, 1, 0, 1, 1, NaN, NaN, NaN, NaN)
      graph.setPointColors(colors)
      graph.setConfigPartial({ pointDefaultSize: 18 })
      expect(graph.getPointSizes()).toEqual(Float32Array.of(8, 18, 0))
      expect(graph.getPointColors()).toEqual(original)
      graph.render(undefined, 0)

      graph.setPointSizes(Float32Array.of(6, NaN, NaN))
      graph.setConfigPartial({ pointDefaultColor: '#00ffff' })
      expect(graph.getPointColors()).toEqual(Float32Array.of(0, 0.25, 1, 1, 1, 0, 1, 1, 0, 0, 0, 0))
      expect(graph.getPointSizes()).toEqual(Float32Array.of(8, 18, 0))
      graph.render(undefined, 0)
      graph.setConfigPartial({ pointDefaultColor: '#ff0000', pointDefaultSize: 22 })
      expect(graph.getPointColors()).toEqual(Float32Array.of(1, 0.25, 0, 1, 1, 0, 1, 1, 0, 0, 0, 0))
      expect(graph.getPointSizes()).toEqual(Float32Array.of(6, 22, 0))

      // A full config reset can also change link defaults even if the replacement only names point options.
      graph.setConfigPartial({ linkDefaultWidth: 17 })
      graph.setConfig({ pointDefaultSize: 14, pointDefaultColor: '#00ff00' })
      expect(graph.getLinkWidthByIndex(0)).not.toBe(17)
    } finally { cleanup() }
  })

  it('draws a changed default and queued point shape before applying a queued position', async () => {
    const { graph, host, cleanup } = mountedGraph({ ...pointShapeConfig, pointSelectionMode: 'touch' })
    const red = [255, 0, 0, 255]
    const black = [0, 0, 0, 255]
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x0, y] = graph.spaceToScreenPosition([2000, 2048])
      const [x1] = graph.spaceToScreenPosition([2096, 2048])
      const [, movedY] = graph.spaceToScreenPosition([2096, 2112])
      // A 64 px circle has a radius of 32 px. The square reaches 25.6 px along each axis.
      const inset = 24
      const squareCorner = (screenY: number): number[] => read(x1 + inset, screenY + inset)
      const expectArea = async (left: number, top: number, indices: number[]): Promise<void> => {
        const right = left + 1
        const bottom = top + 1
        expect(await graph.findPointsInRectAsync([[left, top], [right, bottom]])).toEqual(indices)
        expect(await graph.findPointsInPolygonAsync([[left, top], [right, top], [right, bottom], [left, bottom]])).toEqual(indices)
      }
      expect(read(x0, y)).toEqual(red)
      expect(read(x1, y)).toEqual(red)
      expect(squareCorner(y)).toEqual(black)
      await expectArea(x1 + inset, y + inset, [])

      graph.setPointShapes(Float32Array.of(NaN, PointShape.Square, NaN))
      graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2112, NaN, NaN))
      graph.setConfigPartial({ pointDefaultShape: PointShape.None })
      graph.renderOneFrame()
      expect(read(x0, y)).toEqual(black)
      expect(squareCorner(y)).toEqual(red)
      expect(squareCorner(movedY)).toEqual(black)
      await expectArea(x1 + inset, y + inset, [1])
      await expectArea(x0 + 20, y, [0])

      graph.render(0, 0)
      graph.renderOneFrame()
      expect(squareCorner(y)).toEqual(black)
      expect(squareCorner(movedY)).toEqual(red)

      graph.setConfigPartial({ pointDefaultShape: undefined })
      graph.renderOneFrame()
      expect(read(x0, y)).toEqual(red)
      expect(squareCorner(movedY)).toEqual(red)
    } finally { cleanup() }
  })

  it('publishes queued shapes and the added point on render after direct simulation growth', async () => {
    const { graph, host, cleanup } = mountedGraph(pointShapeConfig, twoPointLink())
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x0, y] = graph.spaceToScreenPosition([2000, 2048])
      const [x1] = graph.spaceToScreenPosition([2096, 2048])
      const [x2, y2] = graph.spaceToScreenPosition([2010, 2072])
      expect(read(x1 + 24, y + 24)[0]).toBe(0)
      growSimulation(graph)
      expect(await graph.getPointPositionsAsync()).toHaveLength(6)

      // A distinct fill makes the new point visible even where the original circle overlapped it.
      graph.setPointColors(Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1))
      graph.setPointShapes(Float32Array.of(NaN, PointShape.Square, PointShape.Circle))
      graph.setConfigPartial({ pointDefaultShape: PointShape.None })
      graph.renderOneFrame()
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(read(x0 - 20, y)[0]).toBe(0)
      expect(read(x1 + 24, y + 24)[0]).toBe(255)
      expect(read(x2, y2)).toEqual([0, 255, 0, 255])
    } finally { cleanup() }
  })

  it.each([
    { name: 'the same numeric Circle', nextDefault: PointShape.Circle },
    { name: 'the numeric string for Circle', nextDefault: '0' },
  ] as const)('draws the queued point shape at the expected frame for $name', async ({ nextDefault }) => {
    const { graph, host, cleanup } = mountedGraph(pointShapeConfig)
    const red = [255, 0, 0, 255]
    const black = [0, 0, 0, 255]
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2096, 2048])
      expect(read(x, y)).toEqual(red)
      expect(read(x + 24, y + 24)).toEqual(black)

      graph.setPointShapes(Float32Array.of(NaN, PointShape.Square, NaN))
      graph.setConfigPartial({ pointDefaultShape: nextDefault })
      graph.renderOneFrame()
      expect(read(x, y)).toEqual(red)
      if (nextDefault === PointShape.Circle) expect(read(x + 24, y + 24)).toEqual(black)
      else if (graphBackend === 'webgl') expect(read(x + 24, y + 24)).toEqual(red)

      graph.render(0, 0)
      graph.renderOneFrame()
      expect(read(x + 24, y + 24)).toEqual(red)
    } finally { cleanup() }
  })

  it.runIf(graphBackend === 'webgl')('keeps a shape queued after onSimulationStart restores the previous default', async () => {
    const { graph, host, cleanup } = mountedGraph(pointShapeConfig)
    try {
      await graph.ready
      const onSimulationStart = vi.fn(() => {
        graph.setConfigPartial({ pointDefaultShape: PointShape.Circle })
        graph.setPointShapes(Float32Array.of(NaN, PointShape.Square, NaN))
      })
      graph.setConfigPartial({ enableSimulation: true, pointDefaultShape: PointShape.None, onSimulationStart })
      expect(onSimulationStart).toHaveBeenCalledOnce()
      graph.pause()
      graph.renderOneFrame()

      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2096, 2048])
      expect(read(x, y)).toEqual([255, 0, 0, 255])
      expect(read(x + 24, y + 24)).toEqual([0, 0, 0, 255])
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(read(x + 24, y + 24)).toEqual([255, 0, 0, 255])
    } finally { cleanup() }
  })

  it('draws changed link patterns and a queued dotted override on the first frame', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultShape: PointShape.None,
      linkBlending: false,
      linkOpacity: 1,
      linkVisibilityMinTransparency: 1,
      linkDefaultColor: '#0f0',
      linkDefaultWidth: 4,
      linkDefaultStyle: LinkStyle.Solid,
      linkDefaultArrows: false,
      linkDashLength: 8,
      linkDashGap: 8,
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const stroke = (): number[] => Array.from({ length: 32 }, (_, i) => read(x - 16 + i, y)[1]!)
      expect(stroke().every(green => green === 255)).toBe(true)

      graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Dotted })
      graph.renderOneFrame()
      const dotted = stroke()
      expect(dotted).toEqual(expect.arrayContaining([0, 255]))

      graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Dashed })
      graph.renderOneFrame()
      const dashed = stroke()
      expect(dashed).toEqual(expect.arrayContaining([0, 255]))
      expect(dashed).not.toEqual(dotted)

      graph.setLinkStyles(Float32Array.of(LinkStyle.Dotted))
      graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Solid })
      graph.renderOneFrame()
      expect(stroke()).toEqual(dotted)
    } finally { cleanup() }
  })

  const growthLinkConfig: GraphConfig = {
    enableSimulation: false,
    backgroundColor: '#000',
    pointDefaultShape: PointShape.None,
    linkOpacity: 1,
    linkVisibilityMinTransparency: 1,
    linkDefaultColor: '#0f0',
    linkDefaultWidth: 8,
    linkDefaultStyle: LinkStyle.Solid,
    linkDefaultArrows: false,
    linkArrowsSizeScale: 2,
    linkDashLength: 8,
    linkDashGap: 8,
  }

  it.each([1, 2])('keeps a 12 px dot period when adding an arrow, DPR %i', async pixelRatio => {
    const { graph, host, cleanup } = mountedGraph({
      ...growthLinkConfig,
      pixelRatio,
      linkBlending: false,
      linkDefaultStyle: LinkStyle.Dotted,
      linkDefaultWidth: 6,
      linkDashGap: 6,
      linkArrowsSizeScale: 1,
    }, twoPointLink())
    try {
      await graph.ready
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      for (const linkDefaultArrows of [false, true]) {
        graph.setConfigPartial({ linkDefaultArrows })
        graph.renderOneFrame()
        const read = canvasPixelReader(host)
        const shaft = [6, 12, 18, 24, 30].map(dx => read((x + dx) * pixelRatio, y * pixelRatio)[1])
        expect(shaft).toEqual([255, 0, 255, 0, 255])
      }
    } finally { cleanup() }
  })

  it.each([
    { name: 'a dashed link pattern', defaults: { linkDefaultStyle: LinkStyle.Dashed } },
    { name: 'a link arrowhead', defaults: { linkDefaultArrows: true } },
  ])('draws $name after direct simulation growth', async ({ defaults }) => {
    const { graph, host, cleanup } = mountedGraph({ ...growthLinkConfig, linkBlending: false }, twoPointLink())
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const sample = (): { shaft: number[]; wing: number } => ({
        shaft: Array.from({ length: 32 }, (_, i) => read(x - 16 + i, y)[1]!),
        wing: read(x - 10, y + 8)[1]!,
      })
      const solid = { shaft: Array<number>(32).fill(255), wing: 0 }
      expect(sample(), 'original frame').toEqual(solid)
      growSimulation(graph)
      expect(sample(), 'after simulation growth').toEqual(solid)

      graph.setConfigPartial(defaults)
      graph.renderOneFrame()
      const firstDraw = sample()
      graph.render(0, 0)
      graph.renderOneFrame()
      const published = sample()
      if (defaults.linkDefaultArrows) expect(published.wing).toBe(255)
      else expect(published.shaft).toEqual(expect.arrayContaining([0, 255]))
      expect(firstDraw, 'first draw').toEqual(published)
    } finally { cleanup() }
  })

  it('keeps the current default color when a link returns to solid after direct simulation growth', async () => {
    const { graph, host, cleanup } = mountedGraph({ ...growthLinkConfig, linkBlending: true }, twoPointLink())
    try {
      await graph.ready
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const shaft = (): Set<string> => new Set(Array.from({ length: 32 }, (_, i) => read(x - 16 + i, y).join(',')))
      const green = new Set(['0,255,0,255'])
      const red = new Set(['255,0,0,255'])
      graph.renderOneFrame()
      expect(shaft(), 'initial solid').toEqual(green)
      growSimulation(graph)
      expect(shaft(), 'solid after growth').toEqual(green)

      graph.setConfigPartial({ linkDefaultColor: '#f00' })
      graph.renderOneFrame()
      expect(shaft(), 'live solid default').toEqual(red)

      graph.setConfigPartial({ linkDefaultColor: '#0f0', linkDefaultStyle: LinkStyle.Dashed, linkDefaultArrows: true })
      graph.renderOneFrame()
      graph.setConfigPartial({ linkDefaultColor: '#f00' })
      graph.renderOneFrame()
      const dashed = shaft()
      expect(dashed, 'red dashes before render').toContain('255,0,0,255')
      expect(dashed, 'dash gaps before render').toContain('0,0,0,255')

      graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Solid, linkDefaultArrows: false })
      graph.renderOneFrame()
      const solid = shaft()
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(shaft(), 'red solid after render').toEqual(red)
      expect(solid, 'red solid before render').toEqual(red)
    } finally { cleanup() }
  })

  it('draws default arrows immediately, respects explicit false, and resets an omitted default', async () => {
    const style: GraphConfig = {
      ...config,
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultShape: PointShape.None,
      linkBlending: false,
      linkOpacity: 1,
      linkVisibilityMinTransparency: 1,
      linkDefaultColor: '#0f0',
      linkDefaultWidth: 8,
      linkArrowsSizeScale: 2,
    }
    const { graph, host, cleanup } = mountedGraph({ ...style, linkDefaultArrows: false }, {
      positions: Float32Array.of(2000, 2048, 2096, 2048, 2000, 2016, 2096, 2016),
      links: Float32Array.of(0, 1, 2, 3),
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const [, y2] = graph.spaceToScreenPosition([2048, 2016])
      const wings = (): number[] => [read(x - 10, y + 8)[1]!, read(x - 10, y2 + 8)[1]!]
      expect(read(x - 10, y)[1]).toBe(255)
      expect(read(x - 10, y2)[1]).toBe(255)
      expect(wings()).toEqual([0, 0])

      graph.setConfigPartial({ linkDefaultArrows: true })
      graph.renderOneFrame()
      expect(wings()).toEqual([255, 255])

      graph.setLinkArrows([true, false])
      graph.setConfigPartial({ linkDefaultArrows: false })
      graph.renderOneFrame()
      expect(wings()).toEqual([0, 0])

      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(wings()).toEqual([255, 0])

      graph.setConfigPartial({ linkDefaultArrows: true })
      graph.renderOneFrame()
      expect(wings()).toEqual([255, 0])

      graph.setLinkArrows([])
      graph.setConfig(style)
      graph.renderOneFrame()
      expect(wings()).toEqual([255, 0])

      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(wings()).toEqual([0, 0])
      expect(read(x - 10, y)[1]).toBe(255)
    } finally { cleanup() }
  })

  it('adds an arrow at the displayed link width without interrupting the transition', async () => {
    const ended = vi.fn()
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultShape: PointShape.None,
      linkBlending: false,
      linkOpacity: 1,
      linkVisibilityMinTransparency: 1,
      linkDefaultColor: '#0f0',
      linkDefaultWidth: 4,
      linkDefaultArrows: false,
      linkArrowsSizeScale: 2,
      transitionEasing: TransitionEasing.Linear,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      let now = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        graph.setLinkWidths(Float32Array.of(12))
        graph.render(undefined, 1000)
        now += 500
        graph.renderOneFrame()
        expect(graph.getLinkWidthByIndex(0)).toBe(8)
        expect(read(x - 10, y + 8)[1]).toBe(0)

        graph.setConfigPartial({ linkDefaultArrows: true })
        graph.renderOneFrame()
        expect(read(x - 10, y + 8)[1]).toBe(255)
        expect(read(x - 10, y + 15)[1]).toBe(0)
        expect(graph.getLinkWidthByIndex(0)).toBe(8)
        expect(ended).not.toHaveBeenCalled()

        now += 500
        graph.renderOneFrame()
        expect(read(x - 10, y + 15)[1]).toBe(255)
        expect(graph.getLinkWidthByIndex(0)).toBe(12)
        expect(ended.mock.calls).toEqual([[false]])
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })
})
