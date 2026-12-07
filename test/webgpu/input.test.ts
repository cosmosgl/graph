import { expect, it, vi, type MockInstance } from 'vitest'
import { page } from 'vitest/browser'
import { Graph, type GraphConfig } from '@cosmos.gl/graph'
import { GraphRenderer } from '../../src/webgpu/renderer'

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

function movePointer (canvas: HTMLCanvasElement, x: number, y: number): PointerEvent {
  const { left, top } = canvas.getBoundingClientRect()
  const event = new PointerEvent('pointermove', {
    clientX: left + x, clientY: top + y, isPrimary: true, pointerType: 'mouse', pointerId: 1, bubbles: true,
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

it('delivers a pending point hover when the currently hovered link turns transparent', async () => {
  const callbacks = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultWidth: 2,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    linkOpacity: 1,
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
      graph.setConfigPartial({ hoveredLinkColor: 'transparent' })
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

it('discards an in-flight link hover when refreshing defaults changes which links are visible', async () => {
  const entered = vi.fn()
  const { host, graph, destroy } = clickScene({
    linkDefaultColor: 'red',
    linkDefaultWidth: 2,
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

    graph.setConfigPartial({ highlightedLinkIndices: [], linkGreyoutOpacity: 0 })
    // Refreshing the default color also repacks the applied links with their new highlight settings.
    graph.setConfigPartial({ linkDefaultColor: 'blue' })
    graph.renderOneFrame()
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

it('resolves the pressed point, buffers early movement, preserves grab offset and pans the background', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px;margin:20px'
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
    // Prime the old hover on point 0. Press directly on point 1 with no intervening mousemove.
    mouse('mousemove', 60, 60)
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
  { subject: 'point', frames: 0, expectedPoint: [140, 100] },
  { subject: 'point', frames: 1, expectedPoint: [150, 104], returnToStart: true },
  { subject: 'background', frames: 0, expectedPoint: [140, 100] },
])('replays a $subject gesture with $frames frames before its pick returns', async ({ subject, frames, expectedPoint, returnToStart }) => {
  const events: string[] = []
  const clicked = vi.fn()
  const { graph, host, destroy } = dragScene({
    onDragStart: (): void => { events.push('drag start') },
    onDrag: (e): void => { events.push(`drag ${e.dx} ${e.dy}`) },
    onDragEnd: (): void => { events.push('drag end') },
    onZoomStart: (): void => { events.push('pan start') },
    onZoom: (e): void => { events.push(`pan ${e.transform.x} ${e.transform.y}`) },
    onZoomEnd: (): void => { events.push('pan end') },
    onClick: clicked,
  })
  const pick = holdNextPick()
  try {
    await graph.ready
    events.length = 0
    const mouse = canvasMouse(host.querySelector('canvas')!)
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

    // A fresh tap arrives before readback, at point 0's position after the gesture.
    // For a pan, this pixel is empty until the camera moves.
    const center: [number, number] = subject === 'point' ? [60, 60] : [83, 40]
    mouse('mousedown', ...center, 1)
    mouse('mouseup', ...center, 0, window)
    mouse('click', ...center, 0)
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
    await expect.poll(() => clicked.mock.calls.map(([id]) => id)).toEqual([0])
    expect(events).toEqual(expected)
  } finally {
    pick.restore()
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
