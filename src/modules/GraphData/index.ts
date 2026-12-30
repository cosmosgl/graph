import { getRgbaColor, isNumber, isPointAbsent } from '@/graph/helper'
import { type GraphConfigInterface } from '@/graph/config'
import { defaultConfigValues, EXIT_DEFAULT_SIZE, EXIT_DEFAULT_COLOR_CHANNEL } from '@/graph/variables'

export enum PointShape {
  Circle = 0,
  Square = 1,
  Triangle = 2,
  Diamond = 3,
  Pentagon = 4,
  Hexagon = 5,
  Star = 6,
  Cross = 7,
  None = 8
}

/** Link stroke pattern; one value per link via `setLinkStyles`. Dash metrics come from `linkDashLength`/`linkDashGap`. */
export enum LinkStyle {
  Solid = 0,
  Dashed = 1,
  Dotted = 2
}

/**
 * Where a link's arrowhead sits; one value per link via `setLinkArrowPositions`. The config
 * default (`linkDefaultArrowPosition`) names the same two places as `'midpoint'` / `'target'`.
 */
export enum LinkArrowPosition {
  /** The arrowhead is centred on the link's midpoint. */
  Midpoint = 0,
  /** The tip follows the target shape. Curved links estimate its edge from the final segment. */
  Target = 1
}

/**
 * Links grouped by one of their endpoints, in link order. The links of point `p` sit at
 * `offsets[p]` up to, not including, `offsets[p + 1]` in `neighbors` and `linkIndices`.
 * A link whose source or target is not a point is left out.
 * Rebuilt only when the links or the point count change.
 */
export interface LinksByPoint {
  /** `pointsNumber + 1` entries. */
  offsets: Uint32Array;
  /** The point at each link's other end. */
  neighbors: Uint32Array;
  /** Each link's index in `links`. */
  linkIndices: Uint32Array;
}

type PointPairs = ([number, number][] | undefined)[]

const toPointPairs = (linksByPoint: LinksByPoint | undefined): PointPairs | undefined => {
  if (!linksByPoint) return undefined
  const { offsets, neighbors, linkIndices } = linksByPoint
  const pairs: PointPairs = new Array(offsets.length - 1).fill(undefined)
  for (let point = 0; point < pairs.length; point++) {
    const start = offsets[point] as number
    const end = offsets[point + 1] as number
    if (start === end) continue
    const pointPairs: [number, number][] = new Array(end - start)
    for (let i = start; i < end; i++) pointPairs[i - start] = [neighbors[i] as number, linkIndices[i] as number]
    pairs[point] = pointPairs
  }
  return pairs
}

export class GraphData {
  // A rejected apply can leave GPU records using its revision. Model rollback restores
  // the applied revision without rewinding this counter.
  private static nextLinkTopologyRevision = 0

  public inputPointPositions: Float32Array | undefined
  public inputPointColors: Float32Array | undefined
  /** Raw per-point stroke colors from `setPointStrokeColors` (RGBA, `NaN` = use the default). */
  public inputPointStrokeColors: Float32Array | undefined
  /** Raw per-point stroke widths from `setPointStrokeWidths` (CSS px, `NaN` = use `pointDefaultStrokeWidth`). */
  public inputPointStrokeWidths: Float32Array | undefined
  /**
   * Whether a resolved stroke width is above 0. Scanned where the array arrives (so a setter can
   * decide on a transition at once) and again on every resolve, from the widths actually in use:
   * an array that does not match the point count resolves to all-`NaN` and asks for nothing.
   */
  public hasPositiveStrokeWidth = false
  public inputPointShapes: Float32Array | undefined
  public inputImageData: ImageData[] | undefined
  public inputPointImageIndices: Float32Array | undefined
  public inputPointImageSizes: Float32Array | undefined
  public inputLinkColors: Float32Array | undefined
  public inputLinkWidths: Float32Array | undefined
  /** Raw per-link stroke patterns from `setLinkStyles` (`LinkStyle` per link); sanitized into `linkStyles`. */
  public inputLinkStyles: Float32Array | undefined
  /** Latest caller-owned positions. A replacement takes effect at the next data update. */
  public inputLinkArrowPositions: Float32Array | undefined
  public inputLinkStrength: Float32Array | undefined
  public inputPointClusters: (number | undefined)[] | undefined
  public inputClusterPositions: (number | undefined)[] | undefined
  public inputClusterStrength: Float32Array | undefined
  /** Raw per-point attractor positions from `setPointAttractors` (`[x0, y0, x1, y1, …]`; a non-finite coordinate = none). */
  public inputPointAttractors: Float32Array | undefined
  /** Raw per-point attractor strength coefficients from `setPointAttractorStrength`. */
  public inputPointAttractorStrength: Float32Array | undefined
  public inputPinnedPoints: number[] | undefined

