import { Buffer, type Device } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph/api'
import type { GraphConfigInterface } from '@/graph/config'
import { type GraphData, LinkArrowPosition } from '@/graph/modules/GraphData'
import { updateStyleBuffer } from '../Shared/style-buffer'
import { assertStorageSize } from '../Shared/compute'
import { changedHighlightWords, HighlightMask } from '../Shared/highlight-mask'
import { captureSizes, type SizeValues } from '../../size-transition'
import records from '../../style-records.wgsl?raw'
import updateHighlights from './highlight-links.wgsl?raw'
import updateColors from './update-colors.wgsl?raw'
import updateStyleFlags from './update-style-flags.wgsl?raw'
import updateWidths from './update-widths.wgsl?raw'

export const linkStride = 8
const patternMask = 3
const arrowFlag = 4
const greyedFlag = 8
const targetFlag = 16
const missingEndpoint = 0xffffffff

type LinkRgb = [number, number, number]
const laneSources = { colors: updateColors, widths: updateWidths, highlights: updateHighlights, styleFlags: updateStyleFlags }
type LinkLane = keyof typeof laneSources
type UniformLinkRgb = { rgb: LinkRgb; inheritedChannels: number; explicitChannels: number }

/** Borrowed link records and the applied topology they describe. */
export type LabelLinkSource = { buffer: Buffer; count: number; topologyRevision: number }

function matchUniformRgb (uniform: UniformLinkRgb, defaults: readonly number[], index: number, channel: number, color: number): boolean {
  const inherited = Number.isNaN(color)
  const resolved = Math.fround(inherited ? defaults[channel]! : color)
  if (index === 0) uniform.rgb[channel] = resolved
  else if (uniform.rgb[channel] !== resolved) return false
  if (inherited) uniform.inheritedChannels |= 1 << channel
  else uniform.explicitChannels |= 1 << channel
  return true
}

function arrowFlags (data: GraphData, config: GraphConfigInterface, index: number): number {
  if (!(data.linkArrowOverrides?.[index] ?? config.linkDefaultArrows)) return 0
  return data.getResolvedLinkArrowPosition(index) === LinkArrowPosition.Target ? arrowFlag | targetFlag : arrowFlag
}

/** Pack endpoints, raw width, stroke flags and raw RGBA. NaN channels follow live defaults. */
function packLinks (data: GraphData, config: GraphConfigInterface, highlights?: HighlightMask): {
  edges: Float32Array;
  hasOnlySolidLinks: boolean;
  hasTargetArrows: boolean;
  uniform?: UniformLinkRgb;
} {
  const linkCount = data.linksNumber ?? 0
  const edges = new Float32Array(linkCount * linkStride)
  // Write integer fields in the same Link record without rounding point indices above 2^24.
  const words = new Uint32Array(edges.buffer)
  const defaultColor = data.linkDefaultRgba
  const uniform: UniformLinkRgb = { rgb: [0, 0, 0], inheritedChannels: 0, explicitChannels: 0 }
  let hasOnlySolidLinks = true
  let hasTargetArrows = false
  let sameRgb = linkCount > 0
  for (let i = 0; i < linkCount; i++) {
    const at = i * linkStride
    const source = data.links?.[2 * i] ?? -1
    const target = data.links?.[2 * i + 1] ?? -1
    words[at] = Number.isInteger(source) && source >= 0 && source < missingEndpoint ? source : missingEndpoint
    words[at + 1] = Number.isInteger(target) && target >= 0 && target < missingEndpoint ? target : missingEndpoint
    edges[at + 2] = data.linkWidths?.[i] ?? NaN
    const style = (data.linkStyles?.[i] ?? 0) | arrowFlags(data, config, i)
    if (style & targetFlag) hasTargetArrows = true
    words[at + 3] = style + (highlights?.isGreyed(i) ? greyedFlag : 0)
    if (style !== 0) hasOnlySolidLinks = false
    sameRgb &&= hasOnlySolidLinks
    for (let ch = 0; ch < 4; ch++) {
      const color = data.linkColors?.[4 * i + ch] ?? NaN
      edges[at + 4 + ch] = color
      if (sameRgb && ch < 3) sameRgb = matchUniformRgb(uniform, defaultColor, i, ch, color)
    }
  }
  return { edges, hasOnlySolidLinks, hasTargetArrows, uniform: sameRgb ? uniform : undefined }
}

