import { Graph, type GraphConfig } from '@cosmos.gl/graph'
import { expect, it, vi, type MockInstance } from 'vitest'
import { GraphRenderer } from '../../src/webgpu/renderer'
import { waitForFrames } from '../canvas-frames'

type ZoomCallback = NonNullable<GraphConfig['onZoom']>

async function withHeldCameraFit (check: (fixture: {
  graph: Graph<true>;
  canvas: HTMLCanvasElement;
  onZoom: ReturnType<typeof vi.fn<ZoomCallback>>;
  onZoomStart: ReturnType<typeof vi.fn<ZoomCallback>>;
  onZoomEnd: ReturnType<typeof vi.fn<ZoomCallback>>;
  releaseFit: () => Promise<void>;
}) => Promise<void>, enableDrag = false): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;width:200px;height:200px'
  document.body.append(host)
  const onZoom = vi.fn<ZoomCallback>()
  const onZoomStart = vi.fn<ZoomCallback>()
  const onZoomEnd = vi.fn<ZoomCallback>()
  const graph = new Graph(host, {
    webgpu: true,
    enableDrag,
    enableRenderLoop: false,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    onZoom,
    onZoomStart,
    onZoomEnd,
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
    onZoomEnd.mockClear()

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
    await check({ graph, canvas: host.querySelector('canvas')!, onZoom, onZoomStart, onZoomEnd, releaseFit })
  } finally {
    release()
    graph.destroy()
    host.remove()
  }
}

function mouseAt (canvas: HTMLCanvasElement): (type: string, x: number, y: number, buttons: number, ctrlKey?: boolean) => MouseEvent {
  const { left, top } = canvas.getBoundingClientRect()
  return (type, x, y, buttons, ctrlKey) => {
    const target = type === 'mousedown' ? canvas : window
    const event = new MouseEvent(type, {
      view: window,
      clientX: left + x,
      clientY: top + y,
      bubbles: true,
      cancelable: true,
      buttons,
      ctrlKey,
    })
    target.dispatchEvent(event)
    return event
  }
}

function touchAt (canvas: HTMLCanvasElement): (type: string, x: number, y: number) => void {
  const { left, top } = canvas.getBoundingClientRect()
  return (type, x, y) => {
    const touch = new Touch({ identifier: 1, target: canvas, clientX: left + x, clientY: top + y })
    const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch]
    canvas.dispatchEvent(new TouchEvent(type, {
      view: window, bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches: [touch],
    }))
  }
}

function holdNextPressPick (): { pick: MockInstance<GraphRenderer['pick']>; release: () => void; sampled: Promise<unknown> } {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let markSampled!: (result: unknown) => void
  const sampled = new Promise<unknown>(resolve => { markSampled = resolve })
  const realPick = GraphRenderer.prototype.pick
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick').mockImplementationOnce(async function (
    this: GraphRenderer, ...args: Parameters<GraphRenderer['pick']>
  ) {
    const result = await realPick.apply(this, args)
    markSampled(result)
    await held
    return result
  })
  return { pick, release, sampled }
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
    const { pick, release, sampled } = holdNextPressPick()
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

      release()
      await expect.poll(() => onZoomStart.mock.calls[0]?.[0].sourceEvent?.type).toBe('mousedown')
      if (fitFirst) {
        expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([140, 120])
      } else {
        await releaseFit()
        await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(0.8)
      }
    } finally {
      release()
      mouse('mouseup', 70, 50, 0)
      pick.mockRestore()
    }
  }, true)
})

it('preserves a completed fit when an older released pan resolves', async () => {
  await withHeldCameraFit(async ({ graph, canvas, releaseFit }) => {
    const mouse = mouseAt(canvas)
    const { pick, release, sampled } = holdNextPressPick()
    try {
      mouse('mousedown', 30, 30, 1)
      expect(await sampled).toBeNull()
      mouse('mousemove', 70, 50, 1)
      mouse('mouseup', 70, 50, 0)

      graph.fitView(0)
      await releaseFit()
      await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(0.8)

      release()
      await pick.mock.results[0]!.value
      await waitForFrames(3)
      expect(graph.getZoomLevel()).toBeCloseTo(0.8)
      const [x, y] = graph.screenToSpacePosition([100, 100])
      expect(x).toBeCloseTo(2000)
      expect(y).toBeCloseTo(2050)
    } finally {
      release()
      mouse('mouseup', 70, 50, 0)
      pick.mockRestore()
    }
  }, true)
})

it('preserves a host camera command issued while the native GPU pick is pending', async () => {
  await withHeldCameraFit(async ({ graph, canvas }) => {
    const mouse = mouseAt(canvas)
    const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
    try {
      mouse('mousedown', 30, 30, 1)
      mouse('mousemove', 70, 50, 1)
      graph.setViewTransform({ k: 2, x: -100, y: -100 }, [200, 200])

      expect(await pick.mock.results[0]!.value).toBeNull()
      await waitForFrames(3)
      expect(graph.getZoomLevel()).toBe(2)
      expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([100, 100])
    } finally {
      mouse('mouseup', 70, 50, 0)
      pick.mockRestore()
    }
  }, true)
})

