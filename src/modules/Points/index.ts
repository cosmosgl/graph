import { Framebuffer, Buffer, Texture, UniformStore, RenderPass, type RenderPipelineParameters, type BufferLayout } from '@luma.gl/core'
import { Model } from '@luma.gl/engine'
import type { ShaderModule } from '@luma.gl/shadertools'
// import { scaleLinear } from 'd3-scale'
// import { extent } from 'd3-array'
import { CoreModule, BASE_PIPELINE_PARAMETERS } from '@/graph/modules/core-module'
import type { Mat4Array, Hovered } from '@/graph/modules/Store'
import { defaultConfigValues, EXIT_DEFAULT_SIZE, EXIT_DEFAULT_COLOR_CHANNEL, EDGE_RAMP_PX, POINT_RING_SCALE } from '@/graph/variables'
import drawPointsFrag from '@/graph/modules/Points/draw-points.frag?raw'
import drawPointsVert from '@/graph/modules/Points/draw-points.vert?raw'
import { oklabModule } from '@/graph/modules/Shared/oklab-module'
import { shapeGeometryModule } from '@/graph/modules/Shared/shape-geometry-module'
import findPointsInRectFrag from '@/graph/modules/Points/find-points-in-rect.frag?raw'
import findPointsInPolygonFrag from '@/graph/modules/Points/find-points-in-polygon.frag?raw'
import drawHighlightedFrag from '@/graph/modules/Points/draw-highlighted.frag?raw'
import drawHighlightedVert from '@/graph/modules/Points/draw-highlighted.vert?raw'
import fillPickingBufferFrag from '@/graph/modules/Points/fill-picking-buffer.frag?raw'
import fillPickingBufferVert from '@/graph/modules/Points/fill-picking-buffer.vert?raw'
import { PointShape } from '@/graph/modules/GraphData'
import { pointSizeModule } from '@/graph/modules/Points/point-size-module'
import { exitRampModule } from '@/graph/modules/Points/exit-ramp-module'
import { pickingColorModule } from '@/graph/modules/Shared/picking-color-module'
import fillGridWithSampledPointsFrag from '@/graph/modules/Points/fill-sampled-points.frag?raw'
import fillGridWithSampledPointsVert from '@/graph/modules/Points/fill-sampled-points.vert?raw'
import updatePositionFrag from '@/graph/modules/Points/update-position.frag?raw'
import interpolatePositionFrag from '@/graph/modules/Points/interpolate-position.frag?raw'
import { createIndexesForBuffer, updateAttributeBuffer, updateAttributeBuffers } from '@/graph/modules/Shared/buffer'
import { getBytesPerRow } from '@/graph/modules/Shared/texture-utils'
import trackPositionsFrag from '@/graph/modules/Points/track-positions.frag?raw'
import dragPointFrag from '@/graph/modules/Points/drag-point.frag?raw'
import updateVert from '@/graph/modules/Shared/quad.vert?raw'
import { readPixels, isPointAbsent, getRgbaColor } from '@/graph/helper'
import { ensureVec2, ensureVec4, glslFloatLiteral } from '@/graph/modules/Shared/uniform-utils'
import { createAtlasDataFromImageData } from '@/graph/modules/Points/atlas-utils'
import { buildPositionTextureData, buildSourcePositionTextureData, toFiniteCoordinate } from '@/graph/modules/Points/position-utils'
import { PickingReadback } from '@/graph/modules/Points/picking-readback'
import { PointTrackerImpl, type PointTrackerHost } from '@/graph/modules/Points/point-tracker'
import { PICKING_RESOLUTION_SCALE, PICKING_WINDOW_SIZE } from '@/graph/modules/Points/picking-constants'
import { getPickingBufferSize, getPickingWindow, resolveNearestPickedPoint, type PickingWindow } from '@/graph/modules/Points/picking-utils'
import { Transition, TransitionProperty } from '@/graph/modules/Transition'

const BLEND_PARAMETERS = {
  blend: true,
  blendColorOperation: 'add',
  blendColorSrcFactor: 'src-alpha',
  blendColorDstFactor: 'one-minus-src-alpha',
  blendAlphaOperation: 'add',
  blendAlphaSrcFactor: 'one',
  blendAlphaDstFactor: 'one-minus-src-alpha',
} as const

/** Standard single-pass point drawing: blended, no depth testing. */
const DEFAULT_DRAW_PARAMETERS: RenderPipelineParameters = {
  ...BASE_PIPELINE_PARAMETERS,
  ...BLEND_PARAMETERS,
}

/**
 * Occlusion-culling pass A: fully opaque point interiors drawn front-to-back
 * (reversed render order) so early-z rejects fragments hidden behind nearer points.
 */
const CORE_PASS_PARAMETERS: RenderPipelineParameters = {
  ...BASE_PIPELINE_PARAMETERS,
  blend: false,
  depthWriteEnabled: true,
  depthCompare: 'less',
}

/**
 * Occlusion-culling pass B: antialiasing fringes and translucent points drawn
 * back-to-front, depth-tested against the cores. A point's own core fails
 * 'less' at equal z, so nothing draws twice.
 */
const FRINGE_PASS_PARAMETERS: RenderPipelineParameters = {
  ...BASE_PIPELINE_PARAMETERS,
  ...BLEND_PARAMETERS,
  depthCompare: 'less',
}

// The shared constants (variables.ts) the point and ring shaders read as #defines. luma types
// `defines` boolean-only, but its runtime injects any value verbatim as `#define KEY value`.
const POINT_SHADER_DEFINES = {
  EXIT_DEFAULT_SIZE: glslFloatLiteral(EXIT_DEFAULT_SIZE),
  EXIT_DEFAULT_COLOR_CHANNEL: glslFloatLiteral(EXIT_DEFAULT_COLOR_CHANNEL),
  EDGE_RAMP_PX: glslFloatLiteral(EDGE_RAMP_PX),
  POINT_RING_SCALE: glslFloatLiteral(POINT_RING_SCALE),
} as unknown as Record<string, boolean>

/**
 * `simulationFriction` as update-position.frag receives it: a non-finite value runs at the
 * default. The shader keeps positions finite by dropping a non-finite velocity, which it reads
 * from a texture; friction is applied after that test, and a NaN or infinite friction makes
 * every step non-finite (even a resting point's: `0 × Infinity` is NaN), so it would turn
 * every position non-finite for good.
 */
function getFriction (friction: number): number {
  return Number.isFinite(friction) ? friction : defaultConfigValues.simulationFriction
}

/** Stroke defaults handed to the point vertex shader every frame (see `Points.getStrokeUniforms`). */
interface StrokeUniforms {
  strokeContrast: number;
  strokeDefaultShade: number;
  strokeDefaultWidth: number;
  strokeDefaultColor: [number, number, number, number];
}

/** Point draw uniform values shared by the store, defaults, and per-frame updates. */
type DrawUniforms = {
  drawVertexUniforms: {
    ratio: number;
    sizeScale: number;
    pointsTextureSize: number;
    transformationMatrix: Mat4Array;
    worldOrigin: [number, number];
    screenSize: [number, number];
    greyoutColor: [number, number, number, number];
    backgroundColor: [number, number, number, number];
    scalePointsOnZoom: number;
    maxPointSize: number;
    isDarkenGreyout: number;
    skipHighlighted: number;
    skipGreyed: number;
    hasImages: number;
    imageCount: number;
    imageAtlasCoordsTextureSize: number;
    transitionProgress: number;
    animateColors: number;
    animateSizes: number;
    animatePositions: number;
    pointDefaultColor: [number, number, number, number];
    pointDefaultSize: number;
    pointsNumber: number;
    strokeContrast: number;
    strokeDefaultShade: number;
    strokeDefaultWidth: number;
    strokeDefaultColor: [number, number, number, number];
    animateStrokeColors: number;
    animateStrokeWidths: number;
    ringDefaultColor: [number, number, number, number];
    ringDefaultShade: number;
    ringContrast: number;
  };
  drawFragmentUniforms: {
    greyoutOpacity: number;
    pointOpacity: number;
    isDarkenGreyout: number;
    backgroundColor: [number, number, number, number];
    outlineWidth: number;
    renderMode: number;
    pickingAlpha: number;
    pickingIndexOffset: number;
  };
}

type DrawVertexValues = Omit<DrawUniforms['drawVertexUniforms'], 'skipHighlighted' | 'skipGreyed'>
type DrawFragmentValues = Omit<DrawUniforms['drawFragmentUniforms'], 'pickingAlpha' | 'pickingIndexOffset'>

export class Points extends CoreModule implements PointTrackerHost {
  public transition: Transition | undefined
  public currentPositionFbo: Framebuffer | undefined
  public previousPositionFbo: Framebuffer | undefined
  public sourcePositionFbo: Framebuffer | undefined
  public targetPositionFbo: Framebuffer | undefined
  public velocityFbo: Framebuffer | undefined
  public searchFbo: Framebuffer | undefined
  /**
   * Screen-space picking buffer: [index, x, y] per pixel (index -1 = empty),
   * at a reduced resolution. Filled by `updatePickingBuffer()` only when the
   * scene changed (`isPickingBufferStale`); hover then just reads a small
   * window under the cursor, so picking cost is independent of the point count
   * while the scene is static.
   */
  public pickingFbo: Framebuffer | undefined
  /**
   * Set when point positions / sizes / highlight status / the view transform
   * changed since the picking buffer was last filled. Graph marks it from the
   * frame loop; Points marks it on data updates.
   */
  public isPickingBufferStale = true
  public scaleX: ((x: number) => number) | undefined
  public scaleY: ((y: number) => number) | undefined
  public shouldSkipRescale: boolean | undefined
  public imageAtlasTexture: Texture | undefined
  public imageCount = 0
  /**
   * Where each point is right now. Every reader of point positions — draw,
   * hover, tracking, `getPointPositions()`, `getTrackedPointPositionsMap()` —
   * reads this texture and trusts it matches what's on screen.
   *
   * New contents come from one of four places:
   *   - `interpolatePosition()` — each frame while a transition is running
   *   - `updatePosition()`      — each simulation tick
   *   - `drag()`                — while dragging a point
   *   - `writePositionTexture()` from `updatePositions()` — direct CPU upload
   *     when no transition is running, and to fill a newly created texture
   *     before any shader reads it
   *
   * To preserve the "matches what's on screen" invariant, we only upload from
   * the CPU when no shader is about to write to it. `updatePositions()` makes
   * that call.
   */
  public currentPositionTexture: Texture | undefined
  /**
   * Monotonic counter for external consumers of `currentPositionTexture`
   * (see `Graph.getPointPositionTexture()`). Incremented whenever the texture's
   * identity or contents change: every ping-pong swap (each swap precedes a GPU
   * write), every CPU upload from `updatePositions()`, every transition
   * interpolation frame, and every sparse position write. A consumer that
   * cached `{texture, version}` re-fetches when the version differs.
   */
  public positionVersion = 0
  /**
   * Goes up when the point list changes: the count, or which points are absent. New
   * coordinates for the same points leave it alone. A tracker compares it to learn that
   * its cache, or its copy in flight, describes another point list.
   */
  public pointListVersion = 0
  /**
   * Goes up on every simulation step that ran, on any host. A reader compares it to the
   * step of its last read to learn that it paused while points moved: its cache then
   * predates the pause.
   */
  public stepVersion = 0
  /**
   * Set by `Graph`: asks for a frame that will issue a non-blocking copy, and tells whether
   * one is coming. Unset on a standalone simulation, where the read issues the copy itself.
   */
  public requestTick: (() => boolean) | undefined
  /**
   * Set by the simulation: runs a pass under the GL state the offscreen passes assume on a
   * device shared with a host, and hands the host its state back after. The tracker gather
   * goes through it, because that draw also runs between steps.
   */
  public withHostState: ((work: () => void) => void) | undefined
  /**
   * Holds the previous frame of positions so simulation and drag shaders can
   * read it while writing the new frame into `currentPositionTexture` in the
   * same render pass (a single texture cannot be both read and written in one
   * pass). `swapFbo()` rotates current and previous each frame.
   */
  public previousPositionTexture: Texture | undefined
  public velocityTexture: Texture | undefined
  public pointStatusTexture: Texture | undefined
  /**
   * Exit status, derived from NaN positions (R = previous absence, G = current
   * absence; 1 = absent). The single source of truth for "is this point leaving /
   * gone": the point and ring draws blend R→G by transition progress for the fade
   * gone-guard, while the integrator and force modules read G to exclude absent
   * points from physics. Public so the force modules can sample it.
   *
   * While no point is (or was) absent — the common no-NaN case — this is a 1×1
   * all-zero stand-in: any sample returns "present", the texel stays
   * cache-resident so the per-vertex fetch costs ~nothing, and the full-size
   * texture is never allocated.
   */
  public exitTexture: Texture | undefined
  /**
   * Mirrors the current point colors into a texture (RGBA32F, sized `pointsTextureSize`)
   * so the Lines shader can sample each link's endpoint colors for gradient links.
   * Written by `updateColor()` and exists only while `linkColorInterpolateFromEndpoints`
   * is enabled — `undefined` otherwise, so non-gradient graphs pay nothing. Like
   * `GraphData.pointColors`, channels may be NaN ("use the default") — the lines
   * shader resolves them at read time, mirroring the point draw shader.
   */
  public pointColorsTexture: Texture | undefined
  /** Counts rebuilds of `drawnSizeTexture`: how a reader learns that point sizes changed. */
  public drawnSizeVersion = 0
  /**
   * Start of a position transition — the "from" positions blended by
   * `interpolatePosition()`. Populated by `updatePositions()` when an animated
   * `setPointPositions()` arrives, either via a fast GPU copy of
   * `currentPositionTexture` (same point count) or a CPU-side remap when the
   * count changed. Untouched outside an active transition.
   */
  public sourcePositionTexture: Texture | undefined
  /**
   * End of a position transition — the "to" positions blended by
   * `interpolatePosition()`. Populated by `updatePositions()` from the latest
   * `setPointPositions()` argument when a transition starts. Untouched outside
   * an active transition.
   */
  public targetPositionTexture: Texture | undefined
  /**
   * Whether the positions are unchanged since the cluster centroids were last computed for
   * the CPU: a blocking `Clusters.getCentroidPositions()`, or a readback `Clusters` issued.
   * Cleared here whenever the GPU point positions change (simulation step, drag, transition,
   * data upload); set by `Clusters`.
   */
  public areClusterCentroidsUpToDate = false
  private ringColorBuffer: Buffer | undefined
  private sourceColorBuffer: Buffer | undefined
  private targetColorBuffer: Buffer | undefined
  private previousColorData: Float32Array | undefined
  private sourceSizeBuffer: Buffer | undefined
  private targetSizeBuffer: Buffer | undefined
  private sourceStrokeColorBuffer: Buffer | undefined
  private targetStrokeColorBuffer: Buffer | undefined
  private previousStrokeColorData: Float32Array | undefined
  private sourceStrokeWidthBuffer: Buffer | undefined
  private targetStrokeWidthBuffer: Buffer | undefined
  private previousStrokeWidthData: Float32Array | undefined
  private previousSizeData: Float32Array | undefined
  /**
   * CPU copy of `sourceSizeBuffer`. The hover/focus ring is a single quad, so its
   * point's source size reaches the ring shader as a uniform rather than an attribute.
   */
  private sourceSizeData: Float32Array | undefined
  /**
   * Previous-frame absence per point (1 = absent), kept so the next `updateExit`
   * can fill the exit texture's R (previous) channel.
   */
  private previousExitData: Float32Array | undefined
  /**
   * Whether any point is absent as of the latest update (= any(`previousExitData`)),
   * stored so the next `updateExit` doesn't rescan for it.
   */
  private hasAnyAbsentPoint = false
  /** The point count `pointListVersion` was last compared against. */
  private pointListCount = 0
  private shapeBuffer: Buffer | undefined
  private imageIndicesBuffer: Buffer | undefined
  private imageSizesBuffer: Buffer | undefined
  private imageAtlasCoordsTexture: Texture | undefined
  private imageAtlasCoordsTextureSize: number | undefined
  /**
   * The trackers following sets of points (see `PointTracker`). `gatherTrackers()` gathers
   * each one after every write to the position texture.
   */
  private trackers = new Set<PointTrackerImpl>()
  private sampledPointsFbo: Framebuffer | undefined
  private drawCommand: Model | undefined
  /**
   * Occlusion-culling pass A model. Shares attribute buffers, uniform buffers
   * and the cached GL program with `drawCommand`; differs only in parameters
   * (depth write, no blend) and the reversed index buffer (front-to-back order).
   */
  private drawCoreCommand: Model | undefined
  private drawHighlightedCommand: Model | undefined
  /** The host picking pass: the draw program over the same attributes, blend off, hard edges. */
  private drawPickingCommand: Model | undefined
  private updatePositionCommand: Model | undefined
  private interpolatePositionCommand: Model | undefined
  private dragPointCommand: Model | undefined
  private findPointsInRectCommand: Model | undefined
  private findPointsInPolygonCommand: Model | undefined
  private fillPickingBufferCommand: Model | undefined
  private sampledReadback: PickingReadback | undefined
  private sampledReadbackKey: string | undefined
  private isSampledReadbackWanted = false
  private sampledCache: { key: string; pixels: Float32Array } | undefined
  private sampledOrderVersion = 0
  private fillSampledPointsFboCommand: Model | undefined
  private trackPointsCommand: Model | undefined
  // Vertex buffers for quad rendering (Model doesn't destroy them automatically)
  private updatePositionVertexCoordBuffer: Buffer | undefined
  private interpolatePositionVertexCoordBuffer: Buffer | undefined
  private dragPointVertexCoordBuffer: Buffer | undefined
  private findPointsInRectVertexCoordBuffer: Buffer | undefined
  private findPointsInPolygonVertexCoordBuffer: Buffer | undefined
  private drawHighlightedVertexCoordBuffer: Buffer | undefined
  private trackPointsVertexCoordBuffer: Buffer | undefined
  private searchTexture: Texture | undefined
  private pickingTexture: Texture | undefined
  private pickingReadback: PickingReadback | undefined
  /** Cursor window issued to the async readback, in picking-buffer pixels. */
  private issuedPickingWindow: PickingWindow | undefined
  private pinnedStatusTexture: Texture | undefined
  /**
   * Target footprint size (R, from `GraphData.getResolvedPointFootprint`) and
   * square flag (G), shared by rectangle and polygon selection. Rebuilt lazily
   * by either query when `isSizeTextureStale`. Size, shape, image-size,
   * image-index and image-set updates can change the selection footprint.
   */
  private sizeTexture: Texture | undefined
  private isSizeTextureStale = true
  /**
   * What decides the size a point is drawn at, per point: R = source size, G = target size
   * (both raw, `NaN` = use the default), B = image size (`0` when the point draws no image).
   * A holds the shape id. Images keep the existing circular footprint.
   * The link shader resolves them by the draw-points.vert rule to end an arrowhead at its target
   * point. Built on demand by `getDrawnSizeTexture`, so a graph without such arrowheads never
   * allocates it.
   */
  private drawnSizeTexture: Texture | undefined
  private isDrawnSizeTextureStale = true
  private polygonPathTexture: Texture | undefined
  private polygonPathLength = 0
  private polygonBounds0: [number, number] = [0, 0]
  private polygonBounds1: [number, number] = [0, 0]
  private drawPointIndices: Buffer | undefined
  /**
   * Uint32 element indices holding `GraphData.pointRenderOrder` (back to front), bound to
   * every pass that paints in draw order: the point draw, the host picking pass, the
   * picking fill and the label-sampling fill. Exists only while a custom order is set; without one those
   * passes draw unindexed, in index order.
   */
  private pointRenderOrderBuffer: Buffer | undefined
  /**
   * Uint32 element indices for the front-to-back core pass: the render order reversed
   * (`[N-1 … 0]` in index order).
   */
  private reversedPointIndexBuffer: Buffer | undefined
  /**
   * Float per point: its position in the render order (its index in index order).
   * The draw shader turns it into depth, so the core and fringe passes agree on
   * which point is on top.
   */
  private renderRankBuffer: Buffer | undefined
  /** The `GraphData.pointRenderOrder` the order buffers were last built from. */
  private appliedRenderOrder: Uint32Array | undefined
  /** Cached pass-B parameter state; parameters only switch on an actual mode change. */
  private isOcclusionCullingActive = false
  private hoveredPointIndices: Buffer | undefined
  private sampledPointIndices: Buffer | undefined
  private transitionProgress = 1
  private shouldAnimatePointColors = false
  private shouldAnimatePointSizes = false
  private shouldAnimateStrokeColors = false
  private shouldAnimateStrokeWidths = false
  /** Whether the point draw models were compiled with the stroke (`POINT_STROKE`); see `isStrokeWanted`. */
  private isStrokeCompiled = false
  private isRingColorCompiled = false
  private shouldAnimatePointPositions = false

