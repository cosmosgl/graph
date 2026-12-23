import { Device, Framebuffer, luma, type Texture } from '@luma.gl/core'
import { webgl2Adapter, WebGLStateTracker } from '@luma.gl/core/webgl'

import { applyConfig, validateConfig, createDefaultConfig, GraphConfigInterface, type GraphSimulationConfig } from '@/graph/config'
import { getMaxPointSize, readPixels } from '@/graph/helper'
import { ForceAttractor } from '@/graph/modules/ForceAttractor'
import { ForceCenter } from '@/graph/modules/ForceCenter'
import { ForceCollision } from '@/graph/modules/ForceCollision'
import { ForceGravity } from '@/graph/modules/ForceGravity'
import { ForceLink, LinkDirection } from '@/graph/modules/ForceLink'
import { ForceManyBody } from '@/graph/modules/ForceManyBody'
import { ForceMouse } from '@/graph/modules/ForceMouse'
import { Clusters } from '@/graph/modules/Clusters'
import { GraphData } from '@/graph/modules/GraphData'
import { Points } from '@/graph/modules/Points'
import { PointTrackerImpl, type PointTracker } from '@/graph/modules/Points/point-tracker'
import { Store, ALPHA_MIN } from '@/graph/modules/Store'

/**
 * A read-only view of the GPU point-position texture, for hosts (e.g. a deck.gl
 * layer) that sample positions directly instead of reading them back to the CPU.
 * The texture lives on the simulation's device; sample it only from that device.
 * See `GraphSimulation.getPointPositionTexture()`.
 */
export interface PointPositionTexture {
  /**
   * The current position texture: square RGBA32F, where point `i` lives at texel
   * `(i % textureSize, floor(i / textureSize))` as `[x, y, i, unused]` in space
   * coordinates. Owned by cosmos.gl — never write to or destroy it. The handle
   * alternates between two ping-pong textures as the simulation runs, so re-fetch
   * it whenever `version` changes rather than caching it.
   * @note An **absent** point (NaN position — see `setPointPositions`) reads as
   * NaN here whenever its removal snapped — always for a `GraphSimulation` and a
   * headless `Graph`, so hosts can test `isnan`. Only an interactive `Graph`
   * animates a removal; its texel then keeps the last coordinate the exit fade
   * renders from.
   */
  texture: Texture;
  /** Number of points; texels at index `pointCount` and beyond are unused. */
  pointCount: number;
  /** Width and height of the square texture, in texels. */
  textureSize: number;
  /**
   * Monotonic counter that increases whenever the texture's identity or contents
   * change (simulation tick, drag, CPU upload, transition frame, sparse write).
   */
  version: number;
}

export interface PositionsReadOptions {
  /**
   * WebGPU returns the latest completed sample with either setting. It may be empty.
   * On WebGL, request the latest positions the GPU has handed back without waiting for it to
   * catch up. While points move, they trail the drawn frame. Under a `Graph`'s own render
   * loop that is one frame: while a copy is on its way, the loop holds its next frame until the
   * GPU has finished the previous one. A host that drives frames itself (`enableRenderLoop:
   * false`, a headless graph, a standalone simulation) may queue frames ahead of the copy, and
   * the positions then trail by a frame or more.
   * For tracked positions and cluster centroids on WebGL, a cold cache still requires a synchronous
   * read. This includes the first read, cluster membership changes, and reads after several
   * unread simulation steps. Sampled point reads return an empty result until a copy completes.
   */
  nonBlocking?: boolean;
}

/**
 * Anything that exposes a live cosmos.gl position texture — `GraphSimulation`,
 * `Graph`, or a future engine with the same contract. A custom renderer (a
 * deck.gl layer, a Three.js material, a MapLibre custom layer) types its
 * position input against this shape rather than a concrete class, then
 * samples the texture per `PointPositionTexture`'s texel layout.
 */
export interface PositionTextureSource {
  getPointPositionTexture(): PointPositionTexture | undefined;
}

/** Options `Graph` threads into a composed simulation step. @internal */
export interface SimulationStepOptions {
  /** Run the pointer-repulsion force pass before the regular forces. */
  applyMouseRepulsion?: boolean;
  /** A host interaction (zooming with simulation-during-zoom off) suspends the forces. */
  blockedByInteraction?: boolean;
  /**
   * The step runs in a frame of `Graph`'s render loop on the graph's own device, which holds
   * its next frame while a copy is on its way. Only such a step reads the near-field
   * occupancy back: any other host — `renderOneFrame()`, a headless graph's `step()`, a
   * deck.gl layer, a bare `GraphSimulation`, a graph given its device (the host may draw to
   * it, and the graph cannot tell) — keeps submitting work behind the copy, and the collect
   * waits for all of it. Any other step drops a reading in flight, which a later frame
   * would collect behind its passes.
   */
  held?: boolean;
}

/**
 * The GPU force simulation, without any rendering: no canvas, no DOM, no render
 * loop, no interaction handlers. It ingests the same flat typed arrays as
 * `Graph`, runs the same force passes on `step()`, and exposes positions three
 * ways — as a live GPU texture (`getPointPositionTexture`), as asynchronous
 * snapshots (`getPointPositionsAsync`), and as synchronous reads
 * (`getPointPositions*`).
 *
 * `Graph` composes an instance of this class with its renderer and interaction
 * controllers; embedding hosts that render points themselves can use it
 * directly:
 *
 * ```ts
 * const simulation = new GraphSimulation({ simulationGravity: 0.5 }, devicePromise)
 * simulation.setPointPositions(positions)
 * simulation.setLinks(links)
 * simulation.applyData()
 * await simulation.ready
 * simulation.step()
 * const { texture } = simulation.getPointPositionTexture()!
 * ```
 *
 * Resource ownership follows `Graph`'s rules: an internally created device is
 * destroyed by `destroy()`; an externally supplied device is never destroyed,
 * cleared, submitted, or resized.
 *
 * Besides the forces it serves the positions they produce: full snapshots, the
 * position texture, trackers for chosen points, and cluster positions.
 */
