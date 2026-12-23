import { select } from 'd3-selection'
import { expect, it, vi, type MockInstance } from 'vitest'
import { page } from 'vitest/browser'
import { Graph, TransitionEasing, type GraphConfig } from '@cosmos.gl/graph'
import { Lines } from '../../src/webgpu/modules/Lines'
import { GraphRenderer } from '../../src/webgpu/renderer'
import { createContractDevice } from '../host-target'

function canvasMouse (canvas: HTMLCanvasElement): (type: string, x: number, y: number, buttons?: number, target?: EventTarget) => MouseEvent {
  return (type, x, y, buttons = 0, target = canvas): MouseEvent => {
    const { left, top } = canvas.getBoundingClientRect()
    const event = new MouseEvent(type, {
      view: window, bubbles: true, cancelable: true, buttons, detail: 1, clientX: left + x, clientY: top + y,
    })
    target.dispatchEvent(event)
    return event
  }
}

function canvasPointer (canvas: HTMLCanvasElement, type: string, x: number, y: number, init?: PointerEventInit): PointerEvent {
  const { left, top } = canvas.getBoundingClientRect()
  const event = new PointerEvent(type, {
    clientX: left + x, clientY: top + y, isPrimary: true, pointerType: 'mouse', pointerId: 1, bubbles: true, ...init,
  })
  canvas.dispatchEvent(event)
  return event
}

function movePointer (canvas: HTMLCanvasElement, x: number, y: number): PointerEvent {
  return canvasPointer(canvas, 'pointermove', x, y)
}

function canvasTouch (canvas: HTMLCanvasElement): (type: string, x: number, y: number, identifier?: number) => TouchEvent {
  return (type, x, y, identifier = 1): TouchEvent => {
    const { left, top } = canvas.getBoundingClientRect()
    const touch = new Touch({ identifier, target: canvas, clientX: left + x, clientY: top + y })
    const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch]
    const event = new TouchEvent(type, { view: window, bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches: [touch] })
    canvas.dispatchEvent(event)
    return event
  }
}

function dispatchContextMenu (canvas: HTMLCanvasElement, x: number, y: number): PointerEvent {
  const { left, top } = canvas.getBoundingClientRect()
  const event = new PointerEvent('contextmenu', {
    clientX: left + x,
    clientY: top + y,
    pointerType: 'mouse',
    pointerId: 1,
    isPrimary: true,
    button: 2,
    buttons: 2,
    bubbles: true,
    cancelable: true,
    view: window,
  })
  canvas.dispatchEvent(event)
  return event
}

function dragScene (config: GraphConfig): { host: HTMLDivElement; graph: Graph<true>; destroy: () => void } {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  document.body.append(host)
  const graph = new Graph(host, {
    enableDrag: true,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 200,
    pixelRatio: 1,
    pointDefaultSize: 20,
    transitionDuration: 0,
    ...config,
    webgpu: true,
  })
  graph.setPointPositions(Float32Array.of(60, 100, 140, 100))
  graph.setPinnedPoints([0])
  graph.render()
  return { host, graph, destroy: (): void => { graph.destroy(); host.remove() } }
}

interface HeldPick {
  sampled: Promise<void>;
  release: () => void;
  restore: () => void;
  pick: MockInstance<GraphRenderer['pick']>;
}

function holdNextPick (): HeldPick {
  let markSampled!: () => void
  const sampled = new Promise<void>(resolve => { markSampled = resolve })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const realPick = GraphRenderer.prototype.pick
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick').mockImplementationOnce(async function (this: GraphRenderer, ...args) {
    const hit = await realPick.apply(this, args)
    markSampled()
    await held
    return hit
  })
  return { sampled, release, pick, restore: (): void => { release(); pick.mockRestore() } }
}

it('coalesces stationary hover reads and drops superseded hits while the graph moves', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  document.body.append(host)
  const entered = vi.fn()
  const left = vi.fn()
  const clicked = vi.fn()
  const graph = new Graph(host, {
    webgpu: true,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 200,
    pixelRatio: 1,
    pointDefaultSize: 12,
    simulationGravity: 5,
    simulationFriction: 1,
    simulationCenter: 0,
    simulationRepulsion: 0,
    onPointMouseOver: entered,
    onPointMouseOut: left,
    onPointClick: clicked,
  })
  graph.setPointPositions(Float32Array.of(40, 100, 160, 100), true)
  graph.render(1, 0)
  graph.pause()
  const realPick = GraphRenderer.prototype.pick
  // Hold the notification from the real GPU read so several scene changes land before its answer.
  const firstPick = holdNextPick()
  const picks = firstPick.pick
  let releaseReturningPick: (() => void) | undefined
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const { left: x, top: y } = canvas.getBoundingClientRect()
    const position = { clientX: x + 40, clientY: y + 60, bubbles: true, view: window }
    const pointer = { ...position, isPrimary: true, pointerType: 'mouse', pointerId: 1 }
    const moveMouse = (): void => {
      canvas.dispatchEvent(new PointerEvent('pointermove', pointer))
    }
    moveMouse()
    await expect.poll(() => picks).toHaveBeenCalledOnce()
    await firstPick.sampled
    graph.setPointPosition(0, 160, 100)
    for (const nextX of [100, 70, 40]) {
      graph.setPointPosition(1, nextX, 100)
      graph.renderOneFrame()
    }
    expect(picks).toHaveBeenCalledOnce()
    firstPick.release()
    await expect.poll(() => entered.mock.calls.map(([id]) => id)).toEqual([1])
    expect(picks).toHaveBeenCalledTimes(2)
    expect(left).not.toHaveBeenCalled()
    // Drawing identical frames must not spend more GPU reads on a parked cursor.
    for (let i = 0; i < 4; i++) graph.renderOneFrame()
    expect(picks).toHaveBeenCalledTimes(2)

    moveMouse()
    moveMouse()
    expect(picks).toHaveBeenCalledTimes(2)
    canvas.dispatchEvent(new MouseEvent('click', position))
    await expect.poll(() => clicked.mock.calls.map(([id]) => id)).toEqual([1])
    expect(picks).toHaveBeenCalledTimes(3)

    graph.step()
    graph.renderOneFrame()
    expect((await graph.getPointPositionsAsync())[2]).toBeGreaterThan(55)
    await expect.poll(() => left).toHaveBeenCalledOnce()
    expect(left).toHaveBeenNthCalledWith(1, undefined)
    // Leaving before the next hit is delivered must not restore the ring or re-enter point 1.
    const beforeReturn = picks.mock.calls.length
    let markReturningPickSampled!: () => void
    const returningPickSampled = new Promise<void>(resolve => { markReturningPickSampled = resolve })
    const holdReturningPick = new Promise<void>(resolve => { releaseReturningPick = resolve })
    picks.mockImplementationOnce(async function (this: GraphRenderer, ...args) {
      const hit = await realPick.apply(this, args)
      markReturningPickSampled()
      await holdReturningPick
      return hit
    })
    graph.setPointPosition(1, 40, 100)
    graph.renderOneFrame()
    await returningPickSampled
    canvas.dispatchEvent(new PointerEvent('pointerleave', { ...pointer, bubbles: false }))
    releaseReturningPick?.()
    expect(await picks.mock.results[beforeReturn]!.value).toMatchObject({ kind: 'point', index: 1 })
    await graph.getPointPositionsAsync()
    await new Promise(requestAnimationFrame)
    expect(entered).toHaveBeenCalledOnce()
    expect(left).toHaveBeenCalledOnce()

    // A translated canvas changes the pixel under a stationary pointer.
    moveMouse()
    await expect.poll(() => entered.mock.calls.map(([id]) => id)).toEqual([1, 1])
    host.style.transform = 'translateX(30px)'
    graph.renderOneFrame()
    await expect.poll(() => left).toHaveBeenCalledTimes(2)
    expect(left).toHaveBeenNthCalledWith(2, undefined)
  } finally {
    releaseReturningPick?.()
    firstPick.restore()
    graph.destroy()
    host.remove()
  }
})

it('updates hover as a position transition carries a point past a stationary pointer', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { graph, host, destroy } = dragScene({
    transitionEasing: TransitionEasing.Linear,
    onPointMouseOver: entered,
    onPointMouseOut: left,
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      graph.renderOneFrame()
      movePointer(canvas, 90, 60)
      expect(pick).toHaveBeenCalledOnce()
      expect(await pick.mock.results[0]!.value).toBeNull()

      graph.setPointPositions(Float32Array.of(120, 100, 140, 100), true)
      graph.render(undefined, 1000)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 140, 100))
      now += 500
      graph.renderOneFrame()
      await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0, [90, 100], undefined, false, false)

      now += 500
      graph.renderOneFrame()
      await expect.poll(() => left.mock.calls).toEqual([[undefined]])
      expect(entered).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
      pick.mockRestore()
    }
  } finally { destroy() }
})

it('picks a moving point during a position transition started from a size interruption', async () => {
  const entered = vi.fn()
  const started = vi.fn()
  const ended = vi.fn()
  const { graph, host, destroy } = dragScene({
    transitionEasing: TransitionEasing.Linear,
    onPointMouseOver: entered,
    onTransitionStart: started,
    onTransitionEnd: ended,
  })
  try {
    await graph.ready
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
    try {
      graph.setPointSizes(Float32Array.of(36, 20))
      graph.render(undefined, 1000)
      clock.mockReturnValue(1500)
      graph.renderOneFrame()
      expect(graph.getPointRadiusByIndex(0)).toBe(28)

      ended.mockImplementationOnce((interrupted: boolean) => {
        expect(interrupted).toBe(true)
        graph.setPointPositions(Float32Array.of(120, 100, 140, 100), true)
        graph.render(undefined, 1000)
      })
      graph.setPointSizes(Float32Array.of(48, 20))
      graph.render(undefined, 1000)
      expect(started).toHaveBeenCalledTimes(2)
      expect(graph.getPointRadiusByIndex(0)).toBe(48)

      clock.mockReturnValue(2000)
      graph.renderOneFrame()
      expect(graph.getPointRadiusByIndex(0)).toBe(48)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(90, 100, 140, 100))
      const event = movePointer(host.querySelector('canvas')!, 90, 60)
      await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0, [90, 100], event, false, false)
      expect(ended.mock.calls).toEqual([[true]])

      clock.mockReturnValue(2500)
      graph.renderOneFrame()
      expect(graph.getPointRadiusByIndex(0)).toBe(48)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(120, 100, 140, 100))
      expect(ended.mock.calls).toEqual([[true], [false]])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it('reports the clicked point position from the same sample while the simulation moves', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  document.body.append(host)
  const onClick = vi.fn()
  const onPointClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const graph = new Graph(host, {
    webgpu: true,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 200,
    pixelRatio: 1,
    pointDefaultSize: 12,
    simulationGravity: 5,
    simulationFriction: 1,
    simulationCenter: 0,
    simulationRepulsion: 0,
    onClick,
    onPointClick,
    onBackgroundClick,
  })
  const position: [number, number] = [40, 100]
  graph.setPointPositions(Float32Array.of(...position), true)
  graph.render(1, 0)
  graph.pause()
  const pick = holdNextPick()
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const [x, y] = graph.spaceToScreenPosition(position)
    const click = canvasMouse(canvas)('click', x, y)
    // Queue the movement after the pick pass while the readback is pending.
    graph.step()
    await pick.sampled
    expect((await graph.getPointPositionsAsync())[0]).toBeGreaterThan(position[0])
    expect(onClick).not.toHaveBeenCalled()
    expect(onPointClick).not.toHaveBeenCalled()

    pick.release()
    await expect.poll(() => onPointClick).toHaveBeenCalledOnce()
    expect(onPointClick.mock.calls[0]?.slice(0, 2)).toEqual([0, position])
    expect(onClick).toHaveBeenCalledOnce()
    expect(onClick.mock.calls[0]?.slice(0, 2)).toEqual([0, position])
    expect(onClick.mock.calls[0]?.[2]).toBe(click)
    expect(onPointClick.mock.calls[0]?.[2]).toBe(click)
    expect(onBackgroundClick).not.toHaveBeenCalled()
  } finally {
    pick.restore()
    graph.destroy()
    host.remove()
  }
})

function clickScene (config: GraphConfig): { host: HTMLDivElement; graph: Graph<true>; destroy: () => void } {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  document.body.append(host)
  const graph = new Graph(host, {
    ...config,
    webgpu: true,
    enableRenderLoop: false,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 200,
    pixelRatio: 1,
    pointDefaultSize: 12,
  })
  return { host, graph, destroy: (): void => { graph.destroy(); host.remove() } }
}

function linkActionScene (
  config: GraphConfig,
  positions = Float32Array.of(25, 50, 175, 50, 25, 140, 175, 140),
  links = Float32Array.of(0, 1, 2, 3)
): ReturnType<typeof clickScene> {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:200px'
  document.body.append(host)
  const graph = new Graph(host, {
    ...config,
    webgpu: true,
    enableRenderLoop: false,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 200,
    pixelRatio: 1,
    transitionDuration: 0,
    pointDefaultSize: 4,
    linkDefaultWidth: 7,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
  })
  graph.setPointPositions(positions)
  graph.setLinks(links)
  graph.render(0, 0)
  return { host, graph, destroy: (): void => { graph.destroy(); host.remove() } }
}

function readPixel (image: CanvasImageSource, x: number, y: number): number[] {
  const context = new OffscreenCanvas(1, 1).getContext('2d')!
  context.drawImage(image, Math.floor(x), Math.floor(y), 1, 1, 0, 0, 1, 1)
  return Array.from(context.getImageData(0, 0, 1, 1).data)
}

