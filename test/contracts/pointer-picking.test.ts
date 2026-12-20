import { expect, it, vi } from 'vitest'
import { LinkArrowPosition } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'

function canvasMouse (canvas: HTMLCanvasElement): {
  move: (x: number, y: number) => void;
  click: (x: number, y: number) => void;
} {
  const { left, top } = canvas.getBoundingClientRect()
  const event = (x: number, y: number): MouseEventInit => ({
    clientX: left + x, clientY: top + y, view: window, bubbles: true,
  })
  return {
    move (x, y): void {
      // A real mouse move delivers both a PointerEvent and a compatibility MouseEvent.
      canvas.dispatchEvent(new PointerEvent('pointermove', { ...event(x, y), isPrimary: true, pointerType: 'mouse' }))
      canvas.dispatchEvent(new MouseEvent('mousemove', event(x, y)))
    },
    click (x, y): void {
      canvas.dispatchEvent(new MouseEvent('click', event(x, y)))
    },
  }
}

it('picks the visible part of a point at each viewport edge', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.append(host)
  const onPointMouseOver = vi.fn()
  const onPointMouseOut = vi.fn()
  const onLinkMouseOver = vi.fn()
  const onLinkMouseOut = vi.fn()
  const onPointClick = vi.fn()
  const onLinkClick = vi.fn()
  const onBackgroundClick = vi.fn()
  const graph = createContractGraph(host, {
    spaceSize: 128,
    pixelRatio: 1,
    fitViewOnInit: false,
    rescalePositions: false,
    enableSimulation: false,
    backgroundColor: '#000',
    pointDefaultSize: 32,
    pointDefaultColor: '#f00',
    linkDefaultColor: '#0f0',
    linkDefaultWidth: 6,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    onPointMouseOver,
    onPointMouseOut,
    onLinkMouseOver,
    onLinkMouseOut,
    onPointClick,
    onLinkClick,
    onBackgroundClick,
  })
  try {
    await graph.ready
    // Screen y increases downwards. Point 4's square overlaps the top-left
    // corner, but its circle has no sample inside the viewport.
    const xy = new Float32Array(5 * 2).fill(NaN)
    xy.set([-4, 64, 132, 64, 64, 132, 64, -4, -12, 140])
    graph.setPointPositions(xy, true)
    graph.setLinks(Float32Array.of(0, 1, 2, 3))
    graph.render(0, 0)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    const canvas = host.querySelector('canvas')!
    const mouse = canvasMouse(canvas)
    const moveToPoint = async (id: number, x: number, y: number): Promise<void> => {
      onPointMouseOver.mockClear()
      mouse.move(x, y)
      await expect.poll(() => onPointMouseOver.mock.lastCall?.[0]).toBe(id)
    }
    const clickPoint = async (id: number, x: number, y: number): Promise<void> => {
      onPointClick.mockClear()
      mouse.click(x, y)
      await expect.poll(() => onPointClick.mock.lastCall?.[0]).toBe(id)
    }
    const clickBackground = async (x: number, y: number): Promise<void> => {
      onBackgroundClick.mockClear()
      mouse.click(x, y)
      await expect.poll(() => onBackgroundClick).toHaveBeenCalledOnce()
    }

    for (const pixelRatio of [1, 2]) {
      for (const renderLinks of [false, true]) {
        graph.setConfigPartial({ pixelRatio, renderLinks })
        graph.renderOneFrame()
        const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true })!
        copy.drawImage(canvas, 0, 0)
        for (const [id, x, y] of [[0, 2, 64], [1, 126, 64], [2, 64, 2], [3, 64, 126]] as const) {
          expect([...copy.getImageData(x * pixelRatio, y * pixelRatio, 1, 1).data]).toEqual([255, 0, 0, 255])
          await moveToPoint(id, x, y)
          await clickPoint(id, x, y)
        }
        onPointMouseOut.mockClear()
        mouse.move(2, 2)
        await expect.poll(() => onPointMouseOut).toHaveBeenCalledOnce()
        await clickBackground(2, 2)

        for (const [id, x, y] of [[0, 32, 64], [1, 64, 32]] as const) {
          expect(copy.getImageData(x * pixelRatio, y * pixelRatio, 1, 1).data[1]).toBe(renderLinks ? 255 : 0)
          if (renderLinks) {
            onLinkMouseOver.mockClear()
            mouse.move(x, y)
            await expect.poll(() => onLinkMouseOver.mock.lastCall?.[0]).toBe(id)
            onLinkClick.mockClear()
            mouse.click(x, y)
            await expect.poll(() => onLinkClick.mock.lastCall?.[0]).toBe(id)
            onLinkMouseOut.mockClear()
            mouse.move(2, 2)
            await expect.poll(() => onLinkMouseOut).toHaveBeenCalledOnce()
          }
        }
      }
    }
    for (const indices of [[], [0], undefined]) {
      graph.setConfigPartial({ highlightedPointIndices: indices, outlinedPointIndices: indices })
      graph.render()
      await moveToPoint(0, 2, 64)
      const selected = !!indices?.length
      expect(onPointMouseOver.mock.lastCall?.slice(3)).toEqual([selected, selected])
      // Entering the other point also resets the hover before the next config change.
      await moveToPoint(1, 126, 64)
      expect(onPointMouseOver.mock.lastCall?.slice(3)).toEqual([false, false])
    }
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('refreshes a stationary link hover when the arrowhead moves', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:200px'
  document.body.append(host)
  const entered = vi.fn()
  const left = vi.fn()
  const graph = createContractGraph(host, {
    spaceSize: 200,
    pixelRatio: 1,
    fitViewOnInit: false,
    rescalePositions: false,
    enableSimulation: false,
    pointDefaultSize: 40,
    linkDefaultWidth: 6,
    linkArrowsSizeScale: 2,
    linkDefaultArrows: true,
    linkVisibilityMinTransparency: 1,
    hoveredLinkWidthIncrease: 0,
    onLinkMouseOver: entered,
    onLinkMouseOut: left,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(28, 100, 128, 100))
    graph.setLinks(Uint32Array.of(0, 1))
    graph.render(0, 0)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
    // Inside the midpoint arrowhead and outside the narrow shaft.
    canvasMouse(host.querySelector('canvas')!).move(68, 108)
    await expect.poll(() => entered).toHaveBeenCalledExactlyOnceWith(0)

    graph.setConfigPartial({ linkDefaultArrowPosition: 'target' })
    await expect.poll(() => left).toHaveBeenCalledOnce()

    graph.setLinkArrowPositions(Float32Array.of(LinkArrowPosition.Midpoint))
    graph.render(0, 0)
    await expect.poll(() => entered).toHaveBeenCalledTimes(2)
  } finally {
    graph.destroy()
    host.remove()
  }
})
