import type { GraphConfig } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'

type MoveCallback = NonNullable<GraphConfig['onMouseMove']>

async function withPointerMoveCallback (
  check: (canvas: HTMLCanvasElement, onMouseMove: ReturnType<typeof vi.fn<MoveCallback>>) => void
): Promise<void> {
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.append(host)
  const onMouseMove = vi.fn<MoveCallback>()
  const graph = createContractGraph(host, { enableRenderLoop: false, fitViewOnInit: false, onMouseMove })
  try {
    await graph.ready
    check(host.querySelector('canvas')!, onMouseMove)
  } finally {
    graph.destroy()
    host.remove()
  }
}

it.each(['mouse', 'pen', 'touch'])('reports each primary %s move once with its original pointer event', async pointerType => {
  await withPointerMoveCallback((canvas, onMouseMove) => {
    const { left, top } = canvas.getBoundingClientRect()
    const position = { clientX: left + 32, clientY: top + 48, bubbles: true }
    for (const count of [1, 2]) {
      const move = new PointerEvent('pointermove', { ...position, pointerType, pointerId: 1, isPrimary: true })
      canvas.dispatchEvent(move)
      expect(onMouseMove).toHaveBeenCalledTimes(count)
      expect(onMouseMove.mock.lastCall?.[2]).toBe(move)

      canvas.dispatchEvent(new MouseEvent('mousemove', position))
      expect(onMouseMove).toHaveBeenCalledTimes(count)
    }
  })
})

it('ignores movement from a secondary touch', async () => {
  await withPointerMoveCallback((canvas, onMouseMove) => {
    canvas.dispatchEvent(new PointerEvent('pointermove', {
      pointerType: 'touch', pointerId: 2, isPrimary: false, bubbles: true,
    }))
    expect(onMouseMove).not.toHaveBeenCalled()
  })
})