async function displayedPixel (canvas: HTMLCanvasElement, x: number, y: number): Promise<number[]> {
  const png = await page.screenshot({ element: canvas, save: false })
  const bytes = Uint8Array.from(atob(png), byte => byte.charCodeAt(0))
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
  try {
    // The browser runner can scale the screenshot independently of the canvas CSS size.
    return readPixel(image, x * image.width / canvas.clientWidth, y * image.height / canvas.clientHeight)
  } finally { image.close() }
}

it('clears point hover in the empty fitted-bitmap margin without another GPU pick', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    backgroundColor: 'black',
    enableDrag: false,
    hoveredPointCursor: 'crosshair',
    pointDefaultColor: 'red',
    onPointMouseOver: entered,
    onPointMouseOut: left,
  })
  Object.assign(host.style, { position: 'fixed', left: '10px', top: '10px' })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80))
    graph.render(0, 0)
    graph.renderOneFrame()

    const canvas = host.querySelector('canvas')!
    Object.assign(canvas.style, { objectFit: 'none', objectPosition: 'left top', backgroundColor: 'lime' })
    host.style.width = '400px'
    host.style.height = '180px'
    expect(await displayedPixel(canvas, 140, 80)).toEqual([255, 0, 0, 255])
    expect(await displayedPixel(canvas, 280, 120)).toEqual([0, 255, 0, 255])

    movePointer(canvas, 140, 80)
    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([0])
    expect(canvas.style.cursor).toBe('crosshair')
    expect(pick).toHaveBeenCalledOnce()

    // The same pixel under default fill would hit the stretched point.
    movePointer(canvas, 280, 120)
    await expect.poll(() => left).toHaveBeenCalledOnce()
    expect(canvas.style.cursor).toBe('')
    expect(pick).toHaveBeenCalledOnce()
    expect(entered).toHaveBeenCalledOnce()
  } finally {
    pick.mockRestore()
    destroy()
  }
})

it('keeps a widened link unhovered when the pointer leaves the bitmap and returns during a read', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultWidth: 2,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkWidthIncrease: 12,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    Object.assign(canvas.style, { objectFit: 'none', objectPosition: 'left top' })
    host.style.width = '300px'

    movePointer(canvas, 100, 60)
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0)
    const pending = holdNextPick()
    try {
      // The wider stroked area picks the link only while it is already hovered.
      movePointer(canvas, 100, 65)
      await pending.sampled
      const marginEvent = movePointer(canvas, 260, 60)
      expect(left).toHaveBeenCalledExactlyOnceWith(marginEvent)
      movePointer(canvas, 100, 65)
      expect(pending.pick).toHaveBeenCalledOnce()
      pending.release()

      await expect.poll(() => pending.pick).toHaveBeenCalledTimes(2)
      expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'link', index: 0 })
      expect(await pending.pick.mock.results[1]?.value).toBeNull()
      expect(entered).toHaveBeenCalledOnce()
      expect(left).toHaveBeenCalledOnce()
    } finally { pending.restore() }
  } finally { destroy() }
})

it('redraws a hovered point ring with its new config color', async () => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({
    backgroundColor: 'black',
    hoveredPointRingColor: 'lime',
    renderHoveredPointRing: true,
    onPointMouseOver: entered,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    movePointer(canvas, 140, 80)
    await expect.poll(() => entered).toHaveBeenCalledOnce()
    graph.renderOneFrame()
    const [, green] = readPixel(canvas, 147, 80)
    expect(green).toBeGreaterThan(100)
    expect(readPixel(canvas, 147, 80)).toEqual([0, green, 0, 255])

    graph.setConfigPartial({ hoveredPointRingColor: 'red' })
    graph.renderOneFrame()
    expect(readPixel(canvas, 147, 80)).toEqual([green, 0, 0, 255])
  } finally { destroy() }
})

it.each(['CSS color', 'reused RGBA tuple'])('redraws a hovered link and repicks when its %s turns transparent', async colorFormat => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    backgroundColor: 'black',
    linkDefaultColor: 'white',
    linkDefaultWidth: 2,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkWidthIncrease: 12,
    hoveredLinkColor: 'red',
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    movePointer(canvas, 100, 60)
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0)
    graph.renderOneFrame()
    expect(readPixel(canvas, 100, 65)).toEqual([255, 0, 0, 255])

    const lime: [number, number, number, number] = [0, 1, 0, 1]
    const useTuple = colorFormat === 'reused RGBA tuple'
    graph.setConfigPartial({ hoveredLinkColor: useTuple ? lime : 'lime' })
    graph.renderOneFrame()
    expect(readPixel(canvas, 100, 65)).toEqual([0, 255, 0, 255])

    const pending = holdNextPick()
    try {
      movePointer(canvas, 100, 65)
      await pending.sampled
      lime[3] = 0
      graph.setConfigPartial({ hoveredLinkColor: useTuple ? lime : 'transparent' })
      graph.renderOneFrame()
      expect(readPixel(canvas, 100, 60)).toEqual([0, 0, 0, 255])
      expect(pending.pick).toHaveBeenCalledOnce()
      pending.release()

      await expect.poll(() => left).toHaveBeenCalledExactlyOnceWith(undefined)
      expect(pending.pick).toHaveBeenCalledTimes(2)
      expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'link', index: 0 })
      expect(await pending.pick.mock.results[1]?.value).toBeNull()
      expect(entered).toHaveBeenCalledOnce()
    } finally { pending.restore() }
  } finally { destroy() }
})

it('refreshes stationary link hover when a default arrowhead appears and disappears', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    backgroundColor: '#000000',
    linkDefaultColor: '#ff0000',
    linkDefaultWidth: 8,
    linkDefaultArrows: false,
    linkArrowsSizeScale: 3,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkColor: '#ff0000',
    hoveredLinkWidthIncrease: 0,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    // This pixel is inside the arrowhead and outside the shaft at the midpoint.
    const x = 92
    const y = 69
    expect(readPixel(canvas, x, y)).toEqual([0, 0, 0, 255])
    movePointer(canvas, x, y)
    expect(await pick.mock.results[0]!.value).toBeNull()
    expect(entered).not.toHaveBeenCalled()

    graph.setConfigPartial({ linkDefaultArrows: true })
    graph.renderOneFrame()
    expect(readPixel(canvas, x, y)).toEqual([255, 0, 0, 255])
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0)

    graph.setConfigPartial({ linkDefaultArrows: undefined })
    graph.renderOneFrame()
    expect(readPixel(canvas, x, y)).toEqual([0, 0, 0, 255])
    await expect.poll(() => left).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(entered).toHaveBeenCalledOnce()
  } finally {
    pick.mockRestore()
    destroy()
  }
})

it.each([[4, 16], [16, 4]])('refreshes stationary link hover when its width animates from %i to %i', async (from, to) => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    transitionEasing: TransitionEasing.Linear,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkWidthIncrease: 0,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.setLinkWidths(Float32Array.of(from))
    graph.render(0, 0)
    graph.renderOneFrame()
    movePointer(host.querySelector('canvas')!, 100, 67)
    const widening = from < to
    const initialHit = widening ? null : { kind: 'link', index: 0 }
    const finalHit = widening ? { kind: 'link', index: 0 } : null
    expect(await pick.mock.results[0]!.value).toEqual(initialHit)

    graph.setLinkWidths(Float32Array.of(to))
    graph.render(undefined, 1000)
    graph.renderOneFrame()
    expect(await pick.mock.results[1]!.value).toEqual(initialHit)

    clock.mockReturnValue(1750)
    graph.renderOneFrame()
    expect(pick).toHaveBeenCalledTimes(3)
    expect(await pick.mock.results[2]!.value).toEqual(finalHit)

    clock.mockReturnValue(2000)
    graph.renderOneFrame()
    expect(pick).toHaveBeenCalledTimes(4)
    expect(await pick.mock.results[3]!.value).toEqual(finalHit)
    expect(entered.mock.calls).toEqual([[0]])
    expect(left.mock.calls).toEqual(widening ? [] : [[undefined]])

    for (const now of [2100, 2200, 2300]) {
      clock.mockReturnValue(now)
      graph.renderOneFrame()
    }
    expect(pick).toHaveBeenCalledTimes(4)
  } finally {
    clock.mockRestore()
    pick.mockRestore()
    destroy()
  }
})

it('clears stationary link hover on the frame that completes its fade to transparent', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    transitionEasing: TransitionEasing.Linear,
    linkDefaultWidth: 4,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.setLinkColors(Float32Array.of(1, 0, 0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    movePointer(host.querySelector('canvas')!, 100, 60)
    expect(await pick.mock.results[0]!.value).toEqual({ kind: 'link', index: 0 })

    graph.setLinkColors(Float32Array.of(1, 0, 0, 0))
    graph.render(undefined, 1000)
    graph.renderOneFrame()
    expect(await pick.mock.results[1]!.value).toEqual({ kind: 'link', index: 0 })

    clock.mockReturnValue(1500)
    graph.renderOneFrame()
    expect(pick).toHaveBeenCalledTimes(3)
    expect(await pick.mock.results[2]!.value).toEqual({ kind: 'link', index: 0 })
    expect(left).not.toHaveBeenCalled()

    clock.mockReturnValue(2000)
    graph.renderOneFrame()
    expect(pick).toHaveBeenCalledTimes(4)
    expect(await pick.mock.results[3]!.value).toBeNull()
    expect(entered.mock.calls).toEqual([[0]])
    expect(left.mock.calls).toEqual([[undefined]])
  } finally {
    clock.mockRestore()
    pick.mockRestore()
    destroy()
  }
})

it('coalesces delayed link hover reads through animation completion without starving a sample', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultWidth: 4,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkColor: 'red',
    hoveredLinkWidthIncrease: 0,
    transitionEasing: TransitionEasing.Linear,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  const realPick = GraphRenderer.prototype.pick
  const pending = holdNextPick()
  let markSecondSampled!: () => void
  const secondSampled = new Promise<void>(resolve => { markSecondSampled = resolve })
  let releaseSecond!: () => void
  const holdSecond = new Promise<void>(resolve => { releaseSecond = resolve })
  pending.pick.mockImplementationOnce(async function (this: GraphRenderer, ...args) {
    const hit = await realPick.apply(this, args)
    markSecondSampled()
    await holdSecond
    return hit
  })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const frame = (time: number): void => {
    clock.mockReturnValue(time)
    graph.renderOneFrame()
  }
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.setLinkColors(Float32Array.of(1, 0, 0, 1))
    graph.render(0, 0)
    graph.setLinkColors(Float32Array.of(1, 0, 0, 0))
    graph.render(0, 1000)
    frame(1000)
    movePointer(host.querySelector('canvas')!, 100, 60)
    await pending.sampled

    frame(1250)
    frame(1500)
    expect(pending.pick).toHaveBeenCalledOnce()
    pending.release()
    await expect.poll(() => pending.pick).toHaveBeenCalledTimes(2)
    await secondSampled
    expect(entered).toHaveBeenCalledExactlyOnceWith(0)

    frame(1750)
    frame(2000)
    frame(2100)
    expect(pending.pick).toHaveBeenCalledTimes(2)
    releaseSecond()
    await expect.poll(() => left).toHaveBeenCalledOnce()
    expect(pending.pick).toHaveBeenCalledTimes(3)
    expect(await pending.pick.mock.results[2]?.value).toBeNull()
    expect(entered).toHaveBeenCalledExactlyOnceWith(0)
    frame(2200)
    frame(2300)
    expect(pending.pick).toHaveBeenCalledTimes(3)
  } finally {
    releaseSecond()
    pending.restore()
    clock.mockRestore()
    destroy()
  }
})

it.each([
  { change: 'the hovered link turns transparent', config: { hoveredLinkColor: 'transparent' } },
  { change: 'highlighting hides the hovered link', config: { highlightedLinkIndices: [] } },
])('delivers a pending point hover when $change', async ({ config }) => {
  const callbacks = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultWidth: 2,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    linkGreyoutOpacity: 0,
    hoveredLinkColor: 'red',
    onLinkMouseOver: (index): void => { callbacks('link over', index) },
    onLinkMouseOut: (event): void => { callbacks('link out', event) },
    onPointMouseOver: (index, position, event): void => { callbacks('point over', index, position, event) },
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    movePointer(canvas, 100, 60)
    await expect.poll(() => callbacks).toHaveBeenCalledExactlyOnceWith('link over', 0)

    const pending = holdNextPick()
    try {
      const event = movePointer(canvas, 40, 60)
      await pending.sampled
      graph.setConfigPartial(config)
      expect(callbacks).toHaveBeenCalledOnce()
      pending.release()

      expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 0 })
      await expect.poll(() => callbacks.mock.calls.map(([type]) => type)).toEqual(['link over', 'link out', 'point over'])
      expect(callbacks.mock.calls[1]?.[1]).toBe(event)
      expect(callbacks.mock.calls[2]?.slice(1, 3)).toEqual([0, [40, 100]])
      expect(callbacks.mock.calls[2]?.[3]).toBe(event)
      expect(pending.pick).toHaveBeenCalledOnce()
    } finally { pending.restore() }
  } finally { destroy() }
})