it('lets an indexed camera animation finish after an older pan pick resolves', async () => {
  await withHeldCameraFit(async ({ graph, canvas }) => {
    const mouse = mouseAt(canvas)
    const { pick, release, sampled } = holdNextPressPick()
    try {
      mouse('mousedown', 30, 30, 1)
      expect(await sampled).toBeNull()
      mouse('mousemove', 70, 50, 1)
      graph.zoomToPointByIndex(1, 300, 4)
      await expect.poll(() => graph.getZoomLevel(), { interval: 8 }).not.toBe(1)

      release()
      await pick.mock.results[0]!.value
      await waitForFrames(3)
      mouse('mouseup', 70, 50, 0)
      await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(4)
      const [x, y] = graph.screenToSpacePosition([100, 100])
      expect(x).toBeCloseTo(2100)
      expect(y).toBeCloseTo(2100)
    } finally {
      release()
      mouse('mouseup', 70, 50, 0)
      pick.mockRestore()
    }
  }, true)
})

it.each(['before', 'after'])('uses newer physical movement arriving %s the delayed pick resolves', async timing => {
  await withHeldCameraFit(async ({ graph, canvas, onZoomStart }) => {
    const mouse = mouseAt(canvas)
    const { pick, release, sampled } = holdNextPressPick()
    try {
      const press = mouse('mousedown', 30, 30, 1)
      expect(await sampled).toBeNull()
      mouse('mousemove', 70, 50, 1, true)
      graph.setViewTransform({ k: 2, x: -100, y: -100 }, [200, 200])
      if (timing === 'before') mouse('mousemove', 110, 60, 1)

      release()
      await pick.mock.results[0]!.value
      await waitForFrames(3)
      expect(graph.getZoomLevel()).toBe(2)
      if (timing === 'after') {
        expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([100, 100])
        mouse('mousemove', 110, 60, 1)
        await waitForFrames(3)
      }
      expect(onZoomStart).toHaveBeenCalledOnce()
      expect(onZoomStart.mock.calls[0]?.[0].sourceEvent).toBe(press)
      expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([140, 110])
      mouse('mousemove', 130, 80, 1)
      expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([160, 130])
    } finally {
      release()
      mouse('mouseup', 130, 80, 0)
      pick.mockRestore()
    }
  }, true)
})

it.each(['mouse', 'touch'])('re-anchors a held %s pan after a camera command from its replayed zoom callback', async input => {
  const support = input === 'touch' ? vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1) : undefined
  try {
    await withHeldCameraFit(async ({ graph, canvas, onZoom }) => {
      const mouse = mouseAt(canvas)
      const touch = touchAt(canvas)
      const move = (x: number, y: number): void => {
        if (input === 'touch') touch('touchmove', x, y)
        else mouse('mousemove', x, y, 1)
      }
      const { pick, release, sampled } = holdNextPressPick()
      try {
        if (input === 'touch') touch('touchstart', 30, 30)
        else mouse('mousedown', 30, 30, 1)
        expect(await sampled).toBeNull()
        move(70, 50)
        move(110, 60)
        onZoom.mockImplementationOnce(() => { graph.setViewTransform({ k: 2, x: -100, y: -100 }, [200, 200]) })

        release()
        await pick.mock.results[0]!.value
        await waitForFrames(3)
        expect(graph.getZoomLevel()).toBe(2)
        expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([100, 100])
        move(130, 80)
        expect(graph.spaceToScreenPosition([2048, 2048])).toEqual([120, 120])
      } finally {
        release()
        if (input === 'touch') touch('touchend', 130, 80)
        else mouse('mouseup', 130, 80, 0)
        pick.mockRestore()
      }
    }, true)
  } finally { support?.mockRestore() }
})

it.each([
  { type: 'touchend', state: 'pending' },
  { type: 'touchcancel', state: 'pending' },
  { type: 'touchend', state: 'cancelled' },
  { type: 'touchcancel', state: 'cancelled' },
])('lets an indexed camera animation finish after $type of a $state press', async ({ type, state }) => {
  const support = vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1)
  try {
    await withHeldCameraFit(async ({ graph, canvas, onZoomEnd }) => {
      const touch = touchAt(canvas)
      const { pick, release, sampled } = holdNextPressPick()
      try {
        touch('touchstart', 30, 30)
        expect(await sampled).toBeNull()
        touch('touchmove', 70, 50)
        if (state === 'cancelled') {
          graph.setPointPositions(Float32Array.of(1910, 2000, 2100, 2100), true)
          graph.render(0, 0)
        }
        graph.zoomToPointByIndex(1, 400, 4)
        await expect.poll(() => graph.getZoomLevel(), { interval: 8 }).not.toBe(1)

        release()
        await pick.mock.results[0]!.value
        await waitForFrames(2)
        if (state === 'cancelled') touch('touchmove', 90, 60)
        touch(type, 70, 50)
        expect(onZoomEnd).not.toHaveBeenCalled()
        await expect.poll(() => graph.getZoomLevel()).toBeCloseTo(4, 6)
        await expect.poll(() => onZoomEnd).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sourceEvent: null, transform: expect.objectContaining({ k: 4 }) }), false
        )
      } finally {
        release()
        touch('touchcancel', 70, 50)
        pick.mockRestore()
      }
    }, true)
  } finally { support.mockRestore() }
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
