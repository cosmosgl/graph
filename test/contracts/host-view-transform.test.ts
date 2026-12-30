import type { Graph, GraphConfig } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'

type ZoomCallback = NonNullable<GraphConfig['onZoom']>
type ZoomCallbacks = Record<'onZoomStart' | 'onZoom' | 'onZoomEnd', ReturnType<typeof vi.fn<ZoomCallback>>>

const hostView = { k: 4, x: -300, y: -180 }
const cursor: [number, number] = [80, 40]

async function withMountedGraph (
  check: (graph: Graph<boolean>, canvas: HTMLCanvasElement, callbacks: ZoomCallbacks) => Promise<void>
): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  document.body.append(host)
  const callbacks: ZoomCallbacks = {
    onZoomStart: vi.fn<ZoomCallback>(),
    onZoom: vi.fn<ZoomCallback>(),
    onZoomEnd: vi.fn<ZoomCallback>(),
  }
  const graph = createContractGraph(host, {
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    ...callbacks,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    for (const callback of Object.values(callbacks)) callback.mockClear()
    await check(graph, canvas, callbacks)
  } finally {
    graph.destroy()
    host.remove()
  }
}

function wheelAtCursor (canvas: HTMLCanvasElement): WheelEvent {
  const { left, top } = canvas.getBoundingClientRect()
  const wheel = new WheelEvent('wheel', {
    clientX: left + cursor[0],
    clientY: top + cursor[1],
    deltaY: -1,
    bubbles: true,
    cancelable: true,
  })
  canvas.dispatchEvent(wheel)
  return wheel
}

it('applies a host view silently and starts the next wheel gesture from that view', async () => {
  await withMountedGraph(async (graph, canvas, { onZoomStart, onZoom, onZoomEnd }) => {
    graph.setViewTransform(hostView, [200, 120])
    expect(graph.getZoomLevel()).toBe(4)
    expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([100, 60])
    for (const callback of [onZoomStart, onZoom, onZoomEnd]) {
      expect.soft(callback).not.toHaveBeenCalled()
      callback.mockClear()
    }

    const anchor = graph.screenToSpacePosition(cursor)
    const wheel = wheelAtCursor(canvas)
    await expect.poll(() => onZoomEnd.mock.calls.length).toBe(1)
    const zoom = graph.getZoomLevel()
    expect(zoom).toBeGreaterThan(4)
    expect(zoom).toBeLessThan(4.1)
    expect(onZoomStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: wheel, transform: hostView }), true)
    for (const callback of [onZoom, onZoomEnd]) {
      expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: wheel, transform: expect.objectContaining({ k: zoom }) }), true)
    }
    const [anchorX, anchorY] = graph.spaceToScreenPosition(anchor)
    expect(anchorX).toBeCloseTo(cursor[0])
    expect(anchorY).toBeCloseTo(cursor[1])
  })
})

it('keeps a wheel gesture anchored after applying a host view between wheel events', async () => {
  await withMountedGraph(async (graph, canvas, { onZoomStart, onZoom, onZoomEnd }) => {
    const firstWheel = wheelAtCursor(canvas)
    expect(onZoomStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: firstWheel }), true)
    expect(onZoom).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: firstWheel }), true)
    expect(onZoomEnd).not.toHaveBeenCalled()

    graph.setViewTransform(hostView)
    expect(graph.getZoomLevel()).toBe(4)
    expect.soft(onZoomStart).toHaveBeenCalledTimes(1)
    expect.soft(onZoom).toHaveBeenCalledTimes(1)
    expect.soft(onZoomEnd).not.toHaveBeenCalled()
    const anchor = graph.screenToSpacePosition(cursor)

    const secondWheel = wheelAtCursor(canvas)
    await expect.poll(() => onZoomEnd.mock.calls.length).toBe(1)
    expect(graph.getZoomLevel()).toBeGreaterThan(4)
    expect(graph.getZoomLevel()).toBeLessThan(4.1)
    expect(onZoomStart).toHaveBeenCalledTimes(1)
    expect(onZoom).toHaveBeenNthCalledWith(2, expect.objectContaining({ sourceEvent: secondWheel }), true)
    expect(onZoom).toHaveBeenCalledTimes(2)
    expect(onZoomEnd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: secondWheel }), true)
    const [anchorX, anchorY] = graph.spaceToScreenPosition(anchor)
    expect(anchorX).toBeCloseTo(cursor[0])
    expect(anchorY).toBeCloseTo(cursor[1])
  })
})