  public pointPositions: Float32Array | undefined
  /**
   * Number of points before the latest data update.
   * Used as the `from` value for point transitions.
   * This lets transitions handle added or removed points correctly.
   */
  public sourcePointsNumber = 0
  /**
   * Number of points after the latest data update.
   * Used as the `to` value for point transitions.
   * This lets transitions handle added or removed points correctly.
   */
  public targetPointsNumber = 0
  public pointColors: Float32Array | undefined
  public pointRingColors: Float32Array | undefined
  public pointSizes: Float32Array | undefined
  public pointStrokeColors: Float32Array | undefined
  public pointStrokeWidths: Float32Array | undefined
  public pointShapes: Float32Array | undefined
  public pointImageIndices: Float32Array | undefined
  public pointImageSizes: Float32Array | undefined
  /**
   * Resolved `setPointRenderOrder` draw order: every point index exactly once, back to
   * front (the last entry is drawn on top). `undefined` when points draw in index order.
   */
  public pointRenderOrder: Uint32Array | undefined

  public links: Float32Array | Uint32Array | undefined
  public linkColors: Float32Array | undefined
  public linkWidths: Float32Array | undefined
  /** Sanitized per-link stroke patterns (integer `LinkStyle` values) that the Lines module uploads. */
  public linkStyles: Float32Array | undefined
  /** Applied flags. In-place edits share this storage, while a replacement array stays pending. */
  public linkArrowOverrides: boolean[] | undefined
  /** Applied position reference. Invalid entries resolve against the current default at read time. */
  public linkArrowPositions: Float32Array | undefined
  public linkStrength: Float32Array | undefined

  public pointClusters: (number | undefined)[] | undefined
  public clusterPositions: (number | undefined)[] | undefined
  public clusterStrength: Float32Array | undefined

  /**
   * Per-point attractor positions the attractor force uploads, `[x0, y0, x1, y1, …]`
   * aligned to the point index space; a non-finite coordinate (`NaN`, `±Infinity`) means the
   * point has no attractor. `undefined` when the input is missing or does not match the
   * point count — the force then does nothing.
   */
  public pointAttractors: Float32Array | undefined
  /** Per-point attractor strength coefficients (`undefined` = every point uses `1`). */
  public pointAttractorStrength: Float32Array | undefined

  /** Links grouped by source point; `neighbors` holds each link's target. */
  public linksBySource: LinksByPoint | undefined
  /** Links grouped by target point; `neighbors` holds each link's source. */
  public linksByTarget: LinksByPoint | undefined

  public degree: number[] | undefined
  public inDegree: number[] | undefined
  public outDegree: number[] | undefined
  private _config: GraphConfigInterface
  /** Lazily parsed `pointDefaultColor` — see the `defaultRgba` getter. */
  private _defaultRgba: [number, number, number, number] | undefined
  private _inputLinks: Float32Array | Uint32Array | undefined
  private _linkDefaultRgba: [number, number, number, number] | undefined
  private _linkArrowsBoolean: boolean[] | undefined
  private _hasPendingLinkArrows = false
  private _linkArrows: number[] | undefined
  private _cachedDefaultArrowFlag: number | undefined
  /** Applied overrides, including NaN entries that inherit the point size. */
  private _pointImageSizeOverrides: Float32Array | undefined

  private _isLinkGroupingStale = false
  private _linkTopologyRevision = 0
  private _linkGroupingPointsNumber: number | undefined
  private _inputPointRenderOrder: ArrayLike<number> | undefined
  private _isPointRenderOrderStale = true
  private _pointRenderOrderPointsNumber: number | undefined
  private _inputPointSizes: Float32Array | undefined
  private _arePointSizesStale = false
  private _inputPointRingColors: Float32Array | undefined
  private _arePointRingColorsStale = false
  private _sourceIndexToTargetIndices: PointPairs | undefined
  private _targetIndexToSourceIndices: PointPairs | undefined

  public constructor (config: GraphConfigInterface) {
    this._config = config
  }

  /**
   * Whether any point can have a stroke: the default width is positive, or a per-point width
   * is. An array of `NaN` (use the default) or zeros asks for none, so the renderer leaves the
   * stroke out of its shaders and allocates nothing for it.
   */
  public get hasPointStroke (): boolean {
    return this._config.pointDefaultStrokeWidth > 0 || this.hasPositiveStrokeWidth
  }

  public get pointsNumber (): number | undefined {
    return this.pointPositions && this.pointPositions.length / 2
  }

  public get linksNumber (): number | undefined {
    return this.links && this.links.length / 2
  }

  /** Identifies applied endpoints even when the caller resubmits the same array. */
  public get linkTopologyRevision (): number {
    return this._linkTopologyRevision
  }

  /**
   * `[targetIndex, linkIndex]` pairs per source point, `undefined` for a point with no links.
   * @deprecated Read `linksBySource` instead. This builds one array per link on first read.
   */
  public get sourceIndexToTargetIndices (): PointPairs | undefined {
    this._sourceIndexToTargetIndices ??= toPointPairs(this.linksBySource)
    return this._sourceIndexToTargetIndices
  }

  /**
   * `[sourceIndex, linkIndex]` pairs per target point, `undefined` for a point with no links.
   * @deprecated Read `linksByTarget` instead. This builds one array per link on first read.
   */
  public get targetIndexToSourceIndices (): PointPairs | undefined {
    this._targetIndexToSourceIndices ??= toPointPairs(this.linksByTarget)
    return this._targetIndexToSourceIndices
  }

