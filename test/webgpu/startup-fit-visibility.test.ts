import { Graph } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { waitForFrames } from '../canvas-frames'

it.each([
  { fit: 'bounds', enableRenderLoop: true, replaceLayout: false, supersede: false },
  { fit: 'selected points', enableRenderLoop: false, replaceLayout: false, supersede: false },
  { fit: 'bounds', enableRenderLoop: true, replaceLayout: true, supersede: false },
  { fit: 'selected points', enableRenderLoop: false, replaceLayout: true, supersede: false },
  { fit: 'selected points', enableRenderLoop: true, replaceLayout: false, supersede: true },
  { fit: 'selected points', enableRenderLoop: true, replaceLayout: true, supersede: true },
])('handles hidden startup $fit readback (auto=$enableRenderLoop, replaced=$replaceLayout, superseded=$supersede)', async ({
  fit, enableRenderLoop, replaceLayout, supersede,
}) => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:120px'
  document.body.append(host)
  const indexed = fit === 'selected points'
  const graph = new Graph(host, {
    webgpu: true,
    enableSimulation: false,
    enableRenderLoop,
    rescalePositions: false,
    fitViewOnInit: true,
    fitViewDelay: 0,
    fitViewDuration: 0,
    fitViewPadding: 0.1,
    ...(indexed ? { fitViewByPointIndices: [0, 1] } : {}),
  })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let firstPosition: number | undefined
  const holdRead = async <T extends ArrayLike<number> | undefined>(read: Promise<T>): Promise<T> => {
    const result = await read
    firstPosition = result?.[0]
    await held
    return result
  }

  try {
    await graph.ready
    const { simulation } = graph
    const getBounds = simulation.getBoundsAsync.bind(simulation)
    const getPositions = simulation.getPointPositionsByIndicesAsync.bind(simulation)
    const pending = indexed
      ? vi.spyOn(simulation, 'getPointPositionsByIndicesAsync').mockImplementationOnce(indices => holdRead(getPositions(indices)))
      : vi.spyOn(simulation, 'getBoundsAsync').mockImplementationOnce(() => holdRead(getBounds()))

    graph.setPointPositions(Float32Array.of(2000, 2020, 2080, 2060, 2200, 2120), true)
    graph.render(0, 0)
    if (!enableRenderLoop) graph.renderOneFrame()
    await expect.poll(() => firstPosition).toBe(2000)
    expect(host.querySelector('canvas')!.clientWidth).toBe(200)

    host.style.display = 'none'
    expect(host.querySelector('canvas')!.clientWidth).toBe(0)
    if (replaceLayout) {
      graph.setPointPositions(Float32Array.of(2000, 2020, 2128, 2060, 2400, 2120), true)
      graph.render(0, 0)
      if (supersede) graph.setZoomLevel(3, 0)
    }
    release()
    await pending.mock.results[0]!.value
    await waitForFrames(4)
    expect(graph.getZoomLevel()).toBe(supersede && replaceLayout ? 3 : 1)

    if (supersede && !replaceLayout) graph.setZoomLevel(3, 0)
    host.style.display = ''
    if (!enableRenderLoop) graph.renderOneFrame()
    if (supersede) {
      await waitForFrames(4)
      expect(graph.getZoomLevel()).toBe(3)
      expect(pending).toHaveBeenCalledTimes(1)
    } else {
      const expectedZoom = indexed ? (replaceLayout ? 1.25 : 2) : (replaceLayout ? 0.4 : 0.8)
      const expectedX = indexed ? (replaceLayout ? 2064 : 2040) : (replaceLayout ? 2200 : 2100)
      await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(expectedZoom, 8)
      const [x, y] = graph.screenToSpacePosition([100, 60])
      expect(x).toBeCloseTo(expectedX, 8)
      expect(y).toBeCloseTo(indexed ? 2040 : 2070, 8)
    }
  } finally {
    release()
    graph.destroy()
    host.remove()
  }
})
