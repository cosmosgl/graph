import { describe, expect, it } from 'vitest'
import { PointShape } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'

describe('selection footprints', () => {
  it.each([1, 2])('switches rectangle and lasso queries between footprint and center selection at DPR %i', async pixelRatio => {
    const div = document.createElement('div')
    div.style.cssText = 'width:256px;height:256px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    // The identity view places these centers at x = 128, 144, 154, 160, and 124.
    graph.setPointPositions(new Float32Array([2048, 2048, 2064, 2048, 2074, 2048, 2080, 2048, 2044, 2048]))
    graph.setPointSizes(new Float32Array([20, 20, 20, 20, 0]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [256, 256])
      graph.renderOneFrame()
      const polygon: [number, number][] = [[112, 112], [144, 112], [144, 144], [112, 144]]
      const expectSelection = async (indices: number[]): Promise<void> => {
        expect(await graph.findPointsInRectAsync([[112, 112], [144, 144]])).toEqual(indices)
        expect(await graph.findPointsInPolygonAsync(polygon)).toEqual(indices)
      }
      // The first center is inside, the second is on the edge, and the third footprint is tangent.
      await expectSelection([0, 1, 2])
      graph.setConfigPartial({ pointSelectionMode: 'center' })
      await expectSelection([0, 1])
      // The second center is on the diagonal. The third is inside the bounds and outside the triangle.
      expect(await graph.findPointsInPolygonAsync([[112, 112], [160, 112], [112, 160]])).toEqual([0, 1])
      // Count a center on a vertex even when its neighbors are one float32 step to the left.
      const adjacentX = 144 - 2 ** -16
      expect(await graph.findPointsInPolygonAsync([[adjacentX, 120], [144, 128], [adjacentX, 136]])).toEqual([1])
      graph.setConfigPartial({ pointSelectionMode: 'touch' })
      await expectSelection([0, 1, 2])
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it.each([
    { pixelRatio: 1, scalePointsOnZoom: false },
    { pixelRatio: 2, scalePointsOnZoom: false },
    { pixelRatio: 1, scalePointsOnZoom: true },
    { pixelRatio: 2, scalePointsOnZoom: true },
  ])('matches footprints at pixel ratio $pixelRatio with scalePointsOnZoom=$scalePointsOnZoom', async ({ pixelRatio, scalePointsOnZoom }) => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio,
      scalePointsOnZoom,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048, 2048, 2048]))
    graph.setPointSizes(new Float32Array([20, 40, 0]))
    graph.render()
    try {
      await graph.ready
      // Keep the two sizes distinct below the device cap at both zoom levels.
      const smallSize = Math.min(20, graph.maxPointSize / 4)
      graph.setPointSizes(new Float32Array([smallSize, smallSize * 2, 0]))
      graph.render(undefined, 0)
      for (const zoom of [1, 2]) {
        graph.setViewTransform({ k: zoom, x: 100 * (1 - zoom), y: 100 * (1 - zoom) }, [200, 200])
        graph.renderOneFrame()
        const [x, y] = graph.spaceToScreenPosition([2048, 2048])
        const radius = graph.spaceToScreenRadius(smallSize / 2)
        const zoomFactor = scalePointsOnZoom ? zoom : 1
        const expectedRadius = Math.min(Math.max(smallSize * zoomFactor, 1 / pixelRatio), graph.maxPointSize) / 2
        const largerRadius = Math.min(Math.max(smallSize * 2 * zoomFactor, 1 / pixelRatio), graph.maxPointSize) / 2
        expect(radius).toBeCloseTo(expectedRadius)
        const query = async (left: number, top: number, right: number, bottom: number, expected: number[]): Promise<void> => {
          // The public API accepts either diagonal in either drag direction.
          expect(await graph.findPointsInRectAsync([[left, top], [right, bottom]])).toEqual(expected)
          expect(await graph.findPointsInRectAsync([[right, top], [left, bottom]])).toEqual(expected)
          expect(await graph.findPointsInRectAsync([[left, bottom], [right, top]])).toEqual(expected)
          expect(await graph.findPointsInRectAsync([[right, bottom], [left, top]])).toEqual(expected)
          // Include a repeated vertex to exercise zero-length edge handling.
          expect(await graph.findPointsInPolygonAsync([[left, top], [right, top], [right, top], [right, bottom], [left, bottom]])).toEqual(expected)
        }
        // Centre outside, footprint overlapping a straight edge.
        await query(x + radius * 0.8, y - 2, x + radius * 0.9, y + 2, [0, 1])
        // Rectangle corner inside the circle's bounding box, outside the circle.
        await query(x + radius * 0.8, y + radius * 0.8, x + radius * 0.9, y + radius * 0.9,
          largerRadius >= radius * 0.8 * Math.SQRT2 ? [1] : [])
        // Entire selection enclosed by the point.
        await query(x - 1, y - 1, x + 1, y + 1, [0, 1])
        await query(x + radius * 2.5, y - 2, x + radius * 3, y + 2, [])
        // Exercise the other side of the intersection test with all polygon
        // edges outside the circle and its centre inside the selection.
        await query(x - radius * 3, y - radius * 3, x + radius * 3, y + radius * 3, [0, 1])
      }
      graph.setPointSizes(new Float32Array([64, 64, 0]))
      graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Square, PointShape.Circle]))
      graph.render(undefined, 0)
      for (const zoom of [1, 2]) {
        graph.setViewTransform({ k: zoom, x: 100 * (1 - zoom), y: 100 * (1 - zoom) }, [200, 200])
        graph.renderOneFrame()
        const [x, y] = graph.spaceToScreenPosition([2048, 2048])
        const radius = graph.spaceToScreenRadius(32)
        const query = async (vertices: [number, number][], expected: number[]): Promise<void> => {
          for (const [a, b] of [[0, 2], [1, 3], [3, 1], [2, 0]] as const) {
            expect(await graph.findPointsInRectAsync([vertices[a]!, vertices[b]!])).toEqual(expected)
          }
          expect(await graph.findPointsInPolygonAsync(vertices)).toEqual(expected)
        }
        // Square corner overlaps, circle's curved edge stays outside.
        const corner: [number, number][] = [
          [x + radius * 0.75, y + radius * 0.75],
          [x + radius, y + radius * 0.75],
          [x + radius, y + radius],
          [x + radius * 0.75, y + radius],
        ]
        await query(corner, [1])
        // The circle extends farther along the axes than the drawn square.
        await query([
          [x + radius * 0.9, y - 1], [x + radius * 1.1, y - 1],
          [x + radius * 1.1, y + 1], [x + radius * 0.9, y + 1],
        ], [0])
        // A thin selection containing the centre and crossing the square.
        await query([
          [x - radius * 2, y - 1], [x + radius * 2, y - 1],
          [x + radius * 2, y + 1], [x - radius * 2, y + 1],
        ], [0, 1])
        // The diagonal x+y = offset*radius cuts the square corner at
        // offset 1.5, but misses it at 1.7 (square half-width = 0.8*radius).
        // Both centres lie outside the triangles, and all vertices lie
        // outside the square. Both diagonal bounding boxes overlap it:
        // the near miss needs the segment's cross-product separating axis.
        for (const [offset, expected] of [[1.5, [1]], [1.7, []]] as const) {
          const triangle: [number, number][] = [
            [x - radius * 2, y + radius * (offset + 2)],
            [x + radius * (offset + 2), y - radius * 2],
            [x + radius * (offset + 2), y + radius * (offset + 2)],
          ]
          expect(await graph.findPointsInPolygonAsync(triangle)).toEqual(expected)
          expect(await graph.findPointsInPolygonAsync([...triangle].reverse())).toEqual(expected)
        }
        // Changing only shapes must invalidate the selection texture.
        graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Circle, PointShape.Circle]))
        graph.render(undefined, 0)
        await query(corner, [])
        graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Square, PointShape.Circle]))
        graph.render(undefined, 0)
      }
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it.each([1, 2])('keeps the device-pixel floor at pixel ratio %s', async pixelRatio => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048]))
    graph.setPointSizes(new Float32Array([0.1, 0.1]))
    graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Square]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      graph.renderOneFrame()
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      // A one-device-pixel core has circle radius 0.5 and square half-width 0.4.
      for (const [deviceDistance, expected] of [[0.35, [0, 1]], [0.45, [0]], [0.6, []]] as const) {
        const spot: [number, number] = [x + deviceDistance / pixelRatio, y]
        expect(await graph.findPointsInRectAsync([spot, spot])).toEqual(expected)
        expect(await graph.findPointsInPolygonAsync([spot, spot, spot])).toEqual(expected)
      }
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it.each([1, 2])('uses a circular approximation for textured squares in both area queries at DPR %i', async pixelRatio => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048]))
    graph.setPointSizes(new Float32Array([20, 20]))
    graph.setPointShapes(new Float32Array([PointShape.Square, PointShape.Square]))
    graph.setPointImageIndices(new Float32Array([0, -1]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      graph.renderOneFrame()
      const query = async (expected: number[]): Promise<void> => {
        // Distance 9 is beyond the square half-width 8 but within radius 10.
        expect(await graph.findPointsInRectAsync([[109, 99], [109.5, 101]])).toEqual(expected)
        expect(await graph.findPointsInPolygonAsync([[109, 99], [109.5, 99], [109.5, 101], [109, 101]])).toEqual(expected)
      }
      // No image set yet: even index 0 is invalid, so both use square geometry.
      await query([])
      graph.setImageData([new ImageData(new Uint8ClampedArray([255, 255, 255, 255]), 1, 1)])
      graph.render(undefined, 0)
      await query([0])
      // Removing only the image index must restore the square footprint.
      graph.setPointImageIndices(new Float32Array([-1, -1]))
      graph.render(undefined, 0)
      await query([])
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it('treats collapsed polygons as point queries and preserves None-shape selection', async () => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio: 1,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048, 2048, 2048]))
    graph.setPointSizes(new Float32Array([20, 20, 0]))
    // No images: point 1 draws nothing but retains its resolved footprint.
    graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.None, PointShape.None]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      graph.renderOneFrame()
      const enclosing: [number, number][] = [[80, 80], [120, 80], [120, 120], [80, 120]]
      expect(await graph.findPointsInPolygonAsync(enclosing)).toEqual([0, 1])
      expect(await graph.findPointsInRectAsync([[80, 80], [120, 120]])).toEqual([0, 1])
      // Three identical vertices pass the API's vertex-count guard. The
      // zero-length edges select by distance, not by centre containment.
      for (const [x, expected] of [[109, [0, 1]], [111, []]] as const) {
        expect(await graph.findPointsInPolygonAsync([[x, 100], [x, 100], [x, 100]])).toEqual(expected)
        expect(await graph.findPointsInRectAsync([[x, 100], [x, 100]])).toEqual(expected)
      }
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it('scans complete polygon paths beyond the former 2048-edge limit', async () => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio: 1,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    graph.setPointPositions(new Float32Array([2048, 2048]))
    graph.setPointSizes(new Float32Array([20]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      graph.renderOneFrame()
      const corners: [number, number][] = [[20, 20], [180, 20], [180, 180], [20, 180]]
      expect(await graph.findPointsInPolygonAsync(corners)).toEqual([0])
      for (const repeats of [2045, 2048, 32768]) {
        // All edges needed for containment follow a long repeated prefix.
        const path: [number, number][] = [
          ...Array.from({ length: repeats }, (): [number, number] => [20, 20]), ...corners.slice(1),
        ]
        expect(await graph.findPointsInPolygonAsync(path)).toEqual([0])
        expect(await graph.findPointsInPolygonAsync([...path].reverse())).toEqual([0])
      }
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it('projects off-centre points and intersects the interior of a diagonal lasso edge', async () => {
    const div = document.createElement('div')
    div.style.cssText = 'width:240px;height:180px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio: 1,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    // At the identity view, world (2048, 2048) maps to screen (120, 90).
    // These map to (65,65), (65,115), (75,75), and (35,35), independently
    // of spaceToScreenPosition. Points 0 and 1 are Y reflections.
    graph.setPointPositions(new Float32Array([1993, 2073, 1993, 2023, 2003, 2063, 1963, 2103]))
    graph.setPointSizes(new Float32Array([20, 20, 20, 20]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [240, 180])
      graph.renderOneFrame()
      expect(await graph.findPointsInRectAsync([[56, 56], [58, 58]])).toEqual([0])

      // The diagonal from (100,20) to (20,100) has x+y=120.
      // Point 0 projects to its midpoint (60,60), t=0.5, at distance
      // sqrt(50) < radius 10. Its centre and both edge endpoints are
      // outside each other's footprint. Point 2 is too far away, point 3
      // is inside, and the reflected point 1 must remain unselected.
      const triangle: [number, number][] = [[20, 20], [100, 20], [20, 100]]
      expect(await graph.findPointsInPolygonAsync(triangle)).toEqual([0, 3])
      expect(await graph.findPointsInPolygonAsync([...triangle].reverse())).toEqual([0, 3])
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it('keeps footprint tangency on each polygon bound and rejects points beyond it', async () => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio: 1,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048]))
    graph.setPointSizes(new Float32Array([20, 20]))
    graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Square]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      graph.renderOneFrame()
      for (const [distance, expected] of [[8, [0, 1]], [10, [0]], [10.25, []]] as const) {
        // Circle radius 10, rendered square half-width 8. The centre lies
        // outside every polygon here, so rejection must include the footprint.
        for (const [left, top, right, bottom] of [
          [100 + distance, 90, 120, 110],
          [80, 90, 100 - distance, 110],
          [90, 100 + distance, 110, 120],
          [90, 80, 110, 100 - distance],
        ] as [number, number, number, number][]) {
          expect(await graph.findPointsInPolygonAsync([[left, top], [right, top], [right, bottom], [left, bottom]])).toEqual(expected)
        }
      }
    } finally {
      graph.destroy()
      div.remove()
    }
  })
  it('preserves containment and footprint overlap around a concave lasso notch', async () => {
    const div = document.createElement('div')
    div.style.cssText = 'width:200px;height:200px'
    document.body.appendChild(div)
    const graph = createContractGraph(div, {
      pixelRatio: 1,
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    })
    // Identity view screen positions. Point 0 is inside the left arm and
    // relies on a distant edge to its right for the containment parity test.
    const centers: [number, number][] = [[35, 100], [100, 100], [59.5, 100], [59.5, 100], [57.5, 100], [150, 40]]
    graph.setPointPositions(new Float32Array(centers.flatMap(([x, y]) => [x + 1948, 2148 - y])))
    graph.setPointSizes(new Float32Array(centers.length).fill(20))
    graph.setPointShapes(new Float32Array([
      PointShape.Circle, PointShape.Circle, PointShape.Circle,
      PointShape.Square, PointShape.Square, PointShape.Circle,
    ]))
    graph.render()
    try {
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      graph.renderOneFrame()
      const concave: [number, number][] = [
        [20, 20], [180, 20], [180, 50], [50, 50],
        [50, 150], [180, 150], [180, 180], [20, 180],
      ]
      // Circle 2 and square 4 overlap the notch wall at x=50. Point 1 is
      // outside, and square 3 falls short despite sharing circle 2's centre.
      expect(await graph.findPointsInPolygonAsync(concave)).toEqual([0, 2, 4, 5])
      expect(await graph.findPointsInPolygonAsync([...concave].reverse())).toEqual([0, 2, 4, 5])
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})
