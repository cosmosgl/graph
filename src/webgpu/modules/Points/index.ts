import { Buffer, type Device, type Texture } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph'
import type { GraphConfigInterface } from '@/graph/config'
import { getRgbaColor, isNumber } from '@/graph/helper'
import type { GraphData } from '@/graph/modules/GraphData'
import { createAtlasDataFromImageData } from '@/graph/modules/Points/atlas-utils'
import records from '@/graph/webgpu/style-records.wgsl?raw'
import { storageLimit } from '@/graph/webgpu/modules/Shared/compute'
import { PointHighlightMask } from './highlights'
import updateStyles from './update-styles.wgsl?raw'
import { packPointStyles, pointStride, type PointStyleTable } from './style-table'

type Rgba = [number, number, number, number]
const noColor: Rgba = [0, 0, 0, -1]
const deriveColor: Rgba = [0, 0, 0, -2]
const transparent: Rgba = [0, 0, 0, 0]
export { pointStride } from './style-table'
export type PointChannels = { colors: boolean; sizes: boolean; strokeColors?: boolean; strokeWidths?: boolean; ringColors?: boolean; shapes?: boolean }

// Like any empty ID list, this uses one shared record. Its identity also marks
// a record built from defaults, without borrowing explicit style arrays.
export const defaultPointStyleIds = new Uint32Array(0)

export function shadeDirection (value: GraphConfigInterface['pointDefaultStrokeColor']): number {
  if (value === 'darken') return -1
  if (value === 'lighten') return 1
  return 0
}

export function outlineColor (value: GraphConfigInterface['pointDefaultStrokeColor']): Rgba {
  if (value === 'auto' || value === 'lighten' || value === 'darken') return deriveColor
  return getRgbaColor(value)
}

function copyColor (dest: Float32Array, offset: number, value: Float32Array | undefined, index: number, fallback: Rgba): boolean {
  const start = index * 4
  if (value && Number.isFinite(value[start]) && Number.isFinite(value[start + 1]) &&
      Number.isFinite(value[start + 2]) && Number.isFinite(value[start + 3])) {
    for (let channel = 0; channel < 4; channel++) dest[offset + channel] = value[start + channel] as number
    return true
  }
  dest.set(fallback, offset)
  return false
}

function writeRing (target: Float32Array, offset: number, colors: Float32Array | undefined, index: number, outlined: ReadonlySet<number>): void {
  if (outlined.has(index)) copyColor(target, offset, colors, index, deriveColor)
  else target.set(noColor, offset)
}

// The same unhighlighted color feeds both animation endpoints. Missing input
// channels follow the transparent exit default when a point is removed.
function writeFill (data: GraphData, index: number, target: Float32Array, offset: number): number {
  let defaults = 0
  for (let channel = 0; channel < 4; channel++) {
    const value = data.pointColors?.[index * 4 + channel]
    if (isNumber(value)) target[offset + channel] = value!
    else {
      target[offset + channel] = data.defaultRgba[channel]!
      defaults |= 1 << channel
    }
  }
  return defaults
}

function writeStrokeWidth (width: number | undefined, target: Float32Array, offset: number): number {
  const fromDefault = !Number.isFinite(width)
  target[offset] = fromDefault ? 0 : width!
  return Number(fromDefault)
}

export function hasOnlyDefaultPointStyles (data: GraphData, config: GraphConfigInterface): boolean {
  return !data.inputPointColors?.length && !data.inputPointSizes?.length && !data.inputPointShapes?.length &&
    !data.inputPointStrokeColors?.length && !data.inputPointStrokeWidths?.length && !data.inputPointImageIndices?.length &&
    !config.outlinedPointIndices?.length
}

export class Points {
  private styleKernel?: Kernel
  private imageAtlas?: { pixels: Texture; coords: Texture; bounds?: Float32Array; images?: ImageData[] }

  public constructor (private readonly device: Device) {}

  public get atlas (): Texture | undefined { return this.imageAtlas?.pixels }
  public get atlasCoordsTexture (): Texture | undefined { return this.imageAtlas?.coords }
  public get imageCount (): number { return this.imageAtlas?.images?.length ?? 0 }

