import { Buffer, type BindingDeclaration, type Device } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph/api'
import type { GraphConfigInterface } from '@/graph/config'
import { defaultConfigValues } from '@/graph/variables'
import { linkStride, type LabelLinkSource } from '@/graph/webgpu/modules/Lines'
import { storageLimit, workgroupGrid } from '@/graph/webgpu/modules/Shared/compute'
import { getOriginRelativeProjection } from './host-view-uniforms'
import type { GraphView } from './renderer'
import type { PointPositionBuffer } from './simulation'
import records from './style-records.wgsl?raw'
import source from './label-sampling.wgsl?raw'

type Samples = ReadonlyMap<number, readonly [number, number, number]>
type SamplingView = Pick<GraphView, 'x' | 'y' | 'width' | 'height' | 'scale' | 'pointProjection'>
type PointSamplingConfig = Pick<GraphConfigInterface, 'pointSamplingDistance'>
type LinkSamplingConfig = Pick<GraphConfigInterface,
  'linkSamplingDistance' | 'curvedLinks' | 'curvedLinkSegments' | 'curvedLinkWeight' | 'curvedLinkControlPointDistance'>
type Cache = { revision: number; pending: boolean; cols: number; rows: number; key?: string; entries: Samples }
type SamplingInput = {
  positions: PointPositionBuffer;
  view: SamplingView;
  count: number;
  spacing: number;
  links?: { buffer: Buffer; bend: number };
  order?: Uint32Array;
}

const emptySample: Samples = new Map()

function samplingDistance (view: SamplingView, configured: number | undefined, fallback: number): number {
  return (configured ?? Math.min(view.width, view.height) / 2) || fallback
}

function discardSample (cache: Cache): void {
  cache.revision++
  cache.key = undefined
  cache.entries = emptySample
}

/** Return completed screen-grid samples immediately and coalesce reads while the GPU is busy. */
export class LabelSampling {
  private readonly select: Kernel
  private readonly gather: Kernel
  private emptyLinks?: Buffer
  private orderBuffer?: Buffer
  private pointOrder?: Uint32Array
  private linkTopologyRevision?: number
  private isDestroyed = false
  private readonly points: Cache = { revision: 0, pending: false, cols: 0, rows: 0, entries: emptySample }
  private readonly links: Cache = { revision: 0, pending: false, cols: 0, rows: 0, entries: emptySample }

  public constructor (private readonly device: Device) {
    const bindings: BindingDeclaration[] = [
      { name: 'points', type: 'read-only-storage', location: 0, group: 0 },
      { name: 'edges', type: 'read-only-storage', location: 1, group: 0 },
      { name: 'winners', type: 'storage', location: 2, group: 0 },
      { name: 'result', type: 'storage', location: 3, group: 0 },
      { name: 'view', type: 'uniform', location: 4, group: 0 },
      { name: 'drawOrder', type: 'read-only-storage', location: 5, group: 0 },
    ]
    const shader = records + source
    this.select = new Kernel(device, {
      source: shader, entryPoint: 'selectCells', shaderLayout: { bindings: bindings.filter(binding => binding.name !== 'result') },
    })
    try {
      this.gather = new Kernel(device, { source: shader, entryPoint: 'gatherCells', shaderLayout: { bindings } })
    } catch (error) {
      this.select.destroy()
      throw error
    }
  }

  /** Discard samples after a successful replacement of the live positions. */
  public invalidatePositions (): void {
    discardSample(this.points)
    discardSample(this.links)
  }

  public samplePoints (positions: PointPositionBuffer, view: SamplingView, order: Uint32Array | undefined | null, config: PointSamplingConfig): Samples {
    if (order === null) return emptySample
    if (order !== this.pointOrder) {
      this.pointOrder = order
      this.orderBuffer?.destroy()
      this.orderBuffer = undefined
      discardSample(this.points)
    }
    const spacing = samplingDistance(view, config.pointSamplingDistance, defaultConfigValues.pointSamplingDistance)
    return this.sample(this.points, { positions, view, count: positions.count, spacing, order })
  }

  public sampleLinks (positions: PointPositionBuffer, view: SamplingView, links: LabelLinkSource | undefined, config: LinkSamplingConfig): Samples {
    if (links?.topologyRevision !== this.linkTopologyRevision) {
      this.linkTopologyRevision = links?.topologyRevision
      discardSample(this.links)
    }
    if (!links) return emptySample
    const { curvedLinks, curvedLinkSegments, curvedLinkWeight, curvedLinkControlPointDistance } = config
    const bend = curvedLinks && curvedLinkSegments > 1 ? curvedLinkControlPointDistance * curvedLinkWeight / (1 + curvedLinkWeight) : 0
    const spacing = samplingDistance(view, config.linkSamplingDistance, defaultConfigValues.linkSamplingDistance)
    return this.sample(this.links, { positions, view, count: links.count, spacing, links: { buffer: links.buffer, bend } })
  }

