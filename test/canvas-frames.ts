import type { Device, Framebuffer } from '@luma.gl/core'
import { vi } from 'vitest'

type ReadPixel = (x: number, y: number) => number[]

/** Observe submitted mounted draws, excluding offscreen simulation and picking passes. */
export function observeCanvasFrames<T> (device: Device, canvas: HTMLCanvasElement, sample?: (readPixel: ReadPixel) => T): {
  readonly count: number;
  samples: T[];
  restore: () => void;
} {
  const context = device.canvasContext!
  const copy = sample && new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
  const samples: T[] = []
  let canvasFramebuffer: Framebuffer | null = null
  let recorded = 0
  let count = 0

  const getCurrentFramebuffer = context.getCurrentFramebuffer.bind(context)
  const framebuffers = vi.spyOn(context, 'getCurrentFramebuffer').mockImplementation(options => {
    canvasFramebuffer = getCurrentFramebuffer(options)
    return canvasFramebuffer
  })
  const beginRenderPass = device.beginRenderPass.bind(device)
  const passes = vi.spyOn(device, 'beginRenderPass').mockImplementation(props => {
    const pass = beginRenderPass(props)
    // WebGL selects its default framebuffer by omission. WebGPU passes it explicitly.
    if (!props?.framebuffer || props.framebuffer === canvasFramebuffer) recorded++
    return pass
  })
  const submit = device.submit.bind(device)
  const submissions = vi.spyOn(device, 'submit').mockImplementation(commandBuffer => {
    submit(commandBuffer)
    if (recorded === count) return
    count = recorded
    if (sample && copy) {
      // Read before compositing can clear WebGL's drawing buffer.
      samples.push(sample((x, y) => {
        copy.clearRect(0, 0, 1, 1)
        copy.drawImage(canvas, Math.floor(x), Math.floor(y), 1, 1, 0, 0, 1, 1)
        return Array.from(copy.getImageData(0, 0, 1, 1).data)
      }))
    }
  })
  return {
    get count (): number { return count },
    samples,
    restore (): void {
      submissions.mockRestore()
      passes.mockRestore()
      framebuffers.mockRestore()
    },
  }
}

export async function waitForFrames (count: number): Promise<void> {
  for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame)
}
