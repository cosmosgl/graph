import type { GraphConfig } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { waitForFrames } from '../canvas-frames'
import { createContractGraph } from '../graph-contract'

function repulsionScene (config: GraphConfig = {}): {
  graph: ReturnType<typeof createContractGraph>;
  ticks: ReturnType<typeof vi.fn>;
  prepare: (positions?: Float32Array) => Promise<HTMLCanvasElement>;
  destroy: () => void;
} {
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const ticks = vi.fn()
  const graph = createContractGraph(host, {
    enableRightClickRepulsion: true,
    fitViewOnInit: false,
    rescalePositions: false,
    onSimulationTick: ticks,
    ...config,
  })
  return {
    graph,
    ticks,
    async prepare (positions = Float32Array.of(2048, 2048)): Promise<HTMLCanvasElement> {
      await graph.ready
      graph.setPointPositions(positions)
      graph.render(1, 0)
      graph.pause()
      return host.querySelector('canvas')!
    },
    destroy (): void {
      graph.destroy()
      host.remove()
    },
  }
}

function rightPress (canvas: HTMLCanvasElement, x: number, y: number): PointerEvent {
  const { left, top } = canvas.getBoundingClientRect()
  const event = new PointerEvent('pointerdown', {
    bubbles: true,
    pointerType: 'mouse',
    pointerId: 1,
    isPrimary: true,
    clientX: left + x,
    clientY: top + y,
    button: 2,
    buttons: 2,
  })
  canvas.dispatchEvent(event)
  return event
}

it.each(['pointerup', 'pointercancel', 'blur'])('repels a paused point while the right button is held, then stops on %s', async release => {
  const { graph, ticks, prepare, destroy } = repulsionScene()
  try {
    const original = Float32Array.of(2048, 2048)
    const canvas = await prepare(original)
    await waitForFrames(4)
    expect(await graph.getPointPositionsAsync()).toEqual(original)
    const [x, y] = graph.spaceToScreenPosition([2036, 2048])
    const readX = async (): Promise<number> => (await graph.getPointPositionsAsync())[0]!

    // A stationary press wakes the automatic loop. Each frame pushes the point farther from the cursor.
    const press = rightPress(canvas, x, y)
    await expect.poll(readX).toBeGreaterThan(original[0]!)
    const afterFirstRead = await readX()
    await expect.poll(readX).toBeGreaterThan(afterFirstRead)

    if (release === 'blur') {
      window.dispatchEvent(new Event('blur'))
    } else {
      window.dispatchEvent(new PointerEvent(release, {
        pointerType: press.pointerType, pointerId: press.pointerId, isPrimary: true, button: release === 'pointerup' ? 2 : -1,
      }))
    }
    const released = await graph.getPointPositionsAsync()
    await waitForFrames(4)
    expect(await graph.getPointPositionsAsync()).toEqual(released)
    expect(ticks).not.toHaveBeenCalled()
  } finally { destroy() }
})

it('keeps a native right press active when it blurs a focused input', async () => {
  const listeners = new AbortController()
  const drawHeld = vi.fn<() => void>()
  // Draw before Graph receives the release so the native press needs no fixed hold delay.
  window.addEventListener('pointerup', event => {
    if (event.isTrusted && event.button === 2) drawHeld()
  }, { capture: true, signal: listeners.signal })
  const { graph, prepare, destroy } = repulsionScene({ enableRenderLoop: false })
  const input = document.createElement('input')
  document.body.append(input)
  try {
    const canvas = await prepare()
    graph.renderOneFrame()
    canvas.setAttribute('data-testid', 'right-press-canvas')
    const blurred = vi.fn<(event: FocusEvent) => void>()
    input.addEventListener('blur', blurred, { signal: listeners.signal })
    input.focus()
    expect(document.activeElement).toBe(input)
    drawHeld.mockImplementation(() => graph.renderOneFrame())

    await page.getByTestId('right-press-canvas').click({ button: 'right', position: { x: 48, y: 40 } })
    expect(blurred).toHaveBeenCalledOnce()
    expect(blurred.mock.calls[0]![0].isTrusted).toBe(true)
    expect(drawHeld).toHaveBeenCalledOnce()
    expect((await graph.getPointPositionsAsync())[0]).toBeGreaterThan(2048)
  } finally {
    listeners.abort()
    input.remove()
    destroy()
  }
})

it.each(['pointerup', 'pointercancel'])('keeps mouse repulsion active on a primary touch %s', async release => {
  const { graph, prepare, destroy } = repulsionScene({ enableRenderLoop: false })
  try {
    const canvas = await prepare()
    graph.renderOneFrame()
    rightPress(canvas, 48, 40)

    const touch = { bubbles: true, pointerType: 'touch', pointerId: 10, isPrimary: true }
    document.body.dispatchEvent(new PointerEvent('pointerdown', { ...touch, button: 0, buttons: 1 }))
    document.body.dispatchEvent(new PointerEvent(release, { ...touch, button: release === 'pointerup' ? 0 : -1 }))
    graph.renderOneFrame()

    expect((await graph.getPointPositionsAsync())[0]).toBeGreaterThan(2048)
  } finally { destroy() }
})

it('repels from the current camera position during a stationary right press', async () => {
  const { graph, prepare, destroy } = repulsionScene({ enableRenderLoop: false })
  try {
    const canvas = await prepare()
    graph.renderOneFrame()
    rightPress(canvas, 48, 40)
    // Move the point from the right of the cursor to its left before the next frame.
    graph.setViewTransform({ k: 1, x: -24, y: 0 }, [120, 80])
    graph.renderOneFrame()

    expect((await graph.getPointPositionsAsync())[0]).toBeLessThan(2048)
  } finally { destroy() }
})

it('maps the right press into the fitted high-DPR bitmap', async () => {
  const { graph, prepare, destroy } = repulsionScene({ enableRenderLoop: false, pixelRatio: 2 })
  try {
    const canvas = await prepare(Float32Array.of(2040, 2050))
    graph.renderOneFrame()
    canvas.style.objectFit = 'none'
    canvas.style.objectPosition = 'left top'
    // At DPR 2 the point's bitmap pixel is (104, 76), to the right of this press.
    rightPress(canvas, 80, 76)
    graph.renderOneFrame()

    expect((await graph.getPointPositionsAsync())[0]).toBeGreaterThan(2040)
  } finally { destroy() }
})

it.each(['none', 'fill'])('repels in the same direction on the first resized frame with object-fit: %s', async objectFit => {
  const { graph, prepare, destroy } = repulsionScene({ enableRenderLoop: false, pixelRatio: 1 })
  try {
    const originalX = 2074
    const canvas = await prepare(Float32Array.of(originalX, 2048))
    const host = canvas.parentElement!
    host.style.position = 'fixed'
    await waitForFrames(2)
    graph.renderOneFrame()
    canvas.style.objectFit = objectFit
    canvas.style.objectPosition = 'left top'
    rightPress(canvas, 80, 40)

    // The cursor stays to the left of the point when the viewport widens.
    host.style.width = '200px'
    await waitForFrames(3)
    graph.renderOneFrame()
    const firstX = (await graph.getPointPositionsAsync())[0]!
    graph.renderOneFrame()
    const secondX = (await graph.getPointPositionsAsync())[0]!

    expect(firstX).toBeGreaterThan(originalX)
    expect(secondX).toBeGreaterThan(firstX)
  } finally { destroy() }
})
