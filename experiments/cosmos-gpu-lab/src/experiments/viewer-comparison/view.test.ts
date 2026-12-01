import { expect, it, vi } from 'vitest'
import '../../app/styles.css'
import type { Production } from './production'
import { createView } from './view'

type SavedEvidence = Array<{
  records: Array<{
    action: string;
    scene?: string;
    candidatePixels?: { paintedSamples: number };
  }>;
}>

it('renders WebGL and WebGPU graphs through resize and data replacement', async () => {
  const base = document.createElement('base'); base.href = '/'; document.head.prepend(base)
  const host = document.createElement('div'); document.body.append(host)
  let destroyView: (() => void) | undefined
  try {
    const view = await createView(host, true)
    destroyView = view.destroy
    const frame = host.querySelector<HTMLIFrameElement>('[data-webgl] iframe')!
    const candidate = host.querySelector<HTMLCanvasElement>('canvas[data-webgpu]')!
    expect(Array.from(host.querySelectorAll('[data-panels] h3'), heading => heading.textContent)).toEqual([
      'WebGL · Cosmos Graph', 'WebGPU · Lab prototype',
    ])
    expect(frame.title).toBe('WebGL · Cosmos Graph')
    expect(candidate.getAttribute('aria-label')).toBe('WebGPU · Lab prototype')
    const control = await (frame.contentWindow as Window & { cosmosProduction: Promise<Production> }).cosmosProduction
    expect(control.canvas.isConnected).toBe(true)
    for (const element of [frame, candidate]) {
      expect(element.getBoundingClientRect().width).toBeGreaterThan(0)
      expect(element.getBoundingClientRect().height).toBeGreaterThan(0)
      expect(getComputedStyle(element).visibility).toBe('visible')
    }
    expect(control.snapshot().some((value, index) => index % 4 === 3 && value > 0)).toBe(true)

    // Resizing after initialization must keep both displayed and drawing-buffer sizes aligned.
    const initialWidth = frame.getBoundingClientRect().width
    host.style.width = `${Math.max(200, initialWidth - 80)}px`
    await vi.waitFor(() => {
      expect(frame.getBoundingClientRect().width).toBeLessThan(initialWidth)
      expect(Math.abs(frame.getBoundingClientRect().width - candidate.getBoundingClientRect().width)).toBeLessThan(1)
      expect([control.canvas.width, control.canvas.height]).toEqual([candidate.width, candidate.height])
    }, { timeout: 15000 })
    const ratioDescriptor = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
    const originalRatio = window.devicePixelRatio; const testRatio = originalRatio === 1.25 ? 1.5 : 1.25
    try {
      Object.defineProperty(window, 'devicePixelRatio', { value: testRatio, configurable: true })
      window.dispatchEvent(new Event('resize'))
      await vi.waitFor(() => {
        expect(control.canvas.width).toBe(Math.floor(frame.getBoundingClientRect().width * testRatio))
        expect([control.canvas.width, control.canvas.height]).toEqual([candidate.width, candidate.height])
      }, { timeout: 15000 })
    } finally {
      if (ratioDescriptor) Object.defineProperty(window, 'devicePixelRatio', ratioDescriptor)
      else Reflect.deleteProperty(window, 'devicePixelRatio')
      window.dispatchEvent(new Event('resize'))
    }
    await vi.waitFor(() => {
      expect(control.canvas.width).toBe(Math.floor(frame.getBoundingClientRect().width * originalRatio))
      expect([control.canvas.width, control.canvas.height]).toEqual([candidate.width, candidate.height])
    }, { timeout: 15000 })

    const before = control.snapshot()
    const replace = host.querySelector<HTMLButtonElement>('[data-action="chain"]')!
    await vi.waitFor(() => expect(replace.disabled).toBe(false), { timeout: 15000 })
    replace.click()
    const update = await vi.waitFor(() => {
      const session = (view.saveEvidence?.() as SavedEvidence | undefined)?.at(-1)
      const row = session?.records.find(record => record.action === 'updates' && record.scene === 'chain')
      expect(row).toBeDefined()
      return row!
    }, { timeout: 30000 })
    // The replacement check reads pixels and IDs from the WebGPU renderer.
    expect(update).toMatchObject({ glCount: 32, gpuCount: 32, candidatePixels: { interiorIdFailures: 0 } })
    expect(update.candidatePixels?.paintedSamples).toBeGreaterThan(0)
    const after = control.snapshot()
    expect(after.some((value, index) => index % 4 === 3 && value > 0)).toBe(true)
    expect(after.some((value, index) => value !== before[index])).toBe(true)
  } finally {
    destroyView?.(); host.remove(); base.remove()
  }
}, 60000)
