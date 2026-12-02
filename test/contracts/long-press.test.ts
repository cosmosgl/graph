import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'

it.each(['touch', 'pen'])('opens a point context menu on a %s hold and lets the next tap click', async pointerType => {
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

    // Send only pointer events for the hold, then the click that can follow release.
    dispatchPointer('pointerdown', hold, 1)
    await expect.poll(() => onPointContextMenu.mock.calls.map(([index]) => index)).toEqual([0])
    dispatchPointer('pointerup', hold, 1)
    canvas.dispatchEvent(new MouseEvent('click', position(hold)))

    dispatchPointer('pointerdown', tap, 2)
    dispatchPointer('pointerup', tap, 2)
    canvas.dispatchEvent(new MouseEvent('click', position(tap)))
    // The tap's click follows any erroneously queued click from the hold.
    await expect.poll(() => onClick.mock.calls.map(([index]) => index)).toEqual([1])
    expect(onPointContextMenu).toHaveBeenCalledOnce()
  } finally {
    graph.destroy()
    host.remove()
  }
})