it('retries a pending hover miss when the hovered link widens with the render loop disabled', async () => {
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultWidth: 2,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkWidthIncrease: 0,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    movePointer(canvas, 100, 60)
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0)

    const pending = holdNextPick()
    try {
      movePointer(canvas, 100, 65)
      await pending.sampled
      graph.setConfigPartial({ hoveredLinkWidthIncrease: 12 })
      expect(pending.pick).toHaveBeenCalledOnce()
      pending.release()

      expect(await pending.pick.mock.results[0]?.value).toBeNull()
      await expect.poll(() => pending.pick).toHaveBeenCalledTimes(2)
      expect(await pending.pick.mock.results[1]?.value).toMatchObject({ kind: 'link', index: 0 })
      expect(entered).toHaveBeenCalledExactlyOnceWith(0)
      expect(left).not.toHaveBeenCalled()
    } finally { pending.restore() }
  } finally { destroy() }
})

it.each([
  ['a background color change', { backgroundColor: 'navy' }],
  ['an empty config update', {}],
  ['a point color change', { pointDefaultColor: 'blue' }],
  ['a link hover transparency change', { hoveredLinkColor: 'transparent' }],
] as const)('keeps an in-flight hover across %s with the render loop disabled', async (_description, config) => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({ onPointMouseOver: entered, onLinkMouseOver: vi.fn() })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80, 40, 80))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.setHostHoveredLink(0)
    graph.renderOneFrame()
    const event = movePointer(host.querySelector('canvas')!, 140, 80)
    await pending.sampled

    graph.setConfigPartial(config)
    pending.release()

    expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 0 })
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0, [140, 80], event, false, false)
    expect(pending.pick).toHaveBeenCalledOnce()
  } finally {
    pending.restore()
    destroy()
  }
})

it.each([
  { change: 'greying out every point', highlightedPointIndices: [], isHighlighted: false },
  { change: 'highlighting the frontmost point', highlightedPointIndices: [1], isHighlighted: true },
  { change: 'highlighting every point', highlightedPointIndices: [0, 1], isHighlighted: true },
])('keeps an in-flight hover while $change without changing point priority', async ({ highlightedPointIndices, isHighlighted }) => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({ onPointMouseOver: entered })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80, 140, 80))
    graph.render(0, 0)
    graph.renderOneFrame()
    const event = movePointer(host.querySelector('canvas')!, 140, 80)
    await pending.sampled

    graph.setConfigPartial({ highlightedPointIndices })
    pending.release()

    expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 1 })
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(1, [140, 80], event, isHighlighted, false)
    expect(entered.mock.calls[0]?.[2]).toBe(event)
    expect(pending.pick).toHaveBeenCalledOnce()
  } finally {
    pending.restore()
    destroy()
  }
})

it('discards an in-flight hover and checks the new point scale on the next manual frame', async () => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({ pointSizeScale: 4, onPointMouseOver: entered })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80))
    graph.render(0, 0)
    graph.renderOneFrame()
    // This pointer hits the enlarged point but falls outside the smaller point and pick tolerance.
    movePointer(host.querySelector('canvas')!, 158, 80)
    await pending.sampled

    graph.setConfigPartial({ pointSizeScale: 1 })
    graph.renderOneFrame()
    expect(pending.pick).toHaveBeenCalledOnce()
    pending.release()

    await expect.poll(() => pending.pick).toHaveBeenCalledTimes(2)
    expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 0 })
    expect(await pending.pick.mock.results[1]?.value).toBeNull()
    expect(entered).not.toHaveBeenCalled()
  } finally {
    pending.restore()
    destroy()
  }
})

it('resamples a stationary pointer after a highlight succeeds but a link upload fails', async () => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({ onPointMouseOver: entered })
  const upload = vi.spyOn(Lines.prototype, 'update')
  try {
    host.style.pointerEvents = 'none'
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80, 140, 80, 40, 80))
    graph.setLinks(Float32Array.of(0, 2))
    graph.render(0, 0)
    graph.renderOneFrame()
    movePointer(host.querySelector('canvas')!, 140, 80)
    await expect.poll(() => entered.mock.calls.map(([id]) => id)).toEqual([1])

    const config = { highlightedPointIndices: [0], linkDefaultArrows: true }
    const failure = new Error('Rejected link records')
    upload.mockImplementationOnce(() => { throw failure })
    expect(() => graph.setConfigPartial(config)).toThrow(failure)
    graph.setConfigPartial(config)
    graph.render()
    graph.renderOneFrame()
    await expect.poll(() => entered.mock.calls.map(([id]) => id)).toEqual([1, 0])
  } finally {
    upload.mockRestore()
    destroy()
  }
})

it('resamples a stationary pointer after live highlighting changes point priority', async () => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({ outlinedPointIndices: [0], onPointMouseOver: entered })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80, 140, 80))
    graph.render(0, 0)
    graph.renderOneFrame()
    movePointer(host.querySelector('canvas')!, 140, 80)
    await pending.sampled

    graph.setConfigPartial({ highlightedPointIndices: [0] })
    graph.renderOneFrame()
    expect(pending.pick).toHaveBeenCalledOnce()
    pending.release()

    expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 1 })
    await expect.poll(() => entered.mock.calls).toEqual([[0, [140, 80], undefined, true, true]])
    expect(pending.pick).toHaveBeenCalledTimes(2)

    graph.setConfigPartial({ highlightedPointIndices: undefined })
    graph.renderOneFrame()
    await expect.poll(() => entered).toHaveBeenNthCalledWith(2, 1, [140, 80], undefined, false, false)
    expect(entered).toHaveBeenCalledTimes(2)
  } finally {
    pending.restore()
    destroy()
  }
})

it.each([
  { change: 'the default color turns transparent', initialConfig: {}, config: { linkDefaultColor: 'transparent' } },
  { change: 'highlighting hides the link', initialConfig: { linkGreyoutOpacity: 0 }, config: { highlightedLinkIndices: [] } },
  { change: 'highlighting greys out the link without blending', initialConfig: { linkBlending: false }, config: { highlightedLinkIndices: [] } },
])('discards an in-flight link hover when $change', async ({ initialConfig, config }) => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultColor: 'red',
    linkDefaultWidth: 2,
    linkVisibilityMinTransparency: 1,
    onLinkMouseOver: entered,
    ...initialConfig,
  })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    movePointer(host.querySelector('canvas')!, 100, 60)
    await pending.sampled

    graph.setConfigPartial(config)
    pending.release()

    await expect.poll(() => pending.pick).toHaveBeenCalledTimes(2)
    expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'link', index: 0 })
    expect(await pending.pick.mock.results[1]?.value).toBeNull()
    expect(entered).not.toHaveBeenCalled()
  } finally {
    pending.restore()
    destroy()
  }
})

it.each([
  { change: 'the same effective membership is resubmitted', linkGreyoutOpacity: 0, selection: [0, 0, -1, 1] },
  { change: 'greying out the link keeps it visible', linkGreyoutOpacity: 0.25, selection: [] },
])('keeps an in-flight link hover without another pick when $change', async ({ linkGreyoutOpacity, selection }) => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultColor: 'red',
    linkDefaultWidth: 2,
    linkGreyoutOpacity,
    highlightedLinkIndices: [0],
    linkVisibilityMinTransparency: 1,
    onLinkMouseOver: entered,
  })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.renderOneFrame()
    movePointer(host.querySelector('canvas')!, 100, 60)
    await pending.sampled

    graph.setConfigPartial({ highlightedLinkIndices: selection })
    pending.release()
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0)
    graph.renderOneFrame()
    expect(pending.pick).toHaveBeenCalledOnce()
  } finally {
    pending.restore()
    destroy()
  }
})

it.each([
  ['zoom', '1.5'],
  ['transform', 'scale(1.5)'],
] as const)('picks an off-center point under ancestor CSS %s', async (property, value) => {
  const onPointClick = vi.fn()
  const { host, graph, destroy } = clickScene({ backgroundColor: 'black', pointDefaultColor: 'red', onPointClick })
  const parent = document.createElement('div')
  parent.style.cssText = 'position:fixed;left:10px;top:10px;transform-origin:top left'
  parent.style.setProperty(property, value)
  document.body.append(parent)
  parent.append(host)

  const position: [number, number] = [120, 90]
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(...position))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const [x, y] = graph.spaceToScreenPosition(position)
    expect(await displayedPixel(canvas, x, y)).toEqual([255, 0, 0, 255])

    host.style.position = 'relative'
    const marker = document.createElement('span')
    marker.setAttribute('data-testid', 'zoom-point')
    Object.assign(marker.style, {
      position: 'absolute',
      left: `${x - 1}px`,
      top: `${y - 1}px`,
      width: '2px',
      height: '2px',
      pointerEvents: 'none',
    })
    host.append(marker)
    const captured = vi.fn<(event: MouseEvent) => void>()
    canvas.addEventListener('click', captured, { once: true, capture: true })
    await page.getByTestId('zoom-point').click({ force: true })
    expect(captured).toHaveBeenCalledOnce()
    const event = captured.mock.calls[0]![0]
    expect(event.target).toBe(canvas)
    expect(event.isTrusted).toBe(true)
    await expect.poll(() => onPointClick).toHaveBeenCalledOnce()
    const call = onPointClick.mock.calls[0]!
    expect(call.slice(0, 2)).toEqual([0, position])
    expect(call[2]).toBe(event)
  } finally {
    destroy()
    parent.remove()
  }
})

it.each(['a no-op render', 'an opaque color change'])('delivers a pending click across %s', async change => {
  const onPointClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { host, graph, destroy } = clickScene({ pointDefaultColor: 'red', onPointClick, onBackgroundClick })
  const position: [number, number] = [140, 80]
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(...position))
    graph.render(0, 0)
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    const screen = graph.spaceToScreenPosition(position)
    const first = mouse('click', ...screen)
    // Change styles before the renderer finishes reading the first submitted pick.
    if (change === 'a no-op render') graph.render()
    else graph.setConfigPartial({ pointDefaultColor: 'blue' })
    const second = mouse('click', ...screen)

    await expect.poll(() => onPointClick).toHaveBeenCalledTimes(2)
    expect(onPointClick.mock.calls.map(call => call.slice(0, 2))).toEqual([[0, position], [0, position]])
    expect(onPointClick.mock.calls[0]?.[2]).toBe(first)
    expect(onPointClick.mock.calls[1]?.[2]).toBe(second)
    expect(onBackgroundClick).not.toHaveBeenCalled()
  } finally { destroy() }
})

it('picks the visible point after a CSS resize before the next canvas draw', async () => {
  const onPointClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { host, graph, destroy } = clickScene({ backgroundColor: 'black', pointDefaultColor: 'red', onPointClick, onBackgroundClick })
  host.style.position = 'fixed'
  host.style.left = host.style.top = '10px'
  const position: [number, number] = [140, 80]
  const red = [255, 0, 0, 255]
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(...position))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    const [x, y] = graph.spaceToScreenPosition(position)
    expect(await displayedPixel(canvas, x, y)).toEqual(red)

    host.style.width = '400px'
    host.style.height = '180px'
    const stretchedX = x * 2
    const stretchedY = y * 1.5
    expect([canvas.clientWidth, canvas.clientHeight]).toEqual([400, 180])
    expect(await displayedPixel(canvas, stretchedX, stretchedY)).toEqual(red)
    expect([canvas.width, canvas.height]).toEqual([200, 120])
    const stretchedClick = mouse('click', stretchedX, stretchedY)
    await expect.poll(() => onPointClick).toHaveBeenCalledExactlyOnceWith(0, position, stretchedClick)

    graph.renderOneFrame()
    expect([canvas.width, canvas.height]).toEqual([400, 180])
    const resizedClick = mouse('click', ...graph.spaceToScreenPosition(position))
    await expect.poll(() => onPointClick).toHaveBeenCalledTimes(2)
    expect(onPointClick).toHaveBeenNthCalledWith(2, 0, position, resizedClick)
    expect(onBackgroundClick).not.toHaveBeenCalled()
  } finally { destroy() }
})

it.each([
  {
    name: 'top-left',
    objectFit: 'none',
    objectPosition: 'left top',
    pixelRatio: 1,
    padding: '0',
    point: [140, 80],
    background: [280, 120],
    margin: true,
  },
  {
    name: 'centered',
    objectFit: 'none',
    objectPosition: 'center',
    pixelRatio: 1,
    padding: '0',
    point: [240, 110],
    background: [40, 20],
    margin: true,
  },
  {
    name: 'DPR 2',
    objectFit: 'none',
    objectPosition: 'left top',
    pixelRatio: 2,
    padding: '0',
    point: [280, 160],
    background: [140, 80],
    margin: false,
  },
  {
    name: 'with padding and a length offset',
    objectFit: 'none',
    objectPosition: '10px 20px',
    pixelRatio: 1,
    padding: '12px 0 0 16px',
    point: [166, 112],
    background: [280, 120],
    margin: true,
  },
  {
    name: 'cropped with an edge offset',
    objectFit: 'cover',
    objectPosition: 'left 0px bottom 10px',
    pixelRatio: 1,
    padding: '0',
    point: [280, 90],
    background: [40, 20],
    margin: false,
  },
] as const)('picks the $name fitted bitmap before the next canvas draw', async ({
  objectFit, objectPosition, pixelRatio, padding, point: [pointX, pointY], background: [backgroundX, backgroundY], margin,
}) => {
  const onPointClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { host, graph, destroy } = clickScene({ backgroundColor: 'black', pointDefaultColor: 'red', onPointClick, onBackgroundClick })
  Object.assign(host.style, { position: 'fixed', left: '10px', top: '10px' })
  const position = [140, 80] as const
  try {
    await graph.ready
    graph.setConfigPartial({ pixelRatio })
    graph.setPointPositions(Float32Array.of(...position))
    graph.render(0, 0)
    graph.renderOneFrame()

    const canvas = host.querySelector('canvas')!
    Object.assign(canvas.style, { objectFit, objectPosition, padding, backgroundColor: 'lime', boxSizing: 'content-box' })
    host.style.width = '400px'
    host.style.height = '180px'

    expect(await displayedPixel(canvas, pointX, pointY)).toEqual([255, 0, 0, 255])
    expect(await displayedPixel(canvas, backgroundX, backgroundY)).toEqual(margin ? [0, 255, 0, 255] : [0, 0, 0, 255])
    expect([canvas.width, canvas.height]).toEqual([200 * pixelRatio, 120 * pixelRatio])
    const mouse = canvasMouse(canvas)
    const pointClick = mouse('click', pointX, pointY)
    const backgroundClick = mouse('click', backgroundX, backgroundY)
    await expect.poll(() => onPointClick).toHaveBeenCalledExactlyOnceWith(0, position, pointClick)
    await expect.poll(() => onBackgroundClick).toHaveBeenCalledExactlyOnceWith(backgroundClick)
  } finally { destroy() }
})