/** Link records are shared by canvas, host, picking and sampling passes. */
export class Lines {
  public buffer?: Buffer
  public count = 0
  public hasOnlySolidLinks = false
  public hasTargetArrows = false
  public widths: SizeValues = 0
  private uniform?: UniformLinkRgb
  private appliedTopologyRevision?: number
  private appliedPointCount = 0
  private highlightMask?: HighlightMask
  private readonly laneKernels: Partial<Record<LinkLane, Kernel>> = {}

  public constructor (private readonly device: Device, private readonly trackSizes: boolean) {}

  public get uniformRgb (): LinkRgb | undefined {
    return this.uniform?.rgb
  }

  public get topologyRevision (): number | undefined {
    return this.appliedTopologyRevision
  }

  /** Keep the solid-link shortcut only while inherited and explicit channels agree. */
  public updateDefaultColor (color: readonly number[]): void {
    const uniform = this.uniform
    if (!uniform?.inheritedChannels) return
    for (let channel = 0; channel < 3; channel++) {
      const bit = 1 << channel
      if (!(uniform.inheritedChannels & bit)) continue
      const next = Math.fround(color[channel]!)
      if ((uniform.explicitChannels & bit) && uniform.rgb[channel] !== next) {
        this.uniform = undefined
        return
      }
      uniform.rgb[channel] = next
    }
  }

  public validateCapacity (count: number): void {
    assertStorageSize(this.device, Math.max(1, count) * linkStride * Float32Array.BYTES_PER_ELEMENT, 'cosmos-link-style')
  }

  public matchesTopology (topologyRevision: number, pointCount: number): boolean {
    return topologyRevision === this.appliedTopologyRevision && pointCount === this.appliedPointCount
  }

  public getLabelSource (topologyRevision: number, pointCount: number): LabelLinkSource | undefined {
    if (!this.matchesTopology(topologyRevision, pointCount) || !this.buffer || !this.count) return undefined
    return { buffer: this.buffer, count: this.count, topologyRevision }
  }

  public update (data: GraphData, config: GraphConfigInterface, retainPrevious: boolean): void {
    const count = data.linksNumber ?? 0
    const indices = config.highlightedLinkIndices
    const highlights = count && indices !== undefined ? new HighlightMask(count, indices) : undefined
    const { edges, hasOnlySolidLinks, hasTargetArrows, uniform } = packLinks(data, config, highlights)
    const widths = this.trackSizes ? captureSizes(count, i => edges[i * linkStride + 2]!) : 0
    const old = retainPrevious ? undefined : this.buffer
    const next = updateStyleBuffer(this.device, old, edges, 'cosmos-link-style', linkStride * 4)
    if (old !== next) old?.destroy()
    this.buffer = next
    this.count = count
    this.appliedTopologyRevision = data.linkTopologyRevision
    this.appliedPointCount = data.pointsNumber ?? 0
    this.widths = widths
    this.hasOnlySolidLinks = hasOnlySolidLinks
    this.hasTargetArrows = hasTargetArrows
    this.uniform = uniform
    this.highlightMask = highlights
  }

  /** Patch the greyed flags of the resident target and report whether membership changed. */
  public updateHighlights (indices?: readonly number[]): boolean {
    if (!this.buffer || !this.count || (indices === undefined && !this.highlightMask)) return false
    const next = indices === undefined ? undefined : new HighlightMask(this.count, indices)
    const changes = changedHighlightWords(next, this.highlightMask)
    if (changes.length) this.patchLane('highlights', changes, false)
    this.highlightMask = next
    return changes.length > 0
  }

  /** Refresh flags for displayed link slots that still exist in the pending layout. */
  public updateStyleFlags (data: GraphData, config: GraphConfigInterface, patternsChanged: boolean, arrowsChanged: boolean): void {
    const overlap = Math.min(this.count, data.linksNumber ?? 0)
    if (!overlap) return
    const values = new Uint32Array(overlap + 1)
    values[0] = (patternsChanged ? patternMask : 0) | (arrowsChanged ? arrowFlag | targetFlag : 0)
    // Restoring the solid-link shortcut requires replacing both lanes on every displayed link.
    let hasOnlySolidLinks = this.hasOnlySolidLinks || (overlap === this.count && patternsChanged && arrowsChanged)
    let hasTargetArrows = this.hasTargetArrows && (!arrowsChanged || overlap < this.count)
    for (let i = 0; i < overlap; i++) {
      const pattern = patternsChanged ? data.linkStyles?.[i] ?? 0 : 0
      const arrow = arrowsChanged ? arrowFlags(data, config, i) : 0
      if (arrow & targetFlag) hasTargetArrows = true
      const flags = pattern | arrow
      values[i + 1] = flags
      hasOnlySolidLinks &&= flags === 0
    }
    this.patchLane('styleFlags', values, false)
    this.hasOnlySolidLinks = hasOnlySolidLinks
    this.hasTargetArrows = hasTargetArrows
  }

