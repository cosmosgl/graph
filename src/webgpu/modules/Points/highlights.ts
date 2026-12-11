import { Buffer, type Device, type ShaderLayout } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph'
import records from '@/graph/webgpu/style-records.wgsl?raw'
import { HighlightMask } from '@/graph/webgpu/modules/Shared/highlight-mask'
import patch from './highlight-points.wgsl?raw'

export class PointHighlightMask extends HighlightMask {
  public get splitsOrder (): boolean { return this.greyCount > 0 && this.greyCount < this.count }

  public drawOrder (base?: Uint32Array): Uint32Array {
    if (!this.splitsOrder && base) return base
    const order = new Uint32Array(this.count)
    let back = 0
    let front = this.greyCount
    for (let i = 0; i < this.count; i++) {
      const id = base?.[i] ?? i
      if (this.isGreyed(id)) order[back++] = id
      else order[front++] = id
    }
    return order
  }
}

const layout: ShaderLayout = {
  attributes: [],
  bindings: [
    { name: 'points', type: 'storage', group: 0, location: 0 },
    { name: 'changes', type: 'read-only-storage', group: 0, location: 1 },
  ],
}

/** Patch the resident target in place so gradients, picking and future transitions see exactly the same record. */
export class PointHighlightPass {
  private kernel?: Kernel

  public constructor (private readonly device: Device) {}

  public apply (points: Buffer, changes: Uint32Array): void {
    const device = this.device
    this.kernel ??= new Kernel(device, { id: 'cosmos-point-highlights', source: records + patch, shaderLayout: layout })
    const resources: Array<{ destroy(): void }> = []
    try {
      const changesBuffer = device.createBuffer({ data: changes, usage: Buffer.STORAGE })
      resources.push(changesBuffer)
      const groups = Math.ceil(changes.length / 6) // Two 32-point words per workgroup.
      const x = Math.min(groups, device.limits.maxComputeWorkgroupsPerDimension)
      const encoder = device.createCommandEncoder()
      resources.push(encoder)
      const pass = encoder.beginComputePass({})
      try {
        this.kernel.dispatch(pass, { x, y: Math.ceil(groups / x), bindings: { points, changes: changesBuffer } })
      } finally { pass.end() }
      device.submit(encoder.finish())
    } finally {
      for (const resource of resources) resource.destroy()
    }
  }

  public destroy (): void {
    this.kernel?.destroy()
  }
}