  /**
   * Parsed `pointDefaultColor`, cached between updates (`updatePointColor`
   * invalidates it, so config changes are picked up). Public so the draw pass can
   * feed it to the shader's `pointDefaultColor` uniform without re-parsing the
   * config color string every frame.
   */
  public get defaultRgba (): [number, number, number, number] {
    this._defaultRgba ??= getRgbaColor(this._config.pointDefaultColor)
    return this._defaultRgba
  }

  /** Assigning, even the same array again, rebuilds `linksBySource` / `linksByTarget` on the next `update()`. */
  public get inputLinks (): Float32Array | Uint32Array | undefined {
    return this._inputLinks
  }

  /**
   * Raw draw order from `setPointRenderOrder`. Assigning, even the same array again,
   * re-resolves `pointRenderOrder` on the next `update()`.
   */
  public get inputPointRenderOrder (): ArrayLike<number> | undefined {
    return this._inputPointRenderOrder
  }

  /** Raw per-point outer-ring RGBA. Any NaN channel uses the configured color for the whole point. */
  public get inputPointRingColors (): Float32Array | undefined {
    return this._inputPointRingColors
  }

  public get inputPointSizes (): Float32Array | undefined {
    return this._inputPointSizes
  }

  public get linkDefaultRgba (): [number, number, number, number] {
    this._linkDefaultRgba ??= [...getRgbaColor(this._config.linkDefaultColor)]
    return this._linkDefaultRgba
  }

  /** Latest caller-owned flags. Resubmitting the same array also marks it for an update. */
  public get linkArrowsBoolean (): boolean[] | undefined {
    return this._linkArrowsBoolean
  }

  /**
   * Lazily cached numeric flags (0 or 1) for compatibility. Treat the result as read-only.
   * After editing the input in place, resubmit it with `setLinkArrows()` and call `render()`
   * to refresh the values. Rendering reads the applied flags directly.
   */
  public get linkArrows (): number[] | undefined {
    const count = this.linksNumber
    if (count === undefined) return undefined
    if (this.linkArrowOverrides) {
      this._linkArrows ??= this.linkArrowOverrides.map(Number)
      return this._linkArrows
    }
    // Both config setters can change the default without a data update.
    const defaultFlag = +this._config.linkDefaultArrows
    if (!this._linkArrows || this._cachedDefaultArrowFlag !== defaultFlag) {
      this._cachedDefaultArrowFlag = defaultFlag
      this._linkArrows = new Array<number>(count).fill(defaultFlag)
    }
    return this._linkArrows
  }

  public set linkArrowsBoolean (flags: boolean[] | undefined) {
    this._linkArrowsBoolean = flags
    this._hasPendingLinkArrows = true
  }

  public set inputLinks (links: Float32Array | Uint32Array | undefined) {
    this._inputLinks = links
    this._isLinkGroupingStale = true
  }

  public set inputPointRenderOrder (order: ArrayLike<number> | undefined) {
    this._inputPointRenderOrder = order
    this._isPointRenderOrderStale = true
  }

  public set inputPointRingColors (colors: Float32Array | undefined) {
    this._inputPointRingColors = colors
    this._arePointRingColorsStale = true
  }

  public set inputPointSizes (sizes: Float32Array | undefined) {
    this._inputPointSizes = sizes
    this._arePointSizesStale = true
  }

  public invalidatePointDefaultColor (): void {
    this._defaultRgba = undefined
  }

  public invalidateLinkDefaultColor (): void {
    this._linkDefaultRgba = undefined
  }

  public getResolvedLinkColorChannel (index: number, channel: number): number {
    const raw = this.linkColors?.[index * 4 + channel]
    return isNumber(raw) ? raw as number : this.linkDefaultRgba[channel] as number
  }

  public getResolvedLinkWidth (index: number): number {
    const raw = this.linkWidths?.[index]
    return isNumber(raw) ? raw as number : this._config.linkDefaultWidth
  }

  public getResolvedLinkArrowPosition (index: number): LinkArrowPosition {
    const value = this.linkArrowPositions?.[index]
    if (value === LinkArrowPosition.Midpoint || value === LinkArrowPosition.Target) return value
    return this._config.linkDefaultArrowPosition === 'target' ? LinkArrowPosition.Target : LinkArrowPosition.Midpoint
  }

  public updatePoints (): void {
    // Positions must hold whole [x, y] pairs: an odd length makes `pointsNumber`
    // fractional, which the degree build passes to `new Array()`.
    // `subarray` is a view over the same buffer — the caller's array is not edited.
    if (this.inputPointPositions !== undefined && this.inputPointPositions.length % 2 !== 0) {
      console.warn(`Invalid point positions length: ${this.inputPointPositions.length}. The array must hold [x, y] pairs — the trailing value was ignored.`)
      this.inputPointPositions = this.inputPointPositions.subarray(0, this.inputPointPositions.length - 1)
    }

    // Don't sync the same positions twice — it breaks animations when points are added or removed.
    if (this.pointPositions === this.inputPointPositions) return

    this.sourcePointsNumber = this.pointPositions ? this.pointPositions.length / 2 : 0
    this.pointPositions = this.inputPointPositions
    this.targetPointsNumber = this.pointPositions ? this.pointPositions.length / 2 : 0
  }

