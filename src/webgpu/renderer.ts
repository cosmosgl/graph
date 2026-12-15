import {
  Buffer, Texture, type Bindings, type Device, type Fence, type Framebuffer, type RenderPass, type ShaderLayout,
  type TextureFormatColor, type TextureFormatDepthStencil, type VertexArray,
} from '@luma.gl/core'
import type { WebGPUDevice } from '@luma.gl/core/webgpu'
import { RenderKernel } from '@luma.gl/graph/api'
import type { GraphConfig, GraphConfigInterface } from '@/graph/config'
import { clamp, getRgbaColor, rgbToBrightness } from '@/graph/helper'
import type { GraphDrawOptions } from '@/graph/host-rendering'
import type { GraphData } from '@/graph/modules/GraphData'
import { PICKING_WINDOW_SIZE } from '@/graph/modules/Points/picking-constants'
import { getPickingBufferSize, getPickingWindow, resolveNearestPickedPoint, type PickingWindow } from '@/graph/modules/Points/picking-utils'
import type { SelectionArea } from '@/graph/modules/Points/selection-area'
import { ensureVec2 } from '@/graph/modules/Shared/uniform-utils'
import { getStyleDefaultChanges, StyleDefaultChange } from '@/graph/style-default-changes'
import { defaultConfigValues, focusedPointRingOpacity, hoveredPointRingOpacity } from '@/graph/variables'
import { Lines } from '@/graph/webgpu/modules/Lines'
import { assertStorageSize, storageLimit } from '@/graph/webgpu/modules/Shared/compute'
import { updateStyleBuffer } from '@/graph/webgpu/modules/Shared/style-buffer'
import {
  defaultPointStyleIds, hasOnlyDefaultPointStyles, outlineColor, Points, pointStride, shadeDirection, type PointChannels,
} from '@/graph/webgpu/modules/Points'
import { estimateOpaqueArea } from '@/graph/webgpu/modules/Points/occlusion'
import { AreaSelection, type AreaSelectionView } from '@/graph/webgpu/modules/Points/area-selection'
import { interruptedPointTable, readPointStyle } from '@/graph/webgpu/modules/Points/style-table'
import { PointHighlightMask, writeChangedRange } from '@/graph/webgpu/modules/Points/highlights'
import applePointCoordinates from '@/graph/webgpu/modules/Points/apple-point-coordinates.wgsl?raw'
import shapes from '@/graph/webgpu/modules/Points/point-shapes.wgsl?raw'
import points from '@/graph/webgpu/modules/Points/draw-points.wgsl?raw'
import pointRings from '@/graph/webgpu/modules/Points/draw-highlighted.wgsl?raw'
import pickWindow from '@/graph/webgpu/modules/Points/pick-window.wgsl?raw'
import links from '@/graph/webgpu/modules/Lines/draw-links.wgsl?raw'
import { LinkTransitionChannel, PointTransitionChannel, StyleTransition } from './style-transition'
import { captureSizes, displayedSize, sizeAt, type SizeValues } from './size-transition'
import { getOriginRelativeProjection, HostViewUniforms } from './host-view-uniforms'
import { LabelSampling } from './label-sampling'
import { PointerCandidates } from './pointer-candidates'
import type { PointPositionBuffer } from './simulation'
import records from './style-records.wgsl?raw'
import common from './draw-common.wgsl?raw'

export interface GraphView {
  width: number;
  height: number;
  pixelRatio: number;
  scale: number;
  /** Translation in CSS pixels. Screen coordinates are (x + worldX * scale, y - worldY * scale). */
  x: number;
  y: number;
  hoveredPoint?: number;
  hostHoveredPoint?: number;
  hoveredLink?: number;
  /** Eased interpolation factor supplied by the Graph animation clock. */
  styleProgress?: number;
  /** Retained position-transition source. Absent destination slots may still be visible here. */
  previousPositions?: Buffer;
  /** Shared Zoom projection from normalized world positions to clip space. */
  pointProjection?: {
    origin: readonly [number, number];
    transform: readonly [number, number, number, number]; // x/y scale and x/y translation
  };
}

export function getWebGPUCanvasBitmapSize (width: number, height: number, pixelRatio: number): [number, number] {
  return [Math.max(1, Math.round(width * pixelRatio)), Math.max(1, Math.round(height * pixelRatio))]
}

export type GraphPick =
  | { kind: 'point'; index: number; position: [number, number] }
  | { kind: 'link'; index: number }

type Rgba = [number, number, number, number]
type PositionSource = { buffer: Buffer; pointCount: number }
type DrawKind = 'point' | 'pointRing' | 'pointerPoint' | 'link' | 'solidLink' | 'uniformRgbLink'
type CoverageMode = 'none' | 'mark' | 'test' | 'pointCore' | 'pointFringe'
type PreviousStyles = {
  points?: Buffer; links?: Buffer;
  pointCount: number; linkCount: number;
  pointSizes: SizeValues; linkWidths: SizeValues;
  pointAnimation: number; linkAnimation: number;
}

export type AnimatedPointChannels = Required<Pick<PointChannels, 'colors' | 'sizes' | 'strokeColors' | 'strokeWidths'>>
export type AnimatedLinkChannels = { colors: boolean; widths: boolean }

const pointTransitionChannels: Record<keyof AnimatedPointChannels, PointTransitionChannel> = {
  colors: PointTransitionChannel.Color,
  sizes: PointTransitionChannel.Size,
  strokeColors: PointTransitionChannel.StrokeColor,
  strokeWidths: PointTransitionChannel.StrokeWidth,
}
const linkTransitionChannels: Record<keyof AnimatedLinkChannels, LinkTransitionChannel> = {
  colors: LinkTransitionChannel.Color, widths: LinkTransitionChannel.Width,
}

function transitionMask<K extends string> (channels: Record<K, number>, selected?: Record<K, boolean>): number {
  if (!selected) return 0
  let mask = 0
  for (const channel of Object.keys(channels) as K[]) {
    if (selected[channel]) mask |= channels[channel]
  }
  return mask
}

type StyleUpdate = {
  animate?: boolean;
  previousProgress?: number;
  /** Supplying either channel selection limits animation to the named lanes. */
  animatePointChannels?: AnimatedPointChannels;
  animateLinkChannels?: AnimatedLinkChannels;
  animatePointSizes?: boolean;
  animateLinkWidths?: boolean;
  continueTransition?: boolean;
  dropPointTransition?: boolean;
  dropLinkTransition?: boolean;
  linkWidthsOnly?: boolean;
  linkColorsOnly?: boolean;
  linkRecordsOnly?: boolean;
  pointChannels?: PointChannels;
  outlinedPoints?: ReadonlySet<number>;
}
type EncodeOptions = {
  draw?: GraphDrawOptions;
  hostPass?: boolean;
  linkPickPixel?: [number, number];
  fragmentOffset?: readonly [number, number];
  coverLinks?: boolean;
  candidates?: PointerCandidates;
  position?: PositionSource;
  coverPoints?: boolean;
}
const packedLinkDefaults = StyleDefaultChange.LinkStyle | StyleDefaultChange.LinkArrows
const linkPickConfigKeys = [
  'renderLinks', 'linkWidthScale', 'scaleLinksOnZoom', 'linkArrowsSizeScale',
  'curvedLinks', 'curvedLinkSegments', 'curvedLinkWeight', 'curvedLinkControlPointDistance',
  'linkOpacity', 'linkBlending', 'linkGreyoutOpacity', 'linkVisibilityDistanceRange', 'linkVisibilityMinTransparency',
  'hoveredLinkWidthIncrease', 'focusedLinkIndex', 'focusedLinkWidthIncrease',
] as const satisfies readonly (keyof GraphConfigInterface)[]

