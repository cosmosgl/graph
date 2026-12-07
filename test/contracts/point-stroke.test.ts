import { describe, expect, it, vi } from 'vitest'
import { PointShape } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

async function createScene (animated = false): Promise<{
  graph: ReturnType<typeof createContractGraph>;
  paintAt: (spaceSize: number) => Promise<(x: number, y?: number) => number[]>;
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
    transitionEasing: 'linear',
  }, Promise.resolve(device))
  graph.setPointPositions(new Float32Array([1000, 1000]))
  graph.render(undefined, 0)
  await graph.ready
  const target = createRenderTarget(device, 200)
  const paintAt = async (spaceSize: number): Promise<(x: number, y?: number) => number[]> => {
    graph.setViewTransform({
      k: 1, x: spaceSize / 2 - 1000, y: 1000 - spaceSize / 2,
    }, [200, 200])
    await target.draw(graph)
    return (x, y = 100) => target.pixel(x, y)
  }
  const destroy = (): void => {
    graph.destroy()
    target.destroy()
    destroyDevice()
    div?.remove()
  }
  return { graph, paintAt, destroy }
}

it('draws the stroke only when a positive default or per-point width applies', async () => {
  const { graph, paintAt, destroy } = await createScene()
  try {
    const fill = [255, 0, 0, 255]
    const stroke = [0, 0, 255, 255]
    graph.setPointStrokeColors(Float32Array.of(0, 0, 1, 1))
    graph.render()
    expect((await paintAt(2048))(109)).toEqual(fill)

    graph.setConfigPartial({ pointDefaultStrokeWidth: 4 })
    graph.render()
    expect((await paintAt(2048))(109)).toEqual(stroke)

    graph.setPointStrokeWidths(Float32Array.of(0))
    graph.render()
    expect((await paintAt(2048))(109)).toEqual(fill)

    graph.setPointStrokeWidths(Float32Array.of(NaN))
    graph.render()
    expect((await paintAt(2048))(109)).toEqual(stroke)

    graph.setConfigPartial({ pointDefaultStrokeWidth: 0 })
    graph.render()
    expect((await paintAt(2048))(109)).toEqual(fill)
  } finally { destroy() }
})

it('uses the default when stroke widths have the wrong length and applies them when the point count matches', async () => {
  const { graph, paintAt, destroy } = await createScene()
  try {
    graph.setPointStrokeColors(Float32Array.of(0, 0, 1, 1, 0, 1, 0, 1))
    graph.setPointStrokeWidths(Float32Array.of(4, 4))
    graph.render()
    expect((await paintAt(2048))(109)).toEqual([255, 0, 0, 255])

    graph.setPointPositions(Float32Array.of(1000, 1000, 1060, 1000))
    graph.render()
    const pixel = await paintAt(2048)
    expect(pixel(109)).toEqual([0, 0, 255, 255])
    expect(pixel(169)).toEqual([0, 255, 0, 255])
  } finally { destroy() }
})

it('animates the first stroke in and animates it back to the fill', async () => {
  const { graph, paintAt, destroy } = await createScene(true)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    const fill = [255, 0, 0, 255]
    const stroke = [0, 0, 255, 255]
    graph.setPointStrokeWidths(Float32Array.of(4))
    graph.setPointStrokeColors(Float32Array.of(0, 0, 1, 1))
    graph.render(undefined, 10000)
    graph.renderOneFrame()
    expect((await paintAt(2048))(109)).toEqual(fill)

    clock.mockReturnValue(5000)
    graph.renderOneFrame()
    const incoming = await paintAt(2048)
    expect(incoming(108)).toEqual(fill)
    expect(incoming(111)[2]).toBeGreaterThan(0)

    clock.mockReturnValue(10000)
    graph.renderOneFrame()
    expect((await paintAt(2048))(109)).toEqual(stroke)

    graph.setPointStrokeWidths(Float32Array.of(0))
    graph.render(undefined, 10000)
    graph.renderOneFrame()
    expect((await paintAt(2048))(109)).toEqual(stroke)

    clock.mockReturnValue(15000)
    graph.renderOneFrame()
    const outgoing = await paintAt(2048)
    expect(outgoing(108)).toEqual(fill)
    expect(outgoing(111)[2]).toBeGreaterThan(0)

    clock.mockReturnValue(20000)
    graph.renderOneFrame()
    expect((await paintAt(2048))(109)).toEqual(fill)
  } finally {
    clock.mockRestore()
    destroy()
  }
})