it('keeps a held background pan active after applying a link strength edit', async () => {
  await withMountedGraph(async (graph, canvas, { onZoomStart, onZoomEnd }) => {
    graph.setConfigPartial({ enableDrag: false })
    const point: [number, number] = [2048, 2048]
    graph.setPointPositions(Float32Array.of(...point, 2080, 2048))
    graph.setLinks(Float32Array.of(0, 1))
    graph.setLinkStrength(Float32Array.of(0.5))
    graph.render(undefined, 0)
    graph.renderOneFrame()

    const { left, top } = canvas.getBoundingClientRect()
    const mouse = (type: string, x: number, buttons: number): MouseEvent => new MouseEvent(type, {
      view: window, bubbles: true, cancelable: true, clientX: left + x, clientY: top + 30, buttons,
    })
    const release = mouse('mouseup', 50, 0)
    try {
      const [startX] = graph.spaceToScreenPosition(point)
      canvas.dispatchEvent(mouse('mousedown', 20, 1))
      window.dispatchEvent(mouse('mousemove', 30, 1))
      expect(onZoomStart).toHaveBeenCalledExactlyOnceWith(expect.anything(), true)
      expect(graph.spaceToScreenPosition(point)[0]).toBeCloseTo(startX + 10)

      graph.setLinkStrength(Float32Array.of(0.25))
      graph.render(undefined, 0)
      expect.soft(onZoomEnd).not.toHaveBeenCalled()

      const [x, y] = graph.spaceToScreenPosition(point)
      window.dispatchEvent(mouse('mousemove', 50, 1))
      const [movedX, movedY] = graph.spaceToScreenPosition(point)
      expect.soft(movedX).toBeCloseTo(x + 20)
      expect(movedY).toBeCloseTo(y)
    } finally {
      window.dispatchEvent(release)
    }
    expect(onZoomEnd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: release }), true)
  })
})

it.each(['all points', 'selected indices'])('keeps a fit of %s requested from a wheel zoom callback', async fit => {
  await withMountedGraph(async (graph, canvas, { onZoom }) => {
    graph.setPointPositions(Float32Array.of(1900, 2000, 2100, 2100, 2300, 2100))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    onZoom.mockClear().mockImplementationOnce((event, userDriven) => {
      if (!userDriven || event.sourceEvent.type !== 'wheel') return
      if (fit === 'all points') graph.fitView(0)
      else graph.fitViewByPointIndices([0, 1], 0)
    })

    const wheel = wheelAtCursor(canvas)
    expect(onZoom).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceEvent: wheel }), true)
    await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(fit === 'all points' ? 0.4 : 0.8)
    const [x, y] = graph.screenToSpacePosition([100, 60])
    expect(x).toBeCloseTo(fit === 'all points' ? 2100 : 2000)
    expect(y).toBeCloseTo(2050)
  })
})

it('ends an active zoom animation before applying the host view', async () => {
  await withMountedGraph(async (graph, _canvas, { onZoomStart, onZoom, onZoomEnd }) => {
    graph.setZoomLevel(2, 10_000)
    await expect.poll(() => onZoom.mock.calls.length).toBeGreaterThan(0)
    expect(onZoomStart).toHaveBeenCalledTimes(1)
    expect(onZoomEnd).not.toHaveBeenCalled()
    const animatedZoom = graph.getZoomLevel()
    const animationFrames = onZoom.mock.calls.length

    graph.setViewTransform(hostView)
    expect(graph.getZoomLevel()).toBe(4)
    expect(onZoomEnd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sourceEvent: null, transform: expect.objectContaining({ k: animatedZoom }) }), false
    )

    // Give an interrupted animation two frames in which it could overwrite the host view.
    await new Promise<void>(resolve => { requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) }) })
    expect(graph.getZoomLevel()).toBe(4)
    expect(onZoomStart).toHaveBeenCalledTimes(1)
    expect(onZoom).toHaveBeenCalledTimes(animationFrames)
    expect(onZoomEnd).toHaveBeenCalledTimes(1)
  })
})