const layout: ShaderLayout = {
  attributes: [],
  bindings: [
    { name: 'params', type: 'uniform', group: 0, location: 0 },
    { name: 'positions', type: 'read-only-storage', group: 0, location: 1 },
    { name: 'points', type: 'read-only-storage', group: 0, location: 2 },
    { name: 'links', type: 'read-only-storage', group: 0, location: 3 },
    { name: 'pointOrder', type: 'read-only-storage', group: 0, location: 4 },
    { name: 'atlas', type: 'texture', sampleType: 'float', viewDimension: '2d', group: 0, location: 5 },
    { name: 'atlasSampler', type: 'sampler', samplerType: 'filtering', group: 0, location: 6 },
    { name: 'previousPoints', type: 'read-only-storage', group: 0, location: 7 },
    { name: 'previousLinks', type: 'read-only-storage', group: 0, location: 8 },
    { name: 'previousPositions', type: 'read-only-storage', group: 0, location: 9 },
    { name: 'atlasCoords', type: 'texture', sampleType: 'unfilterable-float', viewDimension: '2d', group: 0, location: 11 },
  ],
}

const compactLayout: ShaderLayout = {
  ...layout,
  bindings: [...layout.bindings!, { name: 'pickOrder', type: 'read-only-storage', group: 0, location: 10 }],
}

// Host commands may outlive their view uniform page. Both sprites and rings need
// live membership by ID, including ring IDs from views recorded before a change.
const hostPointLayout: ShaderLayout = {
  ...layout,
  bindings: [...layout.bindings!, { name: 'hostHighlights', type: 'read-only-storage', group: 0, location: 10 }],
}
const hostGreyout = `
@group(0) @binding(10) var<storage, read> hostHighlights: array<u32>;
fn pointGreyed(id: u32, immediate: bool) -> bool {
  return (hostHighlights[id >> 5u] & (1u << (id & 31u))) != 0u;
}`
const canvasGreyout = 'fn pointGreyed(id: u32, immediate: bool) -> bool { return immediate; }'

const pointReads = readPointStyle('readCurrentPoint', 'points') + readPointStyle('readPreviousPoint', 'previousPoints')
const pointShader = [records, common, pointReads, shapes, applePointCoordinates, points].join('\n')
const pointRingShader = [records, common, pointReads, pointRings].join('\n')
const linkShader = [records, common, pointReads, links].join('\n')
const pointerShader = [`const pickWindowSize = ${PICKING_WINDOW_SIZE}.0;`, records, common, pointReads, pickWindow].join('\n')
const noColor: Rgba = [0, 0, 0, -1]
const transparent: Rgba = [0, 0, 0, 0]
const pickBytesPerRow = 256 // WebGPU aligns rows in a texture-to-buffer copy.
const viewUniformBytes = 27 * 16

/** The point window stores ID and world position together. The final row stores the link ID. */
function readPointerPick (bytes: Uint8Array, window: PickingWindow): GraphPick | null {
  const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT)
  const rowStride = pickBytesPerRow / Float32Array.BYTES_PER_ELEMENT
  const rowWidth = PICKING_WINDOW_SIZE * 4
  const pixels = new Float32Array(PICKING_WINDOW_SIZE * rowWidth)
  for (let y = 0; y < PICKING_WINDOW_SIZE; y++) {
    // The shared nearest-sample rule scans bottom-up; texture copies read top-down.
    const row = (PICKING_WINDOW_SIZE - 1 - y) * rowStride
    pixels.set(samples.subarray(row, row + rowWidth), y * rowWidth)
    for (let x = 0; x < PICKING_WINDOW_SIZE; x++) {
      // A cleared sample is zero; the nearest-sample helper uses -1 for a miss.
      const offset = y * rowWidth + 4 * x
      pixels[offset] = pixels[offset]! - 1
    }
  }
  const point = resolveNearestPickedPoint(pixels, window.centerX - window.x, window.centerY - window.y)
  if (point) return { kind: 'point', index: point.index, position: point.position }
  const linkIndex = samples[PICKING_WINDOW_SIZE * rowStride]! - 1
  return linkIndex < 0 ? null : { kind: 'link', index: linkIndex }
}

export class GraphRenderer {
  private uniforms!: Buffer
  private vertices!: VertexArray
  private pickTexture!: Texture
  private pickFramebuffer!: Framebuffer
  private readonly points: Points
  private readonly linkSource: string
  private readonly pointSource: string
  private pointerCandidates?: PointerCandidates
  private labelSampling?: LabelSampling
  private areaSelection?: AreaSelection
  private pointBuffer?: Buffer
  private readonly styleIds = new WeakMap<Buffer, Uint32Array>()
  private readonly lines: Lines
  private orderBuffer?: Buffer
  private hostHighlights?: Buffer
  private highlightMask?: PointHighlightMask
  private outlinedPoints: ReadonlySet<number> = new Set()
  private order?: Uint32Array
  private baseOrder?: Uint32Array
  private pointSizes: SizeValues = 0
  private hasPackedPointStyleInvalidation = true
  private pendingPackedDefaults = 0
  private opaquePointArea = 0
  private previous?: PreviousStyles
  private interpolation: StyleTransition
  private pointCount = 0
  private pickRevision = 0
  private frameFence?: Fence
  private isDisposed = false
  private transparentBackground: Rgba = transparent
  private greyoutColor: Rgba = transparent
  private greyoutTarget: [number, number, number] = [0.2, 0.2, 0.2]
  private hoverColor: Rgba = noColor
  private hoverRing: Rgba = transparent
  private focusRing: Rgba = transparent
  private outlineRing: Rgba = transparent
  private kernels = new Map<string, RenderKernel>()
  private readonly hostUniforms: HostViewUniforms

  public constructor (
    private device: Device,
    private data: GraphData,
    private config: GraphConfigInterface,
    private positionSource: () => PointPositionBuffer | undefined,
    private readonly options: { ownsCanvas?: boolean; trackSizes?: boolean } = {}
  ) {
    this.points = new Points(device)
    this.lines = new Lines(device, !!options.trackSizes)
    this.hostUniforms = new HostViewUniforms(device as WebGPUDevice, viewUniformBytes)
    // Native WebGL point sprites use different subpixel rules on these adapters.
    // Specialize the WGSL once for this device, including host draws and picking.
    this.pointSource = [
      `const applePointRaster = ${device.info.gpu === 'apple'};`,
      `const swiftShaderPointRaster = ${device.info.gpuArchitecture === 'swiftshader'};`,
      pointShader,
    ].join('\n')
    this.linkSource = `const swiftShaderQuad = ${device.info.gpuArchitecture === 'swiftshader'};\n${linkShader}`
    this.interpolation = new StyleTransition(device)
    try {
      this.uniforms = device.createBuffer({ id: 'cosmos-view', byteLength: viewUniformBytes, usage: Buffer.UNIFORM | Buffer.COPY_DST })
      this.vertices = device.createVertexArray({ shaderLayout: layout, bufferLayout: [] })
      this.pickTexture = device.createTexture({
        id: 'cosmos-pick', width: PICKING_WINDOW_SIZE, height: PICKING_WINDOW_SIZE + 1, format: 'rgba32float', usage: Texture.RENDER | Texture.COPY_SRC,
      })
      this.pickFramebuffer = device.createFramebuffer({
        colorAttachments: [this.pickTexture], width: this.pickTexture.width, height: this.pickTexture.height,
      })
    } catch (e) {
      this.destroy()
      throw e
    }
  }

  public get isFrameInFlight (): boolean {
    return this.frameFence !== undefined
  }

  public get styleTransitionSource (): object | undefined {
    return this.previous
  }

  /** Endpoint revision of the installed records used by link picking. */
  public get appliedLinkTopologyRevision (): number | undefined {
    return this.lines.topologyRevision
  }