it('animates between explicit and fill-derived stroke colors without changing the fill or width', async () => {
  const { graph, paintAt, destroy } = await createScene(true)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    const fill = [255, 0, 0, 255]
    const blue = [0, 0, 255, 255]
    const green = [0, 255, 0, 255]
    graph.setConfigPartial({ pointDefaultStrokeColor: 'darken', pointStrokeContrast: 0.15 })
    graph.setPointStrokeWidths(Float32Array.of(6))
    graph.render(undefined, 0)

    const sampleStrokeAt = async (time: number): Promise<number[]> => {
      clock.mockReturnValue(time)
      graph.renderOneFrame()
      const pixel = await paintAt(2048)
      expect(pixel(100)).toEqual(fill)
      expect(pixel(104)).toEqual(fill)
      const stroke = pixel(109)
      expect(pixel(107)).toEqual(stroke)
      return stroke
    }
    const derived = await sampleStrokeAt(0)
    expect(derived[0]).toBeLessThan(fill[0]!)
    expect(derived[3]).toBe(255)

    const animateStroke = async (start: number, colors: Float32Array, from: number[], to: number[]): Promise<void> => {
      graph.setPointStrokeColors(colors)
      graph.render(undefined, 10000)
      expect(await sampleStrokeAt(start)).toEqual(from)
      const actual = await sampleStrokeAt(start + 5000)
      const expected = from.map((value, index) => (value + to[index]!) / 2)
      expect(Math.max(...actual.map((value, index) => Math.abs(value - expected[index]!)))).toBeLessThanOrEqual(1)
      expect(await sampleStrokeAt(start + 10000)).toEqual(to)
    }

    await animateStroke(0, Float32Array.of(0, 0, 1, 1), derived, blue)
    await animateStroke(10000, Float32Array.of(0, 1, 0, 1), blue, green)
    await animateStroke(20000, Float32Array.of(NaN, NaN, NaN, NaN), green, derived)
  } finally {
    clock.mockRestore()
    destroy()
  }
})

it('uses the current default stroke width at the same transition progress', async () => {
  const { graph, paintAt, destroy } = await createScene(true)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const ended = vi.fn()
  try {
    const fill = [255, 0, 0, 255]
    const stroke = [0, 0, 255, 255]
    graph.setConfigPartial({ pointDefaultStrokeWidth: 2, pointDefaultStrokeColor: '#0000ff', onTransitionEnd: ended })
    graph.render(undefined, 0)
    graph.setPointStrokeWidths(Float32Array.of(6))
    graph.render(undefined, 10000)

    clock.mockReturnValue(5000)
    graph.renderOneFrame()
    const before = await paintAt(2048)
    expect(before(107)).toEqual(fill)
    expect(before(109)).toEqual(stroke)

    graph.setConfigPartial({ pointDefaultStrokeWidth: 6 })
    graph.renderOneFrame()
    expect((await paintAt(2048))(107)).toEqual(stroke)
    expect(ended).not.toHaveBeenCalled()

    clock.mockReturnValue(10000)
    graph.renderOneFrame()
    graph.setConfigPartial({ pointDefaultStrokeWidth: 2 })
    expect((await paintAt(2048))(107)).toEqual(stroke)
    expect(ended.mock.calls).toEqual([[false]])
  } finally {
    clock.mockRestore()
    destroy()
  }
})

it('uses the current explicit default stroke color at the same transition progress', async () => {
  const { graph, paintAt, destroy } = await createScene(true)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const ended = vi.fn()
  try {
    graph.setConfigPartial({ pointDefaultStrokeWidth: 4, pointDefaultStrokeColor: '#0000ff', onTransitionEnd: ended })
    graph.render(undefined, 0)
    graph.setPointStrokeColors(Float32Array.of(0, 1, 0, 1))
    graph.render(undefined, 10000)

    const expectStroke = async (expected: number[]): Promise<void> => {
      graph.renderOneFrame()
      const actual = (await paintAt(2048))(109)
      expect(Math.max(...actual.map((value, index) => Math.abs(value - expected[index]!)))).toBeLessThanOrEqual(1)
    }

    clock.mockReturnValue(5000)
    await expectStroke([0, 128, 128, 255])
    graph.setConfigPartial({ pointDefaultStrokeColor: '#ff0000' })
    await expectStroke([128, 128, 0, 255])
    expect(ended).not.toHaveBeenCalled()

    clock.mockReturnValue(7500)
    await expectStroke([64, 191, 0, 255])
    clock.mockReturnValue(10000)
    await expectStroke([0, 255, 0, 255])
    expect(ended.mock.calls).toEqual([[false]])
  } finally {
    clock.mockRestore()
    destroy()
  }
})

it('derives the stroke from the greyed fill throughout a stroke color transition', async () => {
  const { graph, paintAt, destroy } = await createScene(true)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    graph.setPointPositions(Float32Array.of(1000, 1000, 1060, 1000))
    graph.setConfigPartial({ highlightedPointIndices: [1], pointGreyoutColor: '#c0c0c0', pointGreyoutOpacity: 1, pointDefaultStrokeWidth: 4 })
    graph.render(undefined, 0)
    const pixel = await paintAt(2048)
    const greyedStroke = pixel(109)
    expect(greyedStroke).not.toEqual(pixel(100))

    graph.setPointStrokeColors(Float32Array.of(0, 0, 1, 1, NaN, NaN, NaN, NaN))
    graph.render(undefined, 1000)
    clock.mockReturnValue(500)
    graph.renderOneFrame()
    expect((await paintAt(2048))(109)).toEqual(greyedStroke)
    clock.mockReturnValue(1000)
    graph.renderOneFrame()
    expect((await paintAt(2048))(109)).toEqual(greyedStroke)
  } finally {
    clock.mockRestore()
    destroy()
  }
})