it('delivers a bitmap margin click after an earlier point read without a second GPU pick', async () => {
  const callbacks = vi.fn()
  const { host, graph, destroy } = clickScene({
    onClick: (...args): void => { callbacks('click', ...args) },
    onPointClick: (...args): void => { callbacks('point', ...args) },
    onBackgroundClick: (event): void => { callbacks('background', event) },
  })
  const pick = holdNextPick()
  const position = [140, 80] as const
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(...position))
    graph.render(0, 0)
    graph.renderOneFrame()

    const canvas = host.querySelector('canvas')!
    Object.assign(canvas.style, { objectFit: 'none', objectPosition: 'left top' })
    host.style.width = '400px'
    host.style.height = '180px'
    const mouse = canvasMouse(canvas)
    const pointClick = mouse('click', 140, 80)
    expect(pick.pick).toHaveBeenCalledOnce()
    await pick.sampled
    const marginClick = mouse('click', 280, 120)
    expect(pick.pick).toHaveBeenCalledOnce()
    expect(callbacks).not.toHaveBeenCalled()

    pick.release()
    await expect.poll(() => callbacks.mock.calls).toEqual([
      ['click', 0, position, pointClick],
      ['point', 0, position, pointClick],
      ['click', undefined, undefined, marginClick],
      ['background', marginClick],
    ])
    expect(pick.pick).toHaveBeenCalledOnce()
  } finally {
    pick.restore()
    destroy()
  }
})

it('drops a pending click when the layout is replaced with the same point count', async () => {
  const onClick = vi.fn()
  const onPointClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { host, graph, destroy } = clickScene({ onClick, onPointClick, onBackgroundClick })
  const firstPosition: [number, number] = [40, 100]
  const replacementPosition: [number, number] = [160, 100]
  const pick = holdNextPick()
  try {
    await graph.ready
    const mouse = canvasMouse(host.querySelector('canvas')!)
    graph.setPointPositions(Float32Array.of(...firstPosition))
    graph.render(0, 0)
    mouse('click', ...graph.spaceToScreenPosition(firstPosition))
    // Complete the GPU sample and hold its delivery across the replacement.
    await pick.sampled

    graph.setPointPositions(Float32Array.of(...replacementPosition))
    graph.render(0, 0)
    const replacementClick = mouse('click', ...graph.spaceToScreenPosition(replacementPosition))
    await expect.poll(() => onPointClick).toHaveBeenCalledOnce()
    expect(onPointClick).toHaveBeenCalledWith(0, replacementPosition, replacementClick)
    expect(onClick).toHaveBeenCalledOnce()
    expect(onClick.mock.calls[0]?.[2]).toBe(replacementClick)
    expect(onBackgroundClick).not.toHaveBeenCalled()

    pick.release()
    expect(await pick.pick.mock.results[0]?.value).toEqual({ kind: 'point', index: 0, position: firstPosition })
    const backgroundClick = mouse('click', ...graph.spaceToScreenPosition(firstPosition))
    await expect.poll(() => onBackgroundClick).toHaveBeenCalledOnce()
    expect(onBackgroundClick.mock.calls[0]?.[0]).toBe(backgroundClick)
    expect(onClick).toHaveBeenCalledTimes(2)
    expect(onClick.mock.calls[1]?.slice(0, 2)).toEqual([undefined, undefined])
    expect(onClick.mock.calls[1]?.[2]).toBe(backgroundClick)
    expect(onPointClick).toHaveBeenCalledOnce()
  } finally {
    pick.restore()
    destroy()
  }
})

it('samples rapid clicks immediately and delivers their callbacks in event order', async () => {
  const callbacks = vi.fn()
  const { host, graph, destroy } = clickScene({
    onClick: (...args): void => { callbacks('click', ...args) },
    onPointClick: (...args): void => { callbacks('point', ...args) },
    onBackgroundClick: (event): void => { callbacks('background', event) },
  })
  const firstPosition: [number, number] = [40, 100]
  const secondPosition: [number, number] = [160, 100]
  const pick = holdNextPick()
  try {
    await graph.ready
    const mouse = canvasMouse(host.querySelector('canvas')!)
    graph.setPointPositions(Float32Array.of(...firstPosition, ...secondPosition))
    graph.render(0, 0)
    const first = mouse('click', ...graph.spaceToScreenPosition(firstPosition))
    const second = mouse('click', ...graph.spaceToScreenPosition(secondPosition))
    expect(pick.pick).toHaveBeenCalledTimes(2)
    expect(await pick.pick.mock.results[1]?.value).toEqual({ kind: 'point', index: 1, position: secondPosition })
    expect(callbacks).not.toHaveBeenCalled()

    pick.release()
    await expect.poll(() => callbacks).toHaveBeenCalledTimes(4)
    expect(callbacks.mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['click', 0, firstPosition], ['point', 0, firstPosition],
      ['click', 1, secondPosition], ['point', 1, secondPosition],
    ])
    for (const [index, event] of [first, first, second, second].entries()) {
      expect(callbacks.mock.calls[index]?.[3]).toBe(event)
    }
  } finally {
    pick.restore()
    destroy()
  }
})

it('opens the background context menu while the previous point is still hovered', async () => {
  const callbacks = vi.fn()
  const entered = vi.fn()
  const left = vi.fn()
  const { host, graph, destroy } = clickScene({
    onPointMouseOver: entered,
    onPointMouseOut: left,
    onContextMenu: (...args): void => { callbacks('contextmenu', ...args) },
    onPointContextMenu: (...args): void => { callbacks('point', ...args) },
    onBackgroundContextMenu: (event): void => { callbacks('background', event) },
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(140, 80))
    graph.render(0, 0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    movePointer(canvas, 140, 80)
    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([0])

    const pending = holdNextPick()
    try {
      const backgroundMove = movePointer(canvas, 30, 20)
      await pending.sampled
      const pointer = {
        clientX: backgroundMove.clientX,
        clientY: backgroundMove.clientY,
        view: window,
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: 'mouse',
        pointerId: 1,
        button: 2,
      }
      const menu = new PointerEvent('contextmenu', { ...pointer, buttons: 2 })
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 2 }))
      canvas.dispatchEvent(menu)
      canvas.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0 }))

      await expect.poll(() => callbacks.mock.calls.map(([type]) => type)).toEqual(['contextmenu', 'background'])
      expect(callbacks.mock.calls[0]?.slice(1, 3)).toEqual([undefined, undefined])
      expect(callbacks.mock.calls[0]?.[3]).toBe(menu)
      expect(callbacks.mock.calls[1]?.[1]).toBe(menu)
      expect(menu.defaultPrevented).toBe(true)
      expect(pending.pick).toHaveBeenCalledTimes(2)
      expect(await pending.pick.mock.results[1]?.value).toBeNull()
      expect(left).not.toHaveBeenCalled()
    } finally { pending.restore() }
  } finally { destroy() }
})

it('delivers two context menus in event order when the second GPU result arrives first', async () => {
  const menu = vi.fn()
  const { graph, host, destroy } = clickScene({ onPointContextMenu: menu })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.render(0, 0)
    const canvas = host.querySelector('canvas')!
    const first = dispatchContextMenu(canvas, 40, 60)
    await pending.sampled
    const second = dispatchContextMenu(canvas, 160, 60)
    expect(pending.pick).toHaveBeenCalledTimes(2)
    expect(await pending.pick.mock.results[1]?.value).toEqual({ kind: 'point', index: 1, position: [160, 100] })
    expect(menu).not.toHaveBeenCalled()
    pending.release()

    await expect.poll(() => menu.mock.calls.map(([index, position]) => [index, position])).toEqual([[0, [40, 100]], [1, [160, 100]]])
    expect(menu.mock.calls[0]?.[2]).toBe(first)
    expect(menu.mock.calls[1]?.[2]).toBe(second)
  } finally {
    pending.restore()
    destroy()
  }
})

it('drops a queued link context menu when an earlier callback replaces its endpoints', async () => {
  const callbacks = vi.fn()
  const point: [number, number] = [25, 50]
  const { graph, host, destroy } = linkActionScene({
    onClick: (...args): void => { callbacks('click', ...args) },
    onPointClick: (...args): void => {
      callbacks('point', ...args)
      graph.setLinkStrength(Float32Array.of(0.5, 1))
      graph.render(0, 0)
      graph.renderOneFrame()
    },
    onContextMenu: (...args): void => { callbacks('contextmenu', ...args) },
    onLinkContextMenu: (...args): void => { callbacks('link', ...args) },
    onBackgroundContextMenu: (event): void => { callbacks('background', event) },
  })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    // Apply the replacement in the simulation, leaving the old link records on screen.
    graph.simulation.setLinks(Float32Array.of(0, 1, 1, 3))
    graph.simulation.applyData(0)
    const click = canvasMouse(canvas)('click', ...graph.spaceToScreenPosition(point))
    await pending.sampled
    dispatchContextMenu(canvas, ...graph.spaceToScreenPosition([100, 140]))
    expect(pending.pick).toHaveBeenCalledTimes(2)
    expect(await pending.pick.mock.results[1]?.value).toEqual({ kind: 'link', index: 1 })
    expect(callbacks).not.toHaveBeenCalled()

    pending.release()
    await expect.poll(() => callbacks.mock.calls.some(([kind]) => kind === 'point')).toBe(true)
    const fresh = dispatchContextMenu(canvas, ...graph.spaceToScreenPosition([175, 95]))
    await expect.poll(() => callbacks.mock.calls.at(-1)?.[2]).toBe(fresh)
    expect(callbacks.mock.calls).toEqual([
      ['click', 0, point, click],
      ['point', 0, point, click],
      ['contextmenu', undefined, undefined, fresh],
      ['link', 1, fresh],
    ])
    expect(callbacks.mock.calls[0]?.[3]).toBe(click)
    expect(callbacks.mock.calls[1]?.[3]).toBe(click)
    expect(callbacks.mock.calls[2]?.[3]).toBe(fresh)
    expect(callbacks.mock.calls[3]?.[2]).toBe(fresh)
  } finally {
    pending.restore()
    destroy()
  }
})

it('preserves a pending link click through a spring weight change', async () => {
  const onClick = vi.fn()
  const onLinkClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { graph, host, destroy } = linkActionScene({ onClick, onLinkClick, onBackgroundClick })
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.renderOneFrame()
    const click = canvasMouse(host.querySelector('canvas')!)('click', ...graph.spaceToScreenPosition([100, 140]))
    await pending.sampled

    graph.setLinkStrength(Float32Array.of(1, 0.5))
    graph.render(0, 0)
    graph.renderOneFrame()
    expect(onClick).not.toHaveBeenCalled()
    expect(onLinkClick).not.toHaveBeenCalled()

    pending.release()
    expect(await pending.pick.mock.results[0]?.value).toEqual({ kind: 'link', index: 1 })
    await expect.poll(() => onLinkClick).toHaveBeenCalledExactlyOnceWith(1, click)
    expect(onLinkClick.mock.calls[0]?.[1]).toBe(click)
    expect(onClick).toHaveBeenCalledExactlyOnceWith(undefined, undefined, click)
    expect(onClick.mock.calls[0]?.[2]).toBe(click)
    expect(onBackgroundClick).not.toHaveBeenCalled()
  } finally {
    pending.restore()
    destroy()
  }
})

it('opens the context menu at the new position after a released drag replays', async () => {
  const menu = vi.fn()
  const realPick = GraphRenderer.prototype.pick
  const earlier = holdNextPick()
  let markDragSampled!: () => void
  const dragSampled = new Promise<void>(resolve => { markDragSampled = resolve })
  let releaseDrag!: () => void
  const heldDrag = new Promise<void>(resolve => { releaseDrag = resolve })
  earlier.pick.mockImplementationOnce(async function (this: GraphRenderer, ...args) {
    const hit = await realPick.apply(this, args)
    markDragSampled()
    await heldDrag
    return hit
  })
  const { graph, host, destroy } = dragScene({
    onPointClick: vi.fn(),
    onPointContextMenu: menu,
    onDragEnd: () => { earlier.release() },
  })
  try {
    host.style.pointerEvents = 'none'
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    mouse('click', 60, 60)
    await earlier.sampled

    mouse('mousedown', 140, 60, 1)
    await dragSampled
    mouse('mousemove', 180, 80, 1, window)
    graph.renderOneFrame()
    mouse('mouseup', 180, 80, 0, window)
    const event = dispatchContextMenu(canvas, 180, 80)
    expect(earlier.pick).toHaveBeenCalledTimes(2)
    expect(menu).not.toHaveBeenCalled()
    releaseDrag()

    await expect.poll(() => menu).toHaveBeenCalledExactlyOnceWith(1, [180, 80], event)
    expect(menu.mock.calls[0]?.[2]).toBe(event)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 180, 80))
  } finally {
    releaseDrag()
    earlier.restore()
    destroy()
  }
})