  /**
   * Updates the point colors based on the input data or default config value.
   */
  public updatePointColor (): void {
    if (this.pointsNumber === undefined) {
      this.pointColors = undefined
      return
    }

    // NaN channels are not resolved here — the caller's array is used as-is (never
    // edited), and resolution happens at read time: the draw shader resolves NaN
    // against the point's absence and the config default, and CPU consumers go
    // through `getResolvedPointColorChannel`/`getResolvedPointSize`. A missing or
    // mismatched input becomes an all-NaN array: "resolve every channel".
    this.invalidatePointDefaultColor()
    if (this.inputPointColors === undefined || this.inputPointColors.length / 4 !== this.pointsNumber) {
      this.pointColors = new Float32Array(this.pointsNumber * 4).fill(NaN)
    } else {
      this.pointColors = this.inputPointColors
    }
  }

  /**
   * Resolves one color channel of a point the way the draw shader does: a `NaN`
   * channel means the exit default (transparent) for an **absent** point, the
   * config default otherwise. The CPU mirror of the shader rule, for consumers
   * that read colors outside the GPU.
   */
  public getResolvedPointColorChannel (index: number, channel: number): number {
    const raw = this.pointColors?.[index * 4 + channel]
    if (isNumber(raw)) return raw as number
    if (this.pointPositions && isPointAbsent(this.pointPositions, index)) return EXIT_DEFAULT_COLOR_CHANNEL
    return this.defaultRgba[channel] as number
  }

  /** Snapshots a complete RGBA array for the applied layout. NaNs still select the configured color. */
  public updatePointRingColor (): void {
    const { pointsNumber, inputPointRingColors } = this
    if (!pointsNumber || inputPointRingColors?.length !== pointsNumber * 4) {
      this.pointRingColors = undefined
    } else if (this._arePointRingColorsStale || this.pointRingColors?.length !== inputPointRingColors.length) {
      this.pointRingColors = inputPointRingColors.slice()
    }
    this._arePointRingColorsStale = false
  }

  /**
   * Snapshots queued sizes for the applied layout. `NaN` entries resolve at read time.
   */
  public updatePointSize (): void {
    const { pointsNumber, inputPointSizes } = this
    if (!this._arePointSizesStale && this.pointSizes?.length === pointsNumber) return

    if (pointsNumber === undefined) {
      this.pointSizes = undefined
    } else if (inputPointSizes?.length === pointsNumber) {
      this.pointSizes = inputPointSizes.slice()
    } else {
      this.pointSizes = new Float32Array(pointsNumber).fill(NaN)
    }
    this._arePointSizesStale = false
  }

  /**
   * Resolves a point's size the way the draw shader does: `NaN` means the exit
   * default (`0`) for an **absent** point, the config default otherwise. The CPU
   * mirror of the shader rule, for consumers that read sizes outside the GPU
   * (collision, read-back, the image-size fallback).
   */
  public getResolvedPointSize (index: number): number {
    return this.resolvePointSize(index, this.pointSizes?.[index])
  }

  /**
   * `getResolvedPointSize`'s rule for a raw size other than the point's current one:
   * a size transition's source (`Points.getAnimatedSize`).
   */
  public resolvePointSize (index: number, raw: number | undefined): number {
    if (isNumber(raw)) return raw as number
    if (this.pointPositions && isPointAbsent(this.pointPositions, index)) return EXIT_DEFAULT_SIZE
    return this._config.pointDefaultSize
  }

  /**
   * Per-point stroke colors. Like colors: no resolution here — the draw shader treats a
   * `NaN` channel as "use `pointDefaultStrokeColor`", and a missing or mismatched
   * input becomes an all-NaN array.
   */
  public updatePointStrokeColor (): void {
    if (this.pointsNumber === undefined) {
      this.pointStrokeColors = undefined
      return
    }
    if (this.inputPointStrokeColors === undefined || this.inputPointStrokeColors.length / 4 !== this.pointsNumber) {
      this.pointStrokeColors = new Float32Array(this.pointsNumber * 4).fill(NaN)
    } else {
      this.pointStrokeColors = this.inputPointStrokeColors
    }
  }

  /**
   * Per-point stroke widths. Like sizes: no resolution here — the draw shader treats `NaN`
   * as "use `pointDefaultStrokeWidth`", and a missing or mismatched input becomes all-NaN.
   */
  public updatePointStrokeWidth (): void {
    if (this.pointsNumber === undefined) {
      this.pointStrokeWidths = undefined
      return
    }
    if (this.inputPointStrokeWidths === undefined || this.inputPointStrokeWidths.length !== this.pointsNumber) {
      this.pointStrokeWidths = new Float32Array(this.pointsNumber).fill(NaN)
      this.hasPositiveStrokeWidth = false
    } else {
      this.pointStrokeWidths = this.inputPointStrokeWidths
      this.hasPositiveStrokeWidth = this.pointStrokeWidths.some(width => width > 0)
    }
  }