  public isAnimatingPointStyle (channel: keyof AnimatedPointChannels): boolean {
    return ((this.previous?.pointAnimation ?? 0) & pointTransitionChannels[channel]) !== 0
  }

  public isAnimatingLinkStyle (channel: keyof AnimatedLinkChannels): boolean {
    return ((this.previous?.linkAnimation ?? 0) & linkTransitionChannels[channel]) !== 0
  }

  public setImageData (images: ImageData[]): boolean {
    // Keep the accepted list stable if the caller edits and resubmits the same array.
    const submitted = images.slice()
    const previousCount = this.points.imageCount
    if (!this.points.replaceAtlas(submitted)) return false
    this.data.inputImageData = submitted
    this.invalidatePackedPointStyles()
    if (submitted.length !== previousCount) {
      this.opaquePointArea = estimateOpaqueArea(this.data)
      this.invalidateAreaFootprints()
    }
    this.pickRevision++
    return true
  }

  /** Check draw records before the simulation commits. A large styled graph needs its resolved point table to know whether it fits. */
  public withStyleCapacityCheck (
    pointCount: number, linkCount: number, interrupted: boolean, apply: (prepare?: (pointsOnly: boolean) => ReturnType<Points['pack']>) => void
  ): void {
    this.lines.validateCapacity(linkCount)
    assertStorageSize(this.device, pointStride * Float32Array.BYTES_PER_ELEMENT, 'cosmos-point-style')
    const limit = storageLimit(this.device)
    if (interrupted && this.previous?.points && this.pointBuffer && this.pointCount * pointStride * 4 > limit) {
      // The displayed source of the next animation can have more exceptions than either endpoint.
      interruptedPointTable(this.styleIds.get(this.previous.points), this.styleIds.get(this.pointBuffer), this.previous.pointCount, this.pointCount, limit)
    }
    const defaults = hasOnlyDefaultPointStyles(this.data, this.config)
    // Preparation runs after the model has applied the pending channels.
    const prepare = defaults || pointCount * pointStride * 4 > limit
      ? (pointsOnly: boolean): ReturnType<Points['pack']> => this.packPointStyles(pointsOnly, undefined, defaults)
      : undefined
    this.points.withAtlas(this.data.inputImageData, () => apply(prepare))
  }

  /** Upload changed channels after the data model has resolved the pending setters. */
  public update (options: StyleUpdate = {}, prepared?: ReturnType<Points['pack']>): void {
    const samePointCount = this.pointCount === (this.data.pointsNumber ?? 0)
    const sameCounts = samePointCount && this.lines.count === (this.data.linksNumber ?? 0)
    const widthsOnly = !!options.linkWidthsOnly && !!this.lines.buffer && sameCounts
    const colorsOnly = !!options.linkColorsOnly && !!this.lines.buffer && sameCounts
    const linkRecordsOnly = !!options.linkRecordsOnly && !!this.pointBuffer && this.pointCount === this.data.pointsNumber
    const pointChannels = this.pointCount && this.pointBuffer && this.highlightMask && samePointCount ? options.pointChannels : undefined
    const outlined = options.outlinedPoints ?? this.outlinedPoints
    const previous = this.capturePrevious(options, widthsOnly || colorsOnly || linkRecordsOnly, !!pointChannels)
    try {
      if (pointChannels && (prepared || this.styleIds.has(this.pointBuffer!) ||
          (!pointChannels.shapes && hasOnlyDefaultPointStyles(this.data, this.config)))) {
        this.updateAllStyles(previous, true, prepared, outlined)
      } else if (pointChannels) {
        const sizes = pointChannels.sizes && this.options.trackSizes
          ? captureSizes(this.pointCount, i => this.data.pointSizes?.[i] ?? NaN)
          : this.pointSizes
        const source = this.points.updateStyles(this.pointBuffer!, this.data, this.config, pointChannels, previous?.points === this.pointBuffer, outlined)
        if (source && previous) previous.points = source
        this.pointSizes = sizes
        this.outlinedPoints = outlined
        if (pointChannels.colors || pointChannels.sizes) this.opaquePointArea = estimateOpaqueArea(this.data)
      } else if (linkRecordsOnly) {
        this.lines.update(this.data, this.config, !!previous && previous.links === this.lines.buffer)
      } else if (widthsOnly || colorsOnly) {
        const keepSource = !!previous && previous.links === this.lines.buffer
        const source = widthsOnly ? this.lines.updateWidths(this.data, keepSource) : this.lines.updateColors(this.data, keepSource)
        if (source && previous) previous.links = source
      } else {
        this.updateAllStyles(previous, false, prepared)
      }
    } catch (error) {
      if (previous?.points !== this.pointBuffer) previous?.points?.destroy()
      if (previous?.links !== this.lines.buffer) previous?.links?.destroy()
      throw error
    }
    if (previous || !options.continueTransition) {
      this.releasePrevious()
      this.previous = previous
    } else if (options.dropPointTransition || options.dropLinkTransition) {
      this.releasePrevious(!!options.dropPointTransition, !!options.dropLinkTransition)
    }
    this.pickRevision++
  }

  /** The canvas expects a premultiplied clear color. */
  public updateBackgroundColor ([r, g, b, a]: Rgba): void {
    this.transparentBackground = a > 0 ? [r * a, g * a, b * a, a] : transparent
    this.greyoutTarget = rgbToBrightness(r, g, b) >= 0.65
      ? [Math.max(r, 0.8), Math.max(g, 0.8), Math.max(b, 0.8)]
      : [0.2, 0.2, 0.2]
  }

  /** Record packed style invalidation before applying simulation config, which can rebuild synchronously. */
  public recordPackedStyleConfigChanges (previous: GraphConfigInterface): void {
    this.pendingPackedDefaults |= getStyleDefaultChanges(previous, this.config)
  }

  public invalidatePackedPointStyles (): void {
    this.hasPackedPointStyleInvalidation = true
  }

  /** Take pending invalidations so updates queued by callbacks belong to the next upload. */
  public takePackedStyleInvalidation (): { points: boolean; links: boolean; defaults: number } {
    const defaults = this.pendingPackedDefaults
    const invalidation = {
      points: this.hasPackedPointStyleInvalidation || !!(defaults & StyleDefaultChange.PointShape),
      links: !!(defaults & packedLinkDefaults),
      defaults,
    }
    this.hasPackedPointStyleInvalidation = false
    this.pendingPackedDefaults = 0
    return invalidation
  }

  public restorePackedStyleInvalidation (defaults: number): void {
    this.invalidatePackedPointStyles()
    this.pendingPackedDefaults |= defaults
  }

