import { expect, it } from 'vitest'
import { Graph, PointShape } from '@cosmos.gl/graph'

it('applies the WebGL point sprite size cap to synchronous area selection', async () => {
  const div = document.createElement('div')
  div.style.cssText = 'width:200px;height:200px'
  document.body.appendChild(div)
  const graph = new Graph(div, {
    pixelRatio: 2,
    scalePointsOnZoom: true,
    spaceSize: 4096,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
  })
  graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048, 2048, 2048]))
  graph.render()
  try {
    await graph.ready
    // Expectations come from the reported hardware limit, independently of
    // the CPU radius helper and the shader's size calculation.
    graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Circle, PointShape.Circle]))
    graph.setPointSizes(new Float32Array([graph.maxPointSize * 2, graph.maxPointSize * 2, 0]))
    graph.render(undefined, 0)
    graph.setViewTransform({ k: 2, x: -100, y: -100 }, [200, 200])
    graph.renderOneFrame()
    const [x, y] = graph.spaceToScreenPosition([2048, 2048])
    const cappedRadius = graph.maxPointSize / 2
    expect(graph.spaceToScreenRadius(graph.maxPointSize)).toBeCloseTo(cappedRadius)
    for (const [distance, expected] of [[0.9, [0, 1]], [1.1, []]] as const) {
      const left = x + cappedRadius * distance
      const right = left + 1
      const top = y - 1
      const bottom = y + 1
      expect(graph.findPointsInRect([[left, top], [right, bottom]])).toEqual(expected)
      expect(graph.findPointsInPolygon([[left, top], [right, top], [right, bottom], [left, bottom]])).toEqual(expected)
    }
  } finally {
    graph.destroy()
    div.remove()
  }
})