it('resolves the pressed point, buffers early movement, preserves grab offset and pans the background', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px;margin:20px;pointer-events:none'
  document.body.append(host)
  const onPointClick = vi.fn()
  const onPointMouseOver = vi.fn()
  const onDragStart = vi.fn()
  const onDrag = vi.fn()
  const onDragEnd = vi.fn()
  const onZoomStart = vi.fn()
  const onZoom = vi.fn()
  const graph = new Graph(host, {
    webgpu: true,
    enableDrag: true,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    enableRenderLoop: false,
    pixelRatio: 1,
    spaceSize: 200,
    pointDefaultSize: 20,
    transitionDuration: 0,
    onPointClick,
    onPointMouseOver,
    onDragStart,
    onDrag,
    onDragEnd,
    onZoomStart,
    onZoom,
  })
  const original = new Float32Array([60, 100, 140, 100])
  graph.setPointPositions(original)
  graph.setPinnedPoints([0])
  graph.render()
  try {
    await graph.ready
    onZoomStart.mockClear()
    onZoom.mockClear()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    // Prime hover on point 0, then press directly on point 1 without moving the pointer.
    movePointer(canvas, 60, 60)
    await expect.poll(() => onPointMouseOver.mock.calls[0]?.[0]).toBe(0)
    mouse('mousedown', 144, 57, 1)
    mouse('mousemove', 155, 50, 1, window)
    await expect.poll(() => onDrag).toHaveBeenCalledTimes(1)
    expect(onDragStart).toHaveBeenCalledTimes(1)
    expect(onZoomStart).not.toHaveBeenCalled()
    expect(graph.isPointPinned(1)).toBe(true)
    expect(await graph.getPointPositionsAsync()).toEqual(new Float32Array([60, 100, 151, 107]))
    mouse('mouseup', 155, 50, 0, window)
    expect(onDragEnd).toHaveBeenCalledTimes(1)
    expect(graph.isPointPinned(1)).toBe(false)
    expect(graph.isPointPinned(0)).toBe(true)

    // The previous point remains in the hover cache. A background press must start a pan.
    mouse('mousedown', 20, 30, 1)
    mouse('mousemove', 32, 38, 1, window)
    await expect.poll(() => onZoom).toHaveBeenCalledTimes(1)
    mouse('mouseup', 32, 38, 0, window)
    expect(onDragStart).toHaveBeenCalledTimes(1)
    expect(graph.spaceToScreenPosition([60, 100])).toEqual([72, 68])

    // These actions occur in one browser turn, before the pending GPU result is available.
    mouse('mousedown', 72, 68, 1)
    mouse('mouseup', 72, 68, 0, window)
    // Allow D3's one-turn click suppression after the preceding pan to expire.
    await new Promise(resolve => setTimeout(resolve, 0))
    mouse('click', 72, 68)
    await expect.poll(() => onPointClick).toHaveBeenCalledTimes(1)
    expect(onPointClick.mock.calls[0]?.[0]).toBe(0)
    expect(onDragStart).toHaveBeenCalledTimes(1)

    mouse('mousedown', 72, 68, 1)
    graph.setPointPositions(new Float32Array([80, 80]))
    graph.render()
    mouse('mousemove', 110, 80, 1, window)
    // A completed later GPU click provides a fence for the earlier invalidated press.
    mouse('click', 92, 88)
    await expect.poll(() => onPointClick).toHaveBeenCalledTimes(2)
    mouse('mouseup', 110, 80, 0, window)
    expect(await graph.getPointPositionsAsync()).toEqual(new Float32Array([80, 80]))
    expect(onDragStart).toHaveBeenCalledTimes(1)

    graph.setPinnedPoint(0, false)
    mouse('mousedown', 92, 88, 1)
    await expect.poll(() => graph.isPointPinned(0)).toBe(true)
    window.dispatchEvent(new Event('blur'))
    expect(graph.isPointPinned(0)).toBe(false)
    expect(onDragEnd).toHaveBeenCalledTimes(2)

    // Losing focus while a completed gesture is waiting for its pick cancels the replay.
    mouse('mousedown', 92, 88, 1)
    mouse('mousemove', 110, 80, 1, window)
    mouse('mouseup', 110, 80, 0, window)
    window.dispatchEvent(new Event('blur'))
    await new Promise(resolve => setTimeout(resolve, 0))
    mouse('click', 92, 88)
    await expect.poll(() => onPointClick).toHaveBeenCalledTimes(3)
    expect(onDragStart).toHaveBeenCalledTimes(2)
    expect(onDragEnd).toHaveBeenCalledTimes(2)
    expect(graph.isPointPinned(0)).toBe(false)

    mouse('mousedown', 30, 20, 1)
    await expect.poll(() => onZoomStart).toHaveBeenCalledTimes(2)
    graph.destroy()
    const zoomCalls = onZoom.mock.calls.length
    mouse('mousemove', 42, 28, 1, window)
    expect(onZoom).toHaveBeenCalledTimes(zoomCalls)
  } finally {
    graph.destroy()
    host.remove()
  }
})

it.each([
  { timing: 'during drag start', duringStart: true, pinReplacement: false },
  { timing: 'while held', duringStart: false, pinReplacement: false },
  { timing: 'with a newly pinned replacement', duringStart: false, pinReplacement: true },
])('ends a point drag when the layout is replaced $timing', async ({ duringStart, pinReplacement }) => {
  const ended = vi.fn()
  const replacement = Float32Array.of(60, 100, 160, 80)
  const replaceLayout = (graph: Graph<true>): void => {
    graph.setPointPositions(replacement)
    if (pinReplacement) graph.setPinnedPoints([0, 1])
    graph.render(0, 0)
  }
  const { graph, host, destroy } = dragScene({
    onDragStart: () => { if (duringStart) replaceLayout(graph) },
    onDragEnd: ended,
  })
  try {
    await graph.ready
    const mouse = canvasMouse(host.querySelector('canvas')!)
    mouse('mousedown', 140, 60, 1)
    if (!duringStart) {
      await expect.poll(() => graph.isPointPinned(1)).toBe(true)
      replaceLayout(graph)
    }

    await expect.poll(() => ended).toHaveBeenCalledOnce()
    expect(graph.isPointPinned(0)).toBe(true)
    expect(graph.isPointPinned(1)).toBe(pinReplacement)

    mouse('mousemove', 120, 75, 1, window)
    mouse('mouseup', 120, 75, 0, window)
    expect(await graph.getPointPositionsAsync()).toEqual(replacement)
    expect(ended).toHaveBeenCalledOnce()
  } finally { destroy() }
})

it('does not start a delayed point drag after dragging is disabled', async () => {
  const started = vi.fn()
  const moved = vi.fn()
  const { graph, host, destroy } = dragScene({ onDragStart: started, onDrag: moved })
  const pending = holdNextPick()
  try {
    await graph.ready
    const mouse = canvasMouse(host.querySelector('canvas')!)
    mouse('mousedown', 140, 60, 1)
    mouse('mousemove', 155, 55, 1, window)
    await pending.sampled
    graph.setConfigPartial({ enableDrag: false })
    pending.release()

    expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 1 })
    await new Promise(requestAnimationFrame)
    mouse('mousemove', 160, 50, 1, window)
    mouse('mouseup', 160, 50, 0, window)
    expect(started).not.toHaveBeenCalled()
    expect(moved).not.toHaveBeenCalled()
    expect(graph.isPointPinned(1)).toBe(false)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 140, 100))
  } finally {
    pending.restore()
    destroy()
  }
})

it('ends a live touch drag on layout replacement and accepts the next touch', async () => {
  const touchSupport = vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1)
  const started = vi.fn()
  const moved = vi.fn()
  const ended = vi.fn()
  const { graph, host, destroy } = dragScene({ onDragStart: started, onDrag: moved, onDragEnd: ended })
  try {
    await graph.ready
    touchSupport.mockRestore()
    const touch = canvasTouch(host.querySelector('canvas')!)
    touch('touchstart', 140, 60)
    await expect.poll(() => started).toHaveBeenCalledOnce()
    expect(graph.isPointPinned(1)).toBe(true)
    touch('touchmove', 150, 63)
    expect(moved).toHaveBeenCalledOnce()

    const replacement = Float32Array.of(60, 100, 160, 80)
    graph.setPointPositions(replacement)
    graph.render(0, 0)
    await expect.poll(() => ended).toHaveBeenCalledOnce()
    expect(graph.isPointPinned(1)).toBe(false)
    touch('touchmove', 120, 75)
    touch('touchend', 120, 75)
    expect(moved).toHaveBeenCalledOnce()
    expect(ended).toHaveBeenCalledOnce()
    expect(await graph.getPointPositionsAsync()).toEqual(replacement)

    touch('touchstart', 160, 80, 2)
    await expect.poll(() => started).toHaveBeenCalledTimes(2)
    touch('touchend', 160, 80, 2)
    expect(ended).toHaveBeenCalledTimes(2)
    expect(graph.isPointPinned(1)).toBe(false)
  } finally {
    touchSupport.mockRestore()
    destroy()
  }
})

it.each(['wheel', 'programmatic'])('moves and ends a touch drag during %s zoom', async zoom => {
  const touchSupport = vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1)
  const moved = vi.fn()
  const ended = vi.fn()
  const zoomed = vi.fn()
  const { graph, host, destroy } = dragScene({
    onDrag: moved,
    onDragEnd: ended,
    onZoom: (_event, userDriven) => { zoomed(userDriven) },
  })
  try {
    await graph.ready
    touchSupport.mockRestore()
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const touch = canvasTouch(canvas)
    touch('touchstart', 140, 60)
    await expect.poll(() => graph.isPointPinned(1)).toBe(true)
    zoomed.mockClear()
    if (zoom === 'wheel') {
      const { left, top } = canvas.getBoundingClientRect()
      canvas.dispatchEvent(new WheelEvent('wheel', {
        view: window,
        deltaY: -10,
        clientX: left + 140,
        clientY: top + 60,
        bubbles: true,
        cancelable: true,
      }))
    } else {
      graph.setZoomLevel(1.3, 500)
    }
    await expect.poll(() => zoomed.mock.calls.some(([userDriven]) => userDriven === (zoom === 'wheel'))).toBe(true)

    const [x, y] = graph.screenToSpacePosition([145, 65])
    touch('touchmove', 145, 65)
    touch('touchend', 145, 65)
    const positions = await graph.getPointPositionsAsync()
    expect(positions[2]).toBeCloseTo(x, 3)
    expect(positions[3]).toBeCloseTo(y, 3)
    expect(moved).toHaveBeenCalledOnce()
    expect(ended).toHaveBeenCalledOnce()
    expect(graph.isPointPinned(1)).toBe(false)
  } finally {
    touchSupport.mockRestore()
    destroy()
  }
})

it.each(['before mount', 'after mount'])('preserves an app touchmove.drag listener installed %s on a borrowed WebGPU canvas', async timing => {
  const canvas = document.createElement('canvas')
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  host.append(canvas)
  const borrowed = await createContractDevice({ createCanvasContext: { canvas, autoResize: false } })
  document.body.append(host)
  const touchSupport = vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1)
  const selection = select(canvas)
  const appMove = vi.fn()
  let graph: Graph<true> | undefined
  try {
    if (timing === 'before mount') selection.on('touchmove.drag', appMove)
    graph = new Graph(host, { webgpu: true, enableRenderLoop: false, fitViewOnInit: false }, Promise.resolve(borrowed.device))
    await graph.ready
    touchSupport.mockRestore()
    if (timing === 'after mount') selection.on('touchmove.drag', appMove)
    const touch = canvasTouch(canvas)
    const whileMounted = touch('touchmove', 80, 50)
    expect(appMove.mock.calls[0]?.[0]).toBe(whileMounted)
    graph.destroy()
    const afterDestroy = touch('touchmove', 80, 50)
    expect(appMove.mock.calls[1]?.[0]).toBe(afterDestroy)
    expect(appMove).toHaveBeenCalledTimes(2)
  } finally {
    touchSupport.mockRestore()
    graph?.destroy()
    borrowed.destroy()
    host.remove()
  }
})

it('moves a point by the local pointer displacement under a CSS scale', async () => {
  const moved = vi.fn()
  const { graph, host, destroy } = dragScene({ onDrag: moved })
  try {
    await graph.ready
    Object.assign(host.style, { transform: 'scale(1.5)', transformOrigin: 'left top' })
    const mouse = canvasMouse(host.querySelector('canvas')!)
    mouse('mousedown', 216, 85.5, 1)
    await expect.poll(() => graph.isPointPinned(1)).toBe(true)
    mouse('mousemove', 231, 76.5, 1, window)
    await expect.poll(() => moved).toHaveBeenCalledOnce()
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 150, 106))
    mouse('mouseup', 231, 76.5, 0, window)
    expect(graph.isPointPinned(1)).toBe(false)
  } finally { destroy() }
})

