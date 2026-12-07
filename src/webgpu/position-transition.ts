import { Buffer, type Device } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph'
import source from '@/graph/modules/Points/interpolate-position.wgsl?raw'
import type { PointPositionBuffer } from './simulation'
import { workgroupGrid } from './modules/Shared/compute'

/** Queue the copy before applyData can replace or overwrite the current allocation. */
export function copyPositions ({ device, buffer, count }: PointPositionBuffer): Buffer {
  const size = count * 16
  const copy = device.createBuffer({ id: 'cosmos-position-transition-source', byteLength: size, usage: Buffer.STORAGE | Buffer.COPY_DST })
  try {
    const encoder = device.createCommandEncoder()
    try {
      encoder.copyBufferToBuffer({ sourceBuffer: buffer, destinationBuffer: copy, size })
      device.submit(encoder.finish())
    } finally { encoder.destroy() }
    return copy
  } catch (error) {
    copy.destroy()
    throw error
  }
}

export class PositionTransition {
  private readonly kernel: Kernel
  private readonly uniform: Buffer
  private readonly progress = new Float32Array(1)
  private previous?: Buffer
  private target?: Buffer
  // A sparse edit moves the animated point immediately. Fits still frame the bulk layout.
  private fitTargets?: Float32Array

  public constructor (private readonly device: Device) {
    this.kernel = new Kernel(device, {
      source,
      shaderLayout: {
        bindings: [
          { name: 'previous', type: 'read-only-storage', location: 0, group: 0 },
          { name: 'destinations', type: 'read-only-storage', location: 1, group: 0 },
          { name: 'live', type: 'storage', location: 2, group: 0 },
          { name: 'progress', type: 'uniform', location: 3, group: 0 },
        ],
      },
    })
    try {
      this.uniform = device.createBuffer({ byteLength: 16, usage: Buffer.UNIFORM | Buffer.COPY_DST })
    } catch (error) {
      this.kernel.destroy()
      throw error
    }
  }

  /** Borrowed by the renderer for the prior absence of each slot. */
  public get source (): Buffer | undefined { return this.previous }

  /** Stage targets alongside the layout so a failed allocation preserves the active animation. */
  public prepareTarget (packed: Float32Array): Buffer {
    return this.device.createBuffer({ id: 'cosmos-position-transition-target', data: packed, usage: Buffer.STORAGE | Buffer.COPY_DST })
  }

  public begin (previous: Buffer, target: Buffer, fitTargets: Float32Array): void {
    this.clear()
    this.previous = previous
    this.target = target
    this.fitTargets = fitTargets
  }

  public positionsForFit (indices?: readonly number[]): Float32Array | undefined {
    const xy = this.fitTargets
    if (!xy || !indices) return xy
    const subset = new Float32Array(indices.length * 2)
    for (const [i, id] of indices.entries()) {
      const offset = Number.isInteger(id) ? 2 * id : NaN
      subset[2 * i] = xy[offset] ?? NaN
      subset[2 * i + 1] = xy[offset + 1] ?? NaN
    }
    return subset
  }

  /** Snap the edited slot while the other points continue toward their destinations. */
  public edit (index: number, record: Float32Array): void {
    const offset = index * 16
    for (const buffer of [this.previous, this.target]) {
      if (buffer && offset + 16 <= buffer.byteLength) buffer.write(record, offset)
    }
  }

  public write (live: PointPositionBuffer, progress: number): boolean {
    if (!this.previous || !this.target) return false
    this.progress[0] = progress
    this.uniform.write(this.progress)
    const encoder = this.device.createCommandEncoder()
    try {
      const pass = encoder.beginComputePass({})
      try {
        this.kernel.dispatch(pass, {
          ...workgroupGrid(Math.ceil(live.count / 64), this.device.limits.maxComputeWorkgroupsPerDimension),
          bindings: {
            previous: this.previous, destinations: this.target, live: live.buffer, progress: this.uniform,
          },
        })
      } finally { pass.end() }
      this.device.submit(encoder.finish())
    } finally { encoder.destroy() }
    if (progress >= 1) this.clear()
    return true
  }

  public clear (): void {
    this.previous?.destroy()
    this.target?.destroy()
    this.previous = this.target = undefined
    this.fitTargets = undefined
  }

  public destroy (): void {
    this.clear()
    this.uniform.destroy()
    this.kernel.destroy()
  }
}