  /**
   * Updates the point shapes based on the input data or default config value.
   * Images are rendered above shapes.
   */
  public updatePointShape (): void {
    if (this.pointsNumber === undefined) {
      this.pointShapes = undefined
      return
    }

    const { pointDefaultShape } = this._config
    const configShape = typeof pointDefaultShape === 'string' ? Number(pointDefaultShape) : pointDefaultShape
    // PointShape is an integer enum; the draw shader matches shapes by exact equality,
    // so a fractional value would silently render as the shader's fallback (circle)
    // instead of the configured default. Require integers — Number.isInteger also rejects NaN.
    const defaultShape = (Number.isInteger(configShape) && configShape >= 0 && configShape <= 8) ? configShape : defaultConfigValues.pointDefaultShape

    // Sets point shapes to default values if the input is missing or does not match input points number.
    if (this.inputPointShapes === undefined || this.inputPointShapes.length !== this.pointsNumber) {
      this.pointShapes = new Float32Array(this.pointsNumber).fill(defaultShape)
    } else {
      this.pointShapes = new Float32Array(this.inputPointShapes)
      const pointShapes = this.pointShapes
      for (let i = 0; i < pointShapes.length; i++) {
        // In-bounds Float32Array reads never yield undefined; `?? -1` narrows the type
        // and routes the impossible case into the range check.
        const shape = pointShapes[i] ?? -1
        if (!Number.isInteger(shape) || shape < 0 || shape > 8) {
          pointShapes[i] = defaultShape
        }
      }
    }
  }

  /**
   * Updates the point image indices based on the input data or default value (-1 for no image).
   */
  public updatePointImageIndices (): void {
    if (this.pointsNumber === undefined) {
      this.pointImageIndices = undefined
      return
    }

    // Sets point image indices to -1 if input is missing or doesn't match points count
    if (this.inputPointImageIndices === undefined || this.inputPointImageIndices.length !== this.pointsNumber) {
      this.pointImageIndices = new Float32Array(this.pointsNumber).fill(-1)
    } else {
      const pointImageIndices = new Float32Array(this.inputPointImageIndices)
      for (let i = 0; i < pointImageIndices.length; i++) {
        const rawIndex = pointImageIndices[i]
        const imageIndex = (rawIndex === undefined) ? NaN : rawIndex
        if (!Number.isFinite(imageIndex) || imageIndex < 0) {
          pointImageIndices[i] = -1
        } else {
          pointImageIndices[i] = Math.trunc(imageIndex)
        }
      }
      this.pointImageIndices = pointImageIndices
    }
  }

  /** Applies pending image sizes and resolves their point-size fallbacks. */
  public updatePointImageSizes (): void {
    const { inputPointImageSizes, pointsNumber } = this
    this._pointImageSizeOverrides = inputPointImageSizes && inputPointImageSizes.length === pointsNumber
      ? inputPointImageSizes.slice()
      : undefined
    this.refreshPointImageSizes()
  }

  /** Re-resolves fallbacks using the last applied image and point sizes. */
  public refreshPointImageSizes (): void {
    const { pointsNumber } = this
    if (pointsNumber === undefined) {
      this.pointImageSizes = undefined
      return
    }

    const overrides = this._pointImageSizeOverrides?.length === pointsNumber ? this._pointImageSizeOverrides : undefined
    const sizes = new Float32Array(pointsNumber)
    for (let i = 0; i < pointsNumber; i++) {
      const override = overrides?.[i]
      sizes[i] = isNumber(override) ? override as number : this.getResolvedPointSize(i)
    }
    this.pointImageSizes = sizes
  }

  /**
   * Resolves `inputPointRenderOrder` into `pointRenderOrder`, a full back-to-front
   * permutation of the point indices. The input may list only some points: those are
   * drawn on top in the listed order, and every unlisted point goes underneath them in
   * index order. An index listed more than once takes its last position; entries that
   * aren't point indices are ignored. An order that resolves to plain index order leaves
   * `pointRenderOrder` undefined, so rendering takes the unindexed path.
   * The O(n) rebuild runs only when the input is reassigned or the point count changes.
   */
  public updatePointRenderOrder (): void {
    if (!this._isPointRenderOrderStale && this._pointRenderOrderPointsNumber === this.pointsNumber) return
    this._isPointRenderOrderStale = false
    this._pointRenderOrderPointsNumber = this.pointsNumber

    const pointsNumber = this.pointsNumber ?? 0
    const input = this._inputPointRenderOrder
    if (!input || input.length === 0 || pointsNumber === 0) {
      this.pointRenderOrder = undefined
      return
    }

    const order = new Uint32Array(pointsNumber)
    const isListed = new Uint8Array(pointsNumber)
    // Walk the input from its end so a repeated index keeps its last (topmost)
    // position; listed points fill the order from the top down.
    let top = pointsNumber
    for (let k = input.length - 1; k >= 0; k--) {
      const index = input[k]
      if (!this.isPointIndex(index) || isListed[index]) continue
      isListed[index] = 1
      order[--top] = index
    }
    // Unlisted points fill the rest from the bottom, in index order.
    let bottom = 0
    for (let i = 0; i < pointsNumber && bottom < top; i++) {
      if (!isListed[i]) order[bottom++] = i
    }

    let isIndexOrder = true
    for (let k = 0; k < pointsNumber; k++) {
      if (order[k] !== k) {
        isIndexOrder = false
        break
      }
    }
    this.pointRenderOrder = isIndexOrder ? undefined : order
  }

