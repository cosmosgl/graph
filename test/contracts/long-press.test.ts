import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'

const cases = ['touch', 'pen'].flatMap(pointerType =>
  ['fallback only', 'native before fallback', 'native after fallback'].map(timing => ({ pointerType, timing }))
)

it.each(cases)('opens one context menu on a $pointerType hold ($timing)', async ({ pointerType, timing }) => {
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.append(host)
  const onPointContextMenu = vi.fn()
  const onClick = vi.fn()
  const graph = createContractGraph(host, {
    pixelRatio: 1,
    fitViewOnInit: false,
    rescalePositions: false,
    enableSimulation: false,
    onPointContextMenu,
    onClick,
  })
  try {
    await graph.ready
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    const hold: [number, number] = [32, 64]
    const tap: [number, number] = [96, 64]
    graph.setPointPositions(Float32Array.of(...graph.screenToSpacePosition(hold), ...graph.screenToSpacePosition(tap)), true)
    graph.render(0, 0)

    const canvas = host.querySelector('canvas')!
    const { left, top } = canvas.getBoundingClientRect()
    const position = ([x, y]: [number, number]): MouseEventInit => ({
      clientX: left + x, clientY: top + y, view: window, bubbles: true,
    })
    const dispatchPointer = (type: 'pointerdown' | 'pointerup', point: [number, number], pointerId: number): void => {
      canvas.dispatchEvent(new PointerEvent(type, {
        ...position(point), pointerType, pointerId, isPrimary: true, buttons: type === 'pointerdown' ? 1 : 0,
      }))
    }

    const holdPointerId = 2
    const nativeMenu = new PointerEvent('contextmenu', {
      ...position(hold), pointerType, pointerId: holdPointerId, button: 2, cancelable: true,
    })
    dispatchPointer('pointerdown', hold, holdPointerId)
    if (timing === 'native before fallback') {
      canvas.dispatchEvent(nativeMenu)
      // Keep the pointer down past the fallback deadline so release cannot hide a duplicate.
      await new Promise<void>(resolve => { window.setTimeout(resolve, 550) })
    }
    await expect.poll(() => onPointContextMenu.mock.calls.map(([index]) => index)).toEqual([0])
    if (timing === 'native before fallback') expect(onPointContextMenu.mock.calls[0]?.[2]).toBe(nativeMenu)
    dispatchPointer('pointerup', hold, holdPointerId)
    if (timing === 'native after fallback') canvas.dispatchEvent(nativeMenu)
    canvas.dispatchEvent(new MouseEvent('click', position(hold)))

    dispatchPointer('pointerdown', tap, 3)
    dispatchPointer('pointerup', tap, 3)
    canvas.dispatchEvent(new MouseEvent('click', position(tap)))
    // The tap's click follows any erroneously queued click from the hold.
    await expect.poll(() => onClick.mock.calls.map(([index]) => index)).toEqual([1])

    const mouse = { ...position(tap), pointerType: 'mouse', pointerId: 1, button: 2 }
    const rightClick = new PointerEvent('contextmenu', { ...mouse, cancelable: true })
    canvas.dispatchEvent(new PointerEvent('pointerdown', { ...mouse, isPrimary: true, buttons: 2 }))
    canvas.dispatchEvent(rightClick)
    canvas.dispatchEvent(new PointerEvent('pointerup', { ...mouse, isPrimary: true, buttons: 0 }))
    await expect.poll(() => onPointContextMenu.mock.calls.some(([, , event]) => event === rightClick)).toBe(true)
    expect(onPointContextMenu.mock.calls.map(([index]) => index)).toEqual([0, 1])
    expect(onClick).toHaveBeenCalledOnce()
  } finally {
    graph.destroy()
    host.remove()
  }
})