  // Uniform stores for scalar uniforms
  private updatePositionUniformStore: UniformStore<{
    updatePositionUniforms: {
      friction: number;
      /** The longest step one sub-step may take (see update-position.frag). */
      maxStep: number;
    };
  }> | undefined

  private interpolatePositionUniformStore: UniformStore<{
    interpolatePositionUniforms: {
      progress: number;
    };
  }> | undefined

  private dragPointUniformStore: UniformStore<{
    dragPointUniforms: {
      mousePos: [number, number];
      index: number;
    };
  }> | undefined

  private drawUniformStore: UniformStore<DrawUniforms> | undefined

  private findPointsInRectUniformStore: UniformStore<{
    findPointsInRectUniforms: {
      worldOrigin: [number, number];
      screenSize: [number, number];
      sizeScale: number;
      transformationMatrix: Mat4Array;
      ratio: number;
      rect0: [number, number];
      rect1: [number, number];
      scalePointsOnZoom: number;
      maxPointSize: number;
      centerOnly: number;
    };
  }> | undefined

  private findPointsInPolygonUniformStore: UniformStore<{
    findPointsInPolygonUniforms: {
      worldOrigin: [number, number];
      screenSize: [number, number];
      transformationMatrix: Mat4Array;
      polygonPathLength: number;
      sizeScale: number;
      ratio: number;
      scalePointsOnZoom: number;
      maxPointSize: number;
      polygonBounds0: [number, number];
      polygonBounds1: [number, number];
      centerOnly: number;
    };
  }> | undefined

  private fillPickingBufferUniformStore: UniformStore<{
    fillPickingBufferUniforms: {
      ratio: number;
      sizeScale: number;
      pointsTextureSize: number;
      transformationMatrix: Mat4Array;
      worldOrigin: [number, number];
      screenSize: [number, number];
      scalePointsOnZoom: number;
      pickingPixelRatio: number;
      maxPointSize: number;
      skipHighlighted: number;
      skipGreyed: number;
      pointDefaultSize: number;
      hasImages: number; // f32 in shader, not boolean
      imageCount: number;
    };
  }> | undefined

  private fillSampledPointsUniformStore: UniformStore<{
    fillSampledPointsUniforms: {
      pointsTextureSize: number;
      transformationMatrix: Mat4Array;
      worldOrigin: [number, number];
      screenSize: [number, number];
    };
  }> | undefined

  private drawHighlightedUniformStore: UniformStore<{
    drawHighlightedUniforms: {
      color: [number, number, number, number];
      width: number;
      pixelRatio: number;
      pointIndex: number;
      sourceSize: number;
      targetSize: number;
      imageSize: number;
      sizeScale: number;
      pointsTextureSize: number;
      transformationMatrix: Mat4Array;
      worldOrigin: [number, number];
      screenSize: [number, number];
      scalePointsOnZoom: number; // f32 in shader, not boolean
      maxPointSize: number;
      universalPointOpacity: number;
      greyoutOpacity: number;
      isDarkenGreyout: number; // f32 in shader, not boolean
      backgroundColor: [number, number, number, number];
      greyoutColor: [number, number, number, number];
      animatePositions: number; // f32 in shader, not boolean
      transitionProgress: number;
      animateSizes: number; // f32 in shader, not boolean
      pointDefaultSize: number;
    };
  }> | undefined

  private pointStatusState: Float32Array | undefined

  /** Whether an issued async pick is still awaiting its GPU readback. */
  public get hasPendingPickReadback (): boolean {
    return this.pickingReadback?.inFlight ?? false
  }

  /** Whether a non-blocking tracked-positions readback is still awaiting the GPU. */
  public get hasPendingTrackedReadback (): boolean {
    for (const tracker of this.trackers) if (tracker.hasPendingReadback) return true
    return false
  }

  public get hasPendingSampledReadback (): boolean {
    return this.isSampledReadbackWanted || (this.sampledReadback?.inFlight ?? false)
  }

  /** Whether the GPU has yet to reach a point readback in flight. */
  public get isReadbackPending (): boolean {
    if (this.pickingReadback?.isPending || this.sampledReadback?.isPending) return true
    for (const tracker of this.trackers) if (tracker.isReadbackPending) return true
    return false
  }

  /**
   * Whether any point can have a stroke (`GraphData.hasPointStroke`). Only then do the point
   * draw models carry the stroke attributes, varyings and fragment band (`POINT_STROKE`), and
   * only then are the stroke buffers allocated — a graph without strokes draws as if the
   * feature did not exist.
   */
  private get isStrokeWanted (): boolean {
    return this.data.hasPointStroke
  }

  /** Keep an outgoing stroke's inputs until its transition ends, including across ring variant rebuilds. */
  private get isStrokeVariantWanted (): boolean {
    const transitioning = this.transition?.isActiveFor(TransitionProperty.PointStrokeWidths) === true ||
      this.transition?.isActiveFor(TransitionProperty.PointStrokeColors) === true
    return this.isStrokeWanted || (this.isStrokeCompiled && transitioning)
  }

  /** Drops point readbacks in flight; the next read asks again. */
  public cancelPendingReadbacks (): void {
    this.discardPendingPick()
    this.sampledReadback?.cancel()
    this.isSampledReadbackWanted = false
    for (const tracker of this.trackers) tracker.cancelReadback()
  }