  /** Report refreshed channels and which pointer picks can change. */
  public applyConfigChanges (
    previous: GraphConfigInterface, supplied: GraphConfig, pointChannels: PointChannels,
    linkPicking: { enabled: boolean; hasHoveredLink: boolean },
    withPointShapeRefresh: (refresh: () => void) => void, continueTransition = false
  ): { points: boolean; links: boolean; linkStyle?: boolean; linkArrows?: boolean } {
    if (pointChannels.sizes) this.invalidateAreaFootprints()
    const hoverVisibilityChanged = this.updateConfigColors()
    if (hoverVisibilityChanged) this.pickRevision++
    const { config } = this
    const linkDefaultColorChanged = previous.linkDefaultColor !== config.linkDefaultColor || Array.isArray(supplied.linkDefaultColor)
    // The solid-link shortcut follows live defaults even while draw records await Graph.render().
    if (this.lines.count && linkDefaultColorChanged) this.lines.updateDefaultColor(this.data.linkDefaultRgba)
    const pointShapeChanged = !!(this.pendingPackedDefaults & StyleDefaultChange.PointShape)
    const pointsMatch = this.pointCount === this.data.pointsNumber
    let pointPriorityChanged = false
    if (!this.pointCount || !pointsMatch) {
      // Selection follows the live simulation. Leave the drawing update pending for Graph.render().
      if (pointShapeChanged) {
        this.data.updatePointShape()
        this.invalidateAreaFootprints()
      }
      if (!this.pointCount || !this.data.pointsNumber) return { points: false, links: false }
    } else {
      const outlinedPoints = previous.outlinedPointIndices !== config.outlinedPointIndices || Array.isArray(supplied.outlinedPointIndices)
        ? this.changedOutlines(config.outlinedPointIndices)
        : undefined
      if (pointChannels.colors || pointChannels.sizes || pointShapeChanged || outlinedPoints) {
        const channels = { ...pointChannels, shapes: pointShapeChanged, ringColors: !!outlinedPoints }
        const refresh = (): void => this.refreshPointStyleDefaults(channels, outlinedPoints, continueTransition)
        if (pointShapeChanged) withPointShapeRefresh(refresh)
        else refresh()
      }
      // A failed order write can leave the applied selection active after the config was cleared.
      const refreshHighlights = config.highlightedPointIndices === undefined
        ? this.highlightMask?.isActive
        : previous.highlightedPointIndices !== config.highlightedPointIndices || Array.isArray(supplied.highlightedPointIndices)
      pointPriorityChanged = !!refreshHighlights && this.updatePointHighlights()
      // A color default change refreshes the fill immediately, including during a size transition.
      if (pointChannels.colors && this.previous) this.previous.pointAnimation &= ~PointTransitionChannel.Color
    }
    const linkHighlightsChanged = pointsMatch && (previous.highlightedLinkIndices !== config.highlightedLinkIndices || 'highlightedLinkIndices' in supplied) &&
      this.lines.updateHighlights(config.highlightedLinkIndices)
    const highlightVisibilityChanged = linkHighlightsChanged && config.renderLinks &&
      (!config.linkBlending || Math.fround(config.linkGreyoutOpacity) <= 0)
    const linkDefaultsChanged = this.lines.count > 0 && (linkDefaultColorChanged || previous.linkDefaultWidth !== config.linkDefaultWidth)
    const modelLinkCount = this.data.linksNumber ?? 0
    const canRefreshLinks = this.lines.count === modelLinkCount || Math.min(this.lines.count, modelLinkCount) > 0
    const linkChanges = canRefreshLinks ? this.pendingPackedDefaults & packedLinkDefaults : 0
    if (linkChanges) this.refreshLinkStyleDefaults(linkChanges, continueTransition)
    const linkPickingChanged = linkDefaultsChanged || highlightVisibilityChanged ||
      (this.lines.count > 0 && !!(linkChanges & StyleDefaultChange.LinkArrows))
    if (linkPickingChanged) this.pickRevision++
    return {
      linkStyle: !!(linkChanges & StyleDefaultChange.LinkStyle),
      linkArrows: !!(linkChanges & StyleDefaultChange.LinkArrows),
      points: pointsMatch && (pointPriorityChanged || !!pointChannels.sizes ||
        previous.pointSizeScale !== config.pointSizeScale || previous.scalePointsOnZoom !== config.scalePointsOnZoom),
      links: linkPicking.enabled && this.lines.count > 0 && (linkPickingChanged || (linkPicking.hasHoveredLink && hoverVisibilityChanged) ||
        Array.isArray(supplied.linkVisibilityDistanceRange) || linkPickConfigKeys.some(key => previous[key] !== config[key])),
    }
  }

  public getPointSize (index: number, progress: number): number {
    const previous = this.previous
    const source = previous && (previous.pointAnimation & PointTransitionChannel.Size) ? previous.pointSizes : undefined
    return displayedSize(index, progress, this.pointSizes, source, previous?.pointCount, raw => this.data.resolvePointSize(index, raw))
  }

  public getLinkWidth (index: number, progress: number): number {
    const previous = this.previous
    const source = this.isAnimatingLinkStyle('widths') ? previous?.linkWidths : undefined
    return displayedSize(index, progress, this.lines.widths, source, previous?.linkCount, raw => Number.isNaN(raw) ? this.config.linkDefaultWidth : raw)
  }

  public sampleLabels (kind: 'points' | 'links', view: GraphView): ReturnType<LabelSampling['samplePoints']> | undefined {
    if (this.isDisposed || this.device.isLost) return undefined
    const positions = this.positionSource()
    if (!positions) return undefined

    this.labelSampling ??= new LabelSampling(this.device)
    if (kind === 'points') {
      // The applied order excludes highlight priority; null means it describes another point count.
      const order = positions.count === this.pointCount ? this.baseOrder : null
      return this.labelSampling.samplePoints(positions, view, order, this.config)
    }
    const links = this.lines.getLabelSource(this.data.linkTopologyRevision, positions.count)
    return this.labelSampling.sampleLinks(positions, view, links, this.config)
  }

  public invalidateLabelPositions (): void {
    this.labelSampling?.invalidatePositions()
  }