export class GraphSimulation implements PositionTextureSource {
  /**
   * The full internal configuration object. When constructed by `Graph`, this is
   * `Graph`'s own config so the two stay in sync; standalone instances hold a
   * default-initialized config with the constructor's values applied.
   */
  public config: GraphConfigInterface
  /** Promise that resolves when the simulation is fully initialized and ready to use */
  public readonly ready: Promise<void>
  /** Whether the simulation has completed initialization */
  public isReady = false

  /**
   * Shared engine state (alpha, texture sizes, space size, RNG — plus the view
   * state `Graph` layers on top). @internal
   */
  public readonly store: Store
  /** The data model holding the ingested input arrays. @internal */
  public readonly data: GraphData
  /** The position/velocity engine; also carries the draw programs for `Graph`. @internal */
  public points: Points | undefined
  /** Pointer-repulsion force, run by `Graph` on right-click interactions. @internal */
  public forceMouse: ForceMouse | undefined

  private readonly deviceInitPromise: Promise<Device>
  private _device: Device | undefined
  /**
   * Tracks whether this instance owns the device and should destroy it on cleanup.
   * `true` when the simulation created its own device, `false` for an external
   * device, whose lifecycle belongs to the host.
   */
  private readonly shouldDestroyDevice: boolean
  private forceGravity: ForceGravity | undefined
  private forceCenter: ForceCenter | undefined
  private forceManyBody: ForceManyBody | undefined
  private forceLinkIncoming: ForceLink | undefined
  private forceLinkOutgoing: ForceLink | undefined
  private forceCollision: ForceCollision | undefined
  private forceAttractor: ForceAttractor | undefined
  private clusters: Clusters | undefined

  private isPointPositionsUpdateNeeded = false
  private isPointSizeUpdateNeeded = false
  private isForceManyBodyUpdateNeeded = false
  private isForceLinkUpdateNeeded = false
  private isForceCenterUpdateNeeded = false
  private isForceAttractorUpdateNeeded = false
  private isPointClusterUpdateNeeded = false

  // Whether the collision force's GPU resources (its slot grid, size texture,
  // index buffer and contact cell size, which follow the points; its programs)
  // are allocated and match the current data and config. Allocated lazily the first time collision runs, so a simulation
  // that never enables it pays no memory cost.
  private isForceCollisionReady = false

  private _isDestroyed = false

  /**
   * Create a new simulation.
   * @param config - Optional configuration. Unset properties use default values.
   * @param devicePromise - Optional externally created luma.gl device (to share a
   *   device with a host renderer). Without it the simulation creates its own
   *   device on a detached canvas.
   * @param sharedConfigInternal - `Graph` passes its own config object here so
   *   both classes observe the same configuration. @internal
   */
  public constructor (
    config?: GraphSimulationConfig,
    devicePromise?: Promise<Device>,
    sharedConfigInternal?: GraphConfigInterface
  ) {
    if (sharedConfigInternal) {
      this.config = sharedConfigInternal
    } else {
      this.config = createDefaultConfig()
      if (config) applyConfig(this.config, config)
    }
    this.store = new Store()
    // The world origin and the lengths that follow spaceSize are resolved here, not when
    // the device arrives: nothing about them needs it, and a host reads them before then
    this.store.adjustSpaceSize(this.config.spaceSize)
    this.data = new GraphData(this.config)

    if (devicePromise) {
      this.deviceInitPromise = devicePromise
      this.shouldDestroyDevice = false // External device — the host owns it
    } else {
      const canvas = document.createElement('canvas')
      this.deviceInitPromise = this.createDevice(canvas)
      this.shouldDestroyDevice = true // Simulation created the device and owns it
    }

    const setupPromise = this.deviceInitPromise.then(device => {
      if (this._isDestroyed) {
        // Only destroy the device if this instance owns it
        if (this.shouldDestroyDevice) {
          device.destroy()
        }
        return device
      }
      if (device.type !== 'webgl') throw new Error('Cosmos requires a WebGL 2 device.')
      if (device.isLost) throw new Error('Cannot initialize Cosmos on a lost WebGL 2 device.')
      this._device = device

      this.store.setWebGLMaxTextureSize(device.limits.maxTextureDimension2D)
      this.store.maxPointSize = getMaxPointSize(device, this.config.pixelRatio)

      // Initialize simulation state based on enableSimulation config
      // If simulation is disabled, start with isSimulationRunning = false
      this.store.isSimulationRunning = this.config.enableSimulation

      this.points = new Points(device, this.config, this.store, this.data)
      this.points.withHostState = (work): void => this.withExternalDeviceState(work)
      if (this.config.enableSimulation) this.ensureSimulationModules()
      this.clusters = new Clusters(device, this.config, this.store, this.data, this.points)

      if (this.config.randomSeed !== undefined) this.store.addRandomSeed(this.config.randomSeed)

      this.isReady = true
      return device
    })
      .catch(error => {
        this._device = undefined
        this.isReady = false
        console.error('Device initialization failed:', error)
        throw error
      })

    this.ready = setupPromise.then(() => undefined)
  }

  /** The luma.gl device the simulation runs on. @internal */
  public get device (): Device | undefined {
    return this._device
  }

  /** Whether `destroy()` will destroy the device (it was created internally). @internal */
  public get ownsDevice (): boolean {
    return this.shouldDestroyDevice
  }

  /**
   * Returns the current simulation progress
   */
  public get progress (): number {
    if (this._isDestroyed) return 0
    return this.store.simulationProgress
  }

  /**
   * A value that gives information about the running simulation status.
   */
  public get isSimulationRunning (): boolean {
    if (this._isDestroyed) return false
    return this.store.isSimulationRunning
  }

  /** @internal Setters still awaiting a layout rebuild. */
  public get hasPendingData (): boolean {
    return this.isPointPositionsUpdateNeeded || this.isPointSizeUpdateNeeded || this.isPointClusterUpdateNeeded ||
      this.isForceManyBodyUpdateNeeded || this.isForceLinkUpdateNeeded || this.isForceCenterUpdateNeeded || this.isForceAttractorUpdateNeeded
  }

