import type { GraphConfig } from '@cosmos.gl/graph'
import { expect, it } from 'vitest'
import { waitForFrames } from '../canvas-frames'
import { createContractGraph } from '../graph-contract'

const positions = Float32Array.of(2000, 2020, 2080, 2060, 2200, 2120)
const rectangle: GraphConfig['fitViewByPointsInRect'] = [[1980, 1990], [2020, 2090]]
const fitCases: Array<{ name: string; config: GraphConfig; center: [number, number]; scale: number; emptyFirst?: boolean }> = [
  { name: 'all points', config: {}, center: [2100, 2070], scale: 0.8 },
  { name: 'the rectangle after an empty render', config: { fitViewByPointsInRect: rectangle }, center: [2000, 2040], scale: 0.96, emptyFirst: true },
  {
    name: 'the requested indices even when a rectangle was supplied',
    config: { fitViewByPointsInRect: rectangle, fitViewByPointIndices: [0, 1] },
    center: [2040, 2040],
    scale: 2,
  },
]

it.each(fitCases)('fits $name on the first populated render', async ({ config, center, scale, emptyFirst }) => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:120px'
  document.body.append(host)
  const stoppedAt: number[] = []
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop: false,
    rescalePositions: false,
    fitViewOnInit: true,
    fitViewDelay: 0,
    fitViewDuration: 0,
    fitViewPadding: 0.1,
    onZoomEnd: event => stoppedAt.push(event.transform.k),
    ...config,
  })
  try {
    if (emptyFirst) {
      graph.render(0, 0)
      await graph.ready
      await waitForFrames(3)
      expect(stoppedAt).toEqual([1])
    }
    graph.setPointPositions(positions, true)
    graph.render(0, 0)
    graph.render(0, 0)
    await graph.ready
    await expect.poll(() => stoppedAt).toEqual([1, expect.closeTo(scale, 8)])
    const [x, y] = graph.screenToSpacePosition([100, 60])
    expect(x).toBeCloseTo(center[0], 8)
    expect(y).toBeCloseTo(center[1], 8)

    graph.setPointPositions(Float32Array.of(2000, 2020, 2050, 2050, 2100, 2080), true)
    graph.render(0, 0)
    await waitForFrames(3)
    expect(stoppedAt).toEqual([1, expect.closeTo(scale, 8)])
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('uses an explicit initial zoom instead of a startup fit', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:120px'
  document.body.append(host)
  const stoppedAt: number[] = []
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop: false,
    initialZoomLevel: 2.5,
    fitViewOnInit: true,
    fitViewDelay: 0,
    fitViewDuration: 0,
    fitViewByPointsInRect: rectangle,
    onZoomEnd: event => stoppedAt.push(event.transform.k),
  })
  try {
    graph.setPointPositions(positions, true)
    graph.render(0, 0)
    await graph.ready
    await waitForFrames(3)
    expect(graph.getZoomLevel()).toBe(2.5)
    expect(stoppedAt).toEqual([2.5])
  } finally {
    graph.destroy()
    host.remove()
  }
})

it.each([
  { name: 'automatic', enableRenderLoop: true },
  { name: 'manual', enableRenderLoop: false },
])('waits for a visible canvas before fitting with $name rendering', async ({ enableRenderLoop }) => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:120px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop,
    rescalePositions: false,
    fitViewOnInit: true,
    fitViewDelay: 0,
    fitViewDuration: 0,
  })
  try {
    await graph.ready
    host.style.display = 'none'
    expect(host.querySelector('canvas')!.clientWidth).toBe(0)
    graph.setPointPositions(positions, true)
    graph.render(0, 0)
    await waitForFrames(3)
    await graph.getPointPositionsAsync()
    await waitForFrames(2)
    expect(graph.getZoomLevel()).toBe(1)

    host.style.display = ''
    if (!enableRenderLoop) graph.renderOneFrame()
    await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(0.8, 8)
    const [x, y] = graph.screenToSpacePosition([100, 60])
    expect(x).toBeCloseTo(2100, 8)
    expect(y).toBeCloseTo(2070, 8)
  } finally {
    graph.destroy()
    host.remove()
  }
})

it.each(['host view', 'wheel gesture'])('keeps a newer %s when a startup fit is pending', async command => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:120px'
  document.body.append(host)
  const fitDelay = 100
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop: false,
    rescalePositions: false,
    fitViewOnInit: true,
    fitViewDelay: fitDelay,
    fitViewDuration: 0,
  })
  try {
    await graph.ready
    graph.setPointPositions(positions, true)
    graph.render(0, 0)
    graph.renderOneFrame()

    if (command === 'host view') {
      graph.setViewTransform({ k: 3, x: -200, y: -120 }, [200, 120])
    } else {
      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      canvas.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -100, clientX: left + 100, clientY: top + 60, bubbles: true, cancelable: true,
      }))
    }
    const zoom = graph.getZoomLevel()
    const center = graph.screenToSpacePosition([100, 60])
    expect(zoom).toBeGreaterThan(1)

    await new Promise(resolve => setTimeout(resolve, fitDelay))
    await graph.getPointPositionsAsync()
    await waitForFrames(4)
    expect(graph.getZoomLevel()).toBeCloseTo(zoom, 8)
    expect(graph.screenToSpacePosition([100, 60])).toEqual(center)
  } finally {
    graph.destroy()
    host.remove()
  }
})