  /**
   * Whether a point draws an atlas image: an image index in range of the images
   * set. Only then does its image size count toward its footprint — the size slot
   * of a point without an image still holds a value (the point size by default),
   * and that must not size the point, its rings or its hit box.
   */
  public pointDrawsImage (index: number): boolean {
    const imageIndex = this.pointImageIndices?.[index] ?? -1
    return imageIndex >= 0 && imageIndex < (this.inputImageData?.length ?? 0)
  }

  /**
   * The sprite's footprint: the resolved point size, or the image size when the
   * point draws an image and that is larger — the draw shader's `max(shape, image)`
   * for the shared area-selection texture and CPU consumers (`getPointRadiusByIndex`).
   * The ring shader applies the same rule on the GPU, to the mixed size; a caller
   * mid-transition passes that mixed size as `shapeSize`.
   */
  public getResolvedPointFootprint (index: number, shapeSize?: number): number {
    const imageSize = this.pointDrawsImage(index) ? this.pointImageSizes?.[index] : undefined
    return Math.max(shapeSize ?? this.getResolvedPointSize(index), imageSize ?? 0)
  }

  /**
   * True when `index` addresses a real point. Link endpoints come straight from
   * the caller, so they may be out of range, negative or fractional.
   */
  public isPointIndex (index: number | undefined): index is number {
    return index !== undefined && Number.isInteger(index) &&
      index >= 0 && index < (this.pointsNumber ?? 0)
  }

  public updateLinks (): void {
    // Links must hold whole [source, target] pairs: an odd length makes
    // `linksNumber` fractional. `subarray` keeps the caller’s array intact.
    if (this.inputLinks !== undefined && this.inputLinks.length % 2 !== 0) {
      console.warn(`Invalid links length: ${this.inputLinks.length}. The array must hold [source, target] pairs — the trailing value was ignored.`)
      this.inputLinks = this.inputLinks.subarray(0, this.inputLinks.length - 1)
    }

    this.links = this.inputLinks
  }

  /**
   * Updates the link colors based on the input data or default config value.
   */
  public updateLinkColor (): void {
    if (this.linksNumber === undefined) {
      this.linkColors = undefined
      return
    }
    this.linkColors = this.inputLinkColors?.length === this.linksNumber * 4
      ? this.inputLinkColors
      : new Float32Array(this.linksNumber * 4).fill(NaN)
  }

  /** Updates raw link widths; NaN values resolve when read. */
  public updateLinkWidth (): void {
    if (this.linksNumber === undefined) {
      this.linkWidths = undefined
      return
    }
    this.linkWidths = this.inputLinkWidths?.length === this.linksNumber
      ? this.inputLinkWidths
      : new Float32Array(this.linksNumber).fill(NaN)
  }

  /**
   * Updates the link styles (stroke patterns) based on the input data or default config value.
   */
  public updateLinkStyles (): void {
    if (this.linksNumber === undefined) {
      this.linkStyles = undefined
      return
    }

    const { linkDefaultStyle } = this._config
    const configStyle = typeof linkDefaultStyle === 'string' ? Number(linkDefaultStyle) : linkDefaultStyle
    // LinkStyle is an integer enum; the fragment shader picks the pattern with thresholds,
    // so a fractional value would silently select a pattern instead of the documented
    // fallback. Require integers — Number.isInteger also rejects NaN.
    const defaultStyle = (Number.isInteger(configStyle) && configStyle >= 0 && configStyle <= 2) ? configStyle : defaultConfigValues.linkDefaultStyle

    // Sets link styles to default values if the input is missing or does not match input links number.
    if (this.inputLinkStyles === undefined || this.inputLinkStyles.length !== this.linksNumber) {
      this.linkStyles = new Float32Array(this.linksNumber).fill(defaultStyle)
    } else {
      this.linkStyles = new Float32Array(this.inputLinkStyles)
      const linkStyles = this.linkStyles
      for (let i = 0; i < linkStyles.length; i++) {
        // See updatePointShape: `?? -1` narrows the indexed read for the type checker.
        const style = linkStyles[i] ?? -1
        if (!Number.isInteger(style) || style < 0 || style > 2) {
          linkStyles[i] = defaultStyle
        }
      }
    }
  }

