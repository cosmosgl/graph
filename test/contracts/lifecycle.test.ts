import { defaultConfigValues } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'

it.each([1, 2])('draws points and links before and after a mounted canvas resize at DPR %i', async pixelRatio => {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    pixelRatio,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 100,
    backgroundColor: '#000',
    pointDefaultColor: '#f00',
    pointDefaultSize: 12,
    linkDefaultColor: '#00f',
    linkDefaultWidth: 6,
    linkVisibilityMinTransparency: 1,
  })
  try {
    graph.setPointPositions(Float32Array.of(10, 50, 90, 50))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const readFrame = (): { size: number[]; point: number[]; link: number[]; background: number[] } => {
      graph.renderOneFrame()
      const { width, height } = canvas
      const copy = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!
      copy.drawImage(canvas, 0, 0)
      const pixel = (x: number, y: number): number[] => Array.from(copy.getImageData(x, y, 1, 1).data)
      return {
        size: [width, height],
        point: pixel(width / 2 - 40 * pixelRatio, height / 2),
        link: pixel(width / 2, height / 2),
        background: pixel(5, 5),
      }
    }
    const colors = { point: [255, 0, 0, 255], link: [0, 0, 255, 255], background: [0, 0, 0, 255] }
    expect(readFrame()).toEqual({ size: [120 * pixelRatio, 80 * pixelRatio], ...colors })

    host.style.width = '150px'
    // Give the browser time to deliver the ResizeObserver notification.
    await expect.poll(readFrame).toEqual({ size: [150 * pixelRatio, 80 * pixelRatio], ...colors })
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('applies pending inputs on space changes and simulation re-enable', async () => {
  const starts = vi.fn()
  const ends = vi.fn()
  const graph = createContractGraph(null, {
    rescalePositions: false,
    spaceSize: 100,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationFriction: 0,
    simulationCollision: 1,
    pointDefaultSize: 4,
    randomSeed: 4,
    onSimulationStart: starts,
    onSimulationEnd: ends,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(0, 0, 2, 0))
    graph.setPinnedPoints([0])
    graph.render(1, 0)
    graph.setConfigPartial({ pointDefaultSize: 10 })
    graph.step()
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(0, 0, 6, 0))
    graph.setPointPositions(Float32Array.of(Infinity, 0))
    graph.setConfigPartial({ backgroundColor: 'red' })
    expect((await graph.getPointPositionsAsync()).length).toBe(4)
    graph.setConfigPartial({ spaceSize: 200 })
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(200, 0))
    graph.setConfigPartial({ enableSimulation: false })
    expect(ends).toHaveBeenCalledOnce()
    graph.setPointPositions(Float32Array.of(20, 30))
    graph.setConfigPartial({ enableSimulation: true })
    expect(starts).toHaveBeenCalledOnce()
    expect(graph.isSimulationRunning).toBe(true)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(20, 30))
    graph.setConfig({ enableSimulation: false, randomSeed: 99 })
    expect(graph.config.spaceSize).toBe(4096)
    expect(graph.config.randomSeed).toBe(4)
  } finally {
    graph.destroy()
  }
})

it('patches and replaces the live config while preserving construction settings', async () => {
  const initial = { initialZoomLevel: 2, randomSeed: 4, attribution: 'Initial attribution' }
  const different = { initialZoomLevel: 3, randomSeed: 9, attribution: 'Runtime attribution' }
  const graph = createContractGraph(null, {
    ...initial, enableSimulation: false, pointDefaultColor: 'red', linkDefaultWidth: 7,
  })
  const config = graph.config
  try {
    await graph.ready
    graph.setConfigPartial({ ...different, pointDefaultSize: 12, pointDefaultColor: undefined })
    expect(graph.config).toBe(config)
    expect(config).toMatchObject({
      ...initial, pointDefaultSize: 12, pointDefaultColor: defaultConfigValues.pointDefaultColor, linkDefaultWidth: 7,
    })

    graph.setConfig({ ...different, enableSimulation: false, pointDefaultSize: 16 })
    expect(graph.config).toBe(config)
    expect(config).toMatchObject({
      ...initial, pointDefaultSize: 16, linkDefaultWidth: defaultConfigValues.linkDefaultWidth,
    })
  } finally {
    graph.destroy()
  }
})