  /** Patch only the width lane. An animation may need a GPU copy of the old target before this write. */
  public updateWidths (data: GraphData, snapshot: boolean): Buffer | undefined {
    const raw = captureSizes(this.count, i => data.linkWidths?.[i] ?? NaN)
    const values = typeof raw === 'number' ? new Float32Array(this.count).fill(raw) : raw
    const previous = this.patchLane('widths', values, snapshot)
    if (this.trackSizes) this.widths = raw
    return previous
  }

  /** Patch only RGBA, retaining raw defaults and refreshing the solid-link uniform color. */
  public updateColors (data: GraphData, snapshot: boolean): Buffer | undefined {
    const colorCount = this.count * 4
    const colors = data.linkColors?.length === colorCount ? data.linkColors : new Float32Array(colorCount).fill(NaN)
    const uniform: UniformLinkRgb = { rgb: [0, 0, 0], inheritedChannels: 0, explicitChannels: 0 }
    const defaults = data.linkDefaultRgba
    let sameRgb = this.hasOnlySolidLinks && this.count > 0
    for (let i = 0; i < this.count && sameRgb; i++) {
      for (let ch = 0; ch < 3 && sameRgb; ch++) sameRgb = matchUniformRgb(uniform, defaults, i, ch, colors[i * 4 + ch]!)
    }

    const previous = this.patchLane('colors', colors, snapshot)
    this.uniform = sameRgb ? uniform : undefined
    return previous
  }

  public destroy (): void {
    for (const kernel of Object.values(this.laneKernels)) kernel.destroy()
    this.buffer?.destroy()
    this.appliedTopologyRevision = undefined
    this.highlightMask = undefined
    this.widths = 0
  }

  private patchLane (lane: LinkLane, values: Float32Array | Uint32Array, snapshot: boolean): Buffer | undefined {
    if (!this.count && !snapshot) return undefined
    const target = this.buffer!
    const device = this.device
    let previous: Buffer | undefined
    let input: Buffer | undefined
    const encoder = device.createCommandEncoder()
    try {
      if (snapshot) {
        const size = Math.max(1, this.count) * linkStride * Float32Array.BYTES_PER_ELEMENT
        previous = device.createBuffer({ byteLength: size, usage: Buffer.STORAGE | Buffer.COPY_DST })
        encoder.copyBufferToBuffer({ sourceBuffer: target, destinationBuffer: previous, size })
      }
      if (this.count > 0) {
        const kernel = this.laneKernels[lane] ??= new Kernel(device, {
          id: `cosmos-update-link-${lane}`,
          source: records + laneSources[lane],
          shaderLayout: {
            bindings: [
              { name: 'links', type: 'storage', group: 0, location: 0 },
              { name: lane, type: 'read-only-storage', group: 0, location: 1 },
            ],
          },
        })
        input = device.createBuffer({ id: `cosmos-link-${lane}`, data: values, usage: Buffer.STORAGE })
        const count = lane === 'styleFlags' ? values.length - 1 : this.count
        // The highlight pass uses one invocation per bit in each changed word.
        const groups = lane === 'highlights' ? Math.ceil(values.length / 6) : Math.ceil(count / 64)
        const x = Math.min(groups, device.limits.maxComputeWorkgroupsPerDimension)
        const pass = encoder.beginComputePass({})
        try {
          kernel.dispatch(pass, { x, y: Math.ceil(groups / x), bindings: { links: target, [lane]: input } })
        } finally { pass.end() }
      }
      device.submit(encoder.finish())
      return previous
    } catch (e) {
      previous?.destroy()
      throw e
    } finally {
      input?.destroy()
      encoder.destroy()
    }
  }
}