  /** Whether a non-blocking cluster-centroid copy is still awaiting the GPU. @internal */
  public get hasPendingCentroidReadback (): boolean {
    return this.clusters?.hasPendingCentroidReadback ?? false
  }

  /** Whether a many-body cell-occupancy copy is still to be collected. @internal */
  public get hasPendingOccupancyReadback (): boolean {
    return this.forceManyBody?.hasPendingOccupancyReadback ?? false
  }

  /**
   * Whether the GPU has yet to reach a copy in flight — a pick, tracked positions, cluster
   * centroids or the many-body cell occupancy. `Graph` holds its next frame while this is
   * true, so the copy is collected with nothing queued ahead of it. @internal
   */
  public get isReadbackPending (): boolean {
    return (this.points?.isReadbackPending ?? false) || (this.clusters?.isCentroidReadbackPending ?? false) ||
      (this.forceManyBody?.isOccupancyReadbackPending ?? false)
  }

  /**
   * Restarts the many-body force's occupancy measurement, for a changed
   * `simulationRepulsionSamples`: a reading taken before describes a layout that
   * may have moved on while the count was fixed. @internal
   */
  public restartOccupancyMeasurement (): void {
    this.forceManyBody?.restartOccupancyMeasurement()
  }

  /** Drops every copy in flight; each reader asks for another on its next read. @internal */
  public cancelPendingReadbacks (): void {
    this.points?.cancelPendingReadbacks()
    this.clusters?.cancelCentroidReadback()
    this.forceManyBody?.cancelOccupancyReadback()
  }

  /**
   * Partially updates the simulation configuration. Only the provided properties
   * change; all other properties retain their current values.
   *
   * @note Instances composed by a `Graph` are configured through
   * `Graph.setConfig` instead — the two share one configuration object.
   */
  public setConfig (config: GraphSimulationConfig): void {
    if (this._isDestroyed) return
    // Before the device gate: a bad value throws here, not from the queued call
    validateConfig(config)
    if (this.ensureDevice(() => this.setConfig(config))) return
    const prevConfig = { ...this.config }
    applyConfig(this.config, config, true)
    this.applyEnableSimulationConfigChange(prevConfig)
    if (prevConfig.simulationRepulsionSamples !== this.config.simulationRepulsionSamples) {
      this.restartOccupancyMeasurement()
    }
    // The collision grid's cell size is derived from the collision radius and
    // padding; in derived-radius mode the radius comes from point sizes.
    if (prevConfig.simulationCollisionRadius !== this.config.simulationCollisionRadius ||
        prevConfig.simulationCollisionPadding !== this.config.simulationCollisionPadding ||
        ((this.config.simulationCollisionRadius === undefined || this.config.simulationCollisionRadius === 0) &&
         prevConfig.pointDefaultSize !== this.config.pointDefaultSize)) {
      this.isForceCollisionReady = false
    }
    if (prevConfig.spaceSize !== this.config.spaceSize) {
      this.store.adjustSpaceSize(this.config.spaceSize)
      this.update(this.store.isSimulationRunning ? this.store.alpha : 0)
    }
  }