it.each(['before', 'after'])('preserves the press offset if the camera moves %s GPU completion', async timing => {
  const { graph, host, destroy } = dragScene({})
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    mouse('mousedown', 144, 57, 1)
    await pending.sampled
    const shiftView = (): void => {
      graph.setViewTransform({ k: 1, x: 30, y: 0 }, [200, 120])
      graph.renderOneFrame()
    }
    if (timing === 'before') shiftView()
    pending.release()
    await expect.poll(() => graph.isPointPinned(1)).toBe(true)
    if (timing === 'after') shiftView()
    mouse('mousemove', 154, 57, 1, window)
    mouse('mouseup', 154, 57, 0, window)

    const positions = await graph.getPointPositionsAsync()
    expect(graph.spaceToScreenPosition([positions[2]!, positions[3]!])).toEqual([150, 60])
    expect(graph.isPointPinned(1)).toBe(false)
  } finally {
    pending.restore()
    destroy()
  }
})

it('updates the stationary point cursor on Space and drag config changes without repicking', async () => {
  const { graph, host, destroy } = dragScene({ hoveredPointCursor: 'crosshair' })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  try {
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    movePointer(canvas, 140, 60)
    await expect.poll(() => canvas.style.cursor).toBe('grab')

    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }))
    expect(canvas.style.cursor).toBe('crosshair')
    document.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' }))
    expect(canvas.style.cursor).toBe('grab')
    graph.setConfigPartial({ enableDrag: false })
    expect(canvas.style.cursor).toBe('crosshair')
    graph.setConfigPartial({ enableDrag: true })
    expect(canvas.style.cursor).toBe('grab')
    graph.renderOneFrame()
    expect(pick).toHaveBeenCalledOnce()
  } finally {
    document.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' }))
    pick.mockRestore()
    destroy()
  }
})

it('cleans up a background pan when onZoomStart destroys the graph', async () => {
  let armed = false
  const started = vi.fn(() => { if (armed) graph.destroy() })
  const zoomed = vi.fn()
  const { graph, host, destroy } = dragScene({ enableDrag: false, onZoomStart: started, onZoom: zoomed })
  try {
    await graph.ready
    started.mockClear()
    zoomed.mockClear()
    armed = true
    const mouse = canvasMouse(host.querySelector('canvas')!)
    mouse('mousedown', 20, 30, 1)
    await expect.poll(() => started).toHaveBeenCalledOnce()
    expect(select(window).on('mouseup.zoom')).toBeUndefined()
    mouse('mousemove', 32, 38, 1, window)
    expect(zoomed).not.toHaveBeenCalled()
    mouse('mouseup', 32, 38, 0, window)
  } finally {
    destroy()
    window.dispatchEvent(new MouseEvent('mouseup', { view: window }))
  }
})

it.each([0, 500])('keeps a newer layout rendered during pan cancellation with duration %i', async duration => {
  const started = vi.fn()
  const ended = vi.fn()
  const cancelled = vi.fn(() => {
    graph.setPointPositions(Float32Array.of(110, 100, 140, 100), true)
    graph.render(undefined, duration)
  })
  const { graph, host, destroy } = dragScene({
    enableDrag: false,
    transitionEasing: TransitionEasing.Linear,
    onTransitionStart: started,
    onTransitionEnd: ended,
    onZoomEnd: (_event, userDriven) => { if (userDriven) cancelled() },
  })
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      mouse('mousedown', 20, 30, 1)
      mouse('mousemove', 30, 32, 1, window)
      graph.setPointPositions(Float32Array.of(80, 100, 140, 100), true)
      graph.render(undefined, 1000)

      expect(cancelled).toHaveBeenCalledOnce()
      const start = (await graph.getPointPositionsAsync())[0]!
      if (duration) {
        expect(started).toHaveBeenCalledOnce()
        // The replacement starts where the point was displayed, before either tween advances.
        expect(start).toBe(60)
        now += duration / 2
        graph.renderOneFrame()
        expect((await graph.getPointPositionsAsync())[0]).toBe(85)
        expect(ended).not.toHaveBeenCalled()
      } else {
        expect(started).not.toHaveBeenCalled()
        expect(start).toBe(110)
      }

      now += duration / 2
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(110, 100, 140, 100))
      expect(ended.mock.calls).toEqual(duration ? [[false]] : [])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it('preserves a selection started during pan cancellation through a nested spring weight edit', async () => {
  let selection: Promise<number[] | null> | undefined
  const ended = vi.fn(() => {
    const [x, y] = graph.spaceToScreenPosition([140, 100])
    selection = graph.findPointsInRectAsync([[x - 2, y - 2], [x + 2, y + 2]])
    graph.simulation.setLinkStrength(Float32Array.of(0.5))
    graph.simulation.applyData()
  })
  const { graph, host, destroy } = dragScene({
    enableDrag: false,
    onZoomEnd: (_event, userDriven) => { if (userDriven) ended() },
  })
  try {
    await graph.ready
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(undefined, 0)
    const mouse = canvasMouse(host.querySelector('canvas')!)
    const [initialX] = graph.spaceToScreenPosition([140, 100])
    try {
      mouse('mousedown', 20, 30, 1)
      mouse('mousemove', 30, 32, 1, window)
      expect(graph.spaceToScreenPosition([140, 100])[0]).toBeCloseTo(initialX + 10)
      expect(ended).not.toHaveBeenCalled()

      graph.simulation.setLinks(Float32Array.of(1, 0))
      graph.simulation.applyData()

      expect(ended).toHaveBeenCalledOnce()
      expect(await selection).toEqual([1])
    } finally { mouse('mouseup', 30, 32, 0, window) }
  } finally { destroy() }
})

it('keeps a newer transition started during pan cancellation by a topology update and style snap', async () => {
  const started = vi.fn()
  const ended = vi.fn()
  const cancelled = vi.fn(() => {
    graph.setPointPositions(Float32Array.of(170, 100, 140, 100), true)
    graph.render(undefined, 1000)
  })
  const { graph, host, destroy } = dragScene({
    enableDrag: false,
    transitionEasing: TransitionEasing.Linear,
    onTransitionStart: started,
    onTransitionEnd: ended,
    onZoomEnd: (_event, userDriven) => { if (userDriven) cancelled() },
  })
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      graph.setPointPositions(Float32Array.of(140, 100, 140, 100), true)
      graph.render(undefined, 1000)
      now += 500
      graph.renderOneFrame()
      expect((await graph.getPointPositionsAsync())[0]).toBe(100)

      mouse('mousedown', 20, 30, 1)
      mouse('mousemove', 30, 32, 1, window)
      graph.setLinks(Float32Array.of(0, 1))
      graph.setPointSizes(Float32Array.of(36, 20))
      graph.render(undefined, 0)

      expect(cancelled).toHaveBeenCalledOnce()
      expect(started).toHaveBeenCalledTimes(2)
      expect(graph.getPointRadiusByIndex(0)).toBe(36)
      expect((await graph.getPointPositionsAsync())[0]).toBe(100)

      now += 500
      graph.renderOneFrame()
      expect((await graph.getPointPositionsAsync())[0]).toBe(135)
      expect(ended.mock.calls).toEqual([[true]])

      now += 500
      graph.renderOneFrame()
      expect((await graph.getPointPositionsAsync())[0]).toBe(170)
      expect(ended.mock.calls).toEqual([[true], [false]])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it('uses the replacement duration when pan cancellation restarts a stroke fade', async () => {
  const started = vi.fn()
  const ended = vi.fn()
  const cancelled = vi.fn(() => {
    graph.setPointStrokeWidths(Float32Array.of(0, 0))
    graph.render(undefined, 500)
  })
  const { graph, host, destroy } = dragScene({
    enableDrag: false,
    pointDefaultColor: 'red',
    pointDefaultStrokeColor: 'blue',
    transitionEasing: TransitionEasing.Linear,
    onTransitionStart: started,
    onTransitionEnd: ended,
    onZoomEnd: (_event, userDriven) => { if (userDriven) cancelled() },
  })
  try {
    await graph.ready
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    const strokePixel = (): number[] => {
      const [x, y] = graph.spaceToScreenPosition([60, 100])
      return readPixel(canvas, x - 8, y)
    }
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      graph.setPointStrokeWidths(Float32Array.of(4, 4))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(strokePixel()).toEqual([0, 0, 255, 255])

      mouse('mousedown', 20, 30, 1)
      mouse('mousemove', 30, 32, 1, window)
      graph.setLinks(Float32Array.of(0, 1))
      graph.setPointStrokeWidths(Float32Array.of(0, 0))
      graph.render(undefined, 1000)

      expect(cancelled).toHaveBeenCalledOnce()
      expect(started).toHaveBeenCalledOnce()
      graph.renderOneFrame()
      expect(strokePixel()).toEqual([0, 0, 255, 255])

      now += 250
      graph.renderOneFrame()
      expect(ended).not.toHaveBeenCalled()

      now += 250
      graph.renderOneFrame()
      expect(strokePixel()).toEqual([255, 0, 0, 255])
      expect(started).toHaveBeenCalledOnce()
      expect(ended.mock.calls).toEqual([[false]])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it('keeps a staged position transition off the old clock when pan cancellation draws a frame', async () => {
  const ended = vi.fn()
  let positionsInRedraw: Promise<Float32Array> | undefined
  let sourcePixelInRedraw: number[] | undefined
  const redraw = vi.fn(() => {
    const version = graph.getPointPositionBuffer()!.version
    graph.renderOneFrame()
    expect(graph.getPointPositionBuffer()!.version).toBe(version)
    positionsInRedraw = graph.getPointPositionsAsync()
    const [x, y] = graph.spaceToScreenPosition([60, 100])
    sourcePixelInRedraw = readPixel(host.querySelector('canvas')!, x, y)
  })
  const { graph, host, destroy } = dragScene({
    backgroundColor: 'black',
    enableDrag: false,
    pointDefaultColor: 'red',
    transitionEasing: TransitionEasing.Linear,
    onTransitionEnd: ended,
    onZoomEnd: (_event, userDriven) => { if (userDriven) redraw() },
  })
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      graph.setPointPositions(Float32Array.of(100, 100, 140, 100), true)
      graph.render(undefined, 1000)
      mouse('mousedown', 20, 30, 1)
      mouse('mousemove', 30, 32, 1, window)

      // The old cycle would finish now if the cancellation callback advanced it.
      now += 1000
      graph.setPointPositions(Float32Array.of(120, 100, 140, 100), true)
      graph.render(undefined, 1000)
      expect(redraw).toHaveBeenCalledOnce()
      expect(await positionsInRedraw).toEqual(Float32Array.of(60, 100, 140, 100))
      expect(sourcePixelInRedraw).toEqual([255, 0, 0, 255])
      expect(ended.mock.calls).toEqual([[true]])
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 140, 100))

      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(90, 100, 140, 100))
      expect(ended.mock.calls).toEqual([[true]])

      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(120, 100, 140, 100))
      expect(ended.mock.calls).toEqual([[true], [false]])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it.each(['a redraw', 'a color update', 'a link width update'])('preserves the pending position transition when onSimulationPause renders %s', async update => {
  const events: string[] = []
  const { graph, destroy } = dragScene({
    enableSimulation: true,
    transitionDuration: 700,
    transitionEasing: TransitionEasing.Linear,
    onSimulationPause: () => {
      events.push('pause')
      if (update === 'a color update') graph.setPointColors(Float32Array.of(1, 0, 0, 1, 0, 1, 0, 1))
      if (update === 'a link width update') graph.setLinkWidths(Float32Array.of(4))
      graph.render(undefined, 0)
      events.push('redrawn')
    },
    onTransitionStart: () => { events.push('start') },
    onTransitionEnd: interrupted => { events.push(interrupted ? 'interrupted' : 'end') },
  })
  try {
    await graph.ready
    if (update === 'a link width update') {
      graph.setLinks(Float32Array.of(0, 1))
      graph.setLinkWidths(Float32Array.of(2))
      graph.render(undefined, 0)
      expect(graph.getLinkWidthByIndex(0)).toBe(2)
    }
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      graph.setPointPositions(Float32Array.of(120, 100, 140, 100), true)
      graph.render(undefined, 1000)
      expect(events).toEqual(['pause', 'redrawn', 'start'])
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 140, 100))
      if (update === 'a link width update') expect(graph.getLinkWidthByIndex(0)).toBe(4)

      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(90, 100, 140, 100))
      expect(events).toEqual(['pause', 'redrawn', 'start'])

      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(120, 100, 140, 100))
      expect(events).toEqual(['pause', 'redrawn', 'start', 'end'])
    } finally { clock.mockRestore() }
  } finally { destroy() }
})

it.each(['a fast click', 'an unchanged render'])('delivers a pending point hover with %s', async action => {
  const entered = vi.fn()
  const clicked = vi.fn()
  const started = vi.fn()
  const { graph, host, destroy } = dragScene({ onPointMouseOver: entered, onPointClick: clicked, onDragStart: started })
  try {
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    canvasPointer(canvas, 'pointerenter', 60, 60)
    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([0])

    const pending = holdNextPick()
    try {
      const move = movePointer(canvas, 140, 60)
      await pending.sampled
      let click: MouseEvent | undefined
      if (action === 'a fast click') {
        canvasPointer(canvas, 'pointerdown', 140, 60, { buttons: 1 })
        mouse('mousedown', 140, 60, 1)
        canvasPointer(canvas, 'pointerup', 140, 60)
        mouse('mouseup', 140, 60)
        click = mouse('click', 140, 60)
      } else {
        graph.render()
        graph.renderOneFrame()
      }
      pending.release()

      expect(await pending.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 1 })
      await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([0, 1])
      expect(entered.mock.calls[1]?.[2]).toBe(move)
      if (click) {
        await expect.poll(() => clicked).toHaveBeenCalledExactlyOnceWith(1, [140, 100], click)
        expect(clicked.mock.calls[0]?.[2]).toBe(click)
      } else {
        expect(pending.pick).toHaveBeenCalledOnce()
        expect(clicked).not.toHaveBeenCalled()
      }
      expect(started).not.toHaveBeenCalled()
    } finally { pending.restore() }
  } finally { destroy() }
})