  /** Start the read synchronously so its buffers and view belong to this request. */
  public selectArea (area: SelectionArea, view: AreaSelectionView, onDispatch: () => void): Promise<number[]> | undefined {
    if (this.isDisposed || this.device.isLost) return undefined
    const [width, height] = view.screenSize
    if (!(width > 0 && height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return undefined
    const source = this.positionSource()
    if (!source || !this.data.pointsNumber) return undefined

    this.areaSelection ??= new AreaSelection(this.device)
    onDispatch()
    return this.areaSelection.select(source.buffer, this.data, this.config, view, area)
  }

  public invalidateAreaFootprints (): void {
    this.areaSelection?.invalidateFootprints()
  }

  public isPointHighlighted (index: number): boolean {
    const mask = this.highlightMask
    return !!mask?.isActive && index >= 0 && index < mask.count && !mask.isGreyed(index)
  }

  public isPointOutlined (index: number): boolean {
    return this.outlinedPoints.has(index)
  }

  /** Refresh the visible mask and report whether the picking order changed. */
  public updatePointHighlights (): boolean {
    if (!this.pointBuffer || !this.orderBuffer || !this.highlightMask || !this.order) return false
    const mask = new PointHighlightMask(this.pointCount, this.config.highlightedPointIndices)
    const host = this.hostHighlights
    const split = mask.splitsOrder || this.highlightMask.splitsOrder
    const changed = host
      ? writeChangedRange(host, mask.words, this.highlightMask.words)
      : split && !mask.sameMembership(this.highlightMask)
    let orderChanged = false
    if (changed && split) {
      try {
        const order = mask.drawOrder(this.baseOrder)
        orderChanged = writeChangedRange(this.orderBuffer, order, this.order)
        if (orderChanged) this.order = order
      } catch (error) {
        try { host?.write(this.highlightMask.words) } catch { /* Preserve the original error on device loss. */ }
        throw error
      }
    }
    // The greyed prefix can change length even when every point keeps its rank.
    this.highlightMask = mask
    if (orderChanged) this.pickRevision++
    return orderChanged
  }

  /** Record into a pass opened on the supplied device. The host owns clearing, ending and submitting. */
  public drawToRenderPass (pass: RenderPass, view: GraphView, options: GraphDrawOptions = {}): void {
    if (this.isDisposed || !this.pointCount) return
    if (pass.device !== this.device) throw new Error('The render pass and Graph must use the same WebGPU device')
    const framebuffer = pass.props.framebuffer ?? this.device.canvasContext?.getCurrentFramebuffer()
    if (!framebuffer) throw new Error('The host pass requires a framebuffer or a canvas context')

    const viewport = pass.getParameters().viewport
    this.encode(pass, framebuffer, view, [0, 0, view.width * view.pixelRatio, view.height * view.pixelRatio], {
      hostPass: true, draw: options, fragmentOffset: viewport && [-viewport[0], -viewport[1]],
    })
  }

  /** Keep at most one automatic canvas frame queued ahead of GPU reads. */
  public trackFrameCompletion (): void {
    if (this.isDisposed || this.device.isLost || this.frameFence) return
    const fence = this.device.createFence()
    this.frameFence = fence
    const release = (): void => {
      if (this.frameFence !== fence) return
      this.frameFence = undefined
      fence.destroy()
    }
    fence.signaled.then(release, release)
  }

  /** Returns whether a render pass was submitted. */
  public draw (view: GraphView, target?: Framebuffer): boolean {
    if (this.isDisposed || this.device.isLost) return false
    const canvasContext = this.device.canvasContext
    if (!target && canvasContext) {
      canvasContext.setDrawingBufferSize(...getWebGPUCanvasBitmapSize(view.width, view.height, view.pixelRatio))
    }
    const framebuffer = target ?? canvasContext?.getCurrentFramebuffer()
    if (!framebuffer) return false
    // External framebuffers and open host passes retain their existing depth.
    // On the owned canvas, dense solid links get first use of opaque coverage.
    const ownsDepth = !!this.options.ownsCanvas && !target && this.config.pointOcclusionCulling && this.config.pointOpacity === 1 &&
      !!framebuffer.depthStencilAttachment && framebuffer.colorAttachments[0]!.texture.samples === 1
    const pixels = framebuffer.width * framebuffer.height
    const coverLinks = ownsDepth && this.config.renderLinks && this.lines.count >= pixels && this.canUseSolidLinks(view)
    const zoom = this.config.scalePointsOnZoom ? view.scale : Math.min(5, Math.max(1, view.scale * 0.01))
    const diameterScale = this.config.pointSizeScale * zoom * view.pixelRatio
    // The 200k-point M3 sweep had a marginal gain at 28 sprite pixels per
    // canvas pixel and a repeatable gain at 47. Sparse clouds keep one draw.
    // At most 2^23 ranks fit distinctly with room for the clear depth.
    const coverPoints = ownsDepth && !coverLinks && !this.highlightMask?.isActive &&
      this.opaquePointArea * diameterScale ** 2 >= 40 * pixels &&
      this.pointCount <= 2 ** 23 && this.pointCount === this.positionSource()?.pointCount
    const pass = this.device.beginRenderPass({
      framebuffer, clearColor: this.transparentBackground, clearDepth: coverLinks || coverPoints ? 1 : false, clearStencil: false,
    })
    try {
      this.encode(pass, framebuffer, view, [0, 0, framebuffer.width, framebuffer.height], { coverLinks, coverPoints })
    } finally { pass.end() }
    this.device.submit()
    if ((view.styleProgress ?? 1) >= 1) this.releasePrevious()
    return true
  }

  /**
   * Null is an empty sample. An invalidated read resolves to undefined.
   * Snapshot reads survive style uploads. Pointer actions validate the layout and installed endpoint revisions at delivery.
   */
  public async pick (
    xCss: number, yCss: number, view: GraphView, pickLinks = true, mode: 'latest' | 'snapshot' = 'latest'
  ): Promise<GraphPick | null | undefined> {
    if (this.isDisposed || this.device.isLost) return undefined
    if (!this.pointCount || xCss < 0 || yCss < 0 || xCss >= view.width || yCss >= view.height) return null
    const revision = this.pickRevision
    const { width, height } = getPickingBufferSize(view.width, view.height)
    const window = getPickingWindow(width, height, xCss, view.height - yCss, view.width, view.height)
    const framebuffer = this.pickFramebuffer
    // The WebGL link index is CSS-resolution and uses lower-left coordinates.
    // Integer mouse y lies on a texel boundary and selects the sample above it.
    const linkPixel: [number, number] = [Math.floor(xCss), Math.max(0, Math.ceil(yCss) - 1)]
    const region: [number, number, number, number] = [window.x, window.y, width, height]
    const position = this.positionSource()
    const candidates = this.findPointerCandidates(view, region, linkPixel, pickLinks, position)
    const pass = this.device.beginRenderPass({ framebuffer, clearColor: transparent, clearDepth: false, clearStencil: false })
    try {
      this.encode(pass, framebuffer, view, region, { draw: { links: pickLinks }, linkPickPixel: linkPixel, candidates, position })
    } finally { pass.end() }
    // Take one snapshot of both passes before another query can overwrite the target.
    const staging = this.device.createBuffer({
      id: 'cosmos-pick-read', byteLength: pickBytesPerRow * framebuffer.height, usage: Buffer.COPY_DST | Buffer.COPY_SRC,
    })
    try {
      this.device.commandEncoder.copyTextureToBuffer({
        sourceTexture: this.pickTexture, destinationBuffer: staging, width: framebuffer.width, height: framebuffer.height, bytesPerRow: pickBytesPerRow,
      })
      this.device.submit()
      const bytes = await staging.readAsync()
      if (this.isDisposed || this.device.isLost || (mode === 'latest' && revision !== this.pickRevision)) return undefined
      return readPointerPick(bytes, window)
    } finally { staging.destroy() }
  }

  public destroy (): void {
    if (this.isDisposed) return
    this.isDisposed = true
    this.frameFence?.destroy()
    this.frameFence = undefined
    this.kernels.forEach(kernel => kernel.destroy())
    this.kernels.clear()
    this.pointerCandidates?.destroy()
    this.labelSampling?.destroy()
    this.labelSampling = undefined
    this.areaSelection?.destroy()
    this.areaSelection = undefined
    this.interpolation.destroy()
    this.releasePrevious()
    this.pickFramebuffer?.destroy()
    this.pickTexture?.destroy()
    this.points.destroy()
    this.highlightMask = undefined
    this.order = this.baseOrder = undefined
    this.pointBuffer?.destroy()
    this.lines.destroy()
    this.orderBuffer?.destroy()
    this.hostHighlights?.destroy()
    this.pointSizes = 0
    this.hostUniforms.destroy()
    this.uniforms?.destroy()
    this.vertices?.destroy()
  }

  private findPointerCandidates (view: GraphView, region: [number, number, number, number], pixel: [number, number],
    pickLinks: boolean, position?: PositionSource): PointerCandidates | undefined {
    const c = this.config
    const projection = view.pointProjection
    const points = Math.min(this.pointCount, position?.pointCount ?? 0)
    const links = pickLinks && c.renderLinks ? this.lines.count : 0
    const count = Math.max(points, links)
    // Transition bounds and curved ribbons stay with the ordinary raster pass.
    if (count < 65536 || count > 0xffffff || (links > 0 && (c.curvedLinks || !c.linkBlending)) || this.previous || view.previousPositions ||
        !projection || !position || !this.pointBuffer || !this.orderBuffer || !this.lines.buffer ||
        Math.ceil(count / 128) > this.device.limits.maxComputeWorkgroupsPerDimension) return undefined
    this.pointerCandidates ??= new PointerCandidates(this.device)
    this.pointerCandidates.select(c, view, projection, region, pixel, points, links,
      position.buffer, this.pointBuffer, this.orderBuffer, this.lines.buffer, this.recordCount(this.pointBuffer), this.points.imageCount)
    return this.pointerCandidates
  }

  private recordCount (buffer: Buffer): number {
    const ids = this.styleIds.get(buffer)
    return ids ? ids.length + 1 : 0
  }

  private changedOutlines (indices?: readonly number[]): ReadonlySet<number> | undefined {
    const next = new Set(indices)
    if (next.size !== this.outlinedPoints.size) return next
    for (const index of next) if (!this.outlinedPoints.has(index)) return next
    return undefined
  }

  private refreshPointStyleDefaults (channels: PointChannels, outlined: ReadonlySet<number> | undefined, continueTransition: boolean): void {
    const previousShapes = this.data.pointShapes
    const shape = StyleDefaultChange.PointShape
    if (channels.shapes) this.pendingPackedDefaults &= ~shape
    try {
      if (channels.shapes) this.data.updatePointShape()
      const hasShapeOverrides = channels.shapes && this.data.inputPointShapes?.length === this.pointCount
      const refreshSharedStyle = !outlined && !hasShapeOverrides && !this.hasPackedPointStyleInvalidation &&
        this.pointBuffer && this.styleIds.get(this.pointBuffer) === defaultPointStyleIds
      const prepared = refreshSharedStyle ? this.packPointStyles(true, undefined, true) : undefined
      this.update({ pointChannels: channels, outlinedPoints: outlined, continueTransition }, prepared)
    } catch (error) {
      if (channels.shapes) {
        this.data.pointShapes = previousShapes
        this.pendingPackedDefaults |= shape
      }
      throw error
    }
    if (channels.shapes) this.invalidateAreaFootprints()
  }

  private refreshLinkStyleDefaults (changes: number, continueTransition: boolean): void {
    const { data } = this
    const { linkStyles, linkArrows } = data
    const patternsChanged = !!(changes & StyleDefaultChange.LinkStyle)
    const arrowsChanged = !!(changes & StyleDefaultChange.LinkArrows)
    this.pendingPackedDefaults &= ~changes
    try {
      if (patternsChanged) data.updateLinkStyles()
      if (arrowsChanged) data.updateArrows()
      if (this.lines.count) {
        if (this.pointCount === data.pointsNumber && this.lines.count === data.linksNumber &&
          this.lines.matchesTopology(data.linkTopologyRevision, this.pointCount)) {
          this.update({ linkRecordsOnly: true, continueTransition })
        } else {
          // Leave the displayed endpoints and their label revision in place until Graph.render().
          this.lines.updateStyleFlags(data, patternsChanged, arrowsChanged)
        }
      }
    } catch (error) {
      data.linkStyles = linkStyles
      data.linkArrows = linkArrows
      this.pendingPackedDefaults |= changes
      throw error
    }
  }

  private packPointStyles (
    pointsOnly: boolean, outlined = pointsOnly ? this.outlinedPoints : undefined, resolvedDefaults = false
  ): ReturnType<Points['pack']> {
    const wasCompact = !!this.pointBuffer && this.styleIds.has(this.pointBuffer)
    const ordering = pointsOnly && this.highlightMask && this.order ? { mask: this.highlightMask, order: this.order } : undefined
    return this.points.pack(this.data, this.config, wasCompact, ordering, outlined, resolvedDefaults)
  }

  private updateAllStyles (
    previous: PreviousStyles | undefined, pointsOnly: boolean, prepared?: ReturnType<Points['pack']>, outlined?: ReadonlySet<number>
  ): void {
    this.points.withAtlas(this.data.inputImageData, () => this.uploadStyles(previous, pointsOnly, prepared ?? this.packPointStyles(pointsOnly, outlined)))
  }

  private updateConfigColors (): boolean {
    const { hoveredLinkColor, hoveredPointRingColor, focusedPointRingColor, outlinedPointRingColor, pointGreyoutColor } = this.config
    const wasLinkHidden = this.hoverColor[3] === 0
    const color = hoveredLinkColor ? getRgbaColor(hoveredLinkColor) : noColor
    // Keep a snapshot of caller-owned tuples. CSS transparent can have undefined RGB channels.
    this.hoverColor = color[3] === 0 ? transparent : [...color]
    const [r, g, b] = getRgbaColor(hoveredPointRingColor)
    this.hoverRing = [r, g, b, hoveredPointRingOpacity]
    const [fr, fg, fb] = getRgbaColor(focusedPointRingColor)
    this.focusRing = [fr, fg, fb, focusedPointRingOpacity]
    const outline = outlineColor(outlinedPointRingColor)
    this.outlineRing = outline[3] === 0 ? transparent : [...outline]
    const greyout = pointGreyoutColor ? getRgbaColor(pointGreyoutColor) : transparent
    this.greyoutColor = greyout[3] === 0 ? transparent : [...greyout]
    return wasLinkHidden !== (this.hoverColor[3] === 0)
  }

  private uploadStyles (previous: PreviousStyles | undefined, pointsOnly: boolean, styles: ReturnType<Points['pack']>): void {
    const data = this.data
    const config = this.config
    const pointCount = data.pointsNumber ?? 0
    const background = getRgbaColor(config.backgroundColor)
    const { attributes, ids, order, mask, outlined } = styles
    let pointSizes: SizeValues = 0
    if (this.options.trackSizes) {
      pointSizes = ids?.length === 0 ? data.pointSizes?.[0] ?? NaN : captureSizes(pointCount, i => data.pointSizes?.[i] ?? NaN)
    }
    const oldPointTarget = previous?.points === this.pointBuffer ? undefined : this.pointBuffer
    let pointBuffer: Buffer | undefined
    let orderBuffer: Buffer | undefined
    let hostHighlights = this.hostHighlights
    let wrotePartition = false
    // Keep the displayed styles intact if a later point or link allocation fails.
    const writes: Array<() => void> = []
    try {
      if (pointsOnly && this.order === order) orderBuffer = this.orderBuffer!
      else orderBuffer = updateStyleBuffer(this.device, this.orderBuffer, order, 'cosmos-point-order', 4, writes)
      if (hostHighlights && !pointsOnly && !mask.sameMembership(this.highlightMask!)) {
        hostHighlights = updateStyleBuffer(this.device, hostHighlights, mask.words, 'cosmos-host-highlights', 4, writes)
      }
      const reusable = ids && oldPointTarget?.byteLength !== attributes.byteLength ? undefined : oldPointTarget
      pointBuffer = updateStyleBuffer(this.device, reusable, attributes, 'cosmos-point-style', pointStride * 4, writes)
      if (!pointsOnly) this.lines.update(data, config, !!previous && previous.links === this.lines.buffer)
      for (const write of writes) {
        write()
        wrotePartition = true
      }
    } catch (error) {
      // Reused buffers were written in order, with point styles last. Restore
      // the applied partition if a later write failed before publication.
      if (wrotePartition) {
        try {
          if (orderBuffer === this.orderBuffer && this.order) orderBuffer?.write(this.order)
          if (hostHighlights === this.hostHighlights && this.highlightMask) hostHighlights?.write(this.highlightMask.words)
        } catch { /* Preserve the original error on device loss. */ }
      }
      if (hostHighlights !== this.hostHighlights) hostHighlights?.destroy()
      if (pointBuffer !== this.pointBuffer) pointBuffer?.destroy()
      if (orderBuffer !== this.orderBuffer) orderBuffer?.destroy()
      throw error
    }
    if (oldPointTarget !== pointBuffer) oldPointTarget?.destroy()
    if (this.orderBuffer !== orderBuffer) this.orderBuffer?.destroy()
    if (this.hostHighlights !== hostHighlights) this.hostHighlights?.destroy()
    this.hostHighlights = hostHighlights
    if (ids) this.styleIds.set(pointBuffer, ids)
    else this.styleIds.delete(pointBuffer)
    this.pointBuffer = pointBuffer
    this.orderBuffer = orderBuffer
    this.pointSizes = pointSizes
    this.pointCount = pointCount
    this.opaquePointArea = estimateOpaqueArea(data)
    this.updateBackgroundColor(background)
    this.updateConfigColors()
    this.highlightMask = mask
    this.outlinedPoints = outlined
    this.order = order
    if (!pointsOnly) this.baseOrder = data.pointRenderOrder
  }

  /** Retain or freeze the displayed styles once, before an interrupting update changes their targets. */
  private capturePrevious (options: StyleUpdate, linksOnly: boolean, pointsOnly: boolean): PreviousStyles | undefined {
    if (!options.animate || !this.pointCount || !this.pointBuffer || !this.lines.buffer) return undefined
    const selective = !!options.animatePointChannels || !!options.animateLinkChannels
    const pointAnimation = selective
      ? transitionMask(pointTransitionChannels, options.animatePointChannels)
      : PointTransitionChannel.Color | PointTransitionChannel.StrokeColor | PointTransitionChannel.StrokeWidth |
        ((options.animatePointSizes ?? true) ? PointTransitionChannel.Size : 0)
    const linkAnimation = selective
      ? transitionMask(linkTransitionChannels, options.animateLinkChannels)
      : LinkTransitionChannel.Color | ((options.animateLinkWidths ?? true) ? LinkTransitionChannel.Width : 0)
    let points = pointAnimation && !linksOnly ? this.pointBuffer : undefined
    let links = linkAnimation && this.lines.count && !pointsOnly ? this.lines.buffer : undefined
    let pointSizes = this.pointSizes
    let linkWidths = this.lines.widths
    const progress = Math.max(0, Math.min(1, options.previousProgress ?? 1))
    const previous = this.previous
    if (previous && progress < 1) {
      if (this.options.trackSizes && (pointAnimation & previous.pointAnimation & PointTransitionChannel.Size)) {
        pointSizes = this.freezeSizes(
          this.pointSizes, previous.pointSizes, this.pointCount, previous.pointCount, this.config.pointDefaultSize, progress
        )
      }
      if (this.options.trackSizes && (linkAnimation & previous.linkAnimation & LinkTransitionChannel.Width)) {
        linkWidths = this.freezeSizes(
          this.lines.widths, previous.linkWidths, this.lines.count, previous.linkCount, this.config.linkDefaultWidth, progress
        )
      }
      if (previous.points && (points || !selective)) {
        points = this.interpolation.freezePoints(
          previous.points, this.pointBuffer, progress, previous.pointCount, this.pointCount, previous.pointAnimation,
          this.config.pointDefaultSize, this.styleIds
        )
      }
      try {
        if (previous.links && this.lines.count && (links || !selective)) {
          links = this.interpolation.freeze(
            'Link', previous.links, this.lines.buffer, progress, previous.linkCount, this.lines.count, previous.linkAnimation,
            this.config.linkDefaultWidth, this.data.linkDefaultRgba
          )
        }
      } catch (error) {
        if (points !== this.pointBuffer) points?.destroy()
        throw error
      }
    }
    if (!points && !links) return undefined
    return {
      points,
      links,
      pointCount: this.pointCount,
      linkCount: this.lines.count,
      pointSizes,
      linkWidths,
      pointAnimation: points ? pointAnimation : 0,
      linkAnimation: links ? linkAnimation : 0,
    }
  }

  private freezeSizes (
    current: SizeValues, prior: SizeValues, count: number, priorCount: number, defaultSize: number, progress: number
  ): SizeValues {
    return captureSizes(count, i => {
      const target = sizeAt(current, i)
      if (i >= priorCount) return target
      const source = sizeAt(prior, i)
      if (progress <= 0) return source
      if (Number.isNaN(source) && Number.isNaN(target)) return NaN
      const from = Number.isNaN(source) ? defaultSize : source
      const to = Number.isNaN(target) ? defaultSize : target
      return from + (to - from) * progress
    })
  }

  private releasePrevious (points = true, links = true): void {
    const previous = this.previous
    if (!previous) return
    if (points) {
      previous.points?.destroy()
      previous.points = undefined
      previous.pointAnimation = 0
    }
    if (links) {
      previous.links?.destroy()
      previous.links = undefined
      previous.linkAnimation = 0
    }
    if (!previous.points && !previous.links) this.previous = undefined
  }

  private canUseSolidLinks (view: GraphView): boolean {
    return this.lines.hasOnlySolidLinks && this.config.linkBlending && !this.config.linkColorInterpolateFromEndpoints &&
      view.hoveredLink === undefined && (!this.previous || (view.styleProgress ?? 1) >= 1)
  }

  private kernel (
    framebuffer: Framebuffer, kind: DrawKind, picking: boolean, coverage: CoverageMode = 'none', variant?: 'compact' | 'host'
  ): RenderKernel {
    const color = framebuffer.colorAttachments[0]!.texture.format as TextureFormatColor
    const depth = framebuffer.depthStencilAttachment?.texture.format as TextureFormatDepthStencil | undefined
    const samples = framebuffer.colorAttachments[0]!.texture.samples
    const key = [kind, color, depth, samples, picking, coverage, variant].join('/')
    let kernel = this.kernels.get(key)
    if (!kernel) {
      const compact = variant === 'compact'
      const host = variant === 'host'
      let source = kind === 'point' ? this.pointSource : kind === 'pointerPoint' ? pointerShader : kind === 'pointRing' ? pointRingShader : this.linkSource
      if (kind === 'point' || kind === 'pointRing') source += host ? hostGreyout : canvasGreyout
      const ranked = coverage === 'pointCore' || coverage === 'pointFringe'
      const vertexKind = ranked ? coverage : kind === 'uniformRgbLink' ? 'solidLink' : kind
      const fragmentKind = coverage === 'pointCore' ? coverage : coverage === 'mark' ? 'opaquePoint' : kind
      const depthWriteEnabled = coverage === 'mark' || coverage === 'pointCore'
      const depthCompare = coverage === 'test' || ranked ? 'less' : 'always'
      kernel = new RenderKernel(this.device, {
        id: `cosmos-${key}`,
        vertexSource: source,
        fragmentSource: source,
        vertexEntryPoint: compact ? (kind === 'pointerPoint' ? 'compactPointVertex' : 'compactLinkVertex') : `${vertexKind}Vertex`,
        fragmentEntryPoint: `${fragmentKind}Fragment`,
        topology: 'triangle-strip',
        shaderLayout: host ? hostPointLayout : compact ? compactLayout : layout,
        colorAttachmentFormats: [color],
        depthStencilAttachmentFormat: depth,
        parameters: {
          ...(depth ? { depthWriteEnabled, depthCompare } : {}),
          colorMask: coverage === 'mark' ? 0 : 0xf,
          sampleCount: samples,
          cullMode: 'none',
          blend: !picking && !depthWriteEnabled,
          blendColorOperation: 'add',
          blendColorSrcFactor: 'src-alpha',
          blendColorDstFactor: 'one-minus-src-alpha',
          blendAlphaOperation: 'add',
          blendAlphaSrcFactor: 'one',
          blendAlphaDstFactor: 'one-minus-src-alpha',
        },
      })
      this.kernels.set(key, kernel)
    }
    return kernel
  }

  private encode (
    pass: RenderPass, framebuffer: Framebuffer, view: GraphView, region: [number, number, number, number],
    {
      hostPass = false, draw: options = {}, linkPickPixel, fragmentOffset, coverLinks = false, coverPoints = false,
      candidates, position = this.positionSource(),
    }: EncodeOptions
  ): void {
    const mask = this.highlightMask
    if (!position || !this.pointCount || !this.pointBuffer || !this.orderBuffer || !mask || !this.lines.buffer ||
        !this.points.atlas || !this.points.atlasCoordsTexture) return
    const picking = !!options.picking || !!linkPickPixel
    const c = this.config
    const segments = c.curvedLinks ? Math.max(1, Math.round(c.curvedLinkSegments)) : 1
    const { origin, translation } = getOriginRelativeProjection(view)
    const [minLinkVisibilityDistance, maxLinkVisibilityDistance] = ensureVec2(
      c.linkVisibilityDistanceRange,
      defaultConfigValues.linkVisibilityDistanceRange as [number, number]
    )
    const pointStrokeContrast = clamp(c.pointStrokeContrast, 0, 1)
    const outlinedPointRingContrast = Number.isFinite(c.outlinedPointRingContrast)
      ? clamp(c.outlinedPointRingContrast, 0, 1)
      : defaultConfigValues.outlinedPointRingContrast
    // Rings draw by ID, so pack one greyout bit per instance in pointRingVertex order.
    const greyRings = hostPass
      ? 0
      : (view.hoveredPoint !== undefined && mask.isGreyed(view.hoveredPoint) ? 1 : 0) |
      (view.hostHoveredPoint !== undefined && mask.isGreyed(view.hostHoveredPoint) ? 2 : 0) |
      (c.focusedPointIndex !== undefined && mask.isGreyed(c.focusedPointIndex) ? 4 : 0)
    const params = new Float32Array([
      ...translation, view.scale, view.pixelRatio, ...region,
      c.pointSizeScale, +c.scalePointsOnZoom, options.picking?.alpha ?? 1, options.picking?.linkIndexOffset ?? 0,
      c.linkWidthScale, +c.scaleLinksOnZoom, c.linkOpacity, +c.linkBlending,
      segments, c.curvedLinkWeight, c.curvedLinkControlPointDistance, 5,
      minLinkVisibilityDistance, maxLinkVisibilityDistance, c.linkVisibilityMinTransparency, +c.linkColorInterpolateFromEndpoints,
      view.hoveredPoint ?? -1, c.focusedPointIndex ?? -1, view.hoveredLink ?? -1, c.focusedLinkIndex ?? -1,
      c.hoveredLinkWidthIncrease, c.focusedLinkWidthIncrease, c.linkDashLength, c.linkDashGap,
      linkPickPixel ? 2 : +picking, c.linkArrowsSizeScale, position.pointCount, options.picking?.alpha ?? 0.5,
      ...this.hoverColor, ...this.hoverRing, ...this.focusRing,
      this.previous ? Math.max(0, Math.min(1, view.styleProgress ?? 1)) : 1, this.previous?.points ? this.previous.pointCount : 0,
      this.previous?.links ? this.previous.linkCount : 0, 64,
      shadeDirection(c.pointDefaultStrokeColor), pointStrokeContrast,
      shadeDirection(c.outlinedPointRingColor), outlinedPointRingContrast,
      ...origin, view.width, view.height,
      ...(view.pointProjection?.transform ?? [view.scale, view.scale, 2 * view.x / view.width - 1, 1 - 2 * view.y / view.height]),
      ...(linkPickPixel ?? [0, 0]), this.previous?.pointAnimation ?? 0, this.previous?.linkAnimation ?? 0,
      ...(this.lines.uniformRgb ?? [0, 0, 0]), view.previousPositions ? view.styleProgress ?? 1 : 1,
      ...this.greyoutColor,
      c.pointOpacity, c.pointGreyoutOpacity ?? -1, c.pointGreyoutColor ? 1 : 0, view.hostHoveredPoint ?? -1,
      fragmentOffset?.[0] ?? region[0], fragmentOffset?.[1] ?? region[1],
      0, 0, 0, 0, c.pointDefaultSize, c.pointDefaultStrokeWidth,
      ...outlineColor(c.pointDefaultStrokeColor),
      ...this.data.linkDefaultRgba, c.linkDefaultWidth, c.linkGreyoutOpacity, greyRings, 0,
      ...this.greyoutTarget, 0,
      ...this.outlineRing,
    ])
    new Uint32Array(params.buffer).set([
      this.recordCount(this.pointBuffer), this.recordCount(this.previous?.points ?? this.pointBuffer), hostPass ? 0 : mask.greyCount, this.points.imageCount,
    ], 82)
    if (!hostPass) this.uniforms.write(params)
    const bindings: Bindings & { hostHighlights?: Buffer } = {
      params: hostPass ? this.hostUniforms.bind(params) : this.uniforms,
      positions: position.buffer,
      points: this.pointBuffer,
      links: this.lines.buffer,
      pointOrder: this.orderBuffer,
      atlas: this.points.atlas,
      atlasCoords: this.points.atlasCoordsTexture,
      previousPoints: this.previous?.points ?? this.pointBuffer,
      previousLinks: this.previous?.links ?? this.lines.buffer,
      previousPositions: view.previousPositions ?? position.buffer,
    }
    const pointCount = Math.min(position.pointCount, this.pointCount)
    if (options.links !== false && c.renderLinks && this.lines.count) {
      if (linkPickPixel) pass.setParameters({ viewport: [0, PICKING_WINDOW_SIZE, 1, 1] })
      if (coverLinks) {
        this.kernel(framebuffer, 'point', false, 'mark').draw(pass, {
          vertexArray: this.vertices, vertexCount: 4, instanceCount: pointCount, bindings,
        })
      }
      const useSolid = !picking && this.canUseSolidLinks(view)
      const kind = useSolid ? (this.lines.uniformRgb ? 'uniformRgbLink' : 'solidLink') : 'link'
      const kernel = this.kernel(framebuffer, kind, picking, coverLinks ? 'test' : 'none', candidates ? 'compact' : undefined)
      if (candidates) {
        kernel.drawIndirect(pass, {
          vertexArray: this.vertices, indirectBuffer: candidates.draws, bindings: { ...bindings, pickOrder: candidates.links },
        })
      } else {
        kernel.draw(pass, {
          vertexArray: this.vertices, vertexCount: 2 * (segments + 1), instanceCount: this.lines.count, bindings,
        })
      }
    }
    if (options.points === false) return
    const variant = hostPass ? 'host' : candidates ? 'compact' : undefined
    if (hostPass) {
      if (!this.hostHighlights) {
        // A deferred draw must keep both buffers valid if the graph grows back into the retained order capacity.
        const wordBytes = Uint32Array.BYTES_PER_ELEMENT
        const pointCapacity = this.orderBuffer.byteLength / wordBytes
        const highlightBytes = Math.ceil(pointCapacity / 32) * wordBytes
        this.hostHighlights = updateStyleBuffer(this.device, undefined, mask.words, 'cosmos-host-highlights', highlightBytes)
      }
      bindings.hostHighlights = this.hostHighlights
    }
    if (linkPickPixel) pass.setParameters({ viewport: [0, 0, PICKING_WINDOW_SIZE, PICKING_WINDOW_SIZE] })
    if (coverPoints) {
      this.kernel(framebuffer, 'point', false, 'pointCore').draw(pass, {
        vertexArray: this.vertices, vertexCount: 4, instanceCount: pointCount, bindings,
      })
    }
    const kernel = this.kernel(framebuffer, linkPickPixel ? 'pointerPoint' : 'point', picking, coverPoints ? 'pointFringe' : 'none', variant)
    if (candidates) {
      kernel.drawIndirect(pass, {
        vertexArray: this.vertices, indirectBuffer: candidates.draws, indirectOffset: 16, bindings: { ...bindings, pickOrder: candidates.points },
      })
    } else {
      kernel.draw(pass, {
        vertexArray: this.vertices, vertexCount: 4, instanceCount: pointCount, bindings,
      })
    }
    if (!picking && (view.hoveredPoint !== undefined || view.hostHoveredPoint !== undefined || c.focusedPointIndex !== undefined)) {
      this.kernel(framebuffer, 'pointRing', false, 'none', variant).draw(pass, {
        vertexArray: this.vertices, vertexCount: 4, instanceCount: 3, bindings,
      })
    }
  }
}
