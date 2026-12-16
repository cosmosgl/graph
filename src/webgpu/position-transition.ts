import { Buffer, type Device } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph/api'
import source from '@/graph/modules/Points/interpolate-position.wgsl?raw'
import type { PositionScales } from '@/graph/modules/Points/position-utils'
import { workgroupGrid } from '@/graph/webgpu/modules/Shared/compute'
import type { GraphSimulation, PointPositionBuffer } from './simulation'
import { captureFitTargets } from './simulation-data'

/** Queue the copy before applyData can replace or overwrite the current allocation. */
function copyPositions ({ device, buffer, count }: PointPositionBuffer): Buffer {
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

interface PositionTransitionBuffers {
  previous: Buffer;
  target: Buffer;
  fitTargets: Float32Array;
}

export interface PreparedPositionTransition {
  commit(): PositionTransition;
  discard(): void;
}

export class PositionTransition {
  private readonly kernel: Kernel
  private readonly uniform: Buffer
  private readonly progress = new Float32Array(1)
  private buffers?: PositionTransitionBuffers

  private constructor (private readonly device: Device) {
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
  public get source (): Buffer | undefined { return this.buffers?.previous }

  /** Identifies the committed animation across callbacks that can replace it. */
  public get activeCycle (): object | undefined { return this.buffers }

  /** Stage targets alongside the layout so a failed allocation preserves the active animation. */
  public static prepare (
    current: PositionTransition | undefined,
    live: PointPositionBuffer,
    packedPositions: Float32Array,
    pointPositions: Float32Array,
    scales: PositionScales
  ): PreparedPositionTransition {
    // Fits frame the bulk layout even if a sparse edit moves an animated point.
    const fitTargets = captureFitTargets(pointPositions, scales)
    const previous = copyPositions(live)
    let target: Buffer | undefined
    let transition: PositionTransition
    try {
      target = live.device.createBuffer({
        id: 'cosmos-position-transition-target', data: packedPositions, usage: Buffer.STORAGE | Buffer.COPY_DST,
      })
      transition = current ?? new PositionTransition(live.device)
    } catch (error) {
      previous.destroy()
      target?.destroy()
      throw error
    }

    let prepared: PositionTransitionBuffers | undefined = { previous, target, fitTargets }
    return {
      commit (): PositionTransition {
        if (!prepared) throw new Error('The position transition is no longer prepared.')
        transition.clear()
        transition.buffers = prepared
        prepared = undefined
        return transition
      },
      discard (): void {
        if (!prepared) return
        prepared.previous.destroy()
        prepared.target.destroy()
        prepared = undefined
        if (!current) transition.destroy()
      },
    }
  }

  public positionsForFit (indices?: readonly number[]): Float32Array | undefined {
    const xy = this.buffers?.fitTargets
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
    if (!this.buffers) return
    const { previous, target } = this.buffers
    const offset = index * 16
    for (const buffer of [previous, target]) {
      if (offset + 16 <= buffer.byteLength) buffer.write(record, offset)
    }
  }

  /** Apply progress to the expected cycle and publish the submitted write. */
  public applyProgress (simulation: GraphSimulation, expectedCycle: object | undefined, progress: number): void {
    const cycle = this.buffers
    if (!cycle || cycle !== expectedCycle) return
    const live = simulation.getPointPositionBuffer()
    if (!live) return
    const { previous, target } = cycle
    this.progress[0] = progress
    this.uniform.write(this.progress)
    const encoder = this.device.createCommandEncoder()
    try {
      const pass = encoder.beginComputePass({})
      try {
        this.kernel.dispatch(pass, {
          ...workgroupGrid(Math.ceil(live.count / 64), this.device.limits.maxComputeWorkgroupsPerDimension),
          bindings: {
            previous, destinations: target, live: live.buffer, progress: this.uniform,
          },
        })
      } finally { pass.end() }
      this.device.submit(encoder.finish())
    } finally { encoder.destroy() }
    if (progress >= 1) this.clear()
    simulation.markPositionsChanged()
  }

  public clear (): void {
    if (!this.buffers) return
    this.buffers.previous.destroy()
    this.buffers.target.destroy()
    this.buffers = undefined
  }

  public destroy (): void {
    this.clear()
    this.uniform.destroy()
    this.kernel.destroy()
  }
}