it('retries a rejected hover on an unchanged render and caches the successful pick', async () => {
  const entered = vi.fn()
  const { graph, host, destroy } = dragScene({ onPointMouseOver: entered })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  const report = vi.spyOn(console, 'error').mockImplementationOnce(() => {})
  try {
    host.style.pointerEvents = 'none'
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    canvasPointer(canvas, 'pointerenter', 60, 60)
    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([0])

    const error = new Error('Hover read failed')
    pick.mockRejectedValueOnce(error)
    const move = movePointer(canvas, 140, 60)
    await expect.poll(() => report).toHaveBeenCalledWith(error)
    expect(pick).toHaveBeenCalledTimes(2)

    graph.render()
    graph.renderOneFrame()
    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([0, 1])
    expect(entered.mock.calls[1]?.[2]).toBe(move)

    graph.render()
    graph.renderOneFrame()
    expect(pick).toHaveBeenCalledTimes(3)
  } finally {
    report.mockRestore()
    pick.mockRestore()
    destroy()
  }
})

it.each(['pointer up first', 'hover resolves first'])('delivers the newest queued hover after a short press, %s', async timing => {
  const entered = vi.fn()
  const clicked = vi.fn()
  const started = vi.fn()
  const { graph, host, destroy } = dragScene({ onPointMouseOver: entered, onPointClick: clicked, onDragStart: started })
  const realPick = GraphRenderer.prototype.pick
  const older = holdNextPick()
  let markPressSampled!: () => void
  const pressSampled = new Promise<void>(resolve => { markPressSampled = resolve })
  let releasePress!: () => void
  const heldPress = new Promise<void>(resolve => { releasePress = resolve })
  try {
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    canvasPointer(canvas, 'pointerenter', 60, 60)
    await older.sampled
    const move = movePointer(canvas, 140, 60)
    expect(older.pick).toHaveBeenCalledOnce()

    older.pick.mockImplementationOnce(async function (this: GraphRenderer, ...args) {
      const hit = await realPick.apply(this, args)
      markPressSampled()
      await heldPress
      return hit
    })
    canvasPointer(canvas, 'pointerdown', 140, 60, { buttons: 1 })
    mouse('mousedown', 140, 60, 1)
    await pressSampled
    const tap = (): MouseEvent => {
      canvasPointer(canvas, 'pointerup', 140, 60)
      mouse('mouseup', 140, 60)
      return mouse('click', 140, 60)
    }
    let click = timing === 'pointer up first' ? tap() : undefined
    older.release()
    expect(await older.pick.mock.results[0]?.value).toMatchObject({ kind: 'point', index: 0 })
    click ??= tap()
    releasePress()

    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([1])
    expect(entered.mock.calls[0]?.[2]).toBe(move)
    await expect.poll(() => clicked).toHaveBeenCalledExactlyOnceWith(1, [140, 100], click)
    expect(clicked.mock.calls[0]?.[2]).toBe(click)
    expect(started).not.toHaveBeenCalled()
  } finally {
    older.restore()
    releasePress()
    destroy()
  }
})

it.each([
  { subject: 'point', frames: 0, expectedPoint: [140, 100], action: 'click' },
  { subject: 'point', frames: 1, expectedPoint: [150, 104], returnToStart: true, action: 'click' },
  { subject: 'background', frames: 0, expectedPoint: [140, 100], action: 'click' },
  { subject: 'background', frames: 0, expectedPoint: [140, 100], action: 'contextmenu' },
])('replays a $subject gesture with $frames frames, then delivers $action', async ({ subject, frames, expectedPoint, returnToStart, action }) => {
  const events: string[] = []
  const clicked = vi.fn()
  const menu = vi.fn()
  const { graph, host, destroy } = dragScene({
    onDragStart: (): void => { events.push('drag start') },
    onDrag: (e): void => { events.push(`drag ${e.dx} ${e.dy}`) },
    onDragEnd: (): void => { events.push('drag end') },
    onZoomStart: (): void => { events.push('pan start') },
    onZoom: (e): void => { events.push(`pan ${e.transform.x} ${e.transform.y}`) },
    onZoomEnd: (): void => { events.push('pan end') },
    onClick: clicked,
    onContextMenu: menu,
  })
  const pick = holdNextPick()
  try {
    await graph.ready
    // Leave a drawn viewport in place so picking must account for the replayed pan.
    graph.renderOneFrame()
    events.length = 0
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    // Grab four pixels to the right of point 1. The pan starts on empty space.
    const [x, y]: [number, number] = subject === 'point' ? [144, 57] : [20, 30]
    const [dx, dy]: [number, number] = returnToStart ? [0, 0] : [23, -20]
    mouse('mousedown', x, y, 1)
    mouse('mousemove', x + 10, y - 4, 1, window)
    // WebGL samples a dragged point on render. Both moves still report callbacks.
    if (frames) graph.renderOneFrame()
    mouse('mousemove', x + dx, y + dy, 1, window)
    mouse('mouseup', x + dx, y + dy, 0, window)
    mouse('click', x + dx, y + dy, 0)

    // A new action arrives before readback at point 0's position after the gesture.
    // For a pan, this pixel is empty until the camera moves.
    const center: [number, number] = subject === 'point' ? [60, 60] : [83, 40]
    let actionEvent: MouseEvent
    if (action === 'click') {
      mouse('mousedown', ...center, 1)
      mouse('mouseup', ...center, 0, window)
      actionEvent = mouse('click', ...center, 0)
    } else {
      actionEvent = dispatchContextMenu(canvas, ...center)
    }
    expect(events).toEqual([])
    pick.release()

    const expected = subject === 'point'
      ? ['drag start', 'drag 10 -4', `drag ${dx - 10} ${dy + 4}`, 'drag end']
      : ['pan start', 'pan 10 -4', 'pan 23 -20', 'pan end']
    await expect.poll(() => events).toEqual(expected)
    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, ...expectedPoint))
    expect(graph.isPointPinned(0)).toBe(true)
    expect(graph.isPointPinned(1)).toBe(false)
    expect(graph.spaceToScreenPosition([60, 100])).toEqual(center)
    const delivered = action === 'click' ? clicked : menu
    await expect.poll(() => delivered).toHaveBeenCalledOnce()
    expect(delivered.mock.calls[0]?.slice(0, 2)).toEqual([0, [60, 100]])
    expect(delivered.mock.calls[0]?.[2]).toBe(actionEvent)
    if (subject === 'background') {
      // Another action before the next draw should see the same view as the queued action.
      const afterReplay = action === 'click' ? mouse('click', ...center) : dispatchContextMenu(canvas, ...center)
      await expect.poll(() => delivered).toHaveBeenCalledTimes(2)
      expect(delivered.mock.calls[1]?.slice(0, 2)).toEqual([0, [60, 100]])
      expect(delivered.mock.calls[1]?.[2]).toBe(afterReplay)
    }
    expect(action === 'click' ? menu : clicked).not.toHaveBeenCalled()
    expect(events).toEqual(expected)
  } finally {
    pick.restore()
    destroy()
  }
})

it.each([
  { input: 'mouse', timing: 'before release', action: 'click' },
  { input: 'mouse', timing: 'before release', action: 'contextmenu' },
  { input: 'mouse', timing: 'before the final move', action: 'contextmenu' },
  { input: 'mouse', timing: 'before any move', action: 'contextmenu' },
  { input: 'touch', timing: 'before any move', action: 'contextmenu' },
  { input: 'touch', timing: 'before release', action: 'contextmenu' },
  { input: 'touch', timing: 'after release', action: 'contextmenu' },
])('uses the panned view for $action after $input pan with readback $timing', async ({ input, timing, action }) => {
  const clicked = vi.fn()
  const menu = vi.fn()
  const started = vi.fn()
  const zoomed = vi.fn()
  const ended = vi.fn()
  const touchSupport = input === 'touch' ? vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1) : undefined
  const { graph, host, destroy } = dragScene({
    onClick: clicked,
    onContextMenu: menu,
    onZoomStart: (_event, userDriven) => { if (userDriven) started() },
    onZoom: (_event, userDriven) => { if (userDriven) zoomed() },
    onZoomEnd: (_event, userDriven) => { if (userDriven) ended() },
  })
  const pending = holdNextPick()
  try {
    await graph.ready
    touchSupport?.mockRestore()
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    const touch = canvasTouch(canvas)
    const move = (x: number, y: number): void => {
      if (input === 'touch') touch('touchmove', x, y)
      else mouse('mousemove', x, y, 1, window)
    }
    if (input === 'touch') touch('touchstart', 20, 30)
    else mouse('mousedown', 20, 30, 1)
    await pending.sampled
    if (timing === 'before any move') {
      pending.release()
      await expect.poll(() => started).toHaveBeenCalledOnce()
    }
    move(43, 10)
    if (timing === 'before the final move') {
      // The buffered moves return to the start. Only the live tail moves the camera to the target.
      move(20, 30)
      pending.release()
      await expect.poll(() => zoomed).toHaveBeenCalledTimes(2)
      move(43, 10)
    } else if (timing === 'before release') {
      pending.release()
      await expect.poll(() => zoomed).toHaveBeenCalledOnce()
    }
    expect(ended).not.toHaveBeenCalled()
    if (input === 'touch') touch('touchend', 43, 10)
    else {
      mouse('mouseup', 43, 10, 0, window)
      mouse('click', 43, 10)
    }
    if (timing === 'after release') pending.release()
    await expect.poll(() => ended).toHaveBeenCalledOnce()
    expect(graph.spaceToScreenPosition([60, 100])).toEqual([83, 40])
    // D3 suppresses the pan's trailing click until the next task.
    if (action === 'click') await new Promise(resolve => setTimeout(resolve, 0))

    const event = action === 'click' ? mouse('click', 83, 40) : dispatchContextMenu(canvas, 83, 40)
    const delivered = action === 'click' ? clicked : menu
    await expect.poll(() => delivered).toHaveBeenCalledExactlyOnceWith(0, [60, 100], event)
    expect(delivered.mock.calls[0]?.[2]).toBe(event)
    expect(action === 'click' ? menu : clicked).not.toHaveBeenCalled()
  } finally {
    touchSupport?.mockRestore()
    pending.restore()
    destroy()
  }
})

it.each(['before movement', 'before mouseup', 'after mouseup'])('uses the panned view for hover with press readback %s', async timing => {
  const entered = vi.fn()
  const started = vi.fn()
  const zoomed = vi.fn()
  const ended = vi.fn()
  const { graph, host, destroy } = dragScene({
    onPointMouseOver: entered,
    onZoomStart: (_event, userDriven) => { if (userDriven) started() },
    onZoom: (_event, userDriven) => { if (userDriven) zoomed() },
    onZoomEnd: (_event, userDriven) => { if (userDriven) ended() },
  })
  try {
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    canvasPointer(canvas, 'pointerenter', 20, 30)
    await graph.getPointPositionsAsync()
    await new Promise(requestAnimationFrame)

    const pending = holdNextPick()
    try {
      canvasPointer(canvas, 'pointerdown', 20, 30, { buttons: 1 })
      mouse('mousedown', 20, 30, 1)
      await pending.sampled
      if (timing === 'before movement') {
        pending.release()
        await expect.poll(() => started).toHaveBeenCalledOnce()
      }
      // Move across the point's old pixel. After the pan, that location is background.
      canvasPointer(canvas, 'pointermove', 60, 60, { buttons: 1 })
      mouse('mousemove', 60, 60, 1)
      if (timing === 'before mouseup') {
        pending.release()
        await expect.poll(() => zoomed).toHaveBeenCalledOnce()
      }
      canvasPointer(canvas, 'pointerup', 60, 60)
      mouse('mouseup', 60, 60)
      if (timing === 'after mouseup') pending.release()
      await expect.poll(() => ended).toHaveBeenCalledOnce()
      expect(graph.spaceToScreenPosition([60, 100])).toEqual([100, 90])
      // A live pan can submit a hover at the old view before D3 handles mousemove.
      await expect.poll(() => pending.pick.mock.calls.length).toBeGreaterThanOrEqual(2)
      await expect.poll(async () => await pending.pick.mock.results.at(-1)?.value).toBeNull()
      expect(entered).not.toHaveBeenCalled()
    } finally { pending.restore() }
  } finally { destroy() }
})

