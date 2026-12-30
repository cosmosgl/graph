import { Graph } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { waitForFrames } from '../canvas-frames'

it.each([
  { change: 'an explicit camera update', outcome: 'discards' },
  { change: 'a same-count layout replacement', outcome: 'discards' },
  { change: 'a link-only update', outcome: 'applies' },
])('$outcome bounds pending before $change', async ({ change, outcome }) => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:200px'
  document.body.append(host)
  const onZoom = vi.fn()
  const graph = new Graph(host, {
    webgpu: true,
    enableRenderLoop: false,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    onZoom,
  })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(2000, 2020, 2100, 2060))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    graph.setViewTransform({ k: 2, x: -95, y: -105 }, [200, 200])
    onZoom.mockClear()

    const getBounds = graph.simulation.getBoundsAsync.bind(graph.simulation)
    const read = vi.spyOn(graph.simulation, 'getBoundsAsync').mockImplementationOnce(() => {
      const bounds = getBounds()
      return held.then(() => bounds)
    })
    graph.fitView(0)
    expect(read).toHaveBeenCalledOnce()

    if (change === 'an explicit camera update') {
      graph.setViewTransform({ k: 1.5, x: -55, y: -65 }, [200, 200])
    } else if (change === 'a same-count layout replacement') {
      graph.setPointPositions(Float32Array.of(3000, 3200, 3100, 3300))
      graph.render(undefined, 0)
    } else {
      graph.setLinks(Float32Array.of(1, 0))
      graph.render(undefined, 0)
    }
    const zoom = graph.getZoomLevel()
    const center = graph.screenToSpacePosition([100, 100])
    release()
    expect(await read.mock.results[0]!.value).toEqual([2000, 2020, 2100, 2060])
    if (outcome === 'applies') {
      await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(1.6)
      const [x, y] = graph.screenToSpacePosition([100, 100])
      expect(x).toBeCloseTo(2050)
      expect(y).toBeCloseTo(2040)
    } else {
      await waitForFrames(2)
      expect(graph.getZoomLevel()).toBe(zoom)
      expect(graph.screenToSpacePosition([100, 100])).toEqual(center)
      expect(onZoom).not.toHaveBeenCalled()
    }
  } finally {
    release()
    graph.destroy()
    host.remove()
  }
})