  public pack (
    data: GraphData, config: GraphConfigInterface, preferCompact: boolean,
    ordering?: { mask: PointHighlightMask; order: Uint32Array }, outlined: ReadonlySet<number> = new Set(config.outlinedPointIndices),
    resolvedDefaults = false
  ): PointStyleTable & {
    mask: PointHighlightMask;
    order: Uint32Array;
    outlined: ReadonlySet<number>;
  } {
    const pointCount = data.pointsNumber ?? 0
    const mask = ordering?.mask ?? new PointHighlightMask(pointCount, config.highlightedPointIndices)

    const write = (i: number, attributes: Float32Array, at: number, dense: boolean, shapeOnly = false): void => {
      attributes[at + 5] = data.pointShapes?.[i] ?? Number(config.pointDefaultShape)
      if (shapeOnly) return // The packer already copied all other lanes from the shared style.
      attributes[at + 19] = writeFill(data, i, attributes, at)
      const isGreyed = dense && mask.isGreyed(i)
      const imageIndex = data.pointImageIndices?.[i] ?? -1
      const size = data.pointSizes?.[i]
      const defaultSize = !isNumber(size)
      attributes[at + 4] = defaultSize ? config.pointDefaultSize : size!
      if (defaultSize) attributes[at + 19]! += 16
      attributes[at + 22] = writeStrokeWidth(data.pointStrokeWidths?.[i], attributes, at + 6)
      attributes[at + 7] = imageIndex >= 0 ? data.pointImageSizes?.[i] ?? 0 : 0
      const hasStrokeColor = copyColor(attributes, at + 8, data.pointStrokeColors, i, transparent)
      writeRing(attributes, at + 12, data.pointRingColors, i, outlined)
      attributes[at + 17] = Number(isGreyed)
      attributes[at + 20] = imageIndex
      attributes[at + 21] = Number(!hasStrokeColor)
    }
    if (pointCount && resolvedDefaults && !outlined.size) {
      const attributes = new Float32Array(pointStride)
      write(0, attributes, 0, false)
      return { attributes, ids: defaultPointStyleIds, mask, order: ordering?.order ?? mask.drawOrder(data.pointRenderOrder), outlined }
    }
    const tryShared = preferCompact || hasOnlyDefaultPointStyles(data, config)
    const table = packPointStyles(pointCount, storageLimit(this.device), tryShared, write)
    return { ...table, mask, order: ordering?.order ?? mask.drawOrder(data.pointRenderOrder), outlined }
  }

