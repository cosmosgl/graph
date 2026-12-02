import { describe, expect, it } from 'vitest'
import { PointShape, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'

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

function mountedGraph (overrides?: GraphConfig): { host: HTMLDivElement; graph: ReturnType<typeof createContractGraph>; cleanup: () => void } {
  const host = document.createElement('div')
  host.style.cssText = 'width:320px;height:200px'
  document.body.append(host)
  const graph = createContractGraph(host, { ...config, ...overrides })
  graph.setPointPositions(positions())
  graph.setLinks(new Float32Array([0, 1]))
  graph.setPinnedPoints([0])
  graph.render(1, 0)
  graph.pause()
  return { host, graph, cleanup: (): void => { graph.destroy(); host.remove() } }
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
      graph.render(0, 0)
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
})