  public updatePositions (): boolean {
    this.resetSampledReadback()
    const { device, store, data, config: { rescalePositions, enableSimulation } } = this

    const { pointsTextureSize } = store
    if (!pointsTextureSize || !data.pointPositions || data.pointsNumber === undefined) {
      this.releaseStatusState()
      // Nothing to upload, but losing every point changes the point list too
      if (this.pointListCount !== 0) {
        this.pointListCount = 0
        this.pointListVersion++
      }
      return false
    }

    let shouldRescale = rescalePositions
    // If rescalePositions isn't specified in config and simulation is disabled, default to true
    if (rescalePositions === undefined && !enableSimulation) shouldRescale = true
    // Skip rescaling if `shouldSkipRescale` flag is set (allowing one-time skip of rescaling)
    // Temporary flag is used to skip rescaling when change point positions or adding new points by function `setPointPositions`
    // This flag overrides any other rescaling settings
    if (this.shouldSkipRescale) shouldRescale = false

    if (shouldRescale) {
      this.rescaleInitialNodePositions()
    } else if (!this.shouldSkipRescale) {
      // Only reset scale functions if not temporarily skipping rescale
      this.scaleX = undefined
      this.scaleY = undefined
    }

    // Reset temporary flag
    this.shouldSkipRescale = undefined

    const sourceCount = data.sourcePointsNumber
    const targetCount = data.targetPointsNumber
    const sameCount = sourceCount === targetCount
    const shouldAnimate =
      this.transition?.isPendingFor(TransitionProperty.Positions) === true &&
      (this.transition?.duration ?? this.config.transitionDuration) > 0 &&
      !!this.currentPositionTexture

    const targetState = buildPositionTextureData(data.pointPositions, pointsTextureSize, targetCount, store.infiniteInputEdge)

    // Position transition: `interpolatePosition()` blends source → target each frame.
    // Target is always the new layout.
    //
    // How we build source:
    //   · Same point count — GPU copy of what's on screen
    //   · Count changed — CPU readback + remap (`animatedSourceData`)
    //   · No readable prior frame — source = target
    let animatedSourceData: Float32Array | undefined
    if (shouldAnimate) {
      this.createTransitionResources()
      if (this.sourcePositionTexture && this.targetPositionTexture) {
        if (sameCount) {
          const currentPositionTexture = this.currentPositionTexture
          if (currentPositionTexture && !currentPositionTexture.destroyed) {
            const commandEncoder = this.device.createCommandEncoder()
            commandEncoder.copyTextureToTexture({
              sourceTexture: currentPositionTexture,
              destinationTexture: this.sourcePositionTexture,
              width: pointsTextureSize,
              height: pointsTextureSize,
            })
            this.device.submit(commandEncoder.finish())
          }
        } else if (this.currentPositionFbo) {
          const previousPositionPixels = readPixels(device, this.currentPositionFbo as Framebuffer)
          animatedSourceData = buildSourcePositionTextureData(
            previousPositionPixels,
            targetState,
            Math.min(sourceCount, targetCount),
            targetCount,
            pointsTextureSize
          )
          this.writePositionTexture(this.sourcePositionTexture, animatedSourceData, pointsTextureSize)
        } else {
          this.writePositionTexture(this.sourcePositionTexture, targetState, pointsTextureSize)
        }

        this.writePositionTexture(this.targetPositionTexture, targetState, pointsTextureSize)
      }
    }

    // current/previous are what draw and tracking read from.
    //
    // How we fill them:
    //   · Snap — upload final layout to both
    //   · Animate + count changed — upload remapped source to both (recreated textures must
    //     not be empty or show the target before the first interpolate frame)
    //   · Animate + same count — skip upload; buffers still show the last frame
    this.ensurePositionTextures(pointsTextureSize)
    if (!shouldAnimate) {
      this.writePositionTexture(this.currentPositionTexture!, targetState, pointsTextureSize)
      this.writePositionTexture(this.previousPositionTexture!, targetState, pointsTextureSize)
    } else if (animatedSourceData) {
      this.writePositionTexture(this.currentPositionTexture!, animatedSourceData, pointsTextureSize)
      this.writePositionTexture(this.previousPositionTexture!, animatedSourceData, pointsTextureSize)
    }
    this.areClusterCentroidsUpToDate = false
    this.markPositionsChanged()

    // Create searchTexture and framebuffer
    if (!this.searchTexture || this.searchTexture.width !== pointsTextureSize || this.searchTexture.height !== pointsTextureSize) {
      if (this.searchTexture && !this.searchTexture.destroyed) {
        this.searchTexture.destroy()
      }
      if (this.searchFbo && !this.searchFbo.destroyed) {
        this.searchFbo.destroy()
      }
      this.searchTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
      this.searchTexture.copyImageData({
        data: targetState,
        bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
      this.searchFbo = device.createFramebuffer({
        width: pointsTextureSize,
        height: pointsTextureSize,
        colorAttachments: [this.searchTexture],
      })
    } else {
      this.searchTexture.copyImageData({
        data: targetState,
        bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
    }

    // The picking buffer is (re)created lazily in updatePickingBuffer(); new
    // point data invalidates whatever it currently holds — including a pick
    // already in flight, whose indices belong to the replaced dataset.
    this.isPickingBufferStale = true
    this.discardPendingPick()

    // Create buffers
    const indexData = createIndexesForBuffer(store.pointsTextureSize)
    const requiredByteLength = indexData.byteLength

    if (!this.drawPointIndices || this.drawPointIndices.byteLength !== requiredByteLength) {
      if (this.drawPointIndices && !this.drawPointIndices.destroyed) {
        this.drawPointIndices.destroy()
      }
      this.drawPointIndices = device.createBuffer({
        data: indexData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.drawPointIndices.write(indexData)
    }

    if (this.drawCommand) {
      this.drawCommand.setAttributes({
        pointIndices: this.drawPointIndices,
      })
    }
    if (this.drawCoreCommand) {
      this.drawCoreCommand.setAttributes({
        pointIndices: this.drawPointIndices,
      })
    }
    this.updateRenderOrder()

    if (!this.hoveredPointIndices || this.hoveredPointIndices.byteLength !== requiredByteLength) {
      if (this.hoveredPointIndices && !this.hoveredPointIndices.destroyed) {
        this.hoveredPointIndices.destroy()
      }
      this.hoveredPointIndices = device.createBuffer({
        data: indexData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.hoveredPointIndices.write(indexData)
    }

    if (!this.sampledPointIndices || this.sampledPointIndices.byteLength !== requiredByteLength) {
      if (this.sampledPointIndices && !this.sampledPointIndices.destroyed) {
        this.sampledPointIndices.destroy()
      }
      this.sampledPointIndices = device.createBuffer({
        data: indexData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.sampledPointIndices.write(indexData)
    }
    if (this.fillSampledPointsFboCommand) {
      this.fillSampledPointsFboCommand.setAttributes({
        pointIndices: this.sampledPointIndices,
      })
    }

    this.updatePointStatus()
    this.updatePinnedStatus()
    this.updateExit()
    this.updateSampledPointsGrid()

    // Animated path: render loop refreshes after each `interpolatePosition()`.
    // No-animate path: no loop will run — seed once here.
    if (!shouldAnimate) this.gatherTrackers()
    return shouldAnimate
  }

  public initPrograms (): void {
    const { device, config, store, data } = this
    // Ensure textures are created before Model initialization
    if (!this.imageAtlasCoordsTexture || !this.imageAtlasTexture) {
      this.createAtlas()
    }
    // Ensure buffers exist before Model creation (Model needs attributes at creation time)
    if (!this.targetColorBuffer) this.updateColor()
    if (!this.targetSizeBuffer) this.updateSize()
    if (!this.targetStrokeColorBuffer) this.updateStrokeColor()
    if (!this.targetStrokeWidthBuffer) this.updateStrokeWidth()
    if (!this.shapeBuffer) this.updateShape()
    if (!this.imageIndicesBuffer) this.updateImageIndices()
    if (!this.imageSizesBuffer) this.updateImageSizes()
    if (!this.renderRankBuffer) this.updateRenderOrder()
    if (!this.pointStatusTexture) this.updatePointStatus()
    if (config.enableSimulation) this.ensureUpdatePositionProgram()

    // Create vertex buffer for quad
    this.dragPointVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    // Create UniformStore for dragPoint uniforms
    this.dragPointUniformStore ||= new UniformStore(device, {
      dragPointUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          mousePos: 'vec2<f32>',
          index: 'f32',
        },
        defaultUniforms: {
          mousePos: ensureVec2(store.mousePosition, [0, 0]),
          index: store.hoveredPoint?.index ?? -1,
        },
      },
    })

    this.dragPointCommand ||= new Model(device, {
      fs: dragPointFrag,
      vs: updateVert,
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.dragPointVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        dragPointUniforms: this.dragPointUniformStore.getManagedUniformBuffer('dragPointUniforms'),
        // All texture bindings will be set dynamically in drag() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })

    // Create UniformStore for draw uniforms
    this.drawUniformStore ||= new UniformStore<DrawUniforms>(device, {
      drawVertexUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          ratio: 'f32',
          transformationMatrix: 'mat4x4<f32>',
          pointsTextureSize: 'f32',
          sizeScale: 'f32',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          greyoutColor: 'vec4<f32>',
          backgroundColor: 'vec4<f32>',
          scalePointsOnZoom: 'f32',
          maxPointSize: 'f32',
          isDarkenGreyout: 'f32',
          skipHighlighted: 'f32',
          skipGreyed: 'f32',
          hasImages: 'f32',
          imageCount: 'f32',
          imageAtlasCoordsTextureSize: 'f32',
          transitionProgress: 'f32',
          animateColors: 'f32',
          animateSizes: 'f32',
          animatePositions: 'f32',
          pointDefaultColor: 'vec4<f32>',
          pointDefaultSize: 'f32',
          pointsNumber: 'f32',
          strokeContrast: 'f32',
          strokeDefaultShade: 'f32',
          strokeDefaultWidth: 'f32',
          strokeDefaultColor: 'vec4<f32>',
          animateStrokeColors: 'f32',
          animateStrokeWidths: 'f32',
          ringDefaultColor: 'vec4<f32>',
          ringDefaultShade: 'f32',
          ringContrast: 'f32',
        },
        defaultUniforms: {
          // Order MUST match uniformTypes and shader declaration
          ratio: config.pixelRatio,
          transformationMatrix: ((): Mat4Array => {
            const t = store.transform ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]
            return [
              t[0], t[1], t[2], 0,
              t[3], t[4], t[5], 0,
              t[6], t[7], t[8], 0,
              0, 0, 0, 1,
            ]
          })(),
          pointsTextureSize: store.pointsTextureSize ?? 0,
          sizeScale: config.pointSizeScale,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          greyoutColor: ensureVec4(store.greyoutPointColor, [0, 0, 0, 1]),
          backgroundColor: ensureVec4(store.backgroundColor, [0, 0, 0, 1]),
          scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0, // Convert boolean to float
          maxPointSize: store.maxPointSize,
          isDarkenGreyout: (store.isDarkenGreyout ?? false) ? 1 : 0, // Convert boolean to float
          skipHighlighted: 0, // Default to 0 (false)
          skipGreyed: 0, // Default to 0 (false)
          hasImages: (this.imageCount > 0) ? 1 : 0, // Convert boolean to float
          imageCount: this.imageCount,
          imageAtlasCoordsTextureSize: this.imageAtlasCoordsTextureSize ?? 0,
          transitionProgress: 1,
          animateColors: 0,
          animateSizes: 0,
          animatePositions: 0,
          pointDefaultColor: ensureVec4(getRgbaColor(config.pointDefaultColor), [0, 0, 0, 1]),
          pointDefaultSize: config.pointDefaultSize,
          pointsNumber: data.pointsNumber ?? 0,
          ...this.getStrokeUniforms(),
          ...this.getRingUniforms(),
          animateStrokeColors: 0,
          animateStrokeWidths: 0,
        },
      },
      drawFragmentUniforms: {
        uniformTypes: {
          greyoutOpacity: 'f32',
          pointOpacity: 'f32',
          isDarkenGreyout: 'f32',
          backgroundColor: 'vec4<f32>',
          outlineWidth: 'f32',
          renderMode: 'f32',
          pickingAlpha: 'f32',
          pickingIndexOffset: 'f32',
        },
        defaultUniforms: {
          pickingAlpha: 1,
          pickingIndexOffset: 0,
          // -1 is a sentinel value for the shader: when greyoutOpacity is -1, the shader skips opacity override (i.e. "not set")
          greyoutOpacity: config.pointGreyoutOpacity ?? -1,
          pointOpacity: config.pointOpacity,
          isDarkenGreyout: (store.isDarkenGreyout ?? false) ? 1 : 0, // Convert boolean to float
          backgroundColor: ensureVec4(store.backgroundColor, [0, 0, 0, 1]),
          outlineWidth: 0.9,
          renderMode: 0,
        },
      },
    })

    if (!this.drawCommand) {
      this.isStrokeCompiled = this.isStrokeVariantWanted
      this.isRingColorCompiled = !!this.ringColorBuffer
    }
    this.drawCommand ||= new Model(device, {
      fs: drawPointsFrag,
      vs: drawPointsVert,
      modules: this.getDrawCommandModules(),
      topology: 'point-list',
      vertexCount: data.pointsNumber ?? 0,
      indexBuffer: this.pointRenderOrderBuffer ?? null,
      attributes: this.getDrawCommandAttributes(),
      bufferLayout: this.getDrawCommandBufferLayout(),
      defines: this.getDrawCommandDefines(),
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        drawVertexUniforms: this.drawUniformStore.getManagedUniformBuffer('drawVertexUniforms'),
        drawFragmentUniforms: this.drawUniformStore.getManagedUniformBuffer('drawFragmentUniforms'),
        // All texture bindings will be set dynamically in draw() method
      },
      parameters: DEFAULT_DRAW_PARAMETERS,
    })

    // Occlusion-culling pass A model: same shaders, attributes and uniform
    // buffers as drawCommand (PipelineFactory reuses the cached GL program),
    // but draws front-to-back via the reversed index buffer with depth writes
    // and no blending. draw() decides each frame whether to use it.
    this.drawCoreCommand ||= new Model(device, {
      fs: drawPointsFrag,
      vs: drawPointsVert,
      modules: this.getDrawCommandModules(),
      topology: 'point-list',
      vertexCount: data.pointsNumber ?? 0,
      indexBuffer: this.reversedPointIndexBuffer ?? null,
      attributes: this.getDrawCommandAttributes(),
      bufferLayout: this.getDrawCommandBufferLayout(),
      defines: this.getDrawCommandDefines(),
      bindings: {
        drawVertexUniforms: this.drawUniformStore.getManagedUniformBuffer('drawVertexUniforms'),
        drawFragmentUniforms: this.drawUniformStore.getManagedUniformBuffer('drawFragmentUniforms'),
        // All texture bindings will be set dynamically in draw() method
      },
      parameters: CORE_PASS_PARAMETERS,
    })

    // Create vertex buffer for quad
    this.findPointsInRectVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    // Create UniformStore for findPointsInRect uniforms
    this.findPointsInRectUniformStore ||= new UniformStore(device, {
      findPointsInRectUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          sizeScale: 'f32',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          ratio: 'f32',
          transformationMatrix: 'mat4x4<f32>',
          rect0: 'vec2<f32>',
          rect1: 'vec2<f32>',
          scalePointsOnZoom: 'f32',
          maxPointSize: 'f32',
          centerOnly: 'f32',
        },
        defaultUniforms: {
          sizeScale: config.pointSizeScale,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          ratio: config.pixelRatio,
          transformationMatrix: store.transformationMatrix4x4,
          rect0: ensureVec2(store.searchArea?.[0], [0, 0]),
          rect1: ensureVec2(store.searchArea?.[1], [0, 0]),
          scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0,
          maxPointSize: store.maxPointSize,
          centerOnly: config.pointSelectionMode === 'center' ? 1 : 0,
        },
      },
    })

    this.findPointsInRectCommand ||= new Model(device, {
      fs: findPointsInRectFrag,
      vs: updateVert,
      modules: [pointSizeModule, shapeGeometryModule],
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.findPointsInRectVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        findPointsInRectUniforms: this.findPointsInRectUniformStore.getManagedUniformBuffer('findPointsInRectUniforms'),
        // All texture bindings will be set dynamically in findPointsInRect() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })

    // Create vertex buffer for quad
    this.findPointsInPolygonVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    // Create UniformStore for findPointsInPolygon uniforms
    this.findPointsInPolygonUniformStore ||= new UniformStore(device, {
      findPointsInPolygonUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          transformationMatrix: 'mat4x4<f32>',
          polygonPathLength: 'f32',
          sizeScale: 'f32',
          ratio: 'f32',
          scalePointsOnZoom: 'f32',
          maxPointSize: 'f32',
          polygonBounds0: 'vec2<f32>',
          polygonBounds1: 'vec2<f32>',
          centerOnly: 'f32',
        },
        defaultUniforms: {
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          transformationMatrix: store.transformationMatrix4x4,
          polygonPathLength: this.polygonPathLength,
          sizeScale: config.pointSizeScale,
          ratio: config.pixelRatio,
          scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0,
          maxPointSize: store.maxPointSize,
          polygonBounds0: this.polygonBounds0,
          polygonBounds1: this.polygonBounds1,
          centerOnly: config.pointSelectionMode === 'center' ? 1 : 0,
        },
      },
    })

    this.findPointsInPolygonCommand ||= new Model(device, {
      fs: findPointsInPolygonFrag,
      vs: updateVert,
      modules: [pointSizeModule, shapeGeometryModule],
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.findPointsInPolygonVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        findPointsInPolygonUniforms: this.findPointsInPolygonUniformStore
          .getManagedUniformBuffer('findPointsInPolygonUniforms'),
        // All texture bindings will be set dynamically in findPointsInPolygon() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })

    // Create UniformStore for fillPickingBuffer uniforms
    this.fillPickingBufferUniformStore ||= new UniformStore(device, {
      fillPickingBufferUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          pointsTextureSize: 'f32',
          sizeScale: 'f32',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          ratio: 'f32',
          pickingPixelRatio: 'f32',
          transformationMatrix: 'mat4x4<f32>',
          scalePointsOnZoom: 'f32',
          maxPointSize: 'f32',
          skipHighlighted: 'f32',
          skipGreyed: 'f32',
          pointDefaultSize: 'f32',
          hasImages: 'f32',
          imageCount: 'f32',
        },
        defaultUniforms: {
          pointsTextureSize: store.pointsTextureSize ?? 0,
          sizeScale: config.pointSizeScale,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          ratio: config.pixelRatio,
          pickingPixelRatio: PICKING_RESOLUTION_SCALE,
          transformationMatrix: store.transformationMatrix4x4,
          scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0,
          maxPointSize: store.maxPointSize,
          skipHighlighted: 0,
          skipGreyed: 0,
          pointDefaultSize: config.pointDefaultSize,
          hasImages: 0,
          imageCount: 0,
        },
      },
    })

    this.fillPickingBufferCommand ||= new Model(device, {
      fs: fillPickingBufferFrag,
      vs: fillPickingBufferVert,
      modules: [pointSizeModule],
      topology: 'point-list',
      vertexCount: data.pointsNumber ?? 0,
      indexBuffer: this.pointRenderOrderBuffer ?? null,
      attributes: {
        ...(this.hoveredPointIndices && { pointIndices: this.hoveredPointIndices }),
        ...(this.targetSizeBuffer && { size: this.targetSizeBuffer }),
        ...(this.imageSizesBuffer && { imageSize: this.imageSizesBuffer }),
        ...(this.imageIndicesBuffer && { imageIndex: this.imageIndicesBuffer }),
      },
      bufferLayout: [
        { name: 'pointIndices', format: 'float32x2' },
        { name: 'size', format: 'float32' },
        { name: 'imageSize', format: 'float32' },
        { name: 'imageIndex', format: 'float32' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        fillPickingBufferUniforms: this.fillPickingBufferUniformStore.getManagedUniformBuffer('fillPickingBufferUniforms'),
        // All texture bindings will be set dynamically in updatePickingBuffer() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })

    // Create UniformStore for fillSampledPoints uniforms
    this.fillSampledPointsUniformStore ||= new UniformStore(device, {
      fillSampledPointsUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          pointsTextureSize: 'f32',
          transformationMatrix: 'mat4x4<f32>',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
        },
        defaultUniforms: {
          pointsTextureSize: store.pointsTextureSize ?? 0,
          transformationMatrix: store.transformationMatrix4x4,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
        },
      },
    })

    this.fillSampledPointsFboCommand ||= new Model(device, {
      fs: fillGridWithSampledPointsFrag,
      vs: fillGridWithSampledPointsVert,
      topology: 'point-list',
      vertexCount: data.pointsNumber ?? 0,
      indexBuffer: this.pointRenderOrderBuffer ?? null,
      attributes: {
        ...(this.sampledPointIndices && { pointIndices: this.sampledPointIndices }),
      },
      bufferLayout: [
        { name: 'pointIndices', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        fillSampledPointsUniforms: this.fillSampledPointsUniformStore.getManagedUniformBuffer('fillSampledPointsUniforms'),
        // All texture bindings will be set dynamically in getSampledPointPositionsMap() and getSampledPoints() methods
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })

    this.drawHighlightedVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    this.drawHighlightedUniformStore ||= new UniformStore(device, {
      drawHighlightedUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          // Vertex shader uniforms:
          sourceSize: 'f32',
          targetSize: 'f32',
          imageSize: 'f32',
          transformationMatrix: 'mat4x4<f32>',
          pointsTextureSize: 'f32',
          sizeScale: 'f32',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          scalePointsOnZoom: 'f32',
          pointIndex: 'f32',
          maxPointSize: 'f32',
          color: 'vec4<f32>',
          universalPointOpacity: 'f32',
          greyoutOpacity: 'f32',
          isDarkenGreyout: 'f32',
          backgroundColor: 'vec4<f32>',
          greyoutColor: 'vec4<f32>',
          animatePositions: 'f32',
          transitionProgress: 'f32',
          animateSizes: 'f32',
          pointDefaultSize: 'f32',
          // Fragment shader uniforms (width is in same block):
          width: 'f32',
          pixelRatio: 'f32',
        },
        defaultUniforms: {
          sourceSize: 1,
          targetSize: 1,
          imageSize: 0,
          transformationMatrix: store.transformationMatrix4x4,
          pointsTextureSize: store.pointsTextureSize ?? 0,
          sizeScale: config.pointSizeScale,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0,
          pointIndex: -1,
          maxPointSize: store.maxPointSize,
          color: [0, 0, 0, 1],
          universalPointOpacity: config.pointOpacity,
          // -1 is a sentinel value for the shader: when greyoutOpacity is -1, the shader skips opacity override (i.e. "not set")
          greyoutOpacity: config.pointGreyoutOpacity ?? -1,
          isDarkenGreyout: (store.isDarkenGreyout ?? false) ? 1 : 0,
          backgroundColor: ensureVec4(store.backgroundColor, [0, 0, 0, 1]),
          greyoutColor: ensureVec4(store.greyoutPointColor, [0, 0, 0, 1]),
          animatePositions: 0,
          transitionProgress: 1,
          animateSizes: 0,
          pointDefaultSize: config.pointDefaultSize,
          width: 0.85,
          pixelRatio: config.pixelRatio,
        },
      },
    })

    this.drawHighlightedCommand ||= new Model(device, {
      fs: drawHighlightedFrag,
      vs: drawHighlightedVert,
      modules: [pointSizeModule, exitRampModule],
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.drawHighlightedVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: { USE_UNIFORM_BUFFERS: true, ...POINT_SHADER_DEFINES },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        drawHighlightedUniforms: this.drawHighlightedUniformStore.getManagedUniformBuffer('drawHighlightedUniforms'),
        // All texture bindings will be set dynamically in draw() method
      },
      parameters: {
        ...BASE_PIPELINE_PARAMETERS,
        blend: true,
        blendColorOperation: 'add',
        blendColorSrcFactor: 'src-alpha',
        blendColorDstFactor: 'one-minus-src-alpha',
        blendAlphaOperation: 'add',
        blendAlphaSrcFactor: 'one',
        blendAlphaDstFactor: 'one-minus-src-alpha',
        depthWriteEnabled: false,
        depthCompare: 'always',
      },
    })

    // Create vertex buffer for quad
    this.trackPointsVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    this.trackPointsCommand ||= new Model(device, {
      fs: trackPositionsFrag,
      vs: updateVert,
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.trackPointsVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // All texture bindings will be set dynamically in gatherTrackedPositions() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })
  }

  public updateColor (): void {
    const { device, store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize) return

    // GraphData.updatePointColor() always populates pointColors before this runs
    const colorData = data.pointColors as Float32Array
    const { source, target, previous } = updateAttributeBuffers(
      this.device,
      colorData,
      this.sourceColorBuffer,
      this.targetColorBuffer,
      this.previousColorData,
      4
    )
    this.sourceColorBuffer = source
    this.targetColorBuffer = target
    this.previousColorData = previous

    const colorAttributes = {
      ...(this.sourceColorBuffer && { sourceColor: this.sourceColorBuffer }),
      ...(this.targetColorBuffer && { targetColor: this.targetColorBuffer }),
    }
    if (this.drawCommand) {
      this.drawCommand.setAttributes(colorAttributes)
    }
    if (this.drawCoreCommand) {
      this.drawCoreCommand.setAttributes(colorAttributes)
    }

    // Mirror point colors into a texture so the Lines shader can sample endpoint colors
    // for gradient links — only while the feature is on, since the mirror costs a
    // full-size RGBA32F allocation and upload per color update. Toggling the feature
    // off frees the texture; toggling it on rebuilds it (updateStateFromConfig re-runs
    // updateColor when the flag changes). The layout matches the positions/status
    // textures: point `i` maps to texel `i` (row-major), so a straight copy of
    // `colorData` is correct. NaN channels ("use the default") are copied through raw;
    // the lines vertex shader resolves them at read time with the same rule as
    // draw-points.vert.
    if (this.config.linkColorInterpolateFromEndpoints) {
      const colorTextureData = new Float32Array(pointsTextureSize * pointsTextureSize * 4)
      colorTextureData.set(colorData.subarray(0, Math.min(colorData.length, colorTextureData.length)))
      if (!this.pointColorsTexture || this.pointColorsTexture.width !== pointsTextureSize || this.pointColorsTexture.height !== pointsTextureSize) {
        if (this.pointColorsTexture && !this.pointColorsTexture.destroyed) {
          this.pointColorsTexture.destroy()
        }
        this.pointColorsTexture = device.createTexture({
          width: pointsTextureSize,
          height: pointsTextureSize,
          format: 'rgba32float',
        })
      }
      this.pointColorsTexture.copyImageData({
        data: colorTextureData,
        bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
    } else if (this.pointColorsTexture) {
      if (!this.pointColorsTexture.destroyed) this.pointColorsTexture.destroy()
      this.pointColorsTexture = undefined
    }
  }

  public isPointHighlighted (index: number): boolean {
    return this.config.highlightedPointIndices !== undefined && this.data.isPointIndex(index) &&
      this.pointStatusState?.[index * 4] === 0
  }

  public isPointOutlined (index: number): boolean {
    return this.config.outlinedPointIndices !== undefined && this.data.isPointIndex(index) &&
      this.pointStatusState?.[index * 4 + 1] === 1
  }

  public releaseStatusState (): void {
    this.pointStatusState = undefined
  }

  public updatePointStatus (): void {
    const { device, config, data, store: { pointsTextureSize } } = this
    if (!pointsTextureSize || !data.pointsNumber) {
      this.releaseStatusState()
      return
    }
    // Highlight status feeds the picking priority passes
    this.isPickingBufferStale = true

    const { highlightedPointIndices, outlinedPointIndices } = config
    const hasHighlighting = highlightedPointIndices !== undefined
    const hasOutlining = outlinedPointIndices !== undefined

    // Point status texture channels:
    // R = greyout (0 = highlighted/normal, 1 = greyed)
    // G = outlined (0 = no ring, 1 = draw ring)
    const length = pointsTextureSize * pointsTextureSize * 4
    if (this.pointStatusState?.length !== length) this.pointStatusState = new Float32Array(length)
    else this.pointStatusState.fill(0)
    const state = this.pointStatusState

    if (hasHighlighting) {
      for (let i = 0; i < state.length; i += 4) state[i] = 1
      for (const idx of highlightedPointIndices) {
        if (Number.isInteger(idx) && idx >= 0 && idx < data.pointsNumber) state[idx * 4] = 0
      }
    }

    if (hasOutlining) {
      for (const idx of outlinedPointIndices) {
        if (Number.isInteger(idx) && idx >= 0 && idx < data.pointsNumber) state[idx * 4 + 1] = 1
      }
    }

    const copyData = {
      data: state,
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    }

    if (!this.pointStatusTexture || this.pointStatusTexture.width !== pointsTextureSize || this.pointStatusTexture.height !== pointsTextureSize) {
      if (this.pointStatusTexture && !this.pointStatusTexture.destroyed) {
        this.pointStatusTexture.destroy()
      }
      this.pointStatusTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
      this.pointStatusTexture.copyImageData(copyData)
    } else {
      this.pointStatusTexture.copyImageData(copyData)
    }
    if (!hasHighlighting && !hasOutlining) this.releaseStatusState()
  }

  public updatePinnedStatus (): void {
    const { device, store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize) return

    // Pinned status: 0 - not pinned, 1 - pinned
    const initialState = new Float32Array(pointsTextureSize * pointsTextureSize * 4).fill(0)

    if (data.inputPinnedPoints && data.pointsNumber !== undefined) {
      for (const pinnedIndex of data.inputPinnedPoints) {
        if (pinnedIndex >= 0 && pinnedIndex < data.pointsNumber) {
          initialState[pinnedIndex * 4] = 1
        }
      }
    }

    if (!this.pinnedStatusTexture || this.pinnedStatusTexture.width !== pointsTextureSize || this.pinnedStatusTexture.height !== pointsTextureSize) {
      if (this.pinnedStatusTexture && !this.pinnedStatusTexture.destroyed) {
        this.pinnedStatusTexture.destroy()
      }
      this.pinnedStatusTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
      this.pinnedStatusTexture.copyImageData({
        data: initialState,
        bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
    } else {
      this.pinnedStatusTexture.copyImageData({
        data: initialState,
        bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
    }
  }

  /**
   * Builds the exit texture from point positions: R = previous absence, G = current
   * absence (1 = NaN position). One signal for both pipelines: the point and ring
   * shaders blend R→G by transition progress (the fade gone-guard), and the integrator
   * and force shaders read G to skip absent points so a NaN never poisons physics.
   * The texture is rg32float — two channels are all the state there is.
   */
  public updateExit (): void {
    const { device, store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize) return

    const count = data.pointsNumber ?? 0
    const prev = this.previousExitData
    const anyAbsentBefore = this.hasAnyAbsentPoint

    // Cheap scan: current absence per point, and whether anything is absent now.
    // The same scan tells whether the point list changed: another count, or another
    // set of absent points.
    const currentAbsence = new Float32Array(count)
    let anyAbsentNow = false
    let isPointListChanged = count !== this.pointListCount
    for (let i = 0; i < count; i++) {
      const current = data.pointPositions && isPointAbsent(data.pointPositions, i) ? 1 : 0
      currentAbsence[i] = current
      if (current) anyAbsentNow = true
      if (!isPointListChanged && prev?.[i] !== current) isPointListChanged = true
    }
    this.previousExitData = currentAbsence
    this.hasAnyAbsentPoint = anyAbsentNow
    if (isPointListChanged) {
      this.pointListCount = count
      this.pointListVersion++
    }

    // Common (no-NaN) case: every texel would be zero, so bind a 1×1 all-zero
    // stand-in instead of a pointsTextureSize² texture. The shaders texelFetch it at
    // the point's own texel, which is out of range for every point but the first.
    // GLSL ES leaves an out-of-range fetch undefined, but WebGL 2 requires it to read
    // back as zero and its conformance suite tests exactly that, so R and G read 0 —
    // "present" — for every point either way. It stays cache-resident so the per-vertex
    // fetch in the hot shaders costs ~nothing, and the full-size texture is never
    // allocated or uploaded.
    if (!anyAbsentNow && !anyAbsentBefore) {
      if (this.exitTexture && !this.exitTexture.destroyed && this.exitTexture.width === 1) return
      if (this.exitTexture && !this.exitTexture.destroyed) {
        this.exitTexture.destroy()
      }
      this.exitTexture = device.createTexture({ width: 1, height: 1, format: 'rg32float' })
      this.exitTexture.copyImageData({
        data: new Float32Array(2),
        bytesPerRow: getBytesPerRow('rg32float', 1),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
      return
    }

    // Build R = previous absence, G = current absence (RG pairs, one per texel).
    const state = new Float32Array(pointsTextureSize * pointsTextureSize * 2)
    for (let i = 0; i < count; i++) {
      const current = currentAbsence[i] as number
      // New slots (no history) start with previous = current, so no spurious fade.
      const previous = i < (prev?.length ?? 0) ? (prev as Float32Array)[i] as number : current
      state[i * 2] = previous
      state[i * 2 + 1] = current
    }

    // The 1×1 stand-in (or a stale size after a texture resize) fails this check
    // and is replaced by the full-size texture.
    const sameSize = !!this.exitTexture && this.exitTexture.width === pointsTextureSize && this.exitTexture.height === pointsTextureSize
    if (!this.exitTexture || !sameSize) {
      if (this.exitTexture && !this.exitTexture.destroyed) {
        this.exitTexture.destroy()
      }
      this.exitTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rg32float',
      })
    }
    this.exitTexture.copyImageData({
      data: state,
      bytesPerRow: getBytesPerRow('rg32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })
  }

  public updateSize (): void {
    const { store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize || data.pointsNumber === undefined) return
    this.markFootprintsStale()

    // GraphData.updatePointSize() always populates pointSizes before this runs
    const sizeData = data.pointSizes as Float32Array
    const { source, target, previous, sourceData } = updateAttributeBuffers(
      this.device,
      sizeData,
      this.sourceSizeBuffer,
      this.targetSizeBuffer,
      this.previousSizeData,
      1
    )
    this.sourceSizeBuffer = source
    this.targetSizeBuffer = target
    this.previousSizeData = previous
    this.sourceSizeData = sourceData

    const sizeAttributes = {
      ...(this.sourceSizeBuffer && { sourceSize: this.sourceSizeBuffer }),
      ...(this.targetSizeBuffer && { targetSize: this.targetSizeBuffer }),
    }
    if (this.drawCommand) {
      this.drawCommand.setAttributes(sizeAttributes)
    }
    if (this.drawCoreCommand) {
      this.drawCoreCommand.setAttributes(sizeAttributes)
    }
  }

  public updateRingColor (): void {
    const count = this.data.pointsNumber
    const colors = this.data.inputPointRingColors
    // Config-only rings use uniforms: no per-point buffer or attribute is needed.
    // A mismatched channel falls back everywhere, just like an omitted channel.
    if (!count || colors?.length !== count * 4) {
      if (this.ringColorBuffer && !this.ringColorBuffer.destroyed) {
        this.ringColorBuffer.destroy()
      }
      this.ringColorBuffer = undefined
      return
    }
    if (!this.ringColorBuffer || this.ringColorBuffer.destroyed || this.ringColorBuffer.byteLength !== colors.byteLength) {
      if (this.ringColorBuffer && !this.ringColorBuffer.destroyed) {
        this.ringColorBuffer.destroy()
      }
      this.ringColorBuffer = this.device.createBuffer({
        data: colors,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else this.ringColorBuffer.write(colors)
    if (!this.isRingColorCompiled) return // The variant rebuild binds this new channel.
    const attributes = { pointRingColor: this.ringColorBuffer }
    this.drawCommand?.setAttributes(attributes)
    this.drawCoreCommand?.setAttributes(attributes)
  }

  public updateStrokeColor (): void {
    const { store: { pointsTextureSize }, data } = this
    // Compiled-out: nothing to upload to. Compiled-in but no longer wanted: the stroke is
    // animating out, and the target holds the values it animates to.
    if (!pointsTextureSize || (!this.isStrokeWanted && !this.isStrokeCompiled)) return

    // GraphData.updatePointStrokeColor() always populates pointStrokeColors before this runs
    const colorData = data.pointStrokeColors as Float32Array
    const { source, target, previous } = updateAttributeBuffers(
      this.device,
      colorData,
      this.sourceStrokeColorBuffer,
      this.targetStrokeColorBuffer,
      // No snapshot: the stroke was just compiled in, and until now every point drew the
      // default (NaN), so a queued transition starts from there instead of snapping
      this.previousStrokeColorData ?? new Float32Array(colorData.length).fill(NaN),
      4
    )
    this.sourceStrokeColorBuffer = source
    this.targetStrokeColorBuffer = target
    this.previousStrokeColorData = previous

    // Models compiled without the stroke have no such attributes; the rebuild binds the buffers
    if (!this.isStrokeCompiled) return
    const attributes = {
      ...(this.sourceStrokeColorBuffer && { sourceStrokeColor: this.sourceStrokeColorBuffer }),
      ...(this.targetStrokeColorBuffer && { targetStrokeColor: this.targetStrokeColorBuffer }),
    }
    this.drawCommand?.setAttributes(attributes)
    this.drawCoreCommand?.setAttributes(attributes)
  }

  public updateStrokeWidth (): void {
    const { store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize || (!this.isStrokeWanted && !this.isStrokeCompiled)) return // see updateStrokeColor

    // GraphData.updatePointStrokeWidth() always populates pointStrokeWidths before this runs
    const widthData = data.pointStrokeWidths as Float32Array
    const { source, target, previous } = updateAttributeBuffers(
      this.device,
      widthData,
      this.sourceStrokeWidthBuffer,
      this.targetStrokeWidthBuffer,
      this.previousStrokeWidthData ?? new Float32Array(widthData.length).fill(NaN), // see updateStrokeColor
      1
    )
    this.sourceStrokeWidthBuffer = source
    this.targetStrokeWidthBuffer = target
    this.previousStrokeWidthData = previous

    if (!this.isStrokeCompiled) return
    const attributes = {
      ...(this.sourceStrokeWidthBuffer && { sourceStrokeWidth: this.sourceStrokeWidthBuffer }),
      ...(this.targetStrokeWidthBuffer && { targetStrokeWidth: this.targetStrokeWidthBuffer }),
    }
    this.drawCommand?.setAttributes(attributes)
    this.drawCoreCommand?.setAttributes(attributes)
  }

  public updateShape (): void {
    this.isSizeTextureStale = true
    this.isDrawnSizeTextureStale = true
    const { device, data } = this
    if (data.pointsNumber === undefined || data.pointShapes === undefined) return

    const shapeData = data.pointShapes
    const requiredByteLength = shapeData.byteLength

    if (!this.shapeBuffer || this.shapeBuffer.byteLength !== requiredByteLength) {
      if (this.shapeBuffer && !this.shapeBuffer.destroyed) {
        this.shapeBuffer.destroy()
      }
      this.shapeBuffer = device.createBuffer({
        data: shapeData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.shapeBuffer.write(shapeData)
    }
    if (this.drawCommand) {
      this.drawCommand.setAttributes({
        shape: this.shapeBuffer,
      })
    }
    if (this.drawCoreCommand) {
      this.drawCoreCommand.setAttributes({
        shape: this.shapeBuffer,
      })
    }
  }

  public updateImageIndices (): void {
    const { device, data } = this
    if (data.pointsNumber === undefined || data.pointImageIndices === undefined) return

    const imageIndicesData = data.pointImageIndices
    const requiredByteLength = imageIndicesData.byteLength

    if (!this.imageIndicesBuffer || this.imageIndicesBuffer.byteLength !== requiredByteLength) {
      if (this.imageIndicesBuffer && !this.imageIndicesBuffer.destroyed) {
        this.imageIndicesBuffer.destroy()
      }
      this.imageIndicesBuffer = device.createBuffer({
        data: imageIndicesData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.imageIndicesBuffer.write(imageIndicesData)
    }
    if (this.drawCommand) {
      this.drawCommand.setAttributes({
        imageIndex: this.imageIndicesBuffer,
      })
    }
    if (this.drawCoreCommand) {
      this.drawCoreCommand.setAttributes({
        imageIndex: this.imageIndicesBuffer,
      })
    }
    if (this.fillPickingBufferCommand) {
      this.fillPickingBufferCommand.setAttributes({
        imageIndex: this.imageIndicesBuffer,
      })
    }
    // Which points draw an image decides whether their image size is part of the footprint
    this.markFootprintsStale()
  }

  public updateImageSizes (): void {
    const { device, data } = this
    if (data.pointsNumber === undefined || data.pointImageSizes === undefined) return

    const imageSizesData = data.pointImageSizes
    const requiredByteLength = imageSizesData.byteLength

    if (!this.imageSizesBuffer || this.imageSizesBuffer.byteLength !== requiredByteLength) {
      if (this.imageSizesBuffer && !this.imageSizesBuffer.destroyed) {
        this.imageSizesBuffer.destroy()
      }
      this.imageSizesBuffer = device.createBuffer({
        data: imageSizesData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.imageSizesBuffer.write(imageSizesData)
    }
    if (this.drawCommand) {
      this.drawCommand.setAttributes({
        imageSize: this.imageSizesBuffer,
      })
    }
    if (this.drawCoreCommand) {
      this.drawCoreCommand.setAttributes({
        imageSize: this.imageSizesBuffer,
      })
    }
    if (this.fillPickingBufferCommand) {
      this.fillPickingBufferCommand.setAttributes({
        imageSize: this.imageSizesBuffer,
      })
    }
    this.markFootprintsStale()
  }

  /**
   * (Re)builds the buffers that carry the point draw order — `GraphData.pointRenderOrder`,
   * or index order when it is unset:
   * - `pointRenderOrderBuffer`, the order back to front, bound to the point draw (the
   *   standard, fringe and both highlight passes), the host picking pass, the picking fill
   *   and the label-sampling fill, so each paints points in that order. It exists only while a custom order is set;
   *   without one those passes draw unindexed, as they did before render order existed.
   * - `reversedPointIndexBuffer`, the order front to back, for the occlusion core pass.
   * - `renderRankBuffer`, each point's position in the order. The draw shader turns it into
   *   depth, so the depth-tested core and fringe passes agree on which point is on top.
   * Runs from `updatePositions()` (the point count may have changed) and from every
   * `Graph.create()`; a no-op unless the point count or the resolved order changed.
   */
  public updateRenderOrder (): void {
    const { device, data } = this
    const pointsNumber = data.pointsNumber ?? 0
    if (pointsNumber === 0) return
    const requiredByteLength = pointsNumber * 4
    // GraphData resolves the order against the current point count. Guard anyway: an
    // indexed draw reads exactly `pointsNumber` elements, so any other length breaks it.
    const order = data.pointRenderOrder?.length === pointsNumber ? data.pointRenderOrder : undefined
    if (
      order === this.appliedRenderOrder &&
      this.renderRankBuffer?.byteLength === requiredByteLength &&
      this.reversedPointIndexBuffer?.byteLength === requiredByteLength
    ) return
    this.appliedRenderOrder = order

    const renderRanks = new Float32Array(pointsNumber)
    const reversedOrder = new Uint32Array(pointsNumber)
    if (order) {
      for (let rank = 0; rank < pointsNumber; rank++) {
        const index = order[rank] as number
        renderRanks[index] = rank
        reversedOrder[pointsNumber - 1 - rank] = index
      }
    } else {
      for (let i = 0; i < pointsNumber; i++) {
        renderRanks[i] = i
        reversedOrder[i] = pointsNumber - 1 - i
      }
    }

    this.renderRankBuffer = updateAttributeBuffer(device, this.renderRankBuffer, renderRanks)
    this.drawCommand?.setAttributes({ renderRank: this.renderRankBuffer })
    this.drawCoreCommand?.setAttributes({ renderRank: this.renderRankBuffer })

    this.reversedPointIndexBuffer = this.writeIndexBuffer(this.reversedPointIndexBuffer, reversedOrder)
    this.drawCoreCommand?.setIndexBuffer(this.reversedPointIndexBuffer)

    const previousOrderBuffer = this.pointRenderOrderBuffer
    this.pointRenderOrderBuffer = order ? this.writeIndexBuffer(previousOrderBuffer, order) : undefined
    // `null` returns a model to unindexed drawing
    const orderBuffer = this.pointRenderOrderBuffer ?? null
    this.drawCommand?.setIndexBuffer(orderBuffer)
    this.drawPickingCommand?.setIndexBuffer(orderBuffer)
    this.fillPickingBufferCommand?.setIndexBuffer(orderBuffer)
    this.fillSampledPointsFboCommand?.setIndexBuffer(orderBuffer)
    this.sampledOrderVersion++
    // Unbound from every model above before it goes
    if (!order && previousOrderBuffer && !previousOrderBuffer.destroyed) previousOrderBuffer.destroy()

    // Each picking-buffer pixel holds the point written there last, so the order decides it
    this.isPickingBufferStale = true
  }

  /**
   * Builds the image atlas from `data.inputImageData`. Returns `false` when the list cannot be
   * packed (every image has zero width or height); the atlas, `imageCount` and the textures then
   * stay as they were, so the caller must not keep the new list either.
   */
  public createAtlas (): boolean {
    const { device, data, store } = this
    // The image set decides which points draw an image, and so which footprints include an image size
    this.markFootprintsStale()

    if (!data.inputImageData?.length) {
      this.imageCount = 0
      this.imageAtlasCoordsTextureSize = 0
      // Create dummy textures so bindings are always available
      this.imageAtlasCoordsTexture ||= device.createTexture({
        data: new Float32Array(4).fill(0),
        width: 1,
        height: 1,
        format: 'rgba32float',
      })

      this.imageAtlasTexture ||= device.createTexture({
        data: new Uint8Array(4).fill(0),
        width: 1,
        height: 1,
        format: 'rgba8unorm',
      })

      return true
    }

    const atlasResult = createAtlasDataFromImageData(data.inputImageData, store.webglMaxTextureSize)
    if (!atlasResult) {
      console.warn('Failed to create atlas from image data')
      return false
    }

    this.imageCount = data.inputImageData.length
    const { atlasData, atlasSize, atlasCoords, atlasCoordsSize } = atlasResult
    this.imageAtlasCoordsTextureSize = atlasCoordsSize

    // Recreate atlas texture to avoid row-stride/format issues
    if (this.imageAtlasTexture && !this.imageAtlasTexture.destroyed) {
      this.imageAtlasTexture.destroy()
    }
    this.imageAtlasTexture = device.createTexture({
      width: atlasSize,
      height: atlasSize,
      format: 'rgba8unorm',
    })
    this.imageAtlasTexture.copyImageData({
      data: atlasData,
      bytesPerRow: getBytesPerRow('rgba8unorm', atlasSize),
      rowsPerImage: atlasSize,
      mipLevel: 0,
      x: 0,
      y: 0,
    })

    // Recreate coords texture
    if (this.imageAtlasCoordsTexture && !this.imageAtlasCoordsTexture.destroyed) {
      this.imageAtlasCoordsTexture.destroy()
    }
    this.imageAtlasCoordsTexture = device.createTexture({
      width: atlasCoordsSize,
      height: atlasCoordsSize,
      format: 'rgba32float',
    })
    this.imageAtlasCoordsTexture.copyImageData({
      data: atlasCoords,
      bytesPerRow: getBytesPerRow('rgba32float', atlasCoordsSize),
      rowsPerImage: atlasCoordsSize,
      mipLevel: 0,
      x: 0,
      y: 0,
    })
    return true
  }

  public updateSampledPointsGrid (): void {
    const { store: { screenSize }, config: { pointSamplingDistance }, device } = this
    let dist = pointSamplingDistance ?? Math.min(...screenSize) / 2
    if (dist === 0) dist = defaultConfigValues.pointSamplingDistance
    const w = Math.ceil(screenSize[0] / dist)
    const h = Math.ceil(screenSize[1] / dist)
    if (w === 0 || h === 0) return

    if (!this.sampledPointsFbo || this.sampledPointsFbo.width !== w || this.sampledPointsFbo.height !== h) {
      this.resetSampledReadback()
      if (this.sampledPointsFbo && !this.sampledPointsFbo.destroyed) {
        this.sampledPointsFbo.destroy()
      }
      this.sampledPointsFbo = device.createFramebuffer({
        width: w,
        height: h,
        colorAttachments: ['rgba32float'],
      })
    }
  }

  /**
   * Refreshes every tracker's target from `currentPositionTexture` (one GPU draw each,
   * no CPU sync). Must run after every write to `currentPositionTexture`:
   * - `updatePosition()` — simulation tick
   * - `drag()` — pointer drag
   * - `interpolatePosition()` — each frame of a position transition
   * - `writePositionTexture()` — CPU upload from `updatePositions` (`setPointPositions`,
   *   non-animated path; or animated path when the texture had to be recreated)
   *
   * A tracker gathers itself when it is created or follows another set.
   */
  public gatherTrackers (): void {
    for (const tracker of this.trackers) tracker.gather()
  }

  /** Draws the positions of the indices in `table` into `target`; `false` when it could not. */
  public gatherTrackedPositions (table: Texture, target: Framebuffer): boolean {
    if (!this.trackPointsCommand) return false
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return false

    const command = this.trackPointsCommand
    const positionsTexture = this.currentPositionTexture
    const gather = (): void => {
      // Update texture bindings dynamically
      command.setBindings({
        positionsTexture,
        trackedIndices: table,
      })

      const renderPass = this.device.beginRenderPass({
        framebuffer: target,
      })
      command.draw(renderPass)
      renderPass.end()
    }
    // A tracker also gathers between steps (when created, given another set, or read
    // while behind), where the host's ambient GL state is in effect
    if (this.withHostState) this.withHostState(gather)
    else gather()
    return true
  }

  /** Adopts a tracker: it is gathered after every position write from now on. */
  public addTracker (tracker: PointTrackerImpl): void {
    if (tracker.attach(this)) this.trackers.add(tracker)
  }

  public removeTracker (tracker: PointTrackerImpl): void {
    this.trackers.delete(tracker)
  }

  /**
   * A point's size as `transitionedSize` in `exit-ramp.glsl` mixes it at `progress`
   * of a size transition, for consumers outside the GPU (`getPointRadiusByIndex`).
   * Both ends resolve against the point's current absence — the shader's `exit`
   * outside a position transition; the ramp of a point entering or leaving in the
   * same cycle is not mirrored.
   */
  public getAnimatedSize (index: number, progress: number): number {
    const size = this.data.getResolvedPointSize(index)
    const source = this.sourceSizeData?.[index]
    if (source === undefined) return size
    const from = this.data.resolvePointSize(index, source)
    return from + (size - from) * progress
  }

  public setTransitionProgress (
    progress: number, animateColors = false, animateSizes = false, animatePositions = false,
    animateStrokeColors = false, animateStrokeWidths = false
  ): void {
    this.transitionProgress = progress
    this.shouldAnimatePointColors = animateColors
    this.shouldAnimatePointSizes = animateSizes
    this.shouldAnimateStrokeColors = animateStrokeColors
    this.shouldAnimateStrokeWidths = animateStrokeWidths
    this.shouldAnimatePointPositions = animatePositions
  }

  /**
   * Draws the points as picking colors for a host's pick pass: every fragment a point
   * covers carries `index + indexOffset + 1` as RGB bytes and `alpha`, with hard edges
   * and no blending — the sibling of the engine's own index pass, in the encoding deck.gl
   * and most hosts decode. Runs over the visible draw's buffers and textures. @internal
   */
  public drawPicking (renderPass: RenderPass, alpha: number, indexOffset = 0): void {
    const { data, store } = this
    this.ensureDrawVariant()
    if (!this.targetColorBuffer) this.updateColor()
    if (!this.targetSizeBuffer) this.updateSize()
    if (!this.targetStrokeColorBuffer) this.updateStrokeColor()
    if (!this.targetStrokeWidthBuffer) this.updateStrokeWidth()
    if (!this.exitTexture) this.updateExit()
    if (!this.shapeBuffer) this.updateShape()
    if (!this.imageIndicesBuffer) this.updateImageIndices()
    if (!this.imageSizesBuffer) this.updateImageSizes()
    if (!this.drawCommand || !this.drawUniformStore) return
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return
    if (!this.pointStatusTexture || this.pointStatusTexture.destroyed) return
    if (!this.exitTexture || this.exitTexture.destroyed) return
    if (!this.imageAtlasTexture || !this.imageAtlasCoordsTexture) this.createAtlas()
    if (!this.imageAtlasTexture || !this.imageAtlasCoordsTexture) return
    if (this.imageAtlasTexture.destroyed || this.imageAtlasCoordsTexture.destroyed) return
    if (!data.pointsNumber) return
    if (!store.screenSize || store.screenSize[0] === 0 || store.screenSize[1] === 0) return

    // Its own model, so the visible draw's pipeline is never toggled; the buffers may
    // have been recreated since the last pick, so they are bound anew each time
    this.drawPickingCommand ||= new Model(this.device, {
      fs: drawPointsFrag,
      vs: drawPointsVert,
      modules: this.getDrawCommandModules(),
      topology: 'point-list',
      vertexCount: data.pointsNumber,
      // The render order, so the host picks the point the visible draw put on top
      indexBuffer: this.pointRenderOrderBuffer ?? null,
      attributes: this.getDrawCommandAttributes(),
      bufferLayout: this.getDrawCommandBufferLayout(),
      defines: this.getDrawCommandDefines(),
      bindings: {
        drawVertexUniforms: this.drawUniformStore.getManagedUniformBuffer('drawVertexUniforms'),
        drawFragmentUniforms: this.drawUniformStore.getManagedUniformBuffer('drawFragmentUniforms'),
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })
    this.drawPickingCommand.setAttributes(this.getDrawCommandAttributes())
    this.drawPickingCommand.setVertexCount(data.pointsNumber)

    const { vertex, fragment } = this.getDrawUniforms()
    const pickingFragment = { ...fragment, renderMode: 3, pickingAlpha: alpha, pickingIndexOffset: indexOffset }
    this.drawPickingCommand.setBindings(this.getDrawTextureBindings())
    // The visible draw's layering: greyed points first, highlighted on top, so the host
    // picks the point it sees
    const layers = this.config.highlightedPointIndices !== undefined
      ? [{ skipHighlighted: 1, skipGreyed: 0 }, { skipHighlighted: 0, skipGreyed: 1 }]
      : [{ skipHighlighted: 0, skipGreyed: 0 }]
    for (const skips of layers) {
      this.drawUniformStore.setUniforms({
        drawVertexUniforms: { ...vertex, ...skips },
        drawFragmentUniforms: pickingFragment,
      })
      this.drawPickingCommand.draw(renderPass)
    }
  }

  public draw (renderPass: RenderPass): void {
    const { data, config, store } = this
    this.ensureDrawVariant()
    if (!this.targetColorBuffer) this.updateColor()
    if (!this.targetSizeBuffer) this.updateSize()
    if (!this.targetStrokeColorBuffer) this.updateStrokeColor()
    if (!this.targetStrokeWidthBuffer) this.updateStrokeWidth()
    if (!this.exitTexture) this.updateExit()
    if (!this.shapeBuffer) this.updateShape()
    if (!this.imageIndicesBuffer) this.updateImageIndices()
    if (!this.imageSizesBuffer) this.updateImageSizes()
    if (!this.renderRankBuffer) this.updateRenderOrder()

    if (!this.drawCommand || !this.drawUniformStore) return
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return
    if (!this.pointStatusTexture || this.pointStatusTexture.destroyed) return
    if (!this.exitTexture || this.exitTexture.destroyed) return
    if (!this.imageAtlasTexture || !this.imageAtlasCoordsTexture) {
      this.createAtlas()
      if (!this.imageAtlasTexture || !this.imageAtlasCoordsTexture) return
    }
    if (this.imageAtlasTexture.destroyed || this.imageAtlasCoordsTexture.destroyed) return

    // Check if we have points to draw
    if (!data.pointsNumber || data.pointsNumber === 0) {
      return
    }

    // Verify canvas is sized (screenSize must be non-zero to avoid division by zero in shader)
    if (!store.screenSize || store.screenSize[0] === 0 || store.screenSize[1] === 0) {
      return
    }

    // Update vertex count dynamically
    this.drawCommand.setVertexCount(data.pointsNumber)

    const { vertex: baseVertexUniforms, fragment: baseFragmentUniforms } = this.getDrawUniforms()
    const textureBindings = this.getDrawTextureBindings()

    const hasHighlighting = config.highlightedPointIndices !== undefined

    // Occlusion culling skips fragments hidden under opaque points via depth
    // testing. Applies only while points are effectively opaque; `false`
    // disables it entirely. Highlighting always falls back — its layered
    // greyed/highlighted draw relies on paint order, not render-rank depth.
    const useOcclusionCulling =
      config.pointOcclusionCulling &&
      config.pointOpacity >= 1 &&
      !hasHighlighting &&
      !!this.drawCoreCommand &&
      this.reversedPointIndexBuffer?.byteLength === data.pointsNumber * 4

    // Flip pass-B depth parameters only when the effective mode changes
    // (cf. Lines.updateLinkBlending — setParameters can touch the pipeline)
    if (useOcclusionCulling !== this.isOcclusionCullingActive) {
      this.drawCommand.setParameters(useOcclusionCulling ? FRINGE_PASS_PARAMETERS : DEFAULT_DRAW_PARAMETERS)
      this.isOcclusionCullingActive = useOcclusionCulling
    }

    if (useOcclusionCulling && this.drawCoreCommand) {
      // Pass A: opaque cores, front-to-back (reversed render order), depth write,
      // no blending. Early-z rejects fragments hidden behind nearer cores.
      this.drawUniformStore.setUniforms({
        drawVertexUniforms: {
          ...baseVertexUniforms,
          skipHighlighted: 0,
          skipGreyed: 0,
        },
        drawFragmentUniforms: {
          ...baseFragmentUniforms,
          renderMode: 1,
        },
      })

      this.drawCoreCommand.setVertexCount(data.pointsNumber)
      this.drawCoreCommand.setBindings(textureBindings)
      this.drawCoreCommand.draw(renderPass)

      // Pass B: antialiasing fringes and translucent points, original
      // back-to-front order, blended, depth-tested against the cores
      this.drawUniformStore.setUniforms({
        drawFragmentUniforms: {
          ...baseFragmentUniforms,
          renderMode: 2,
        },
      })

      this.drawCommand.setBindings(textureBindings)

      this.drawCommand.draw(renderPass)
    } else if (hasHighlighting) {
      // Render in layers: greyed points first (behind), then highlighted points (in front)
      // First draw greyed points (they will appear behind)
      this.drawUniformStore.setUniforms({
        drawVertexUniforms: {
          ...baseVertexUniforms,
          skipHighlighted: 1,
          skipGreyed: 0,
        },
        drawFragmentUniforms: baseFragmentUniforms,
      })

      this.drawCommand.setBindings(textureBindings)

      this.drawCommand.draw(renderPass)

      // Then draw highlighted points (they will appear in front)
      this.drawUniformStore.setUniforms({
        drawVertexUniforms: {
          ...baseVertexUniforms,
          skipHighlighted: 0,
          skipGreyed: 1,
        },
        drawFragmentUniforms: baseFragmentUniforms,
      })

      this.drawCommand.setBindings(textureBindings)

      this.drawCommand.draw(renderPass)
    } else {
      // If no highlighting, draw all points
      this.drawUniformStore.setUniforms({
        drawVertexUniforms: {
          ...baseVertexUniforms,
          skipHighlighted: 0,
          skipGreyed: 0,
        },
        drawFragmentUniforms: baseFragmentUniforms,
      })

      this.drawCommand.setBindings(textureBindings)

      this.drawCommand.draw(renderPass)
    }

    // Hover rings: the pointer's while renderHoveredPointRing is on, a host's always,
    // one ring where both name the same point. The focus ring draws over them. A host's
    // index draws only while it names a current point, as the pointer's pick requires
    const pointerHovered = config.renderHoveredPointRing ? store.hoveredPoint?.index : undefined
    const hostIndex = store.hostHoveredPointIndex
    const hostHovered = hostIndex !== undefined && Number.isInteger(hostIndex) && hostIndex >= 0 &&
      hostIndex < (this.data.pointsNumber ?? 0)
      ? hostIndex
      : undefined
    if (pointerHovered !== undefined) this.drawPointRing(renderPass, pointerHovered, store.hoveredPointRingColor)
    if (hostHovered !== undefined && hostHovered !== pointerHovered) this.drawPointRing(renderPass, hostHovered, store.hoveredPointRingColor)
    if (store.focusedPoint) this.drawPointRing(renderPass, store.focusedPoint.index, store.focusedPointRingColor)
  }

  /**
   * Integrates the velocity texture into the positions: `pos += v × friction`.
   * Positions are not bounded; one sub-step is — a non-finite step is dropped
   * and a longer one shortened (update-position.frag).
   *
   * @param friction - The integrator's friction for this write. Defaults to the
   *   configured `simulationFriction`; the collision force passes `1` because its
   *   output is a position correction that must land in full, not a force to damp.
   */
  public updatePosition (friction: number = this.config.simulationFriction): void {
    if (!this.updatePositionCommand || !this.updatePositionUniformStore || !this.currentPositionFbo || this.currentPositionFbo.destroyed) return
    if (!this.previousPositionTexture || this.previousPositionTexture.destroyed) return
    if (!this.velocityTexture || this.velocityTexture.destroyed) return
    if (!this.pinnedStatusTexture || this.pinnedStatusTexture.destroyed) return
    if (!this.exitTexture || this.exitTexture.destroyed) return

    this.updatePositionUniformStore.setUniforms({
      updatePositionUniforms: {
        friction: getFriction(friction),
        // A ceiling on one sub-step's displacement, not a stability bound
        // (update-position.frag); what it is and why, at Store.stepGuard.
        maxStep: this.store.stepGuard,
      },
    })

    // Update texture bindings dynamically
    this.updatePositionCommand.setBindings({
      positionsTexture: this.previousPositionTexture,
      velocity: this.velocityTexture,
      pinnedStatusTexture: this.pinnedStatusTexture,
      exitTexture: this.exitTexture,
    })

    const renderPass = this.device.beginRenderPass({
      framebuffer: this.currentPositionFbo,
    })
    this.updatePositionCommand.draw(renderPass)
    renderPass.end()

    // swapFbo() must be called before this method so that
    // `previousPositionTexture` holds the freshest positions for the shader
    // to read. After this call, `currentPositionFbo` holds the new result.
    // Invalidate tracked positions cache since positions have changed
    this.markPositionsChanged()
  }

  public drag (): void {
    if (!this.dragPointCommand || !this.dragPointUniformStore || !this.currentPositionFbo || this.currentPositionFbo.destroyed) return
    if (!this.previousPositionTexture || this.previousPositionTexture.destroyed) return

    this.dragPointUniformStore.setUniforms({
      dragPointUniforms: {
        mousePos: ensureVec2(this.store.mousePosition, [0, 0]),
        index: this.store.hoveredPoint?.index ?? -1,
      },
    })

    // Update texture bindings dynamically
    this.dragPointCommand.setBindings({
      positionsTexture: this.previousPositionTexture,
    })

    const renderPass = this.device.beginRenderPass({
      framebuffer: this.currentPositionFbo,
    })
    this.dragPointCommand.draw(renderPass)
    renderPass.end()

    // swapFbo() must be called before this method so that
    // `previousPositionTexture` holds the freshest positions for the shader
    // to read. After this call, `currentPositionFbo` holds the drag result.
    // Invalidate tracked positions cache since positions have changed
    this.markPositionsChanged()
  }

  /**
   * Writes new positions for a sparse set of points directly into the live
   * position texture — one texel per point, no full-array upload. Writes only
   * `currentPositionTexture`: every GPU write path (simulation, drag) swaps
   * first and then reads what was current, so the update survives the next tick.
   *
   * A position transition is the one writer that does not read `current`: every
   * frame it redraws it from the source and target textures. While one runs, the
   * texel goes into those two as well, so the blend keeps the point where it was
   * put and every other point finishes its animation. A queued transition counts
   * too: `render()` builds its textures before the cycle becomes active, and
   * callbacks run in between. A write made before that `render()` is replaced
   * when it rebuilds both textures.
   *
   * Absent points (NaN input position) are skipped — a sparse write must not
   * resurrect a removed point. Out-of-range indices are skipped too, and so are
   * NaN targets: a sparse write cannot remove a point either. An infinite
   * coordinate lands on the edge of the space, as in a full upload
   * (`toFiniteCoordinate`).
   */
  public setPointPositionsByIndices (indices: ArrayLike<number>, positions: ArrayLike<number>): void {
    const { store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize || data.pointsNumber === undefined) return
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return

    const textures = [this.currentPositionTexture]
    const isPositionTransitionAhead = this.transition?.isActiveFor(TransitionProperty.Positions) ||
      this.transition?.isPendingFor(TransitionProperty.Positions)
    if (isPositionTransitionAhead) {
      for (const texture of [this.sourcePositionTexture, this.targetPositionTexture]) {
        if (texture && !texture.destroyed) textures.push(texture)
      }
    }

    const texel = new Float32Array(4)
    for (let i = 0, n = indices.length; i < n; i += 1) {
      const index = indices[i] as number
      if (!Number.isInteger(index) || index < 0 || index >= data.pointsNumber) continue
      if (data.pointPositions && isPointAbsent(data.pointPositions, index)) continue
      texel[0] = positions[i * 2] as number
      texel[1] = positions[i * 2 + 1] as number
      // Same contract as a full upload: a present position on the GPU is finite.
      // NaN is not a position — it would not make the point absent (only
      // setPointPositions can), just non-finite — so that write is skipped. An
      // infinity, also one from the float32 rounding above, lands on the edge.
      if (Number.isNaN(texel[0]) || Number.isNaN(texel[1])) continue
      texel[0] = toFiniteCoordinate(texel[0] as number, this.store.infiniteInputEdge)
      texel[1] = toFiniteCoordinate(texel[1] as number, this.store.infiniteInputEdge)
      texel[2] = index // drag-point.frag matches the drag target on the blue channel
      for (const texture of textures) {
        texture.copyImageData({
          data: texel,
          x: index % pointsTextureSize,
          y: Math.floor(index / pointsTextureSize),
          width: 1,
          height: 1,
          bytesPerRow: getBytesPerRow('rgba32float', 1),
          mipLevel: 0,
        })
      }
    }

    this.markPositionsChanged()
    this.areClusterCentroidsUpToDate = false
  }

  /**
   * Flips the pinned status of a single point with a one-texel write, avoiding
   * the full-texture rebuild of `updatePinnedStatus()`. The caller keeps
   * `data.inputPinnedPoints` in sync so later full rebuilds agree.
   * Falls back to the full rebuild when the status texture doesn't exist yet
   * or no longer matches the texture size.
   */
  public setPointPinnedStatus (index: number, pinned: boolean): void {
    const { store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize || data.pointsNumber === undefined) return
    if (index < 0 || index >= data.pointsNumber) return

    if (!this.pinnedStatusTexture || this.pinnedStatusTexture.destroyed ||
        this.pinnedStatusTexture.width !== pointsTextureSize || this.pinnedStatusTexture.height !== pointsTextureSize) {
      this.updatePinnedStatus()
      return
    }

    this.pinnedStatusTexture.copyImageData({
      data: new Float32Array([pinned ? 1 : 0, 0, 0, 0]),
      x: index % pointsTextureSize,
      y: Math.floor(index / pointsTextureSize),
      width: 1,
      height: 1,
      bytesPerRow: getBytesPerRow('rgba32float', 1),
      mipLevel: 0,
    })
  }

  /**
   * Asynchronous readback of the current position texture. Copies the pixels
   * into a staging buffer on the GPU timeline, waits on a fence for the copy to
   * land, then reads — the CPU never stalls waiting for the GPU to drain, unlike
   * the synchronous `readPixels` path.
   *
   * Returns the raw RGBA32F pixel array (`[x, y, index, unused]` per texel), or
   * `undefined` when there is nothing to read — including when a data rebuild
   * changed the point count while the copy was in flight, since the snapshot
   * would describe the old data. The texture size alone cannot tell: counts
   * like 3 and 4 share a 2×2 texture. Uses a fresh staging buffer per call so
   * overlapping reads can't corrupt each other.
   */
  public async readPositionPixelsAsync (): Promise<Float32Array | undefined> {
    const { device, store: { pointsTextureSize }, data: { pointsNumber } } = this
    if (!pointsTextureSize) return undefined
    if (!this.currentPositionFbo || this.currentPositionFbo.destroyed) return undefined

    const byteLength = pointsTextureSize * pointsTextureSize * 4 * 4 // RGBA × float32
    const stagingBuffer = device.createBuffer({
      byteLength,
      usage: Buffer.COPY_DST | Buffer.MAP_READ,
    })
    try {
      const commandEncoder = device.createCommandEncoder()
      commandEncoder.copyTextureToBuffer({
        // The WebGL backend reads framebuffer sources via PIXEL_PACK_BUFFER;
        // the option type only names Texture, hence the cast.
        sourceTexture: this.currentPositionFbo as unknown as Texture,
        width: pointsTextureSize,
        height: pointsTextureSize,
        destinationBuffer: stagingBuffer,
      })
      device.submit(commandEncoder.finish())
      // The WebGL `readAsync` below is a blocking `getBufferSubData`: reading
      // right away would wait for every queued command the copy depends on.
      // Let the GPU pass the copy first, so the read returns at once.
      await this.waitForGpu()
      // A real async gap lets data updates land mid-flight
      if (this.store.pointsTextureSize !== pointsTextureSize || this.data.pointsNumber !== pointsNumber) return undefined
      if (!this.currentPositionFbo || this.currentPositionFbo.destroyed) return undefined
      const bytes = await stagingBuffer.readAsync()
      return new Float32Array(bytes.buffer, bytes.byteOffset, byteLength / 4)
    } finally {
      stagingBuffer.destroy()
    }
  }

  public releaseDrawnSizeTexture (): void {
    if (this.drawnSizeTexture && !this.drawnSizeTexture.destroyed) this.drawnSizeTexture.destroy()
    this.drawnSizeTexture = undefined
    this.isDrawnSizeTextureStale = true
  }

  /** `drawnSizeTexture`, rebuilt when a footprint changed since the last call. */
  public getDrawnSizeTexture (): Texture | undefined {
    if (!this.isDrawnSizeTextureStale && this.drawnSizeTexture && !this.drawnSizeTexture.destroyed) {
      return this.drawnSizeTexture
    }
    const { device, store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize || data.pointsNumber === undefined || !data.pointSizes) return undefined

    const sizes = new Float32Array(pointsTextureSize * pointsTextureSize * 4)
    const targetSizes = data.pointSizes
    // The source buffer's CPU copy; it matches the point count once updateSize has run.
    const sourceSizes = this.sourceSizeData?.length === targetSizes.length ? this.sourceSizeData : targetSizes
    for (let i = 0; i < data.pointsNumber; i++) {
      sizes[i * 4] = sourceSizes[i] as number
      sizes[i * 4 + 1] = targetSizes[i] as number
      const hasImage = data.pointDrawsImage(i)
      const shape = data.pointShapes?.[i] ?? PointShape.Circle
      sizes[i * 4 + 2] = hasImage ? data.pointImageSizes?.[i] ?? 0 : 0
      sizes[i * 4 + 3] = hasImage || shape === PointShape.None ? PointShape.Circle : shape
    }

    if (!this.drawnSizeTexture || this.drawnSizeTexture.destroyed ||
      this.drawnSizeTexture.width !== pointsTextureSize || this.drawnSizeTexture.height !== pointsTextureSize) {
      if (this.drawnSizeTexture && !this.drawnSizeTexture.destroyed) this.drawnSizeTexture.destroy()
      this.drawnSizeTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
    }
    this.drawnSizeTexture.copyImageData({
      data: sizes,
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })
    this.isDrawnSizeTextureStale = false
    this.drawnSizeVersion++
    return this.drawnSizeTexture
  }

  public findPointsInRect (): boolean {
    if (!this.findPointsInRectCommand || !this.findPointsInRectUniformStore || !this.searchFbo || this.searchFbo.destroyed) return false
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return false
    if (this.isSizeTextureStale) this.updateSizeTexture()
    if (!this.sizeTexture || this.sizeTexture.destroyed) return false
    if (!this.exitTexture) this.updateExit()
    if (!this.exitTexture || this.exitTexture.destroyed) return false

    this.findPointsInRectUniformStore.setUniforms({
      findPointsInRectUniforms: {
        worldOrigin: this.store.worldOrigin,
        screenSize: ensureVec2(this.store.screenSize, [0, 0]),
        sizeScale: this.config.pointSizeScale,
        transformationMatrix: this.store.transformationMatrix4x4,
        ratio: this.config.pixelRatio,
        rect0: ensureVec2(this.store.searchArea?.[0], [0, 0]),
        rect1: ensureVec2(this.store.searchArea?.[1], [0, 0]),
        scalePointsOnZoom: this.config.scalePointsOnZoom ? 1 : 0, // Convert boolean to number
        maxPointSize: this.store.maxPointSize,
        centerOnly: this.config.pointSelectionMode === 'center' ? 1 : 0,
      },
    })

    // Update texture bindings dynamically
    this.findPointsInRectCommand.setBindings({
      positionsTexture: this.currentPositionTexture,
      pointSize: this.sizeTexture,
      exitTexture: this.exitTexture,
    })

    const renderPass = this.device.beginRenderPass({
      framebuffer: this.searchFbo,
    })
    this.findPointsInRectCommand.draw(renderPass)
    renderPass.end()
    return true
  }

  public findPointsInPolygon (): boolean {
    if (!this.findPointsInPolygonCommand || !this.findPointsInPolygonUniformStore || !this.searchFbo || this.searchFbo.destroyed) return false
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return false
    if (this.isSizeTextureStale) this.updateSizeTexture()
    if (!this.sizeTexture || this.sizeTexture.destroyed) return false
    if (!this.polygonPathTexture || this.polygonPathTexture.destroyed) return false
    if (!this.exitTexture) this.updateExit()
    if (!this.exitTexture || this.exitTexture.destroyed) return false

    this.findPointsInPolygonUniformStore.setUniforms({
      findPointsInPolygonUniforms: {
        worldOrigin: this.store.worldOrigin,
        screenSize: ensureVec2(this.store.screenSize, [0, 0]),
        transformationMatrix: this.store.transformationMatrix4x4,
        polygonPathLength: this.polygonPathLength,
        sizeScale: this.config.pointSizeScale,
        ratio: this.config.pixelRatio,
        scalePointsOnZoom: this.config.scalePointsOnZoom ? 1 : 0,
        maxPointSize: this.store.maxPointSize,
        polygonBounds0: this.polygonBounds0,
        polygonBounds1: this.polygonBounds1,
        centerOnly: this.config.pointSelectionMode === 'center' ? 1 : 0,
      },
    })

    // Update texture bindings dynamically
    this.findPointsInPolygonCommand.setBindings({
      positionsTexture: this.currentPositionTexture,
      pointSize: this.sizeTexture,
      polygonPathTexture: this.polygonPathTexture,
      exitTexture: this.exitTexture,
    })

    const renderPass = this.device.beginRenderPass({
      framebuffer: this.searchFbo,
    })
    this.findPointsInPolygonCommand.draw(renderPass)
    renderPass.end()
    return true
  }

  public updatePolygonPath (polygonPath: [number, number][]): void {
    const { device } = this
    this.polygonPathLength = polygonPath.length

    if (polygonPath.length === 0) {
      if (this.polygonPathTexture && !this.polygonPathTexture.destroyed) {
        this.polygonPathTexture.destroy()
      }
      this.polygonPathTexture = undefined
      return
    }

    // Calculate texture size (square texture)
    const textureSize = Math.ceil(Math.sqrt(polygonPath.length))
    const textureData = new Float32Array(textureSize * textureSize * 4)

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    // Calculate bounds during the existing upload pass. Use the float32 values
    // the shader reads, so rounding cannot make the rejection box too small.
    for (const [i, point] of polygonPath.entries()) {
      const [x, y] = point
      textureData[i * 4] = x
      textureData[i * 4 + 1] = y
      // Pack each segment's endpoints together for one shader texture read.
      // Keeping endpoints avoids rounding from reconstructing one as start + delta.
      const [nextX, nextY] = polygonPath[(i + 1) % polygonPath.length]!
      textureData[i * 4 + 2] = nextX
      textureData[i * 4 + 3] = nextY
      const storedX = textureData[i * 4] as number
      const storedY = textureData[i * 4 + 1] as number
      minX = Math.min(minX, storedX)
      minY = Math.min(minY, storedY)
      maxX = Math.max(maxX, storedX)
      maxY = Math.max(maxY, storedY)
    }

    this.polygonBounds0 = [minX, minY]
    this.polygonBounds1 = [maxX, maxY]

    if (!this.polygonPathTexture || this.polygonPathTexture.width !== textureSize || this.polygonPathTexture.height !== textureSize) {
      if (this.polygonPathTexture && !this.polygonPathTexture.destroyed) {
        this.polygonPathTexture.destroy()
      }
      this.polygonPathTexture = device.createTexture({
        width: textureSize,
        height: textureSize,
        format: 'rgba32float',
      })
      this.polygonPathTexture.copyImageData({
        data: textureData,
        bytesPerRow: getBytesPerRow('rgba32float', textureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
    } else {
      this.polygonPathTexture.copyImageData({
        data: textureData,
        bytesPerRow: getBytesPerRow('rgba32float', textureSize),
        mipLevel: 0,
        x: 0,
        y: 0,
      })
    }
  }

  /**
   * Re-renders the screen-space picking buffer ([index, x, y] per pixel).
   * Runs only when `isPickingBufferStale` — while the scene is static, hover
   * detection re-reads the existing buffer and never touches the point set.
   */
  public updatePickingBuffer (): void {
    if (!this.isPickingBufferStale) return
    if (!this.ensurePickingBuffer()) return
    if (!this.pickingFbo || this.pickingFbo.destroyed) return

    if (!this.fillPickingBufferCommand || !this.fillPickingBufferUniformStore) return
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return
    if (!this.pointStatusTexture) this.updatePointStatus()
    if (!this.pointStatusTexture || this.pointStatusTexture.destroyed) return
    if (!this.exitTexture) this.updateExit()
    if (!this.exitTexture || this.exitTexture.destroyed) return

    this.fillPickingBufferCommand.setVertexCount(this.data.pointsNumber ?? 0)

    this.fillPickingBufferCommand.setAttributes({
      ...(this.hoveredPointIndices && { pointIndices: this.hoveredPointIndices }),
      ...(this.targetSizeBuffer && { size: this.targetSizeBuffer }),
      ...(this.imageSizesBuffer && { imageSize: this.imageSizesBuffer }),
      ...(this.imageIndicesBuffer && { imageIndex: this.imageIndicesBuffer }),
    })

    const screenSize = ensureVec2(this.store.screenSize, [0, 0])
    const baseUniforms = {
      ratio: this.config.pixelRatio,
      sizeScale: this.config.pointSizeScale,
      pointsTextureSize: this.store.pointsTextureSize ?? 0,
      transformationMatrix: this.store.transformationMatrix4x4,
      worldOrigin: this.store.worldOrigin,
      screenSize,
      scalePointsOnZoom: this.config.scalePointsOnZoom ? 1 : 0,
      // Sprite sizes are computed in CSS px and rasterized into the smaller buffer
      pickingPixelRatio: screenSize[0] > 0 ? (this.pickingFbo.width / screenSize[0]) : PICKING_RESOLUTION_SCALE,
      maxPointSize: this.store.maxPointSize,
      pointDefaultSize: this.config.pointDefaultSize,
      hasImages: this.imageCount > 0 ? 1 : 0,
      imageCount: this.imageCount,
    }

    const bindings = {
      positionsTexture: this.currentPositionTexture,
      pointStatus: this.pointStatusTexture,
      exitTexture: this.exitTexture,
    }

    const renderPass = this.device.beginRenderPass({
      framebuffer: this.pickingFbo,
      // -1 in the index channel marks "no candidate" (validity is index >= 0)
      clearColor: [-1, 0, 0, 0],
      clearDepth: 1,
    })

    const hasHighlighting = this.config.highlightedPointIndices !== undefined
    if (hasHighlighting) {
      // Same two-pass order as drawing: greyed first, then highlighted (top-most wins)
      this.fillPickingBufferUniformStore.setUniforms({
        fillPickingBufferUniforms: {
          ...baseUniforms,
          skipHighlighted: 1,
          skipGreyed: 0,
        },
      })
      this.fillPickingBufferCommand.setBindings(bindings)
      this.fillPickingBufferCommand.draw(renderPass)

      this.fillPickingBufferUniformStore.setUniforms({
        fillPickingBufferUniforms: {
          ...baseUniforms,
          skipHighlighted: 0,
          skipGreyed: 1,
        },
      })
      this.fillPickingBufferCommand.setBindings(bindings)
      this.fillPickingBufferCommand.draw(renderPass)
    } else {
      this.fillPickingBufferUniformStore.setUniforms({
        fillPickingBufferUniforms: {
          ...baseUniforms,
          skipHighlighted: 0,
          skipGreyed: 0,
        },
      })
      this.fillPickingBufferCommand.setBindings(bindings)
      this.fillPickingBufferCommand.draw(renderPass)
    }

    renderPass.end()
    this.isPickingBufferStale = false
  }

  /**
   * Synchronous pick at the current cursor position: refreshes the picking
   * buffer if stale and reads the cursor window with a blocking `readPixels`.
   * Reserved for interactions that need the result in the same event (clicks,
   * drag starts) — frame-loop hover uses the async path instead.
   */
  public pickPointSync (): Hovered | undefined {
    this.updatePickingBuffer()
    const window = this.getCursorPickingWindow()
    if (!window || !this.pickingFbo || this.pickingFbo.destroyed) return undefined
    const pixels = readPixels(this.device, this.pickingFbo, window.x, window.y, PICKING_WINDOW_SIZE, PICKING_WINDOW_SIZE)
    return resolveNearestPickedPoint(pixels, window.centerX - window.x, window.centerY - window.y)
  }

  /**
   * Starts an asynchronous pick at the current cursor position. The result is
   * collected one or more frames later via `takePickResult()` — no GPU→CPU
   * stall. Returns whether the detection was actually issued (or is
   * structurally impossible, which callers should treat the same): `false`
   * only for the retryable case — the readback slot still occupied by a
   * previous pick — so the caller can keep its detection trigger armed and
   * retry instead of silently losing the hover.
   */
  public requestPickPoint (): boolean {
    // Slot still draining a previous pick — retryable; checked before the
    // buffer update so a colliding attempt doesn't pay a full fill pass.
    if (this.pickingReadback?.inFlight) return false
    this.updatePickingBuffer()
    if (!this.pickingFbo || this.pickingFbo.destroyed) return true
    const gl = (this.device as unknown as { gl?: WebGL2RenderingContext }).gl
    const handle = (this.pickingFbo as unknown as { handle?: WebGLFramebuffer }).handle
    if (!gl || !handle) return true // non-WebGL backend: the sync path still works

    this.pickingReadback ||= new PickingReadback(gl, PICKING_WINDOW_SIZE * PICKING_WINDOW_SIZE * 4)
    const window = this.getCursorPickingWindow()
    if (!window) return true
    if (this.pickingReadback.issue(handle, window.x, window.y, PICKING_WINDOW_SIZE, PICKING_WINDOW_SIZE)) {
      this.issuedPickingWindow = window
      return true
    }
    return false
  }

  /**
   * Drops an in-flight async pick and its issued window. Called when the
   * pending result can no longer be trusted: a synchronous pick superseded it,
   * or the point data it was rasterized from was replaced.
   */
  public discardPendingPick (): void {
    this.pickingReadback?.cancel()
    this.issuedPickingWindow = undefined
  }

  /**
   * Collects the result of a `requestPickPoint()` once the GPU finished the
   * copy. Returns `undefined` while nothing is ready, `null` for "no point
   * under the cursor", or the picked point.
   */
  public takePickResult (): Hovered | null | undefined {
    if (!this.pickingReadback || !this.issuedPickingWindow) return undefined
    const pixels = this.pickingReadback.poll()
    if (!pixels) return undefined
    const window = this.issuedPickingWindow
    this.issuedPickingWindow = undefined
    return resolveNearestPickedPoint(pixels, window.centerX - window.x, window.centerY - window.y) ?? null
  }

  /**
   * Starts the non-blocking copies trackers asked for, for `resolveTrackedPositionsReadback()`
   * to collect on a later frame. Does nothing unless a non-blocking read asked for one and
   * positions changed since the last issue, so it can run at the end of every frame.
   */
  public requestTrackedPositionsReadback (): void {
    for (const tracker of this.trackers) tracker.requestReadback()
  }

  /** Caches the tracker copies that have landed. */
  public resolveTrackedPositionsReadback (): void {
    for (const tracker of this.trackers) tracker.resolveReadback()
  }

  public getSampledPointPositionsMap (nonBlocking = false): Map<number, [number, number]> {
    const positions = new Map<number, [number, number]>()
    const pixels = this.readSampledPoints(nonBlocking)
    if (!pixels) return positions
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 1]) positions.set(pixels[i]!, [pixels[i + 2]!, pixels[i + 3]!])
    }
    return positions
  }

  public getSampledPoints (nonBlocking = false): { indices: number[]; positions: number[] } {
    const indices: number[] = []
    const positions: number[] = []
    const pixels = this.readSampledPoints(nonBlocking)
    if (pixels) {
      for (let i = 0; i < pixels.length; i += 4) {
        if (!pixels[i + 1]) continue
        indices.push(pixels[i]!)
        positions.push(pixels[i + 2]!, pixels[i + 3]!)
      }
    }
    return { indices, positions }
  }

  public requestSampledReadback (): void {
    if (!this.isSampledReadbackWanted || this.sampledReadback?.inFlight) return
    this.isSampledReadbackWanted = false
    const target = this.sampledPointsFbo
    const gl = (this.device as unknown as { gl?: WebGL2RenderingContext }).gl
    const handle = (target as unknown as { handle?: WebGLFramebuffer } | undefined)?.handle
    if (!target || target.destroyed || !gl || !handle || !this.data.pointsNumber) return

    const key = this.sampledPointsKey()
    if (this.sampledCache?.key === key || !this.drawSampledPoints(target)) return

    const { width, height } = target
    this.sampledReadback ||= new PickingReadback(gl, width * height * 4)
    if (this.sampledReadback.issue(handle, 0, 0, width, height)) this.sampledReadbackKey = key
  }

  public resolveSampledReadback (): void {
    const pixels = this.sampledReadback?.poll()
    if (pixels && this.sampledReadbackKey !== undefined) {
      // The readback overwrites the array only on a successful poll. Public getters decode it into fresh results.
      this.sampledCache = { key: this.sampledReadbackKey, pixels }
    }
  }

  public resetSampledReadback (): void {
    this.sampledReadback?.destroy()
    this.sampledReadback = undefined
    this.sampledReadbackKey = undefined
    this.isSampledReadbackWanted = false
    this.sampledCache = undefined
  }

  /**
   * Destroy luma.gl resources in ownership order:
   * Models -> Framebuffers -> Textures -> UniformStores -> Buffers.
   */
  public destroy (): void {
    this.resetSampledReadback()
    // 1. Destroy Models FIRST (they destroy _gpuGeometry if exists, and _uniformStore)
    this.drawCommand?.destroy()
    this.drawPickingCommand?.destroy()
    this.drawPickingCommand = undefined
    this.drawCommand = undefined
    this.drawCoreCommand?.destroy()
    this.drawCoreCommand = undefined
    this.isOcclusionCullingActive = false
    this.drawHighlightedCommand?.destroy()
    this.drawHighlightedCommand = undefined
    this.interpolatePositionCommand?.destroy()
    this.interpolatePositionCommand = undefined
    this.updatePositionCommand?.destroy()
    this.updatePositionCommand = undefined
    this.dragPointCommand?.destroy()
    this.dragPointCommand = undefined
    this.findPointsInRectCommand?.destroy()
    this.findPointsInRectCommand = undefined
    this.findPointsInPolygonCommand?.destroy()
    this.findPointsInPolygonCommand = undefined
    this.fillPickingBufferCommand?.destroy()
    this.fillPickingBufferCommand = undefined
    this.fillSampledPointsFboCommand?.destroy()
    this.fillSampledPointsFboCommand = undefined
    this.trackPointsCommand?.destroy()
    this.trackPointsCommand = undefined
    this.pickingReadback?.destroy()
    this.pickingReadback = undefined
    for (const tracker of this.trackers) tracker.release()
    this.trackers.clear()
    this.issuedPickingWindow = undefined

    // 2. Destroy Framebuffers (before textures they reference)
    if (this.currentPositionFbo && !this.currentPositionFbo.destroyed) {
      this.currentPositionFbo.destroy()
    }
    this.currentPositionFbo = undefined
    if (this.previousPositionFbo && !this.previousPositionFbo.destroyed) {
      this.previousPositionFbo.destroy()
    }
    this.previousPositionFbo = undefined
    if (this.sourcePositionFbo && !this.sourcePositionFbo.destroyed) {
      this.sourcePositionFbo.destroy()
    }
    this.sourcePositionFbo = undefined
    if (this.targetPositionFbo && !this.targetPositionFbo.destroyed) {
      this.targetPositionFbo.destroy()
    }
    this.targetPositionFbo = undefined
    if (this.velocityFbo && !this.velocityFbo.destroyed) {
      this.velocityFbo.destroy()
    }
    this.velocityFbo = undefined
    if (this.searchFbo && !this.searchFbo.destroyed) {
      this.searchFbo.destroy()
    }
    this.searchFbo = undefined
    if (this.pickingFbo && !this.pickingFbo.destroyed) {
      this.pickingFbo.destroy()
    }
    this.pickingFbo = undefined
    if (this.sampledPointsFbo && !this.sampledPointsFbo.destroyed) {
      this.sampledPointsFbo.destroy()
    }
    this.sampledPointsFbo = undefined

    // 3. Destroy Textures
    if (this.currentPositionTexture && !this.currentPositionTexture.destroyed) {
      this.currentPositionTexture.destroy()
    }
    this.currentPositionTexture = undefined
    if (this.previousPositionTexture && !this.previousPositionTexture.destroyed) {
      this.previousPositionTexture.destroy()
    }
    this.previousPositionTexture = undefined
    if (this.sourcePositionTexture && !this.sourcePositionTexture.destroyed) {
      this.sourcePositionTexture.destroy()
    }
    this.sourcePositionTexture = undefined
    if (this.targetPositionTexture && !this.targetPositionTexture.destroyed) {
      this.targetPositionTexture.destroy()
    }
    this.targetPositionTexture = undefined
    if (this.velocityTexture && !this.velocityTexture.destroyed) {
      this.velocityTexture.destroy()
    }
    this.velocityTexture = undefined
    if (this.searchTexture && !this.searchTexture.destroyed) {
      this.searchTexture.destroy()
    }
    this.searchTexture = undefined
    if (this.pickingTexture && !this.pickingTexture.destroyed) {
      this.pickingTexture.destroy()
    }
    this.pickingTexture = undefined
    if (this.pointStatusTexture && !this.pointStatusTexture.destroyed) {
      this.pointStatusTexture.destroy()
    }
    this.pointStatusTexture = undefined
    this.pointStatusState = undefined
    if (this.pointColorsTexture && !this.pointColorsTexture.destroyed) {
      this.pointColorsTexture.destroy()
    }
    this.pointColorsTexture = undefined
    if (this.sizeTexture && !this.sizeTexture.destroyed) {
      this.sizeTexture.destroy()
    }
    this.sizeTexture = undefined
    this.releaseDrawnSizeTexture()
    this.isSizeTextureStale = true
    if (this.polygonPathTexture && !this.polygonPathTexture.destroyed) {
      this.polygonPathTexture.destroy()
    }
    this.polygonPathTexture = undefined
    if (this.imageAtlasTexture && !this.imageAtlasTexture.destroyed) {
      this.imageAtlasTexture.destroy()
    }
    this.imageAtlasTexture = undefined
    if (this.imageAtlasCoordsTexture && !this.imageAtlasCoordsTexture.destroyed) {
      this.imageAtlasCoordsTexture.destroy()
    }
    this.imageAtlasCoordsTexture = undefined
    if (this.pinnedStatusTexture && !this.pinnedStatusTexture.destroyed) {
      this.pinnedStatusTexture.destroy()
    }
    this.pinnedStatusTexture = undefined
    if (this.exitTexture && !this.exitTexture.destroyed) {
      this.exitTexture.destroy()
    }
    this.exitTexture = undefined
    this.hasAnyAbsentPoint = false

    // 4. Destroy UniformStores (Models already destroyed their managed uniform buffers)
    this.interpolatePositionUniformStore?.destroy()
    this.interpolatePositionUniformStore = undefined
    this.updatePositionUniformStore?.destroy()
    this.updatePositionUniformStore = undefined
    this.dragPointUniformStore?.destroy()
    this.dragPointUniformStore = undefined
    this.drawUniformStore?.destroy()
    this.drawUniformStore = undefined
    this.findPointsInRectUniformStore?.destroy()
    this.findPointsInRectUniformStore = undefined
    this.findPointsInPolygonUniformStore?.destroy()
    this.findPointsInPolygonUniformStore = undefined
    this.fillPickingBufferUniformStore?.destroy()
    this.fillPickingBufferUniformStore = undefined
    this.fillSampledPointsUniformStore?.destroy()
    this.fillSampledPointsUniformStore = undefined
    this.drawHighlightedUniformStore?.destroy()
    this.drawHighlightedUniformStore = undefined

    // 5. Destroy Buffers (passed via attributes - NOT owned by Models, must destroy manually)
    if (this.sourceColorBuffer && !this.sourceColorBuffer.destroyed) {
      this.sourceColorBuffer.destroy()
    }
    this.sourceColorBuffer = undefined
    if (this.targetColorBuffer && !this.targetColorBuffer.destroyed) {
      this.targetColorBuffer.destroy()
    }
    this.targetColorBuffer = undefined
    this.previousColorData = undefined
    this.destroyStrokeBuffers()
    if (this.ringColorBuffer && !this.ringColorBuffer.destroyed) {
      this.ringColorBuffer.destroy()
    }
    this.ringColorBuffer = undefined
    if (this.sourceSizeBuffer && !this.sourceSizeBuffer.destroyed) {
      this.sourceSizeBuffer.destroy()
    }
    this.sourceSizeBuffer = undefined
    if (this.targetSizeBuffer && !this.targetSizeBuffer.destroyed) {
      this.targetSizeBuffer.destroy()
    }
    this.targetSizeBuffer = undefined
    this.previousSizeData = undefined
    this.sourceSizeData = undefined
    this.previousExitData = undefined
    if (this.shapeBuffer && !this.shapeBuffer.destroyed) {
      this.shapeBuffer.destroy()
    }
    this.shapeBuffer = undefined
    if (this.imageIndicesBuffer && !this.imageIndicesBuffer.destroyed) {
      this.imageIndicesBuffer.destroy()
    }
    this.imageIndicesBuffer = undefined
    if (this.imageSizesBuffer && !this.imageSizesBuffer.destroyed) {
      this.imageSizesBuffer.destroy()
    }
    this.imageSizesBuffer = undefined
    if (this.drawPointIndices && !this.drawPointIndices.destroyed) {
      this.drawPointIndices.destroy()
    }
    this.drawPointIndices = undefined
    if (this.reversedPointIndexBuffer && !this.reversedPointIndexBuffer.destroyed) {
      this.reversedPointIndexBuffer.destroy()
    }
    this.reversedPointIndexBuffer = undefined
    if (this.pointRenderOrderBuffer && !this.pointRenderOrderBuffer.destroyed) {
      this.pointRenderOrderBuffer.destroy()
    }
    this.pointRenderOrderBuffer = undefined
    if (this.renderRankBuffer && !this.renderRankBuffer.destroyed) {
      this.renderRankBuffer.destroy()
    }
    this.renderRankBuffer = undefined
    this.appliedRenderOrder = undefined
    if (this.hoveredPointIndices && !this.hoveredPointIndices.destroyed) {
      this.hoveredPointIndices.destroy()
    }
    this.hoveredPointIndices = undefined
    if (this.sampledPointIndices && !this.sampledPointIndices.destroyed) {
      this.sampledPointIndices.destroy()
    }
    this.sampledPointIndices = undefined
    if (this.updatePositionVertexCoordBuffer && !this.updatePositionVertexCoordBuffer.destroyed) {
      this.updatePositionVertexCoordBuffer.destroy()
    }
    this.updatePositionVertexCoordBuffer = undefined
    if (this.interpolatePositionVertexCoordBuffer && !this.interpolatePositionVertexCoordBuffer.destroyed) {
      this.interpolatePositionVertexCoordBuffer.destroy()
    }
    this.interpolatePositionVertexCoordBuffer = undefined
    if (this.dragPointVertexCoordBuffer && !this.dragPointVertexCoordBuffer.destroyed) {
      this.dragPointVertexCoordBuffer.destroy()
    }
    this.dragPointVertexCoordBuffer = undefined
    if (this.findPointsInRectVertexCoordBuffer && !this.findPointsInRectVertexCoordBuffer.destroyed) {
      this.findPointsInRectVertexCoordBuffer.destroy()
    }
    this.findPointsInRectVertexCoordBuffer = undefined
    if (this.findPointsInPolygonVertexCoordBuffer && !this.findPointsInPolygonVertexCoordBuffer.destroyed) {
      this.findPointsInPolygonVertexCoordBuffer.destroy()
    }
    this.findPointsInPolygonVertexCoordBuffer = undefined
    if (this.drawHighlightedVertexCoordBuffer && !this.drawHighlightedVertexCoordBuffer.destroyed) {
      this.drawHighlightedVertexCoordBuffer.destroy()
    }
    this.drawHighlightedVertexCoordBuffer = undefined
    if (this.trackPointsVertexCoordBuffer && !this.trackPointsVertexCoordBuffer.destroyed) {
      this.trackPointsVertexCoordBuffer.destroy()
    }
    this.trackPointsVertexCoordBuffer = undefined
  }

  public ensureSimulationResources (): void {
    const { store: { pointsTextureSize }, device } = this
    if (!pointsTextureSize) return
    this.ensureUpdatePositionProgram()

    // The velocity texture is per-pass scratch: every force pass clears it before
    // writing, and the position update consumes it in the same pass. So it only has
    // to exist at the current size; its contents never need resetting.
    if (this.velocityTexture && this.velocityTexture.width === pointsTextureSize && this.velocityTexture.height === pointsTextureSize) return
    if (this.velocityFbo && !this.velocityFbo.destroyed) {
      this.velocityFbo.destroy()
    }
    if (this.velocityTexture && !this.velocityTexture.destroyed) {
      this.velocityTexture.destroy()
    }
    this.velocityTexture = device.createTexture({
      width: pointsTextureSize,
      height: pointsTextureSize,
      format: 'rgba32float',
    })
    this.velocityTexture.copyImageData({
      data: new Float32Array(pointsTextureSize * pointsTextureSize * 4),
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })
    this.velocityFbo = device.createFramebuffer({
      width: pointsTextureSize,
      height: pointsTextureSize,
      colorAttachments: [this.velocityTexture],
    })
  }

  public createTransitionResources (): void {
    const { store: { pointsTextureSize }, device } = this
    if (!pointsTextureSize) return

    const emptyData = new Float32Array(pointsTextureSize * pointsTextureSize * 4).fill(0)
    const textureUsage = Texture.SAMPLE | Texture.RENDER | Texture.COPY_SRC | Texture.COPY_DST

    if (!this.sourcePositionTexture || this.sourcePositionTexture.width !== pointsTextureSize || this.sourcePositionTexture.height !== pointsTextureSize) {
      if (this.sourcePositionFbo && !this.sourcePositionFbo.destroyed) {
        this.sourcePositionFbo.destroy()
      }
      if (this.sourcePositionTexture && !this.sourcePositionTexture.destroyed) {
        this.sourcePositionTexture.destroy()
      }
      this.sourcePositionTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
        usage: textureUsage,
      })
      this.sourcePositionFbo = device.createFramebuffer({
        width: pointsTextureSize,
        height: pointsTextureSize,
        colorAttachments: [this.sourcePositionTexture],
      })
    }
    this.sourcePositionTexture.copyImageData({
      data: emptyData,
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })

    if (!this.targetPositionTexture || this.targetPositionTexture.width !== pointsTextureSize || this.targetPositionTexture.height !== pointsTextureSize) {
      if (this.targetPositionFbo && !this.targetPositionFbo.destroyed) {
        this.targetPositionFbo.destroy()
      }
      if (this.targetPositionTexture && !this.targetPositionTexture.destroyed) {
        this.targetPositionTexture.destroy()
      }
      this.targetPositionTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
        usage: textureUsage,
      })
      this.targetPositionFbo = device.createFramebuffer({
        width: pointsTextureSize,
        height: pointsTextureSize,
        colorAttachments: [this.targetPositionTexture],
      })
    }
    this.targetPositionTexture.copyImageData({
      data: emptyData,
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })

    this.interpolatePositionVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    this.interpolatePositionUniformStore ||= new UniformStore(device, {
      interpolatePositionUniforms: {
        uniformTypes: {
          progress: 'f32',
        },
        defaultUniforms: {
          progress: 0,
        },
      },
    })

    this.interpolatePositionCommand ||= new Model(device, {
      fs: interpolatePositionFrag,
      vs: updateVert,
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.interpolatePositionVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        interpolatePositionUniforms: this.interpolatePositionUniformStore.getManagedUniformBuffer('interpolatePositionUniforms'),
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })
  }

  public destroyTransitionResources (): void {
    this.interpolatePositionCommand?.destroy()
    this.interpolatePositionCommand = undefined
    this.interpolatePositionUniformStore?.destroy()
    this.interpolatePositionUniformStore = undefined
    if (this.interpolatePositionVertexCoordBuffer && !this.interpolatePositionVertexCoordBuffer.destroyed) {
      this.interpolatePositionVertexCoordBuffer.destroy()
    }
    this.interpolatePositionVertexCoordBuffer = undefined
    if (this.sourcePositionFbo && !this.sourcePositionFbo.destroyed) {
      this.sourcePositionFbo.destroy()
    }
    this.sourcePositionFbo = undefined
    if (this.sourcePositionTexture && !this.sourcePositionTexture.destroyed) {
      this.sourcePositionTexture.destroy()
    }
    this.sourcePositionTexture = undefined
    if (this.targetPositionFbo && !this.targetPositionFbo.destroyed) {
      this.targetPositionFbo.destroy()
    }
    this.targetPositionFbo = undefined
    if (this.targetPositionTexture && !this.targetPositionTexture.destroyed) {
      this.targetPositionTexture.destroy()
    }
    this.targetPositionTexture = undefined
  }

  public interpolatePosition (progress: number): void {
    if (!this.interpolatePositionCommand || !this.interpolatePositionUniformStore) return
    if (!this.sourcePositionTexture || this.sourcePositionTexture.destroyed) return
    if (!this.targetPositionTexture || this.targetPositionTexture.destroyed) return
    if (!this.currentPositionFbo || this.currentPositionFbo.destroyed) return

    this.interpolatePositionUniformStore.setUniforms({
      interpolatePositionUniforms: {
        progress,
      },
    })
    this.interpolatePositionCommand.setBindings({
      sourceTexture: this.sourcePositionTexture,
      targetTexture: this.targetPositionTexture,
    })

    const renderPass = this.device.beginRenderPass({
      framebuffer: this.currentPositionFbo,
    })
    this.interpolatePositionCommand.draw(renderPass)
    renderPass.end()

    this.markPositionsChanged()
    this.areClusterCentroidsUpToDate = false
  }

  public destroySimulationResources (): void {
    this.updatePositionCommand?.destroy()
    this.updatePositionCommand = undefined
    this.updatePositionUniformStore?.destroy()
    this.updatePositionUniformStore = undefined
    if (this.updatePositionVertexCoordBuffer && !this.updatePositionVertexCoordBuffer.destroyed) {
      this.updatePositionVertexCoordBuffer.destroy()
    }
    this.updatePositionVertexCoordBuffer = undefined
    if (this.velocityFbo && !this.velocityFbo.destroyed) {
      this.velocityFbo.destroy()
    }
    this.velocityFbo = undefined
    if (this.velocityTexture && !this.velocityTexture.destroyed) {
      this.velocityTexture.destroy()
    }
    this.velocityTexture = undefined
  }

  public swapFbo (): void {
    // Swap textures and framebuffers
    // Safety check: ensure resources exist and aren't destroyed before swapping
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed ||
        !this.previousPositionTexture || this.previousPositionTexture.destroyed ||
        !this.currentPositionFbo || this.currentPositionFbo.destroyed ||
        !this.previousPositionFbo || this.previousPositionFbo.destroyed) {
      return
    }
    const tempTexture = this.previousPositionTexture
    const tempFbo = this.previousPositionFbo
    this.previousPositionTexture = this.currentPositionTexture
    this.previousPositionFbo = this.currentPositionFbo
    this.currentPositionTexture = tempTexture
    this.currentPositionFbo = tempFbo
    this.areClusterCentroidsUpToDate = false
    this.positionVersion++
  }

  private readSampledPoints (nonBlocking: boolean): Float32Array | undefined {
    const target = this.sampledPointsFbo
    if (!this.data.pointsNumber || !target || target.destroyed) return undefined
    if (!nonBlocking) return this.drawSampledPoints(target) ? readPixels(this.device, target) : undefined

    this.resolveSampledReadback()
    const key = this.sampledPointsKey()
    const newestKey = this.sampledReadback?.inFlight ? this.sampledReadbackKey : this.sampledCache?.key
    this.isSampledReadbackWanted = newestKey !== key
    if (this.isSampledReadbackWanted && !this.requestTick?.()) this.requestSampledReadback()
    return this.sampledCache?.pixels
  }

  /** The sample depends on the view as well as on the world-space positions. */
  private sampledPointsKey (): string {
    const { screenSize, worldOrigin, transform } = this.store
    return [this.positionVersion, this.pointListVersion, this.sampledOrderVersion,
      ...screenSize, ...worldOrigin, ...transform].join(',')
  }

  private drawSampledPoints (target: Framebuffer): boolean {
    const command = this.fillSampledPointsFboCommand
    const uniforms = this.fillSampledPointsUniformStore
    if (!command || !uniforms || !this.currentPositionTexture || this.currentPositionTexture.destroyed) return false
    if (!this.exitTexture) this.updateExit()
    if (!this.exitTexture || this.exitTexture.destroyed) return false

    command.setVertexCount(this.data.pointsNumber ?? 0)
    uniforms.setUniforms({
      fillSampledPointsUniforms: {
        pointsTextureSize: this.store.pointsTextureSize ?? 0,
        transformationMatrix: this.store.transformationMatrix4x4,
        worldOrigin: this.store.worldOrigin,
        screenSize: ensureVec2(this.store.screenSize, [0, 0]),
      },
    })
    command.setBindings({
      positionsTexture: this.currentPositionTexture,
      exitTexture: this.exitTexture,
    })

    const pass = this.device.beginRenderPass({
      framebuffer: target,
      clearColor: [0, 0, 0, 0],
    })
    command.draw(pass)
    pass.end()
    return true
  }

  /**
   * A footprint changed — sizes, image sizes, image indices or the image set — so the
   * picking buffer and the shared area-selection texture rebuild on their next read.
   */
  private markFootprintsStale (): void {
    this.isPickingBufferStale = true
    this.isSizeTextureStale = true
    this.isDrawnSizeTextureStale = true
  }

  /**
   * Rebuilds `sizeTexture` from target footprints and shape flags. Called by
   * either area query when `isSizeTextureStale`. Sizes, shapes, image sizes,
   * image indices and the image set arrive separately, so rebuilding lazily
   * avoids uploading the texture several times per data change.
   */
  private updateSizeTexture (): void {
    const { device, store: { pointsTextureSize }, data } = this
    if (!pointsTextureSize || data.pointsNumber === undefined) return

    const footprints = new Float32Array(pointsTextureSize * pointsTextureSize * 4)
    for (let i = 0; i < data.pointsNumber; i++) {
      footprints[i * 4] = data.getResolvedPointFootprint(i)
      // Images retain the circular approximation. Untextured squares use
      // their rendered bounds, sharing SQUARE_HALF_SIZE with the draw.
      footprints[i * 4 + 1] = !data.pointDrawsImage(i) && data.pointShapes?.[i] === PointShape.Square ? 1 : 0
    }

    if (!this.sizeTexture || this.sizeTexture.width !== pointsTextureSize || this.sizeTexture.height !== pointsTextureSize) {
      if (this.sizeTexture && !this.sizeTexture.destroyed) {
        this.sizeTexture.destroy()
      }
      this.sizeTexture = device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
    }
    this.sizeTexture.copyImageData({
      data: footprints,
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })
    this.isSizeTextureStale = false
  }

  /**
   * Every write to the position texture (simulation step, drag, position transition,
   * CPU upload, sparse write) reports here. The version is how a reader learns that what
   * it holds is behind: a tracker's cache and copy in flight, a host's texture handle.
   */
  private markPositionsChanged (): void {
    this.positionVersion++
  }

  /** Draws one ring around point `index`, in `color` — the hover and focus rings alike. */
  private drawPointRing (renderPass: RenderPass, index: number, color: number[]): void {
    const { config, store } = this
    if (!this.drawHighlightedCommand || !this.drawHighlightedUniformStore) return
    if (!this.currentPositionTexture || this.currentPositionTexture.destroyed) return
    if (!this.pointStatusTexture || this.pointStatusTexture.destroyed) return
    if (!this.exitTexture || this.exitTexture.destroyed) return
    this.drawHighlightedUniformStore.setUniforms({
      drawHighlightedUniforms: {
        ...this.getRingSizeUniforms(index),
        transformationMatrix: store.transformationMatrix4x4,
        pointsTextureSize: store.pointsTextureSize ?? 0,
        sizeScale: config.pointSizeScale,
        worldOrigin: store.worldOrigin,
        screenSize: ensureVec2(store.screenSize, [0, 0]),
        scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0,
        pointIndex: index,
        maxPointSize: store.maxPointSize,
        color: ensureVec4(color, [0, 0, 0, 1]),
        universalPointOpacity: config.pointOpacity,
        // -1 is a sentinel value for the shader: when greyoutOpacity is -1, the shader skips opacity override (i.e. "not set")
        greyoutOpacity: config.pointGreyoutOpacity ?? -1,
        isDarkenGreyout: (store.isDarkenGreyout ?? false) ? 1 : 0,
        backgroundColor: ensureVec4(store.backgroundColor, [0, 0, 0, 1]),
        greyoutColor: ensureVec4(store.greyoutPointColor, [0, 0, 0, 1]),
        animatePositions: this.shouldAnimatePointPositions ? 1 : 0,
        transitionProgress: this.transitionProgress,
        animateSizes: this.shouldAnimatePointSizes ? 1 : 0,
        pointDefaultSize: config.pointDefaultSize,
        width: 0.85,
        pixelRatio: config.pixelRatio,
      },
    })
    // Update texture bindings dynamically
    this.drawHighlightedCommand.setBindings({
      positionsTexture: this.currentPositionTexture,
      pointStatus: this.pointStatusTexture,
      exitTexture: this.exitTexture,
    })
    this.drawHighlightedCommand.draw(renderPass)
  }

  /**
   * The raw size inputs the hover/focus ring shader resolves and mixes exactly as
   * `draw-points.vert` does for the sprite: the source and target point sizes as
   * uploaded (NaN = "use the default"), and the image size when the point draws an
   * image, else 0.
   */
  private getRingSizeUniforms (index: number): { sourceSize: number; targetSize: number; imageSize: number } {
    const { data } = this
    const targetSize = data.pointSizes?.[index] ?? NaN
    return {
      sourceSize: this.sourceSizeData?.[index] ?? targetSize,
      targetSize,
      imageSize: data.pointDrawsImage(index) ? data.pointImageSizes?.[index] ?? 0 : 0,
    }
  }

  /**
   * Rebuilds the point draw models when stroke or per-point ring inputs change variants.
   * Buffers are not owned by a Model, so only the models go; initPrograms binds the current buffers.
   */
  private ensureDrawVariant (): void {
    if (!this.drawCommand) return
    const strokeWanted = this.isStrokeVariantWanted
    const ringColorWanted = !!this.ringColorBuffer
    if (this.isStrokeCompiled === strokeWanted && this.isRingColorCompiled === ringColorWanted) return
    this.drawCommand.destroy()
    this.drawCommand = undefined
    this.drawCoreCommand?.destroy()
    this.drawCoreCommand = undefined
    this.drawPickingCommand?.destroy()
    this.drawPickingCommand = undefined
    this.isOcclusionCullingActive = false
    // The flag first: initPrograms() allocates the stroke buffers only for a stroke variant
    this.isStrokeCompiled = strokeWanted
    this.isRingColorCompiled = ringColorWanted
    if (!strokeWanted) this.destroyStrokeBuffers()
    this.initPrograms()
  }

  private destroyStrokeBuffers (): void {
    for (const buffer of [this.sourceStrokeColorBuffer, this.targetStrokeColorBuffer, this.sourceStrokeWidthBuffer, this.targetStrokeWidthBuffer]) {
      if (buffer && !buffer.destroyed) buffer.destroy()
    }
    this.sourceStrokeColorBuffer = undefined
    this.targetStrokeColorBuffer = undefined
    this.previousStrokeColorData = undefined
    this.sourceStrokeWidthBuffer = undefined
    this.targetStrokeWidthBuffer = undefined
    this.previousStrokeWidthData = undefined
  }

  private getDrawCommandDefines (): Record<string, boolean> {
    return {
      USE_UNIFORM_BUFFERS: true,
      ...POINT_SHADER_DEFINES,
      ...(this.isStrokeCompiled && { POINT_STROKE: true }),
      ...(this.isRingColorCompiled && { POINT_RING_COLORS: true }),
    }
  }

  private getDrawCommandModules (): ShaderModule[] {
    return [shapeGeometryModule, pointSizeModule, exitRampModule, oklabModule, pickingColorModule]
  }

  private getDrawCommandBufferLayout (): BufferLayout[] {
    const strokeLayout: BufferLayout[] = this.isStrokeCompiled
      ? [
        { name: 'sourceStrokeColor', format: 'float32x4' },
        { name: 'targetStrokeColor', format: 'float32x4' },
        { name: 'sourceStrokeWidth', format: 'float32' },
        { name: 'targetStrokeWidth', format: 'float32' },
      ]
      : []
    return [
      { name: 'pointIndices', format: 'float32x2' },
      { name: 'sourceSize', format: 'float32' },
      { name: 'targetSize', format: 'float32' },
      { name: 'sourceColor', format: 'float32x4' },
      { name: 'targetColor', format: 'float32x4' },
      { name: 'shape', format: 'float32' },
      { name: 'imageIndex', format: 'float32' },
      { name: 'imageSize', format: 'float32' },
      ...strokeLayout,
      ...(this.isRingColorCompiled ? [{ name: 'pointRingColor', format: 'float32x4' } as BufferLayout] : []),
      { name: 'renderRank', format: 'float32' },
    ]
  }

  private getRingUniforms (): Pick<DrawUniforms['drawVertexUniforms'], 'ringDefaultColor' | 'ringDefaultShade' | 'ringContrast'> {
    return {
      ringDefaultColor: ensureVec4(this.store.outlinedPointRingColor, [1, 1, 1, 1]),
      ringDefaultShade: this.store.outlinedPointRingShade,
      ringContrast: Number.isFinite(this.config.outlinedPointRingContrast)
        ? Math.min(1, Math.max(0, this.config.outlinedPointRingContrast))
        : defaultConfigValues.outlinedPointRingContrast,
    }
  }

  /**
   * Stroke defaults for the vertex shader: the shade code and explicit color the store parsed
   * once per config change (`Store.pointDefaultStrokeShade`), the contrast clamped to the
   * lightness range, and the default width in CSS px — the shader scales it by `ratio`.
   */
  private getStrokeUniforms (): StrokeUniforms {
    const { config, store } = this
    return {
      strokeContrast: Math.min(1, Math.max(0, config.pointStrokeContrast)),
      strokeDefaultShade: store.pointDefaultStrokeShade,
      strokeDefaultWidth: Math.max(0, config.pointDefaultStrokeWidth),
      strokeDefaultColor: store.pointDefaultStrokeRgba ?? [0, 0, 0, 1],
    }
  }

  /**
   * Makes sure the GPU has current and previous position textures at the right size.
   * This method only allocates; `updatePositions()` is responsible for putting data in them.
   */
  private ensurePositionTextures (pointsTextureSize: number): void {
    if (!this.currentPositionTexture || this.currentPositionTexture.width !== pointsTextureSize || this.currentPositionTexture.height !== pointsTextureSize) {
      if (this.currentPositionTexture && !this.currentPositionTexture.destroyed) {
        this.currentPositionTexture.destroy()
      }
      if (this.currentPositionFbo && !this.currentPositionFbo.destroyed) {
        this.currentPositionFbo.destroy()
      }
      this.currentPositionTexture = this.device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
      this.currentPositionFbo = this.device.createFramebuffer({
        width: pointsTextureSize,
        height: pointsTextureSize,
        colorAttachments: [this.currentPositionTexture],
      })
    }

    if (!this.previousPositionTexture ||
        this.previousPositionTexture.width !== pointsTextureSize ||
        this.previousPositionTexture.height !== pointsTextureSize) {
      if (this.previousPositionTexture && !this.previousPositionTexture.destroyed) {
        this.previousPositionTexture.destroy()
      }
      if (this.previousPositionFbo && !this.previousPositionFbo.destroyed) {
        this.previousPositionFbo.destroy()
      }
      this.previousPositionTexture = this.device.createTexture({
        width: pointsTextureSize,
        height: pointsTextureSize,
        format: 'rgba32float',
      })
      this.previousPositionFbo = this.device.createFramebuffer({
        width: pointsTextureSize,
        height: pointsTextureSize,
        colorAttachments: [this.previousPositionTexture],
      })
    }
  }

  /**
   * Resolves once the GPU has executed everything submitted so far, without
   * blocking the CPU: luma's WebGL fence polls `clientWaitSync` with a zero
   * timeout. Bounded, because a lost context reports a failure status the poll
   * never treats as signaled — then fall through to the blocking read rather
   * than hang and leak the caller's staging buffer.
   */
  private async waitForGpu (timeoutMs = 1000): Promise<void> {
    const fence = this.device.createFence()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        fence.signaled,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
      ])
    } finally {
      clearTimeout(timer)
      fence.destroy()
    }
  }

  /** CPU→GPU upload of position data into an existing RGBA32F texture. */
  private writePositionTexture (tex: Texture, data: Float32Array, pointsTextureSize: number): void {
    tex.copyImageData({
      data,
      bytesPerRow: getBytesPerRow('rgba32float', pointsTextureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    })
  }

  /**
   * (Re)creates the picking buffer to match the current screen size (see
   * `getPickingBufferSize` for the resolution/cap tradeoff). Returns `false`
   * while the screen size is unknown.
   */
  private ensurePickingBuffer (): boolean {
    const { device, store } = this
    const [screenWidth, screenHeight] = store.screenSize
    if (!screenWidth || !screenHeight) return false
    const { width, height } = getPickingBufferSize(screenWidth, screenHeight)

    if (this.pickingTexture && !this.pickingTexture.destroyed &&
      this.pickingTexture.width === width && this.pickingTexture.height === height) return true

    // A read issued against the old framebuffer would return pixels of a
    // destroyed target — drop it.
    this.pickingReadback?.cancel()
    this.issuedPickingWindow = undefined
    if (this.pickingFbo && !this.pickingFbo.destroyed) this.pickingFbo.destroy()
    if (this.pickingTexture && !this.pickingTexture.destroyed) this.pickingTexture.destroy()
    this.pickingTexture = device.createTexture({
      width,
      height,
      format: 'rgba32float',
      usage: Texture.SAMPLE | Texture.RENDER,
    })
    // The depth attachment is inert in 2D (depthCompare stays 'always'); it is
    // kept so 3D nearest-wins picking can layer back cleanly later.
    this.pickingFbo = device.createFramebuffer({
      width,
      height,
      colorAttachments: [this.pickingTexture],
      depthStencilAttachment: 'depth16unorm',
    })
    this.isPickingBufferStale = true
    return true
  }

  /**
   * The cursor-centered read window in the current picking buffer, or
   * `undefined` while the buffer or screen size is unknown.
   */
  private getCursorPickingWindow (): PickingWindow | undefined {
    if (!this.pickingFbo || this.pickingFbo.destroyed) return undefined
    const [screenWidth, screenHeight] = this.store.screenSize
    if (!screenWidth || !screenHeight) return undefined
    return getPickingWindow(
      this.pickingFbo.width,
      this.pickingFbo.height,
      this.store.screenMousePosition[0]!,
      this.store.screenMousePosition[1]!,
      screenWidth,
      screenHeight
    )
  }

  private ensureUpdatePositionProgram (): void {
    const { device, config, store } = this
    this.updatePositionVertexCoordBuffer ||= device.createBuffer({
      data: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    })

    this.updatePositionUniformStore ||= new UniformStore(device, {
      updatePositionUniforms: {
        uniformTypes: {
          // Order MUST match shader declaration order (std140 layout)
          friction: 'f32',
          maxStep: 'f32',
        },
        defaultUniforms: {
          friction: getFriction(config.simulationFriction),
          maxStep: store.stepGuard,
        },
      },
    })

    this.updatePositionCommand ||= new Model(device, {
      fs: updatePositionFrag,
      vs: updateVert,
      topology: 'triangle-strip',
      vertexCount: 4,
      attributes: {
        vertexCoord: this.updatePositionVertexCoordBuffer,
      },
      bufferLayout: [
        { name: 'vertexCoord', format: 'float32x2' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        // Create uniform buffer binding
        // Update it later by calling uniformStore.setUniforms()
        updatePositionUniforms: this.updatePositionUniformStore.getManagedUniformBuffer('updatePositionUniforms'),
        // All texture bindings will be set dynamically in updatePosition() method
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })
  }

  private rescaleInitialNodePositions (): void {
    if (!this.data.pointPositions) return

    const points = this.data.pointPositions
    const pointsNumber = points.length / 2

    // The rescale's rules, named. They are a point count and three lengths in world units,
    // fractions of the resolved `spaceSize` (`Store.referenceLength`: the config's when it is
    // a usable size, as every length that follows the key) — at the default 16,777 points,
    // 4,096, 410 and 4,915 units — and they centre the result on the world origin, which the
    // same resolution placed. The expressions are kept as they were so every layout is unchanged.
    const spaceSize = this.store.referenceLength
    /** A layout already wider than this is used as given. */
    const rescaleCutoff = spaceSize
    /** Above this many points a layout is dense: spread out rather than gathered. */
    const densePointCount = spaceSize * spaceSize * 0.001
    /** The side a sparse layout is gathered to. */
    const sparseTarget = spaceSize * 0.1
    /** The side a dense layout is spread to: 1.2 × the space, or √n once that is larger. */
    const denseTarget = spaceSize * Math.max(1.2, Math.sqrt(pointsNumber) / spaceSize)
    /** The layout is centred on the world origin, where gravity pulls. */
    const [centerX, centerY] = this.store.worldOrigin
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (let i = 0; i < points.length; i += 2) {
      const x = points[i] as number
      const y = points[i + 1] as number
      // Skip absent (NaN) points: `Math.min/max(…, NaN)` is `NaN`, which would
      // poison the extent and rescale every point to NaN (vanishing the graph).
      if (isPointAbsent(points, i / 2)) continue
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }

    // No finite points to rescale (all absent): no scale exists for this data —
    // clear any previous dataset's closures so getScaleX/getScaleY don't report a
    // stale mapping (same contract as the range > spaceSize branch below).
    if (!Number.isFinite(minX)) {
      this.scaleX = undefined
      this.scaleY = undefined
      return
    }

    const w = maxX - minX
    const h = maxY - minY
    const range = Math.max(w, h)

    // Degenerate bounding box (a single point, or all points coincident): there
    // is nothing to scale, and dividing by `range === 0` would produce `NaN`
    // positions, making the points vanish. Center them in the space instead,
    // preserving any relative offsets.
    if (range === 0) {
      this.scaleX = (x: number): number => x - minX + centerX
      this.scaleY = (y: number): number => y - minY + centerY
      for (let i = 0; i < pointsNumber; i++) {
        if (isPointAbsent(points, i)) continue // leave absent points NaN
        this.data.pointPositions[i * 2] = this.scaleX(points[i * 2] as number)
        this.data.pointPositions[i * 2 + 1] = this.scaleY(points[i * 2 + 1] as number)
      }
      return
    }

    if (range > rescaleCutoff) {
      this.scaleX = undefined
      this.scaleY = undefined
      return
    }

    const targetSide = pointsNumber > densePointCount ? denseTarget : sparseTarget

    // Calculate uniform scale factor to fit data within the target side
    const scaleFactor = targetSide / range
    // Shift to centre the scaled data on the world origin, and pad the shorter axis so
    // both axes are centered within the square bounding box. The centring term is
    // parenthesised: rounding commutes with doubling, so it is the same bits as the
    // `(2 · centre − side) / 2` it replaced, and default layouts stay bit-identical.
    const offsetX = ((range - w) / 2) * scaleFactor + (centerX - targetSide / 2)
    const offsetY = ((range - h) / 2) * scaleFactor + (centerY - targetSide / 2)

    this.scaleX = (x: number): number => (x - minX) * scaleFactor + offsetX
    this.scaleY = (y: number): number => (y - minY) * scaleFactor + offsetY

    // Apply scaling to point positions
    for (let i = 0; i < pointsNumber; i++) {
      if (isPointAbsent(points, i)) continue // leave absent points NaN
      this.data.pointPositions[i * 2] = this.scaleX(points[i * 2] as number)
      this.data.pointPositions[i * 2 + 1] = this.scaleY(points[i * 2 + 1] as number)
    }
  }

  /**
   * Creates, resizes, or rewrites a uint32 element index buffer so it holds exactly
   * `data`. A rewrite keeps the buffer, so models already holding it see the new
   * contents; a new buffer must be passed to each model's `setIndexBuffer`.
   */
  private writeIndexBuffer (buffer: Buffer | undefined, data: Uint32Array): Buffer {
    if (!buffer || buffer.destroyed || buffer.byteLength !== data.byteLength) {
      if (buffer && !buffer.destroyed) buffer.destroy()
      return this.device.createBuffer({ data, usage: Buffer.INDEX | Buffer.COPY_DST })
    }
    buffer.write(data)
    return buffer
  }

  /** The uniforms every points draw shares — the visible passes and the host picking pass. */
  private getDrawUniforms (): {
    vertex: DrawVertexValues;
    fragment: DrawFragmentValues;
    } {
    const { data, config, store } = this
    const vertex: DrawVertexValues = {
      ratio: config.pixelRatio,
      transformationMatrix: store.transformationMatrix4x4,
      pointsTextureSize: store.pointsTextureSize ?? 0,
      sizeScale: config.pointSizeScale,
      worldOrigin: store.worldOrigin,
      screenSize: ensureVec2(store.screenSize, [0, 0]),
      greyoutColor: ensureVec4(store.greyoutPointColor, [-1, -1, -1, -1]),
      backgroundColor: ensureVec4(store.backgroundColor, [0, 0, 0, 1]),
      scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0, // Convert boolean to float
      maxPointSize: store.maxPointSize,
      isDarkenGreyout: (store.isDarkenGreyout ?? false) ? 1 : 0, // Convert boolean to float
      hasImages: (this.imageCount > 0) ? 1 : 0, // Convert boolean to float
      imageCount: this.imageCount,
      imageAtlasCoordsTextureSize: this.imageAtlasCoordsTextureSize ?? 0,
      transitionProgress: this.transitionProgress,
      animateColors: this.shouldAnimatePointColors ? 1 : 0,
      animateSizes: this.shouldAnimatePointSizes ? 1 : 0,
      animatePositions: this.shouldAnimatePointPositions ? 1 : 0,
      // Cached parse — draw() runs per frame, so no color-string parsing here.
      pointDefaultColor: ensureVec4(data.defaultRgba, [0, 0, 0, 1]),
      pointDefaultSize: config.pointDefaultSize,
      pointsNumber: data.pointsNumber ?? 0,
      ...this.getStrokeUniforms(),
      ...this.getRingUniforms(),
      animateStrokeColors: this.shouldAnimateStrokeColors ? 1 : 0,
      animateStrokeWidths: this.shouldAnimateStrokeWidths ? 1 : 0,
    }
    const fragment: DrawFragmentValues = {
      // -1 is a sentinel value for the shader: when greyoutOpacity is -1, the shader skips opacity override (i.e. "not set")
      greyoutOpacity: config.pointGreyoutOpacity ?? -1,
      pointOpacity: config.pointOpacity,
      isDarkenGreyout: (store.isDarkenGreyout ?? false) ? 1 : 0, // Convert boolean to float
      backgroundColor: ensureVec4(store.backgroundColor, [0, 0, 0, 1]),
      outlineWidth: 0.9,
      renderMode: 0,
    }
    return { vertex, fragment }
  }

  /** The textures every points draw samples. */
  private getDrawTextureBindings (): Record<string, Texture> {
    const bindings = {
      positionsTexture: this.currentPositionTexture,
      pointStatus: this.pointStatusTexture,
      exitTexture: this.exitTexture,
      imageAtlasTexture: this.imageAtlasTexture,
      imageAtlasCoords: this.imageAtlasCoordsTexture,
    }
    return bindings as Record<string, Texture>
  }

  /** The attribute buffers of the draw program, as they are now. */
  private getDrawCommandAttributes (): Record<string, Buffer> {
    return {
      ...(this.drawPointIndices && { pointIndices: this.drawPointIndices }),
      ...(this.sourceSizeBuffer && { sourceSize: this.sourceSizeBuffer }),
      ...(this.targetSizeBuffer && { targetSize: this.targetSizeBuffer }),
      ...(this.sourceColorBuffer && { sourceColor: this.sourceColorBuffer }),
      ...(this.targetColorBuffer && { targetColor: this.targetColorBuffer }),
      ...(this.shapeBuffer && { shape: this.shapeBuffer }),
      ...(this.imageIndicesBuffer && { imageIndex: this.imageIndicesBuffer }),
      ...(this.imageSizesBuffer && { imageSize: this.imageSizesBuffer }),
      ...(this.sourceStrokeColorBuffer && { sourceStrokeColor: this.sourceStrokeColorBuffer }),
      ...(this.targetStrokeColorBuffer && { targetStrokeColor: this.targetStrokeColorBuffer }),
      ...(this.sourceStrokeWidthBuffer && { sourceStrokeWidth: this.sourceStrokeWidthBuffer }),
      ...(this.targetStrokeWidthBuffer && { targetStrokeWidth: this.targetStrokeWidthBuffer }),
      ...(this.ringColorBuffer && { pointRingColor: this.ringColorBuffer }),
      ...(this.renderRankBuffer && { renderRank: this.renderRankBuffer }),
    } as Record<string, Buffer>
  }
}
