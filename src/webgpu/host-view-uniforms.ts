import { Buffer } from '@luma.gl/core'
import type { WebGPUBuffer, WebGPUDevice } from '@luma.gl/core/webgpu'
import type { GraphView } from './renderer'

/** Center the translation in JS before sending the projection to float32 shaders. */
export function getOriginRelativeProjection (view: Pick<GraphView, 'x' | 'y' | 'scale' | 'pointProjection'>): {
  origin: readonly [number, number];
  translation: [number, number];
} {
  const origin = view.pointProjection?.origin ?? [0, 0]
  return { origin, translation: [view.x + origin[0] * view.scale, view.y - origin[1] * view.scale] }
}

// 32 KiB on devices with 256-byte uniform offsets and the current 352-byte view.
const slotsPerPage = 64

/** A host can keep a finished command buffer for later submission. Its uniform bytes must stay immutable. */
export class HostViewUniforms {
  private page?: WebGPUBuffer
  private readonly slots: Uint32Array[] = []
  private readonly stride: number

  public constructor (private readonly device: WebGPUDevice, private readonly size: number) {
    const alignment = device.limits.minUniformBufferOffsetAlignment
    this.stride = Math.ceil(size / alignment) * alignment
  }

  public bind (params: Float32Array): { buffer: Buffer; offset: number; size: number } {
    if (params.byteLength !== this.size) throw new RangeError(`Expected ${this.size} bytes of host view uniforms, received ${params.byteLength}`)
    // Compare words because the packed view contains both floats and integer fields.
    const words = new Uint32Array(params.buffer, params.byteOffset, params.length)
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const cached = this.slots[i]!
      if (words.every((word, j) => word === cached[j])) {
        return { buffer: this.page!, offset: i * this.stride, size: this.size }
      }
    }
    if (!this.page || this.slots.length === slotsPerPage) {
      const id = 'cosmos-host-view'
      const usage = Buffer.UNIFORM | Buffer.COPY_DST
      const byteLength = slotsPerPage * this.stride
      // The pass doesn't expose its encoder or submission. Borrow the native handle so releasing
      // a full page's luma wrapper leaves recorded bind groups usable until the host submits them.
      const handle = this.device.handle.createBuffer({ label: id, size: byteLength, usage })
      const page = this.device.createBuffer({ id, handle, usage, byteLength })
      this.page?.destroy()
      this.page = page
      this.slots.length = 0
    }
    const offset = this.slots.length * this.stride
    this.page.write(params, offset)
    this.slots.push(words)
    return { buffer: this.page, offset, size: this.size }
  }

  public destroy (): void {
    if (this.page) {
      this.page.handle.destroy()
      this.page.destroy()
      this.page = undefined
    }
    this.slots.length = 0
  }
}