describe.each(['spaceSize', 'enableSimulation'] as const)('stroke inputs pending before %s changes', change => {
  it('uploads the new color and width, and preserves the fill when the stroke is disabled again', async () => {
    const { graph, paintAt, destroy } = await createScene()
    try {
      expect((await paintAt(2048))(109)).toEqual([255, 0, 0, 255])
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      graph.setPointStrokeWidths(new Float32Array([4]))
      graph.setConfigPartial(change === 'spaceSize' ? { spaceSize: 4096 } : { enableSimulation: true })
      graph.render()
      const spaceSize = change === 'spaceSize' ? 4096 : 2048
      expect((await paintAt(spaceSize))(109)).toEqual([0, 0, 255, 255])
      expect((await paintAt(spaceSize))(100)).toEqual([255, 0, 0, 255])
      graph.setPointStrokeWidths(new Float32Array([0]))
      graph.render()
      expect((await paintAt(spaceSize))(109)).toEqual([255, 0, 0, 255])
    } finally {
      destroy()
    }
  })
})

describe('stroke on small points', () => {
  it('narrows the band to half the point\'s depth, so fill always remains', async () => {
    const { graph, paintAt, destroy } = await createScene()
    try {
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      // An 8 px point asked for a 6 px stroke: the band is capped at 2 px (half the 4 px depth),
      // so the centre keeps its fill and the band sits 0..2 px inside the edge
      graph.setPointSizes(new Float32Array([8]))
      graph.setPointStrokeWidths(new Float32Array([6]))
      graph.render()
      expect((await paintAt(2048))(100)).toEqual([255, 0, 0, 255])
      expect((await paintAt(2048))(102)).toEqual([0, 0, 255, 255])
      // A 12 px point with a 2 px stroke fits as asked: fill at the centre, stroke in the band
      graph.setPointSizes(new Float32Array([12]))
      graph.setPointStrokeWidths(new Float32Array([2]))
      graph.render()
      expect((await paintAt(2048))(100)).toEqual([255, 0, 0, 255])
      expect((await paintAt(2048))(104)).toEqual([0, 0, 255, 255])
    } finally {
      destroy()
    }
  })
})

describe('stroke cap on non-circular shapes', () => {
  it('caps the band at half each shape\'s own depth', async () => {
    const { graph, paintAt, destroy } = await createScene()
    try {
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      // A 12 px square's centre is 4.8 px from its edge (half-size 0.8 of the radius): a 5.5 px
      // stroke is capped at 2.4 px, leaving the centre its fill and a band 1.3 px inside the edge
      graph.setPointSizes(new Float32Array([12]))
      graph.setPointShapes(new Float32Array([PointShape.Square]))
      graph.setPointStrokeWidths(new Float32Array([5.5]))
      graph.render()
      expect((await paintAt(2048))(100)).toEqual([255, 0, 0, 255])
      expect((await paintAt(2048))(103)).toEqual([0, 0, 255, 255])
      // A 20 px cross arm is 3 px from its centre line to its edge: a 3 px stroke is capped at
      // 1.5 px, so the arm keeps its fill along the middle and takes the band along its sides
      // (sampled on the horizontal arm, clear of the centre square where the arms overlap)
      graph.setPointSizes(new Float32Array([20]))
      graph.setPointShapes(new Float32Array([PointShape.Cross]))
      graph.setPointStrokeWidths(new Float32Array([3]))
      graph.render()
      expect((await paintAt(2048))(100)).toEqual([255, 0, 0, 255])
      expect((await paintAt(2048))(105, 102)).toEqual([0, 0, 255, 255])
    } finally {
      destroy()
    }
  })
})

describe('stroke band at a polygon corner', () => {
  it('keeps the band whole along the corner diagonal, where the distance field folds', async () => {
    const { graph, paintAt, destroy } = await createScene()
    try {
      // An 80 px square (half-size 32 px) with a 12 px stroke: the band is 20..32 px from the
      // centre. Along each corner diagonal the field switches from one edge to the other, and a
      // per-pixel gradient read across that fold once dropped pixels of the band back to fill
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      graph.setPointSizes(new Float32Array([80]))
      graph.setPointShapes(new Float32Array([PointShape.Square]))
      graph.setPointStrokeWidths(new Float32Array([12]))
      graph.render()
      const pixelAt = await paintAt(2048)
      const offFill: string[] = []
      for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
        for (let t = 22; t <= 30; t += 1) {
          const pixel = pixelAt(100 + sx * t, 100 + sy * t)
          if ((pixel[0] ?? 0) > 8 || (pixel[2] ?? 0) < 247) offFill.push(`(${sx * t}, ${sy * t}) = [${pixel[0]}, ${pixel[2]}]`)
        }
      }
      expect(offFill).toEqual([])
      expect((await paintAt(2048))(100)).toEqual([255, 0, 0, 255])
    } finally {
      destroy()
    }
  })
})
