import { expect, it, vi } from 'vitest'
import type { Graph, GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'

type Position = [number, number]

interface LongPressFixture {
  graph: Graph<boolean>;
  canvas: HTMLCanvasElement;
  position: (point: Position) => MouseEventInit;
  dispatchPointer: (type: 'pointerdown' | 'pointermove' | 'pointerup', point: Position, pointerId: number, isPrimary?: boolean) => PointerEvent;
}

const hold: Position = [32, 64]
const tap: Position = [96, 64]

const cases = ['touch', 'pen'].flatMap(pointerType =>
  ['fallback only', 'native before fallback', 'native after fallback'].map(timing => ({ pointerType, timing }))
)

async function withLongPressGraph (
  pointerType: string, config: GraphConfig, exercise: (fixture: LongPressFixture) => Promise<void>
): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.append(host)
  const graph = createContractGraph(host, {
    pixelRatio: 1,
    fitViewOnInit: false,
    rescalePositions: false,
    enableSimulation: false,
    ...config,
  })
  try {
    await graph.ready
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    graph.setPointPositions(Float32Array.of(...graph.screenToSpacePosition(hold), ...graph.screenToSpacePosition(tap)), true)
    graph.render(0, 0)

    const canvas = host.querySelector('canvas')!
    const { left, top } = canvas.getBoundingClientRect()
    const position = ([x, y]: Position): MouseEventInit => ({
      clientX: left + x, clientY: top + y, view: window, bubbles: true,
    })
    const dispatchPointer: LongPressFixture['dispatchPointer'] = (type, point, pointerId, isPrimary = true) => {
      const event = new PointerEvent(type, {
        ...position(point), pointerType, pointerId, isPrimary, buttons: type === 'pointerup' ? 0 : 1,
      })
      canvas.dispatchEvent(event)
      return event
    }
    await exercise({ graph, canvas, position, dispatchPointer })
  } finally {
    graph.destroy()
    host.remove()
  }
}

it.each(cases)('opens one context menu on a $pointerType hold ($timing)', async ({ pointerType, timing }) => {
  const onPointContextMenu = vi.fn()
  const onClick = vi.fn()
  await withLongPressGraph(pointerType, { onPointContextMenu, onClick }, async ({ canvas, position, dispatchPointer }) => {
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
  })
})

it('cancels the pending long press when a second finger touches the canvas', async () => {
  const onContextMenu = vi.fn()
  const onClick = vi.fn()
  await withLongPressGraph('touch', { onContextMenu, onClick }, async ({ graph, canvas, position, dispatchPointer }) => {
    dispatchPointer('pointerdown', hold, 2)
    dispatchPointer('pointerdown', tap, 3, false)
    await new Promise<void>(resolve => { window.setTimeout(resolve, 550) })

    // A menu that slipped through may still be picking a point on the GPU.
    const fence = graph.simulation.device!.createFence()
    try {
      await fence.signaled
    } finally {
      fence.destroy()
    }
    expect(onContextMenu).not.toHaveBeenCalled()

    dispatchPointer('pointerup', tap, 3, false)
    dispatchPointer('pointerup', hold, 2)
    dispatchPointer('pointerdown', tap, 4)
    dispatchPointer('pointerup', tap, 4)
    canvas.dispatchEvent(new MouseEvent('click', position(tap)))
    await expect.poll(() => onClick.mock.calls.map(([index]) => index)).toEqual([1])
    expect(onContextMenu).not.toHaveBeenCalled()
  })
})

it('uses the latest position during a hold that moves within the allowed distance', async () => {
  const onPointContextMenu = vi.fn()
  const onBackgroundContextMenu = vi.fn()
  await withLongPressGraph('touch', {
    enableRenderLoop: false,
    pointDefaultSize: 12,
    onPointContextMenu,
    onBackgroundContextMenu,
  }, async ({ graph, dispatchPointer }) => {
    graph.renderOneFrame()
    const press = dispatchPointer('pointerdown', [hold[0] + 8, hold[1]], 2)
    dispatchPointer('pointermove', [hold[0] + 17, hold[1]], 2)
    await expect.poll(() => onBackgroundContextMenu).toHaveBeenCalledOnce()
    expect(onBackgroundContextMenu.mock.calls[0]?.[0]).toBe(press)
    expect(onPointContextMenu).not.toHaveBeenCalled()
    dispatchPointer('pointerup', [hold[0] + 17, hold[1]], 2)
  })
})

it('uses canvas-local coordinates for a stationary hold on a rotated canvas', async () => {
  const onPointContextMenu = vi.fn()
  await withLongPressGraph('pen', {
    enableRenderLoop: false,
    pointDefaultSize: 12,
    onPointContextMenu,
  }, async ({ graph, canvas, dispatchPointer }) => {
    graph.renderOneFrame()
    canvas.style.transform = 'rotate(90deg)'
    // The 128px square rotates around its center, so local (32, 64) appears at (64, 32).
    const press = dispatchPointer('pointerdown', [64, 32], 2)
    await expect.poll(() => onPointContextMenu.mock.calls.map(([index]) => index)).toEqual([0])
    expect(onPointContextMenu.mock.calls[0]?.[2]).toBe(press)
    dispatchPointer('pointerup', [64, 32], 2)
  })
})