  /** Apply both input references without copying. Each override must match the current link count. */
  public updateArrows (): void {
    const count = this.linksNumber
    const overrides = this.linkArrowsBoolean?.length === count ? this.linkArrowsBoolean : undefined
    // A resubmitted array can have new values even when its reference is unchanged.
    if (this._linkArrows?.length !== count || overrides !== this.linkArrowOverrides ||
        (overrides && this._hasPendingLinkArrows)) {
      this._linkArrows = undefined
    }
    this._hasPendingLinkArrows = false
    this.linkArrowOverrides = overrides
    this.linkArrowPositions = this.inputLinkArrowPositions?.length === count ? this.inputLinkArrowPositions : undefined
  }

  public updateLinkStrength (): void {
    if (this.linksNumber === undefined) {
      this.linkStrength = undefined
    }

    if (this.inputLinkStrength === undefined || this.inputLinkStrength.length !== this.linksNumber) {
      this.linkStrength = undefined
    } else {
      this.linkStrength = this.inputLinkStrength
    }
  }

  public updateClusters (): void {
    // Without points there are no centroids to read or cluster textures to upload.
    if (!this.pointsNumber) {
      this.pointClusters = undefined
      this.clusterPositions = undefined
      this.clusterStrength = undefined
      return
    }
    if (this.inputPointClusters === undefined || this.inputPointClusters.length !== this.pointsNumber) {
      this.pointClusters = undefined
    } else {
      this.pointClusters = this.inputPointClusters
    }
    if (this.inputClusterPositions === undefined) {
      this.clusterPositions = undefined
    } else {
      this.clusterPositions = this.inputClusterPositions
    }
    if (this.inputClusterStrength === undefined || this.inputClusterStrength.length !== this.pointsNumber) {
      this.clusterStrength = undefined
    } else {
      this.clusterStrength = this.inputClusterStrength
    }
  }

  /**
   * Updates the per-point attractors and strengths from the input data.
   * Like the other channels, a mismatched length disables the channel instead of
   * reading another point's data; the caller's arrays are never edited.
   */
  public updateAttractors (): void {
    if (this.pointsNumber === undefined) {
      this.pointAttractors = undefined
      this.pointAttractorStrength = undefined
      return
    }
    if (this.inputPointAttractors === undefined || this.inputPointAttractors.length !== this.pointsNumber * 2) {
      this.pointAttractors = undefined
    } else {
      this.pointAttractors = this.inputPointAttractors
    }
    if (this.inputPointAttractorStrength === undefined || this.inputPointAttractorStrength.length !== this.pointsNumber) {
      this.pointAttractorStrength = undefined
    } else {
      this.pointAttractorStrength = this.inputPointAttractorStrength
    }
  }

  public update (): void {
    this.updatePoints()
    this.updatePointColor()
    this.updatePointRingColor()
    this.updatePointSize()
    this.updatePointStrokeColor()
    this.updatePointStrokeWidth()
    this.updatePointShape()
    this.updatePointImageIndices()
    this.updatePointImageSizes()
    this.updatePointRenderOrder()

    this.updateLinks()
    this.updateLinkColor()
    this.updateLinkWidth()
    this.updateArrows()
    this.updateLinkStyles()
    this.updateLinkStrength()

    this.updateClusters()
    this.updateAttractors()

    const topologyChanged = this._isLinkGroupingStale
    if (topologyChanged || this._linkGroupingPointsNumber !== this.pointsNumber) {
      this._groupLinksByPoint()
      this._calculateDegrees()
      if (topologyChanged) this._linkTopologyRevision = ++GraphData.nextLinkTopologyRevision
    }
  }

  /**
   * Returns unique point indices that are neighbors of the given point(s) —
   * i.e., connected by a link in either direction.
   * @param pointIndices - A single point index or an array of point indices.
   * @returns Array of neighboring point indices.
   */
  public getNeighboringPointIndices (pointIndices: number | number[]): number[] {
    const indices = Array.isArray(pointIndices) ? pointIndices : [pointIndices]
    const result = new Set<number>()
    const bothDirections = [this.linksBySource, this.linksByTarget]
    for (const index of indices) {
      if (!this.isPointIndex(index)) continue
      for (const linksByPoint of bothDirections) {
        if (!linksByPoint) continue
        const { offsets, neighbors } = linksByPoint
        const end = offsets[index + 1] as number
        for (let i = offsets[index] as number; i < end; i++) result.add(neighbors[i] as number)
      }
    }
    return [...result]
  }

  /**
   * Returns unique link indices where both the source and target endpoints
   * are within the given point(s). Only links fully contained in the set are returned.
   * @param pointIndices - A single point index or an array of point indices.
   * @returns Array of link indices connecting points within the provided set.
   */
  public getConnectedLinkIndices (pointIndices: number | number[]): number[] {
    const indices = Array.isArray(pointIndices) ? pointIndices : [pointIndices]
    const indexSet = new Set(indices)
    const result: number[] = []
    if (!this.linksBySource) return result
    const { offsets, neighbors, linkIndices } = this.linksBySource
    for (const index of indexSet) {
      if (!this.isPointIndex(index)) continue
      const end = offsets[index + 1] as number
      for (let i = offsets[index] as number; i < end; i++) {
        if (indexSet.has(neighbors[i] as number)) result.push(linkIndices[i] as number)
      }
    }
    return result
  }