  public destroy (): void {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.invalidatePositions()
    this.emptyLinks?.destroy()
    this.orderBuffer?.destroy()
    this.select.destroy()
    this.gather.destroy()
    this.linkTopologyRevision = undefined
    this.pointOrder = undefined
  }

  private sample (cache: Cache, input: SamplingInput): Samples {
    const { positions, view, spacing, count, links } = input
    const cols = Math.ceil(view.width / spacing)
    const rows = Math.ceil(view.height / spacing)
    if (cache.cols !== cols || cache.rows !== rows) {
      cache.cols = cols
      cache.rows = rows
      discardSample(cache)
    }
    if (this.isDestroyed || this.device.isLost || !count || !(cols > 0 && rows > 0) || cols * rows * 16 > storageLimit(this.device)) return emptySample
    const projection = getOriginRelativeProjection(view)
    const key = [positions.version, ...projection.origin, ...projection.translation, view.scale, view.width, view.height, links?.bend].join('/')
    if (!cache.pending && cache.key !== key) {
      const { revision } = cache
      const isCurrent = (): boolean => cache.revision === revision && !this.isDestroyed && !this.device.isLost
      cache.pending = true
      this.read(input, cols, rows, projection).then(entries => {
        if (isCurrent()) {
          cache.entries = entries
          cache.key = key
        }
      }).catch(error => {
        if (isCurrent()) console.error(error)
      }).finally(() => { cache.pending = false })
    }
    return cache.entries
  }

  private async read (
    { positions, view, count, links, order }: SamplingInput, cols: number, rows: number,
    { translation, origin }: ReturnType<typeof getOriginRelativeProjection>
  ): Promise<Samples> {
    const data = new Float32Array([...translation, view.width, view.height, 0, 0, 0, 0, view.scale, links?.bend ?? 0, 0, 0, ...origin, 0, 0])
    const words = new Uint32Array(data.buffer)
    words.set([cols, rows, count, Number(!!links)], 4)
    words.set([Number(!!order), positions.count], 10)
    const resources: Array<{ destroy(): void }> = []
    try {
      if (!links) this.emptyLinks ??= this.device.createBuffer({ byteLength: linkStride * Float32Array.BYTES_PER_ELEMENT, usage: Buffer.STORAGE })
      if (order) this.orderBuffer ??= this.device.createBuffer({ id: 'cosmos-label-point-order', data: order, usage: Buffer.STORAGE })
      const winners = this.device.createBuffer({ byteLength: cols * rows * 4, usage: Buffer.STORAGE })
      resources.push(winners)
      const result = this.device.createBuffer({ id: 'cosmos-label-results', byteLength: cols * rows * 16, usage: Buffer.STORAGE | Buffer.COPY_SRC })
      resources.push(result)
      const uniform = this.device.createBuffer({ data, usage: Buffer.UNIFORM })
      resources.push(uniform)
      const bindings = {
        points: positions.buffer,
        edges: links?.buffer ?? this.emptyLinks!,
        winners,
        view: uniform,
        drawOrder: order ? this.orderBuffer! : positions.buffer,
      }
      const encoder = this.device.createCommandEncoder()
      resources.push(encoder)
      const pass = encoder.beginComputePass({})
      try {
        const limit = this.device.limits.maxComputeWorkgroupsPerDimension
        this.select.dispatch(pass, { bindings, ...workgroupGrid(Math.ceil(count / 64), limit) })
        this.gather.dispatch(pass, { bindings: { ...bindings, result }, ...workgroupGrid(Math.ceil(cols * rows / 64), limit) })
      } finally { pass.end() }
      this.device.submit(encoder.finish())
      const bytes = await result.readAsync()
      const ids = new Uint32Array(bytes.buffer, bytes.byteOffset, cols * rows * 4)
      const values = new Float32Array(bytes.buffer, bytes.byteOffset, ids.length)
      const entries = new Map<number, readonly [number, number, number]>()
      for (let i = 0; i < ids.length; i += 4) {
        if (ids[i]) entries.set(ids[i]! - 1, [values[i + 1]!, values[i + 2]!, values[i + 3]!])
      }
      return entries
    } finally { for (const resource of resources) resource.destroy() }
  }
}