  /** Update the changed lanes of the same records used by canvas, host, link gradients and picking. */
  public updateStyles (
    target: Buffer, data: GraphData, config: GraphConfigInterface, channels: PointChannels, snapshot: boolean, outlined: ReadonlySet<number>
  ): Buffer | undefined {
    const count = data.pointsNumber ?? 0
    const colorFields = channels.colors ? 5 : 0 // RGBA and the per-channel default mask
    const sizeFields = channels.sizes ? 3 : 0 // diameter, image diameter, default-size bit
    const strokeColorFields = channels.strokeColors ? 5 : 0 // RGBA and the default weight
    const strokeWidthFields = channels.strokeWidths ? 2 : 0 // width and the default weight
    const ringOffset = colorFields + sizeFields + strokeColorFields + strokeWidthFields
    const ringFields = channels.ringColors ? 4 : 0
    const shapeOffset = ringOffset + ringFields
    const stride = shapeOffset + (channels.shapes ? 1 : 0)
    const headerFields = 6
    const edits = new Float32Array(headerFields + count * stride)
    edits.set([stride, colorFields, sizeFields, strokeColorFields, strokeWidthFields, ringFields])
    if (channels.colors) {
      for (let i = 0; i < count; i++) {
        const at = headerFields + i * stride
        edits[at + 4] = writeFill(data, i, edits, at)
      }
    }
    if (channels.sizes) {
      for (let i = 0; i < count; i++) {
        const at = headerFields + i * stride + colorFields
        const size = data.pointSizes?.[i]
        const fromDefault = !isNumber(size)
        edits[at] = fromDefault ? config.pointDefaultSize : size!
        edits[at + 1] = (data.pointImageIndices?.[i] ?? -1) >= 0 ? data.pointImageSizes?.[i] ?? 0 : 0
        edits[at + 2] = fromDefault ? 16 : 0
      }
    }
    if (channels.strokeColors) {
      for (let i = 0; i < count; i++) {
        const at = headerFields + i * stride + colorFields + sizeFields
        edits[at + 4] = Number(!copyColor(edits, at, data.pointStrokeColors, i, transparent))
      }
    }
    if (channels.strokeWidths) {
      for (let i = 0; i < count; i++) {
        const at = headerFields + i * stride + colorFields + sizeFields + strokeColorFields
        edits[at + 1] = writeStrokeWidth(data.pointStrokeWidths?.[i], edits, at)
      }
    }
    if (channels.ringColors) {
      for (let i = 0; i < count; i++) {
        writeRing(edits, headerFields + i * stride + ringOffset, data.pointRingColors, i, outlined)
      }
    }
    if (channels.shapes) {
      const { pointShapes } = data
      const defaultShape = Number(config.pointDefaultShape)
      for (let i = 0; i < count; i++) edits[headerFields + i * stride + shapeOffset] = pointShapes?.[i] ?? defaultShape
    }
    this.styleKernel ??= new Kernel(this.device, {
      id: 'cosmos-update-point-styles',
      source: records + updateStyles,
      shaderLayout: {
        bindings: [
          { name: 'points', type: 'storage', group: 0, location: 0 },
          { name: 'edits', type: 'read-only-storage', group: 0, location: 1 },
        ],
      },
    })
    const encoder = this.device.createCommandEncoder()
    let previous: Buffer | undefined
    let input: Buffer | undefined
    try {
      if (snapshot) {
        const size = count * pointStride * Float32Array.BYTES_PER_ELEMENT
        previous = this.device.createBuffer({ byteLength: size, usage: Buffer.STORAGE | Buffer.COPY_DST })
        encoder.copyBufferToBuffer({ sourceBuffer: target, destinationBuffer: previous, size })
      }
      input = this.device.createBuffer({ id: 'cosmos-point-style-edits', data: edits, usage: Buffer.STORAGE })
      const groups = Math.ceil(count / 64)
      const x = Math.min(groups, this.device.limits.maxComputeWorkgroupsPerDimension)
      const pass = encoder.beginComputePass({})
      try {
        this.styleKernel.dispatch(pass, { x, y: Math.ceil(groups / x), bindings: { points: target, edits: input } })
      } finally { pass.end() }
      this.device.submit(encoder.finish())
      return previous
    } catch (error) {
      previous?.destroy()
      throw error
    } finally { input?.destroy(); encoder.destroy() }
  }

  public destroy (): void {
    this.styleKernel?.destroy()
    this.imageAtlas?.pixels.destroy()
    this.imageAtlas?.coords.destroy()
  }

  public withAtlas (images: ImageData[] | undefined, upload: () => void): void {
    if (this.imageAtlas && images === this.imageAtlas.images) { upload(); return }
    if (!this.replaceAtlas(images, upload)) throw new Error('Failed to create atlas from image data')
  }

  public replaceAtlas (images: ImageData[] | undefined, upload?: () => void): boolean {
    const packed = images?.length ? createAtlasDataFromImageData(images, this.device.limits.maxTextureDimension2D) : undefined
    if (images?.length && !packed) return false
    const previous = this.imageAtlas
    const bounds = packed?.atlasCoords
    let coords = previous?.coords
    const size = packed?.atlasSize ?? 1
    const pixels = this.device.createTexture({
      id: 'cosmos-image-atlas',
      width: size,
      height: size,
      format: 'rgba8unorm',
    })
    try {
      pixels.copyImageData({ data: packed?.atlasData ?? new Uint8Array(4), bytesPerRow: size * 4 })
      if (!coords || bounds?.length !== previous?.bounds?.length || bounds?.some((value, i) => value !== previous?.bounds?.[i])) {
        const width = packed?.atlasCoordsSize ?? 1
        coords = this.device.createTexture({ id: 'cosmos-image-coordinates', width, height: width, format: 'rgba32float' })
        coords.copyImageData({ data: bounds ?? new Float32Array(4), bytesPerRow: width * 16 })
      }
      this.imageAtlas = { images, pixels, coords, bounds }
      upload?.()
    } catch (error) {
      this.imageAtlas = previous
      pixels.destroy()
      if (coords !== previous?.coords) coords?.destroy()
      throw error
    }
    previous?.pixels.destroy()
    if (coords !== previous?.coords) previous?.coords.destroy()
    return true
  }
}
