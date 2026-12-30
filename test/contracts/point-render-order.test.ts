import { describe, it, expect, vi } from 'vitest'
import { TransitionEasing, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

/**
 * All points at one spot and one sampling cell for the whole canvas: the sample
 * reports the point drawn last, so it reads the render order back from the GPU.
 */
const SPACE_SIZE = 4096
const CONFIG: GraphConfig = {
  spaceSize: SPACE_SIZE,
  enableSimulation: false,
  fitViewOnInit: false,
  pointSamplingDistance: 1000,
}

const stackedPositions = (pointsNumber: number): Float32Array =>
  new Float32Array(pointsNumber * 2).fill(SPACE_SIZE / 2)

const createCanvasGraph = (config: GraphConfig = {}): { graph: ReturnType<typeof createContractGraph>; destroy: () => void } => {
  const div = document.createElement('div')
  div.style.width = '200px'
  div.style.height = '200px'
  document.body.appendChild(div)
  const graph = createContractGraph(div, { ...CONFIG, ...config })
  return { graph, destroy: (): void => { graph.destroy(); div.remove() } }
}

describe('non-blocking point samples', () => {
  it.each([true, false])('updates both sample formats after a camera move (render loop %s)', async (enableRenderLoop) => {
    const { graph, destroy } = createCanvasGraph({ enableRenderLoop })
    try {
      graph.setPointPositions(stackedPositions(4))
      graph.render()
      await graph.ready

      const options = { nonBlocking: true }
      expect(graph.getSampledPoints(options).indices).toEqual([])
      await expect.poll(() => [...graph.getSampledPointPositionsMap(options).keys()]).toEqual([3])
      const sample = graph.getSampledPoints(options)
      expect(sample).toEqual({ indices: [3], positions: [SPACE_SIZE / 2, SPACE_SIZE / 2] })
      sample.indices.length = 0
      expect(graph.getSampledPoints(options).indices).toEqual([3])

      graph.setViewTransform({ k: 1, x: 300, y: 0 })
      expect(graph.getSampledPoints(options).indices).toEqual([3])
      await expect.poll(() => graph.getSampledPoints(options).indices).toEqual([])

      graph.setViewTransform({ k: 1, x: 0, y: 0 })
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([3])
      await expect.poll(() => graph.getSampledPoints(options).indices).toEqual([3])
      graph.setPointPositions(new Float32Array())
      graph.render()
      expect(graph.getSampledPoints(options).indices).toEqual([])
    } finally {
      destroy()
    }
  })
})

describe('drawing by the render order', () => {
  it('draws the highest index on top when no order is set', async () => {
    const { graph, destroy } = createCanvasGraph()
    try {
      graph.setPointPositions(stackedPositions(4))
      graph.render()
      await graph.ready
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([3])
    } finally {
      destroy()
    }
  })

  it('draws the listed point on top, and goes back to index order on null', async () => {
    const { graph, destroy } = createCanvasGraph()
    try {
      graph.setPointPositions(stackedPositions(4))
      graph.render()
      await graph.ready
      graph.setPointRenderOrder([0])
      graph.render()
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([0])
      graph.setPointRenderOrder(null)
      graph.render()
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([3])
    } finally {
      destroy()
    }
  })

  it('applies an order set before the device is ready', async () => {
    const { graph, destroy } = createCanvasGraph()
    try {
      graph.setPointPositions(stackedPositions(4))
      graph.setPointRenderOrder([1])
      graph.render()
      await graph.ready
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([1])
    } finally {
      destroy()
    }
  })

  it('keeps the order when the point count changes', async () => {
    const { graph, destroy } = createCanvasGraph()
    try {
      graph.setPointPositions(stackedPositions(4))
      graph.setPointRenderOrder([1])
      graph.render()
      await graph.ready
      graph.setPointPositions(stackedPositions(8))
      graph.render()
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([1])
      graph.setPointPositions(stackedPositions(3))
      graph.render()
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([1])
    } finally {
      destroy()
    }
  })

  it('applies an order set before a config change that rebuilds the graph', async () => {
    const { graph, destroy } = createCanvasGraph()
    try {
      graph.setPointPositions(stackedPositions(4))
      graph.render()
      await graph.ready
      graph.setPointRenderOrder([0])
      // A new space size rebuilds the graph before render() resolves the new order.
      // It also moves the world origin, by half the change: a small one keeps the
      // stack in the 200-pixel view. (Doubling it once passed only because the
      // engine halved a spaceSize at SwiftShader's 8192 texture limit back to 4096.)
      graph.setConfigPartial({ spaceSize: SPACE_SIZE + 100 })
      graph.render()
      await expect.poll(() => graph.getSampledPoints().indices).toEqual([0])
    } finally {
      destroy()
    }
  })

  it('uses point order and highlight priority for host drawing and picking', async () => {
    const { device, destroy: destroyDevice } = await createContractDevice({
      createCanvasContext: { canvas: document.createElement('canvas') },
    })
    // Four stacked points under a 200 × 200 target, one pixel per space unit: the pick
    // pass writes index + 1 into the red byte, and the point drawn last wins the pixel
    const graph = createContractGraph(null, {
      spaceSize: SPACE_SIZE,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
      pointOcclusionCulling: false,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array(4 * 2).fill(1000))
    const colors = [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [255, 255, 0, 255],
    ]
    graph.setPointColors(Float32Array.from(colors.flat(), channel => channel / 255))
    graph.render()
    await graph.ready
    const target = createRenderTarget(device, 200)
    const expectFrontPoint = async (index: number): Promise<void> => {
      await target.draw(graph)
      expect(target.pixel(100, 100)).toEqual(colors[index])
      await target.draw(graph, { picking: { alpha: 1 } })
      expect(target.pixel(100, 100)).toEqual([index + 1, 0, 0, 255])
    }
    try {
      // setViewTransform's formula, inverted for k = 1 and (1000, 1000) → (100, 100), with
      // the world origin at the centre of the space
      const ox = SPACE_SIZE / 2
      const oy = SPACE_SIZE / 2
      graph.setViewTransform({ k: 1, x: 100 - (1000 - ox + 200 / 2), y: 100 - (oy - 1000 + 200 / 2) }, [200, 200])
      expect(graph.spaceToScreenPosition([1000, 1000])).toEqual([100, 100])

      await expectFrontPoint(3)
      graph.setPointRenderOrder([1])
      graph.render(undefined, 0)
      await expectFrontPoint(1)
      graph.setPointRenderOrder(null)
      graph.render(undefined, 0)
      await expectFrontPoint(3)

      // Highlighting layers the host pick like the visible draw: a highlighted point
      // wins over every greyed one, whatever the order; the order applies within a group
      graph.setConfigPartial({ highlightedPointIndices: [0, 2] })
      await expectFrontPoint(2)
      graph.setPointRenderOrder([2, 0, 3, 1])
      graph.render(undefined, 0)
      await expectFrontPoint(0)
      graph.setConfigPartial({ highlightedPointIndices: undefined })
      await expectFrontPoint(1)
    } finally {
      graph.destroy()
      target.destroy()
      destroyDevice()
    }
  })
})

it('applies highlight appearance immediately during a point fill transition', async () => {
  const { device, destroy: destroyDevice } = await createContractDevice({
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.appendChild(host)
  const ended = vi.fn()
  const graph = createContractGraph(host, {
    ...CONFIG,
    enableRenderLoop: false,
    pixelRatio: 1,
    rescalePositions: false,
    pointDefaultSize: 16,
    pointDefaultColor: '#ff0000',
    pointGreyoutColor: '#00ff00',
    pointGreyoutOpacity: 1,
    highlightedPointIndices: [1],
    transitionEasing: TransitionEasing.Linear,
    onTransitionEnd: ended,
  }, Promise.resolve(device))
  const target = createRenderTarget(device, 128)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const drawFirstPoint = async (): Promise<number[]> => {
    await target.draw(graph)
    return target.pixel(32, 64)
  }
  const expectFirstPointPick = async (): Promise<void> => {
    await target.draw(graph, { picking: { alpha: 1 } })
    expect(target.pixel(32, 64)).toEqual([1, 0, 0, 255])
  }
  try {
    graph.setPointPositions(Float32Array.of(2016, 2048, 2080, 2048, 1984, 1984, 2112, 2112))
    graph.render(undefined, 0)
    await graph.ready
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    const colors = new Float32Array(16).fill(NaN)
    colors.set([0, 0, 1, 1])
    graph.setPointColors(colors)
    graph.render(undefined, 1000)
    clock.mockReturnValue(1500)
    graph.renderOneFrame()
    expect(await drawFirstPoint()).toEqual([0, 255, 0, 255])

    graph.setConfigPartial({ pointGreyoutColor: '#ff00ff' })
    expect(await drawFirstPoint()).toEqual([255, 0, 255, 255])
    graph.setConfigPartial({ pointGreyoutOpacity: 0 })
    expect(await drawFirstPoint()).toEqual([0, 0, 0, 0])
    await expectFirstPointPick()
    graph.setConfigPartial({ highlightedPointIndices: [0] })
    const midpoint = await drawFirstPoint()
    const expected = [128, 0, 128, 255]
    expect(Math.max(...midpoint.map((channel, i) => Math.abs(channel - expected[i]!)))).toBeLessThanOrEqual(1)
    graph.setConfigPartial({ pointOpacity: 0 })
    expect(await drawFirstPoint()).toEqual([0, 0, 0, 0])
    await expectFirstPointPick()
    graph.setConfigPartial({ pointOpacity: 1 })
    expect(ended).not.toHaveBeenCalled()

    clock.mockReturnValue(2000)
    graph.renderOneFrame()
    expect(await drawFirstPoint()).toEqual([0, 0, 255, 255])
    expect(ended.mock.calls).toEqual([[false]])
  } finally {
    clock.mockRestore()
    graph.destroy()
    target.destroy()
    destroyDevice()
    host.remove()
  }
})