  /**
   * Sets the positions for the simulation points — flat `[x0, y0, x1, y1, …]`,
   * as in `Graph.setPointPositions` (see it for the NaN-absence contract).
   * Takes effect on the next `applyData()`, or on a config change that rebuilds
   * (`spaceSize`, `enableSimulation`).
   */
  public setPointPositions (pointPositions: Float32Array, dontRescale?: boolean | undefined): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointPositions(pointPositions, dontRescale))) return
    this.data.inputPointPositions = pointPositions
    if (this.points) this.points.shouldSkipRescale = dontRescale
    this.isPointPositionsUpdateNeeded = true
    // Point sizes and every per-point force resource depend on the point count
    this.isPointSizeUpdateNeeded = true
    this.isPointClusterUpdateNeeded = true
    this.isForceManyBodyUpdateNeeded = true
    this.isForceLinkUpdateNeeded = true
    this.isForceCenterUpdateNeeded = true
    this.isForceAttractorUpdateNeeded = true
  }

  /**
   * Sets the sizes for the simulation points — the collision force derives point
   * radii from sizes when `simulationCollisionRadius` is unset.
   * Takes effect on the next `applyData()`, or on a config change that rebuilds
   * (`spaceSize`, `enableSimulation`).
   */
  public setPointSizes (pointSizes: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointSizes(pointSizes))) return
    this.data.inputPointSizes = pointSizes
    this.isPointSizeUpdateNeeded = true
  }

  /**
   * Sets the links — flat `[source0, target0, source1, target1, …]` of point
   * indices, as in `Graph.setLinks`. Takes effect on the next `applyData()`, or on a
   * config change that rebuilds (`spaceSize`, `enableSimulation`). A `Uint32Array` keeps
   * indices above 2^24 exact (see `Graph.setLinks`).
   */
  public setLinks (links: Float32Array | Uint32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinks(links))) return
    this.data.inputLinks = links
    this.isForceLinkUpdateNeeded = true
  }

  /** Sets per-link spring strength coefficients, as in `Graph.setLinkStrength`. */
  public setLinkStrength (linkStrength: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkStrength(linkStrength))) return
    this.data.inputLinkStrength = linkStrength
    this.isForceLinkUpdateNeeded = true
  }

  /** Sets the cluster index for each point, as in `Graph.setPointClusters`. */
  public setPointClusters (pointClusters: (number | undefined)[]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointClusters(pointClusters))) return
    this.data.inputPointClusters = pointClusters
    this.isPointClusterUpdateNeeded = true
  }

  /** Sets fixed cluster positions, as in `Graph.setClusterPositions`. */
  public setClusterPositions (clusterPositions: (number | undefined)[]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setClusterPositions(clusterPositions))) return
    this.data.inputClusterPositions = clusterPositions
    this.isPointClusterUpdateNeeded = true
  }

  /** Sets per-point cluster force coefficients, as in `Graph.setPointClusterStrength`. */
  public setPointClusterStrength (clusterStrength: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointClusterStrength(clusterStrength))) return
    this.data.inputClusterStrength = clusterStrength
    this.isPointClusterUpdateNeeded = true
  }

  /** Sets per-point attractor positions, as in `Graph.setPointAttractors`. */
  public setPointAttractors (attractors: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointAttractors(attractors))) return
    this.data.inputPointAttractors = attractors
    this.isForceAttractorUpdateNeeded = true
  }

  /** Sets per-point attractor coefficients, as in `Graph.setPointAttractorStrength`. */
  public setPointAttractorStrength (attractorStrength: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointAttractorStrength(attractorStrength))) return
    this.data.inputPointAttractorStrength = attractorStrength
    this.isForceAttractorUpdateNeeded = true
  }

  /**
   * Sets which points are pinned (fixed) in position. See `Graph.setPinnedPoints`.
   * @param pinnedIndices - Point indices to pin; `[]` or `null` unpins all points.
   */
  public setPinnedPoints (pinnedIndices: number[] | null): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPinnedPoints(pinnedIndices))) return
    // Declarative set: keep valid indices even beyond the current point count
    // (they pin their point once it exists); drop entries that can never name
    // a point. Copy — the caller's array stays theirs.
    const sanitized = pinnedIndices?.filter(index => Number.isInteger(index) && index >= 0)
    const deduped = sanitized && sanitized.length > 0 ? [...new Set(sanitized)] : undefined
    this.data.inputPinnedPoints = deduped
    this.points?.updatePinnedStatus()
  }

  /**
   * Pins or unpins a single point with a one-texel GPU write — no full rebuild.
   * See `Graph.setPinnedPoint`.
   */
  public setPinnedPoint (index: number, pinned: boolean): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPinnedPoint(index, pinned))) return
    if (!Number.isInteger(index) || index < 0) return

    // Keep the CPU-side pinned set in sync so a later full rebuild
    // (`updatePinnedStatus` on data changes) agrees with the texel write.
    // Clone instead of mutating: the current array may belong to the caller.
    const pinnedSet = new Set(this.data.inputPinnedPoints)
    if (pinned) pinnedSet.add(index)
    else pinnedSet.delete(index)
    this.data.inputPinnedPoints = pinnedSet.size > 0 ? [...pinnedSet] : undefined

    this.points?.setPointPinnedStatus(index, pinned)
  }

  /**
   * Whether a point index is in the pinned set. See `Graph.isPointPinned`.
   */
  public isPointPinned (index: number): boolean {
    if (this._isDestroyed) return false
    return this.data.inputPinnedPoints?.includes(index) ?? false
  }

  /**
   * Moves a single point with a one-texel GPU write into the live simulation
   * state. See `Graph.setPointPosition` for the full contract.
   */
  public setPointPosition (index: number, x: number, y: number): void {
    this.setPointPositionsByIndices([index], [x, y])
  }

  /**
   * Batched form of `setPointPosition`. See `Graph.setPointPositionsByIndices`.
   */
  public setPointPositionsByIndices (indices: number[], positions: number[] | Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointPositionsByIndices(indices, positions))) return
    if (indices.length * 2 !== positions.length) {
      console.warn(`setPointPositionsByIndices: expected ${indices.length * 2} coordinates ` +
        `for ${indices.length} indices, got ${positions.length}. Call ignored.`)
      return
    }
    const points = this.points
    if (!points) return
    // The tracking draw below runs outside the simulation step: reset the host's
    // scissor and colour mask here too, and hand its state back after
    this.withExternalDeviceState(() => {
      points.setPointPositionsByIndices(indices, positions)
      // gatherTrackers() must run after every write to the current position texture
      points.gatherTrackers()
    })
  }

  /**
   * Applies pending data changes (positions, links, sizes, clusters, pinning)
   * to the GPU. The standalone counterpart of `Graph.render()`: call it after
   * the `set*` methods, before stepping.
   *
   * @param simulationAlpha - Optional alpha value to set:
   *   positive reheats, `0` freezes, `undefined` keeps the current alpha.
   */
  public applyData (simulationAlpha?: number): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.applyData(simulationAlpha))) return
    this.update(simulationAlpha)
  }

  /**
   * Start or reheat the simulation with the given alpha. Fires
   * `onSimulationStart` when the simulation was not already running.
   * @param alpha Value from 0 to 1. The higher the value, the more initial energy the simulation will get.
   */
  public start (alpha = 1): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.start(alpha))) return
    if (!this.config.enableSimulation) return
    if (!this.data.pointsNumber) return
    // A start from onTransitionEnd takes over the enable before its force rebuild.
    if (!this.forceGravity) {
      this.ensureSimulationModules()
      this.markForcesDirty()
    }
    this.store.simulationEnableRevision++
    const wasRunning = this.store.isSimulationRunning
    this.store.isSimulationRunning = true
    this.store.simulationProgress = 0
    this.store.alpha = alpha
    if (!wasRunning) this.config.onSimulationStart?.()
  }

  /**
   * Stop the simulation and reset its state. Use `start()` to begin a new cycle.
   */
  public stop (): void {
    if (this._isDestroyed) return
    // Deferred like every other lifecycle call: setup sets the running flag
    // from `enableSimulation`, and a stop that ran before it would be undone
    if (this.ensureDevice(() => this.stop())) return
    const wasSimulationActive = this.store.isSimulationRunning || this.store.alpha > 0 || this.store.simulationProgress > 0
    this.store.isSimulationRunning = false
    this.store.simulationProgress = 0
    this.store.alpha = 0
    if (wasSimulationActive) this.config.onSimulationEnd?.()
  }

  /**
   * Pause the simulation, preserving its state (progress, alpha).
   * Resume with `unpause()`.
   */
  public pause (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.pause())) return
    if (!this.store.isSimulationRunning) return
    this.store.isSimulationRunning = false
    this.config.onSimulationPause?.()
  }

  /**
   * Resume a paused simulation.
   */
  public unpause (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.unpause())) return
    if (!this.config.enableSimulation) return
    if (this.store.isSimulationRunning) return
    this.store.isSimulationRunning = true
    this.config.onSimulationUnpause?.()
  }

  /**
   * Run one simulation step. Works even when the simulation is paused.
   * When the alpha decays below the floor, ends the simulation and fires
   * `onSimulationEnd` — a standalone simulation has no render loop to do it.
   */
  public step (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.step())) return
    if (!this.config.enableSimulation) return
    if (!this.store.pointsTextureSize) return

    this.runSimulationStep(true)
    if (this.store.alpha < ALPHA_MIN && this.store.isSimulationRunning) {
      this.end()
    }
  }

  /**
   * Get current X and Y coordinates of the points. Synchronous GPU read —
   * see `Graph.getPointPositions` for the full contract and the async variant.
   */
  public getPointPositions (): number[] {
    return Array.from(this.getPointPositionsArray())
  }

  /**
   * Get current point positions as a `Float32Array` in `[x0, y0, x1, y1, …]`
   * order. See `Graph.getPointPositionsArray`.
   * @param out - Optional destination array, reused when large enough.
   */
  public getPointPositionsArray (out?: Float32Array): Float32Array {
    if (this._isDestroyed || !this._device || !this.points) return new Float32Array(0)
    if (this.data.pointsNumber === undefined || !this.points.currentPositionFbo) return new Float32Array(0)
    const pointPositionsPixels = readPixels(this._device, this.points.currentPositionFbo as Framebuffer)
    return this.composePointPositions(pointPositionsPixels, out)
  }

  /**
   * Asynchronous variant of `getPointPositionsArray()`: the pixel copy runs on
   * the GPU timeline and the promise resolves when it completes — no CPU stall.
   * @param out - Optional destination array, as in `getPointPositionsArray()`.
   */
  public async getPointPositionsAsync (out?: Float32Array): Promise<Float32Array> {
    if (this._isDestroyed || !this._device || !this.points) return new Float32Array(0)
    if (this.data.pointsNumber === undefined) return new Float32Array(0)
    const pointPositionsPixels = await this.points.readPositionPixelsAsync()
    if (!pointPositionsPixels || this._isDestroyed) return new Float32Array(0)
    return this.composePointPositions(pointPositionsPixels, out)
  }

  /**
   * Get a read-only view of the GPU position texture. See `PointPositionTexture`
   * for the texel layout and the ping-pong/version contract.
   * @returns The texture view, or `undefined` before the first `applyData()` call.
   */
  public getPointPositionTexture (): PointPositionTexture | undefined {
    if (this._isDestroyed || !this.points) return undefined
    const texture = this.points.currentPositionTexture
    if (!texture || texture.destroyed || !this.store.pointsTextureSize) return undefined
    return {
      texture,
      pointCount: this.data.pointsNumber ?? 0,
      textureSize: this.store.pointsTextureSize,
      version: this.points.positionVersion,
    }
  }

  /**
   * Follows the given points and returns their tracker — see `PointTracker` for what it
   * reports. Every call returns a new tracker with its own set, so several parts of an
   * application can follow different points. Works before data arrives and before the
   * device is ready.
   * @param indices The point indices to follow.
   */
  public trackPoints (indices: readonly number[]): PointTracker {
    const tracker = new PointTrackerImpl(indices)
    // Like every call on a destroyed simulation, this one does nothing: the tracker is never
    // adopted, and its reads stay empty
    if (this._isDestroyed) return tracker
    // The points module arrives with the device
    const adopt = (): void => this.points?.addTracker(tracker)
    if (this.isReady) adopt()
    else this.ensureDevice(adopt)
    return tracker
  }

  /**
   * Get current X and Y coordinates of the clusters.
   * @param options Use `{ nonBlocking: true }` to take the latest positions the GPU has handed
   * back without stalling for the current ones.
   * @returns Array of cluster positions in `[x0, y0, x1, y1, ...]` order. Do not mutate the returned array.
   */
  public getClusterPositions (options?: PositionsReadOptions): Readonly<number[]> {
    if (this._isDestroyed || !this._device || !this.clusters) return []
    if (this.data.pointClusters === undefined || this.clusters.clusterCount === undefined) return []
    const clusters = this.clusters
    // The read sums positions with a draw of its own, between steps: the host's
    // ambient GL state is in effect there
    return this.withExternalDeviceState(() => {
      // A copy that has landed is newer than the cache
      if (options?.nonBlocking) clusters.resolveCentroidReadback()
      const positions = clusters.getCentroidPositions(options?.nonBlocking)
      // A frame issues the copy after its last position write. Ask for one — an idle loop
      // would never run it — and where none can be promised, issue the copy here, or a
      // simulation nobody is stepping would keep these positions for good.
      if (options?.nonBlocking && clusters.needsCentroidReadback && !(this.points?.requestTick?.() ?? false)) {
        clusters.requestCentroidReadback()
      }
      return positions
    })
  }

  /**
   * Collects the non-blocking copies that have landed — tracked positions, cluster
   * centroids and the many-body cell occupancy. `Graph` calls it first in a frame, before
   * the frame queues GPU work. Without frames, the reads collect for themselves, and no
   * occupancy is measured (SimulationStepOptions.held).
   * @param heldMs - Set for a held frame: how long `Graph` held it for an occupancy copy, 0
   *   when it did not. Unset for a frame that does not hold, which drops an occupancy copy in
   *   flight rather than collect it behind work queued ahead of it. @internal
   */
  public collectReadbacks (heldMs?: number): void {
    this.points?.resolveTrackedPositionsReadback()
    this.points?.resolveSampledReadback()
    this.clusters?.resolveCentroidReadback()
    if (heldMs === undefined) this.forceManyBody?.cancelOccupancyReadback()
    else this.forceManyBody?.collectOccupancy(heldMs)
  }

  /**
   * Issues the non-blocking copies reads asked for, and the occupancy copy of a
   * measurement the step drew. `Graph` calls it last in a frame, after the frame's last
   * position write, so a copy holds the newest positions. Without frames, the reads issue
   * for themselves. @internal
   */
  public issueReadbacks (): void {
    this.points?.requestTrackedPositionsReadback()
    this.points?.requestSampledReadback()
    this.clusters?.requestCentroidReadback()
    this.forceManyBody?.issueOccupancy()
  }

  /**
   * Destroy the simulation and release its GPU resources. An externally
   * supplied device is left untouched.
   */
  public destroy (): void {
    if (this._isDestroyed) return
    this._isDestroyed = true
    this.isReady = false

    this.points?.destroy()
    this.clusters?.destroy()
    this.destroySimulationModules()
    this.forceMouse?.destroy()
    this.forceMouse = undefined

    if (this._device && this.shouldDestroyDevice) {
      // Clears the canvas after the particle system is destroyed
      const clearPass = this._device.beginRenderPass({
        clearColor: this.store.backgroundColor,
        clearDepth: 1,
        clearStencil: 0,
      })
      clearPass.end()
      this._device.submit()
      this._device.destroy()
    }
  }

  /**
   * Recomputes the data-texture sizes from the current point/link counts.
   * @internal
   */
  public updateTextureSizes (): void {
    this.store.pointsTextureSize = Math.ceil(Math.sqrt(this.data.pointsNumber ?? 0))
    this.store.linksTextureSize = Math.ceil(Math.sqrt(this.data.linksNumber ?? 0))
  }

  /**
   * Uploads every pending simulation-side data change to the GPU: positions,
   * sizes, and the per-force resources. The rendering channels (colors, shapes,
   * link buffers, …) are `Graph`'s side of `create()`.
   * @returns Whether point positions were re-uploaded — position-derived render
   * resources (the link index buffer) must be invalidated when they were.
   * @internal
   */
  public applyDataUpdates (): { positionsUpdated: boolean } {
    const positionsUpdated = this.isPointPositionsUpdateNeeded
    if (!this.points) return { positionsUpdated: false }

    // The simulation's textures exist at the current sizes before the programs bind to them
    if (this.config.enableSimulation) this.points.ensureSimulationResources()
    if (this.isPointPositionsUpdateNeeded) this.points.updatePositions()
    if (this.isPointSizeUpdateNeeded) this.points.updateSize()

    if (this.isForceManyBodyUpdateNeeded) this.forceManyBody?.create()
    // The collision force's slot grid, size texture, index buffer and contact
    // cell size follow point count and sizes. Mark them stale so they're
    // rebuilt lazily the next time the collision force runs, rather than
    // reallocating here while collision may be disabled.
    if (this.isForceManyBodyUpdateNeeded || this.isPointSizeUpdateNeeded) this.isForceCollisionReady = false
    if (this.isForceLinkUpdateNeeded) {
      this.forceLinkIncoming?.create(LinkDirection.INCOMING)
      this.forceLinkOutgoing?.create(LinkDirection.OUTGOING)
    }
    if (this.isForceCenterUpdateNeeded) this.forceCenter?.create()
    if (this.isForceAttractorUpdateNeeded) {
      this.data.updateAttractors()
      this.forceAttractor?.create()
    }
    if (this.isPointClusterUpdateNeeded) this.clusters?.create()

    this.isPointPositionsUpdateNeeded = false
    this.isPointSizeUpdateNeeded = false
    this.isForceManyBodyUpdateNeeded = false
    this.isForceLinkUpdateNeeded = false
    this.isForceCenterUpdateNeeded = false
    this.isForceAttractorUpdateNeeded = false
    this.isPointClusterUpdateNeeded = false

    return { positionsUpdated }
  }

  /**
   * (Re)initializes the simulation-side GPU programs (points, forces, clusters).
   * @internal
   */
  public initPrograms (): void {
    if (this._isDestroyed || !this.points || !this.clusters) return
    this.points.initPrograms()
    this.forceGravity?.initPrograms()
    this.forceManyBody?.initPrograms()
    this.forceCenter?.initPrograms()
    this.forceLinkIncoming?.initPrograms()
    this.forceLinkOutgoing?.initPrograms()
    this.forceMouse?.initPrograms()
    this.forceAttractor?.initPrograms()
    // ForceCollision programs are built lazily on first use (see runSimulationStep)
    this.clusters.initPrograms()
  }

  /**
   * Runs one step of the simulation (forces, position updates, alpha decay).
   *
   * @param forceExecution - If `true`, runs even while the simulation is paused
   *   (the `step()` semantics); if `false`, respects `isSimulationRunning`.
   * @param options - Interaction context a composing `Graph` threads in.
   * @returns Whether the force passes ran — the caller invalidates
   *   position-derived state (picking buffers) when they did.
   * @internal
   */
  public runSimulationStep (forceExecution = false, options?: SimulationStepOptions): boolean {
    // A step outside a held frame queues work behind an occupancy copy in flight (SimulationStepOptions.held)
    if (!options?.held) this.forceManyBody?.cancelOccupancyReadback()
    if (!this.config.enableSimulation) return false
    return this.withExternalDeviceState(() => this.runStepPasses(forceExecution, options))
  }

  /**
   * Ends the simulation: stops it, sets progress to 1, and fires
   * `onSimulationEnd`. Called when the alpha decays below the floor.
   * @internal
   */
  public end (): void {
    this.store.isSimulationRunning = false
    this.store.simulationProgress = 1
    this.config.onSimulationEnd?.()
  }

  /**
   * Runs `work` under the ambient GL state the simulation's offscreen passes
   * assume, and on an **externally supplied** device hands the host its own
   * state back afterwards.
   *
   * luma applies only the pipeline `parameters` a Model declares; everything
   * else is inherited from the context's current state. Every model declares its
   * blend, depth, stencil, cull and winding state (`BASE_PIPELINE_PARAMETERS`).
   * The scissor
   * test and the colour mask have no pipeline parameter: an internally created device keeps
   * the WebGL defaults, but an external device arrives mid-frame carrying the
   * host's, and a scissor rectangle or a masked channel would clip or drop a
   * pass's writes. This resets them, and blend and depth as well, for the
   * passes that run inside `work`. The host depends on its own state in turn:
   * deck.gl enables blending and depth testing once, when it creates the
   * device, and its layers declare neither. luma's state tracker records
   * whatever the reset and the passes change and restores it when `work`
   * returns. Callbacks that run inside `work` (`onSimulationTick`, hover
   * events fired from a frame) see cosmos's state, and GL state they set
   * through luma is undone with it. A draw made on the device from such a
   * callback is painted with blending off; the restore puts the state back,
   * not those pixels. Request the draw and make it after the callback
   * returns, as deck's own frame does.
   * @internal
   */
  public withExternalDeviceState<T> (work: () => T): T {
    const device = this._device
    if (this.shouldDestroyDevice || !device) return work() // own device: no host code touches its state
    // luma keeps one stack of state frames per context, and a render pass pushes its own
    // frame on top of this one. A throw before the pass ends leaves both up, and a single
    // pop would restore the pass frame and strand the host's beneath it: pop back to the
    // depth found here instead. On a normal return luma has popped its frame already.
    // The tracker lives on the context, not the device class: read it through `gl` so a
    // device made by the host's own copy of luma is unwound too
    const gl = (device as Device & { gl?: WebGL2RenderingContext }).gl
    const tracker = gl ? WebGLStateTracker.get(gl) : undefined
    const depth = tracker?.stateStack.length ?? 0
    try {
      return device.withParametersWebGL({
        blend: false,
        depthTest: false,
        depthMask: true,
        scissorTest: false,
        stencilTest: false,
        cull: false,
        colorMask: [true, true, true, true],
        nocatch: true,
      }, work) as T
    } finally {
      if (tracker) while (tracker.stateStack.length > depth) tracker.pop()
    }
  }

  /**
   * (Re)creates the force modules after `enableSimulation` turns on.
   * @internal
   */
  public ensureSimulationModules (): void {
    if (!this._device || !this.points) return

    this.forceGravity ||= new ForceGravity(this._device, this.config, this.store, this.data, this.points)
    this.forceCenter ||= new ForceCenter(this._device, this.config, this.store, this.data, this.points)
    this.forceManyBody ||= new ForceManyBody(this._device, this.config, this.store, this.data, this.points)
    this.forceLinkIncoming ||= new ForceLink(this._device, this.config, this.store, this.data, this.points)
    this.forceLinkOutgoing ||= new ForceLink(this._device, this.config, this.store, this.data, this.points)
    this.forceMouse ||= new ForceMouse(this._device, this.config, this.store, this.data, this.points)
    this.forceCollision ||= new ForceCollision(this._device, this.config, this.store, this.data, this.points)
    this.forceAttractor ||= new ForceAttractor(this._device, this.config, this.store, this.data, this.points)
  }

  /**
   * Destroys the force modules and the points' simulation-only resources after
   * `enableSimulation` turns off.
   * @internal
   */
  public destroySimulationModules (): void {
    // onSimulationEnd can re-enable simulation during disable. A full destroy still releases everything.
    if (!this._isDestroyed && this.config.enableSimulation) return
    this.forceGravity?.destroy()
    this.forceGravity = undefined
    this.forceCenter?.destroy()
    this.forceCenter = undefined
    this.forceManyBody?.destroy()
    this.forceManyBody = undefined
    this.forceLinkIncoming?.destroy()
    this.forceLinkIncoming = undefined
    this.forceLinkOutgoing?.destroy()
    this.forceLinkOutgoing = undefined
    this.forceMouse?.destroy()
    this.forceMouse = undefined
    this.forceCollision?.destroy()
    this.forceCollision = undefined
    this.forceAttractor?.destroy()
    this.forceAttractor = undefined
    // Force lazy re-allocation if collision is re-enabled on a new instance.
    this.isForceCollisionReady = false
    this.points?.destroySimulationResources()
  }

  /** Marks every per-force GPU resource for a rebuild on the next data apply. @internal */
  public markForcesDirty (): void {
    this.isForceManyBodyUpdateNeeded = true
    this.isForceLinkUpdateNeeded = true
    this.isForceCenterUpdateNeeded = true
    this.isForceAttractorUpdateNeeded = true
  }

  /** Invalidates the lazily built collision-force resources. @internal */
  public invalidateCollisionResources (): void {
    this.isForceCollisionReady = false
  }

  /** The passes of one simulation step, under the ambient GL state `runSimulationStep` set. */
  private runStepPasses (forceExecution: boolean, options?: SimulationStepOptions): boolean {
    const { config: { simulationGravity, simulationCenter, simulationCollision }, store: { isSimulationRunning } } = this

    // Pointer repulsion (runs regardless of isSimulationRunning)
    if (options?.applyMouseRepulsion) {
      this.points?.swapFbo()
      this.forceMouse?.run()
      this.points?.updatePosition()
    }

    // Main simulation forces gate:
    // If forceExecution is true (from step()), always run.
    // Otherwise, respect isSimulationRunning and the host's interaction state.
    const shouldRunSimulation = forceExecution ||
      (isSimulationRunning && !options?.blockedByInteraction)

    // Swap-before-write: every GPU position write is preceded by swapFbo(). The swap makes
    // `previous` point to the freshest data so updatePosition() reads it
    // and writes the new result into `current`. After each swap+write pair
    // `current` holds the latest positions — the draw pass, hover detection,
    // gatherTrackers and the next frame all read from `current`.
    if (shouldRunSimulation) {
      // Collision GPU resources are allocated lazily on the first tick that
      // needs them (or after a data change marked them stale), so a simulation
      // that never enables collision never pays the grid/size-texture memory
      // cost. They are built here, ahead of the forces, because the link force
      // reads the collision size texture to keep spring rest lengths at or
      // above the contact distance.
      if (simulationCollision && !this.isForceCollisionReady) {
        this.forceCollision?.create()
        this.forceCollision?.initPrograms()
        this.isForceCollisionReady = true
      }
      const collisionSizeTexture = simulationCollision ? this.forceCollision?.resolvedSizeTexture : undefined

      if (simulationGravity) {
        this.points?.swapFbo()
        this.forceGravity?.run()
        this.points?.updatePosition()
      }

      if (simulationCenter) {
        this.points?.swapFbo()
        this.forceCenter?.run()
        this.points?.updatePosition()
      }

      this.points?.swapFbo()
      this.forceManyBody?.run(options?.held === true)
      this.points?.updatePosition()

      if (this.store.linksTextureSize) {
        this.points?.swapFbo()
        this.forceLinkIncoming?.run(collisionSizeTexture)
        this.points?.updatePosition()
        this.points?.swapFbo()
        this.forceLinkOutgoing?.run(collisionSizeTexture)
        this.points?.updatePosition()
      }

      if (this.data.pointClusters || this.data.clusterPositions) {
        this.points?.swapFbo()
        this.clusters?.run()
        this.points?.updatePosition()
      }

      if (this.forceAttractor?.isActive) {
        this.points?.swapFbo()
        this.forceAttractor.run()
        this.points?.updatePosition()
      }

      // Collision runs after the attraction forces (links, clusters, attractors) so it
      // corrects the overlap they introduce within the same tick, instead of
      // lagging one frame behind and oscillating against them.
      //
      // It is a constraint, not a force: each pass is a bounded position
      // correction, integrated with friction 1 so it lands in full, and the
      // shader does not scale it by alpha unless `simulationCollisionCooling`
      // opts in. Extra iterations repeat the whole grid-build + resolve pass on
      // the freshest positions, so a dense pile unwinds in fewer ticks at a
      // linear cost per pass.
      if (simulationCollision) {
        // A non-finite count (NaN from an empty input, Infinity) runs one pass:
        // Infinity would never return, and NaN would silently skip collision.
        const requested = this.config.simulationCollisionIterations
        const iterations = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 1
        for (let i = 0; i < iterations; i++) {
          this.points?.swapFbo()
          this.forceCollision?.run()
          this.points?.updatePosition(1)
        }
      }

      // Alpha decay and progress
      this.store.alpha += this.store.addAlpha(this.config.simulationDecay)
      if (options?.applyMouseRepulsion) {
        this.store.alpha = Math.max(this.store.alpha, 0.1)
      }
      this.store.simulationProgress = Math.sqrt(Math.min(1, ALPHA_MIN / this.store.alpha))
      if (this.points) this.points.stepVersion += 1

      this.config.onSimulationTick?.(
        this.store.alpha,
        this.store.hoveredPoint?.index,
        this.store.hoveredPoint?.position
      )
    }

    // Track points (runs regardless of simulation state)
    this.points?.gatherTrackers()

    return shouldRunSimulation
  }

  /**
   * Applies `enableSimulation` lifecycle changes for standalone instances.
   * (`Graph` orchestrates its own version, interleaving transition teardown
   * and render-side rebuilds.)
   */
  private applyEnableSimulationConfigChange (prevConfig: GraphConfigInterface): void {
    if (prevConfig.enableSimulation === this.config.enableSimulation) return

    if (this.config.enableSimulation) {
      this.ensureSimulationModules()
      this.markForcesDirty()
      // The rebuild: resolves pending inputs, sizes the textures, builds the
      // simulation's resources and binds the programs, then reheats
      this.update(1)
      this.store.simulationProgress = 0
      this.store.isSimulationRunning = true
      this.config.onSimulationStart?.()
      return
    }

    const wasSimulationActive = this.store.isSimulationRunning || this.store.alpha > 0 || this.store.simulationProgress > 0
    this.store.isSimulationRunning = false
    this.store.alpha = 0
    this.store.simulationProgress = 0
    if (wasSimulationActive) this.config.onSimulationEnd?.()
    this.destroySimulationModules()
  }

  /**
   * Uploads pending data and re-initializes programs.
   * @param simulationAlpha - Optional alpha value to set. If not provided, keeps current alpha.
   */
  private update (simulationAlpha = this.store.alpha): void {
    // Every rebuild comes through here, from applyData() or from a config change, so the
    // pending inputs are resolved here, before the texture sizes and the uploads read them
    this.data.update()
    this.updateTextureSizes()
    this.applyDataUpdates()
    this.initPrograms()
    this.store.alpha = simulationAlpha
  }

  /**
   * Ensures device is initialized before executing a method.
   * If device is not ready, queues the method to run after initialization.
   * @param callback - Function to execute once device is ready
   * @returns true if device was not ready and operation was queued, false if device is ready
   */
  private ensureDevice (callback: () => void): boolean {
    if (!this.isReady) {
      this.ready
        .then(() => {
          if (this._isDestroyed) return
          callback()
        })
        .catch(error => {
          console.error('Device initialization failed', error)
        })
      return true
    }
    return false
  }

  /**
   * Internal device creation method: a WebGL 2 device on a detached canvas —
   * the simulation never renders to the screen.
   */
  private async createDevice (canvas: HTMLCanvasElement): Promise<Device> {
    return await luma.createDevice({
      type: 'webgl',
      adapters: [webgl2Adapter],
      webgl: {
        // Point and link edges are anti-aliased analytically in the shaders;
        // multisampling the default framebuffer would only add fill cost.
        antialias: false,
      },
      createCanvasContext: {
        canvas, // Provide existing canvas
        useDevicePixels: this.config.pixelRatio, // Use config pixelRatio value
        autoResize: true,
        width: undefined,
        height: undefined,
      },
    })
  }

  /**
   * Maps raw RGBA position texels (`[x, y, index, unused]` per point) to the
   * public `[x, y]` pair layout, resolving absent points to NaN: the texture keeps
   * a removed point's frozen last coordinate (the exit fade renders from it), which
   * must not read back as a live position.
   */
  private composePointPositions (pixels: Float32Array, out?: Float32Array): Float32Array {
    const pointsNumber = this.data.pointsNumber ?? 0
    const positions = out && out.length >= pointsNumber * 2 ? out : new Float32Array(pointsNumber * 2)
    for (let i = 0; i < pointsNumber; i += 1) {
      if (!this.points?.hasAppliedPoint(i)) {
        positions[i * 2] = NaN
        positions[i * 2 + 1] = NaN
        continue
      }
      positions[i * 2] = pixels[i * 4 + 0] as number
      positions[i * 2 + 1] = pixels[i * 4 + 1] as number
    }
    return positions
  }
}
