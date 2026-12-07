import { Graph, type GraphConfig } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { GraphRenderer } from '../../src/webgpu/renderer'
import { waitForFrames } from '../canvas-frames'

type ZoomCallback = NonNullable<GraphConfig['onZoom']>

async function withHeldCameraFit (check: (fixture: {
  graph: Graph<true>;
  canvas: HTMLCanvasElement;
  onZoom: ReturnType<typeof vi.fn<ZoomCallback>>;
  onZoomStart: ReturnType<typeof vi.fn<ZoomCallback>>;
  releaseFit: () => Promise<void>;
}) => Promise<void>, enableDrag = false): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:200px'
  document.body.append(host)
  const onZoom = vi.fn<ZoomCallback>()
  const onZoomStart = vi.fn<ZoomCallback>()
  const graph = new Graph(host, {
    webgpu: true,
    enableDrag,
    enableRenderLoop: false,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    onZoom,
    onZoomStart,
  })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(1900, 2000, 2100, 2100), true)
    graph.render(0, 0)
    graph.renderOneFrame()
    onZoom.mockClear()
    onZoomStart.mockClear()

    const getBounds = graph.simulation.getBoundsAsync.bind(graph.simulation)
    const read = vi.spyOn(graph.simulation, 'getBoundsAsync').mockImplementationOnce(() => {
      const bounds = getBounds()
      return held.then(() => bounds)
    })
    const releaseFit = async (): Promise<void> => {
      expect(read).toHaveBeenCalledOnce()
      release()
      expect(await read.mock.results[0]!.value).toEqual([1900, 2000, 2100, 2100])
    }
    await check({ graph, canvas: host.querySelector('canvas')!, onZoom, onZoomStart, releaseFit })
  } finally {
    release()
    graph.destroy()
    host.remove()
  }
}

function mouseAt (canvas: HTMLCanvasElement): (type: string, x: number, y: number, buttons: number) => void {
  const { left, top } = canvas.getBoundingClientRect()
  return (type, x, y, buttons) => {
    const target = type === 'mousedown' ? canvas : window
    target.dispatchEvent(new MouseEvent(type, {
      view: window,
      clientX: left + x,
      clientY: top + y,
      bubbles: true,
      cancelable: true,
      buttons,
    }))
  }
}

it('discards a pending fit when a mouse pan starts before the first movement', async () => {
  await withHeldCameraFit(async ({ graph, canvas, onZoom, onZoomStart, releaseFit }) => {
    const mouse = mouseAt(canvas)
    graph.fitView(0)
    try {
      mouse('mousedown', 30, 30, 1)
      expect(onZoomStart).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sourceEvent: expect.objectContaining({ type: 'mousedown' }) }), true
      )
      await releaseFit()
      await waitForFrames(3)
      expect(graph.getZoomLevel()).toBe(1)
      expect(onZoom).not.toHaveBeenCalled()
      mouse('mousemove', 70, 50, 1)
      expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([140, 120])
    } finally {
      mouse('mouseup', 70, 50, 0)
    }
  })
})

it.each([
  { description: 'lets the physical press supersede an older fit before picking completes', fitFirst: true },
  { description: 'keeps a newer fit when the preceding press replays after picking', fitFirst: false },
])('$description', async ({ fitFirst }) => {
  await withHeldCameraFit(async ({ graph, canvas, onZoomStart, releaseFit }) => {
    const mouse = mouseAt(canvas)
    let releasePick!: () => void
    const heldPick = new Promise<void>(resolve => { releasePick = resolve })
    let markSampled!: (result: unknown) => void
    const sampled = new Promise<unknown>(resolve => { markSampled = resolve })
    const pick = GraphRenderer.prototype.pick
    const delayed = vi.spyOn(GraphRenderer.prototype, 'pick').mockImplementationOnce(async function (
      this: GraphRenderer, ...args: Parameters<GraphRenderer['pick']>
    ) {
      const result = await pick.apply(this, args)
      markSampled(result)
      await heldPick
      return result
    })
    try {
      if (fitFirst) graph.fitView(0)
      mouse('mousedown', 30, 30, 1)
      expect(await sampled).toBeNull()
      expect(onZoomStart).not.toHaveBeenCalled()
      if (fitFirst) {
        await releaseFit()
        await waitForFrames(3)
        expect(graph.getZoomLevel()).toBe(1)
      }
      mouse('mousemove', 70, 50, 1)
      if (!fitFirst) graph.fitView(0)

      releasePick()
      await expect.poll(() => onZoomStart.mock.calls[0]?.[0].sourceEvent?.type).toBe('mousedown')
      if (fitFirst) {
        expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([140, 120])
      } else {
        await releaseFit()
        await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(0.8)
      }
    } finally {
      releasePick()
      mouse('mouseup', 70, 50, 0)
      delayed.mockRestore()
    }
  }, true)
})

it.each([
  { direction: 'horizontal', deltaX: 100, deltaY: 0, expectedScale: 0.8 },
  { direction: 'vertical', deltaX: 0, deltaY: -100, expectedScale: Math.pow(2, 0.2) },
])('orders a pending fit against $direction scrolling', async ({ deltaX, deltaY, expectedScale }) => {
  await withHeldCameraFit(async ({ graph, canvas, releaseFit }) => {
    graph.fitView(0)
    const { left, top } = canvas.getBoundingClientRect()
    const wheel = new WheelEvent('wheel', {
      view: window,
      clientX: left + 100,
      clientY: top + 100,
      bubbles: true,
      cancelable: true,
      deltaX,
      deltaY,
    })
    canvas.dispatchEvent(wheel)
    expect(wheel.defaultPrevented).toBe(deltaY !== 0)
    await releaseFit()
    await waitForFrames(4)
    expect(graph.getZoomLevel()).toBeCloseTo(expectedScale, 6)
  })
})

it.each([
  { description: 'keeps the camera fit through later ticks of the same double-click', wheel: false },
  { description: 'lets a later wheel supersede the camera fit from a double-click', wheel: true },
])('$description', async ({ wheel }) => {
  await withHeldCameraFit(async ({ graph, canvas, onZoom, releaseFit }) => {
    const { left, top } = canvas.getBoundingClientRect()
    const location = {
      view: window,
      clientX: left + 100,
      clientY: top + 100,
      bubbles: true,
      cancelable: true,
    }
    const doubleClick = new MouseEvent('dblclick', location)
    onZoom.mockImplementationOnce(() => { graph.fitView(0) })
    canvas.dispatchEvent(doubleClick)
    // Hold the fit until another tick of this same double-click animation arrives.
    await expect.poll(() => onZoom.mock.calls.filter(([zoom]) => zoom.sourceEvent === doubleClick).length).toBeGreaterThan(1)
    if (wheel) {
      const beforeWheel = graph.getZoomLevel()
      canvas.dispatchEvent(new WheelEvent('wheel', { ...location, deltaY: -100 }))
      const wheelZoom = graph.getZoomLevel()
      expect(wheelZoom).toBeGreaterThan(beforeWheel)
      await releaseFit()
      await waitForFrames(4)
      expect(graph.getZoomLevel()).toBe(wheelZoom)
      return
    }
    await releaseFit()
    await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(0.8)
    const [x, y] = graph.screenToSpacePosition([100, 100])
    expect(x).toBeCloseTo(2000)
    expect(y).toBeCloseTo(2050)
  })
})