it.each(['outside the canvas', 'with re-entry before replay'])('clears stale hover when a delayed drag releases %s', async location => {
  const entered = vi.fn()
  const left = vi.fn()
  const ended = vi.fn()
  const { graph, host, destroy } = dragScene({ onPointMouseOver: entered, onPointMouseOut: left, onDragEnd: ended })
  try {
    await graph.ready
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    canvasPointer(canvas, 'pointerenter', 140, 60)
    await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([1])

    const pending = holdNextPick()
    try {
      canvasPointer(canvas, 'pointerdown', 140, 60, { buttons: 1 })
      mouse('mousedown', 140, 60, 1)
      await pending.sampled
      canvasPointer(canvas, 'pointerleave', 220, 60, { buttons: 1 })
      mouse('mousemove', 220, 60, 1, window)
      graph.renderOneFrame()
      canvasPointer(canvas, 'pointerup', 220, 60)
      mouse('mouseup', 220, 60, 0, window)
      const reentered = location === 'with re-entry before replay'
      if (reentered) {
        canvasPointer(canvas, 'pointerenter', 60, 60)
        movePointer(canvas, 60, 60)
      }
      expect(entered).toHaveBeenCalledOnce()
      expect(left).toHaveBeenCalledOnce()
      pending.release()

      await expect.poll(() => ended).toHaveBeenCalledOnce()
      graph.renderOneFrame()
      if (reentered) {
        await expect.poll(() => entered.mock.calls.map(([index]) => index)).toEqual([1, 0])
        expect(canvas.style.cursor).toBe('grab')
      } else {
        expect(entered).toHaveBeenCalledOnce()
        expect(canvas.style.cursor).toBe('')
        expect(pending.pick).toHaveBeenCalledOnce()
      }
      expect(left).toHaveBeenCalledOnce()
    } finally { pending.restore() }
  } finally { destroy() }
})

it.each(['mouse', 'touch'] as const)('continues the first %s drag without moving or pinning a different point', async first => {
  const touchSupport = vi.spyOn(navigator, 'maxTouchPoints', 'get').mockReturnValue(1)
  const started = vi.fn()
  const moved = vi.fn()
  const ended = vi.fn()
  const { graph, host, destroy } = dragScene({ onDragStart: started, onDrag: moved, onDragEnd: ended })
  try {
    await graph.ready
    touchSupport.mockRestore()
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    const touch = canvasTouch(canvas)
    const send = (kind: 'mouse' | 'touch', phase: 'down' | 'move' | 'up', x: number, y: number): void => {
      const buttons = phase === 'up' ? 0 : 1
      const pointerId = kind === 'touch' ? 10 : 1
      const pointer = { pointerId, pointerType: kind, buttons }
      if (phase === 'down') canvasPointer(canvas, 'pointerenter', x, y, pointer)
      canvasPointer(canvas, `pointer${phase}`, x, y, pointer)
      if (kind === 'touch') {
        if (phase === 'up') canvasPointer(canvas, 'pointerleave', x, y, pointer)
        touch(phase === 'down' ? 'touchstart' : phase === 'up' ? 'touchend' : 'touchmove', x, y, pointerId)
      } else mouse(`mouse${phase}`, x, y, buttons, phase === 'down' ? canvas : window)
    }
    const other = first === 'mouse' ? 'touch' : 'mouse'
    graph.setPinnedPoint(0, false)
    send(first, 'down', 140, 60)
    await expect.poll(() => graph.isPointPinned(1)).toBe(true)
    send(other, 'down', 60, 60)
    // Let the other contact reach any asynchronous press handler before moving either contact.
    await graph.getPointPositionsAsync()
    await new Promise(requestAnimationFrame)
    expect(graph.isPointPinned(0)).toBe(false)
    send(other, 'move', 80, 70)
    send(first, 'move', 155, 60)
    send(other, 'up', 80, 70)
    send(first, 'up', 155, 60)

    expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 155, 100))
    expect(started).toHaveBeenCalledOnce()
    expect(moved).toHaveBeenCalledOnce()
    expect(ended).toHaveBeenCalledOnce()
    expect(graph.isPointPinned(0)).toBe(false)
    expect(graph.isPointPinned(1)).toBe(false)
  } finally {
    touchSupport.mockRestore()
    destroy()
  }
})

it('finishes a released gesture after the other canvas releases its live point drag', async () => {
  const events: string[] = []
  const first = dragScene({
    onDragStart: (): void => { events.push('first start') },
    onDrag: (): void => { events.push('first move') },
    onDragEnd: (): void => { events.push('first end') },
  })
  const second = dragScene({
    onDragStart: (): void => { events.push('second start') },
    onDrag: (): void => { events.push('second move') },
    onDragEnd: (): void => { events.push('second end') },
  })
  const pick = holdNextPick()
  try {
    await Promise.all([first.graph.ready, second.graph.ready])
    const a = canvasMouse(first.host.querySelector('canvas')!)
    const b = canvasMouse(second.host.querySelector('canvas')!)
    a('mousedown', 140, 60, 1)
    a('mousemove', 150, 57, 1, window)
    a('mouseup', 150, 57, 0, window)
    b('mousedown', 140, 60, 1)
    await expect.poll(() => second.graph.isPointPinned(1)).toBe(true)
    pick.release()
    // The first pick completes while the second canvas owns the window listeners.
    await pick.sampled
    await new Promise(resolve => setTimeout(resolve, 0))
    b('mousemove', 151, 55, 1, window)
    b('mouseup', 151, 55, 0, window)
    await expect.poll(() => events).toEqual(['second start', 'second move', 'second end', 'first start', 'first move', 'first end'])
    expect(second.graph.isPointPinned(1)).toBe(false)
    expect(await second.graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 151, 105))
    expect(first.graph.isPointPinned(1)).toBe(false)
    expect(await first.graph.getPointPositionsAsync()).toEqual(Float32Array.of(60, 100, 140, 100))
  } finally {
    pick.restore()
    second.destroy()
    first.destroy()
  }
})

it('discards a pending click on a link removed from the displayed records', async () => {
  const callbacks = vi.fn<(kind: string, index: number | undefined, event: MouseEvent) => void>()
  const { host, graph, destroy } = linkActionScene({
    onClick: (index, _position, event): void => { callbacks('click', index, event) },
    onLinkClick: (index, event): void => { callbacks('link', index, event) },
    onBackgroundClick: (event): void => { callbacks('background', undefined, event) },
  })
  const pick = vi.spyOn(GraphRenderer.prototype, 'pick')
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    const click = (y: number): MouseEvent => mouse('click', ...graph.spaceToScreenPosition([100, y]))

    // The simulation has the new endpoints before the renderer installs them.
    graph.simulation.setLinks(Float32Array.of(0, 1))
    graph.simulation.applyData(0)
    const removed = click(140)
    graph.setLinkStrength(Float32Array.of(0.5))
    graph.render(0, 0)
    graph.renderOneFrame()
    const background = click(140)
    const retained = click(50)

    await expect.poll(() => callbacks.mock.lastCall?.[2]).toBe(retained)
    expect(await Promise.all(pick.mock.results.map(({ value }) => value))).toEqual([
      { kind: 'link', index: 1 }, null, { kind: 'link', index: 0 },
    ])
    expect(callbacks.mock.calls.filter(([, , event]) => event === removed)).toEqual([])
    expect(callbacks.mock.calls.map(([kind, index]) => [kind, index])).toEqual([
      ['click', undefined], ['background', undefined], ['click', undefined], ['link', 0],
    ])
    for (const [index, event] of [background, background, retained, retained].entries()) {
      expect(callbacks.mock.calls[index]?.[2]).toBe(event)
    }
  } finally {
    pick.mockRestore()
    destroy()
  }
})

it('preserves clicks on unchanged endpoints when the simulation grows', async () => {
  const onLinkClick = vi.fn()
  const { host, graph, destroy } = linkActionScene(
    { onLinkClick }, Float32Array.of(25, 50, 175, 50), Float32Array.of(0, 1)
  )
  const pending = holdNextPick()
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    const click = (): MouseEvent => mouse('click', ...graph.spaceToScreenPosition([100, 50]))

    graph.simulation.setPointPositions(Float32Array.of(25, 50, 175, 50, 25, 140), true)
    graph.simulation.applyData(0)
    const first = click()
    await pending.sampled
    graph.render(0, 0)
    graph.renderOneFrame()
    pending.release()
    const second = click()

    expect(await pending.pick.mock.results[0]?.value).toEqual({ kind: 'link', index: 0 })
    await expect.poll(() => onLinkClick.mock.lastCall?.[1]).toBe(second)
    expect(onLinkClick.mock.calls.map(([index, event]) => [index, [first, second].indexOf(event)])).toEqual([[0, 0], [0, 1]])
  } finally {
    pending.restore()
    destroy()
  }
})

it('keeps an invalid link endpoint unpickable when the simulation grows', async () => {
  const onClick = vi.fn()
  const onLinkClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { host, graph, destroy } = linkActionScene(
    { onClick, onLinkClick, onBackgroundClick }, Float32Array.of(25, 50, 175, 50), Float32Array.of(0, 1, -1, 0)
  )
  let pending: HeldPick | undefined
  try {
    await graph.ready
    graph.renderOneFrame()
    const mouse = canvasMouse(host.querySelector('canvas')!)
    const click = (x: number, y: number): MouseEvent => mouse('click', ...graph.spaceToScreenPosition([x, y]))

    // The empty spot would lie on link 1 if its invalid source resolved to the new point.
    graph.simulation.setPointPositions(Float32Array.of(25, 50, 175, 50, 25, 140), true)
    graph.simulation.applyData(0)
    const before = click(25, 95)
    await expect.poll(() => onClick.mock.lastCall?.[2]).toBe(before)

    pending = holdNextPick()
    const across = click(25, 95)
    await pending.sampled
    graph.render(0, 0)
    graph.renderOneFrame()
    pending.release()
    const after = click(25, 95)
    const retained = click(100, 50)

    await expect.poll(() => onLinkClick.mock.lastCall?.[1]).toBe(retained)
    const clicks = [before, across, after, retained]
    expect(clicks.map(event => ({
      click: onClick.mock.calls.filter(([, , sampled]) => sampled === event).length,
      background: onBackgroundClick.mock.calls.filter(([sampled]) => sampled === event).length,
      links: onLinkClick.mock.calls.filter(([, sampled]) => sampled === event).map(([index]) => index),
    }))).toEqual([
      { click: 1, background: 1, links: [] },
      { click: 1, background: 1, links: [] },
      { click: 1, background: 1, links: [] },
      { click: 1, background: 0, links: [0] },
    ])
    expect(await pending.pick.mock.results[0]?.value).toBeNull()
  } finally {
    pending?.restore()
    destroy()
  }
})

it.each([
  { style: 'transparent', hoveredLinkColor: 'rgba(0,0,0,0)', y: 60, color: [0, 0, 0, 255] },
  { style: 'opaque red', hoveredLinkColor: 'red', y: 65, color: [255, 0, 0, 255] },
])('keeps $style host link hover styling independent of canvas pointer picks', async ({ style, hoveredLinkColor, y, color }) => {
  const onLinkClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const { host, graph, destroy } = clickScene({
    backgroundColor: 'black',
    linkDefaultWidth: 2,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
    hoveredLinkColor,
    hoveredLinkWidthIncrease: 12,
    onLinkClick,
    onBackgroundClick,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 100, 160, 100))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(0, 0)
    graph.setHostHoveredLink(0)
    graph.renderOneFrame()
    const canvas = host.querySelector('canvas')!
    expect(readPixel(canvas, 100, y)).toEqual(color)
    const click = canvasMouse(canvas)('click', 100, y)
    if (style === 'transparent') {
      await expect.poll(() => onLinkClick).toHaveBeenCalledExactlyOnceWith(0, click)
      expect(onBackgroundClick).not.toHaveBeenCalled()
    } else {
      await expect.poll(() => onBackgroundClick).toHaveBeenCalledExactlyOnceWith(click)
      expect(onLinkClick).not.toHaveBeenCalled()
    }
  } finally { destroy() }
})

it('uses the fractional pointer position for repulsion and accepts a standalone mouse event', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:12px;top:12px;width:200px;height:120px'
  document.body.append(host)
  const graph = new Graph(host, {
    webgpu: true,
    enableRenderLoop: false,
    enableRightClickRepulsion: true,
    fitViewOnInit: false,
    rescalePositions: false,
    simulationGravity: 0,
    simulationRepulsion: 0,
  })
  graph.setPointPositions(Float32Array.of(2048, 2048))
  graph.render(1, 0)
  try {
    await graph.ready
    graph.pause()
    const canvas = host.querySelector('canvas')!
    graph.setViewTransform({ k: 0.125, x: 0, y: 0 }, [200, 120])
    const bounds = canvas.getBoundingClientRect()
    const step = vi.spyOn(graph.simulation, 'runSimulationStep')
    const pointer = (type: string, buttons: number): void => {
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        pointerType: 'mouse',
        pointerId: 1,
        isPrimary: true,
        buttons,
        clientX: bounds.left + 74.25,
        clientY: bounds.top + 60.75,
      }))
    }
    const observed = (): readonly [number, number] | undefined => {
      graph.renderOneFrame()
      return step.mock.lastCall?.[1]
    }
    pointer('pointermove', 2)
    expect(observed()).toEqual(graph.screenToSpacePosition([74.25, 60.75]))
    pointer('pointermove', 0)
    expect(observed()).toBeUndefined()
    pointer('pointerdown', 2)
    pointer('pointercancel', 0)
    expect(observed()).toBeUndefined()
    canvas.dispatchEvent(new MouseEvent('mousedown', {
      view: window,
      bubbles: true,
      button: 2,
      buttons: 2,
      clientX: bounds.left + 81,
      clientY: bounds.top + 51,
    }))
    expect(observed()).toEqual(graph.screenToSpacePosition([81, 51]))
    canvas.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    expect(observed()).toBeUndefined()
  } finally { graph.destroy(); host.remove() }
})