  /**
   * Returns unique point indices at the endpoints (source and target) of the given link(s).
   * @param linkIndices - A single link index or an array of link indices.
   * @returns Array of point indices at the ends of the provided links.
   */
  public getConnectedPointIndices (linkIndices: number | number[]): number[] {
    const indices = Array.isArray(linkIndices) ? linkIndices : [linkIndices]
    const result = new Set<number>()
    if (this.links === undefined) return []
    const linksNumber = this.linksNumber ?? 0
    for (const linkIndex of indices) {
      // A fractional index reads one endpoint from each of two neighbouring links.
      if (!Number.isInteger(linkIndex) || linkIndex < 0 || linkIndex >= linksNumber) continue
      const sourceIndex = this.links[linkIndex * 2]
      const targetIndex = this.links[linkIndex * 2 + 1]
      // Read straight from `links`, so the endpoint check the adjacency build
      // applies has to be repeated here: a link with one invalid endpoint
      // contributes neither.
      if (!this.isPointIndex(sourceIndex) || !this.isPointIndex(targetIndex)) continue
      result.add(sourceIndex)
      result.add(targetIndex)
    }
    return [...result]
  }

  private _groupLinksByPoint (): void {
    const { links, linksNumber, pointsNumber } = this
    this._isLinkGroupingStale = false
    this._linkGroupingPointsNumber = pointsNumber
    this._sourceIndexToTargetIndices = undefined
    this._targetIndexToSourceIndices = undefined
    if (links === undefined || linksNumber === undefined || pointsNumber === undefined) {
      this.linksBySource = undefined
      this.linksByTarget = undefined
      return
    }

    const sourceOffsets = new Uint32Array(pointsNumber + 1)
    const targetOffsets = new Uint32Array(pointsNumber + 1)
    for (let i = 0; i < linksNumber; i++) {
      const sourceIndex = links[i * 2]
      const targetIndex = links[i * 2 + 1]
      // Both endpoints must be real points, or `getNeighboringPointIndices` would
      // return a point the caller cannot look up. Skipped rather than dropped, so
      // link indices stay the caller's own.
      if (!this.isPointIndex(sourceIndex) || !this.isPointIndex(targetIndex)) continue
      sourceOffsets[sourceIndex + 1] = (sourceOffsets[sourceIndex + 1] as number) + 1
      targetOffsets[targetIndex + 1] = (targetOffsets[targetIndex + 1] as number) + 1
    }
    for (let point = 0; point < pointsNumber; point++) {
      sourceOffsets[point + 1] = (sourceOffsets[point + 1] as number) + (sourceOffsets[point] as number)
      targetOffsets[point + 1] = (targetOffsets[point + 1] as number) + (targetOffsets[point] as number)
    }

    const groupedLinksNumber = sourceOffsets[pointsNumber] as number
    const linksBySource = { offsets: sourceOffsets, neighbors: new Uint32Array(groupedLinksNumber), linkIndices: new Uint32Array(groupedLinksNumber) }
    const linksByTarget = { offsets: targetOffsets, neighbors: new Uint32Array(groupedLinksNumber), linkIndices: new Uint32Array(groupedLinksNumber) }
    const nextSourceSlot = sourceOffsets.slice(0, pointsNumber)
    const nextTargetSlot = targetOffsets.slice(0, pointsNumber)
    for (let i = 0; i < linksNumber; i++) {
      const sourceIndex = links[i * 2]
      const targetIndex = links[i * 2 + 1]
      if (!this.isPointIndex(sourceIndex) || !this.isPointIndex(targetIndex)) continue
      const sourceSlot = nextSourceSlot[sourceIndex] as number
      nextSourceSlot[sourceIndex] = sourceSlot + 1
      linksBySource.neighbors[sourceSlot] = targetIndex
      linksBySource.linkIndices[sourceSlot] = i
      const targetSlot = nextTargetSlot[targetIndex] as number
      nextTargetSlot[targetIndex] = targetSlot + 1
      linksByTarget.neighbors[targetSlot] = sourceIndex
      linksByTarget.linkIndices[targetSlot] = i
    }
    this.linksBySource = linksBySource
    this.linksByTarget = linksByTarget
  }

  private _calculateDegrees (): void {
    const pointsNumber = this.pointsNumber
    if (pointsNumber === undefined) {
      this.degree = undefined
      this.inDegree = undefined
      this.outDegree = undefined
      return
    }

    this.degree = new Array(pointsNumber).fill(0)
    this.inDegree = new Array(pointsNumber).fill(0)
    this.outDegree = new Array(pointsNumber).fill(0)

    const sourceOffsets = this.linksBySource?.offsets
    const targetOffsets = this.linksByTarget?.offsets
    if (!sourceOffsets || !targetOffsets) return
    for (let i = 0; i < pointsNumber; i++) {
      const inDegree = (targetOffsets[i + 1] as number) - (targetOffsets[i] as number)
      const outDegree = (sourceOffsets[i + 1] as number) - (sourceOffsets[i] as number)
      this.inDegree[i] = inDegree
      this.outDegree[i] = outDegree
      this.degree[i] = inDegree + outDegree
    }
  }
}
