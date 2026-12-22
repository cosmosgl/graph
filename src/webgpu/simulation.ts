/// <reference types="@webgpu/types" />

import { Buffer, luma, type Device } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { applyConfig, createDefaultConfig, validateConfig, type GraphConfigInterface, type GraphSimulationConfig } from '@/graph/config'
import type { PositionsReadOptions } from '@/graph/simulation'
import { GraphData } from '@/graph/modules/GraphData'
import { ALPHA_MIN, Store } from '@/graph/modules/Store'
import { positionScales, type PositionScales } from '@/graph/modules/Points/position-utils'
import type { PointChannels } from './modules/Points'
import { PointTrackerImpl, type PointTracker } from './modules/Points/point-tracker'
import { assertStorageSize, upload, workgroupGrid } from './modules/Shared/compute'
import { unpackPositions, writePosition } from './simulation-data'
import { asFloats, createPrograms, createState, type Programs, type SimulationState } from './simulation-kernels'
import { ForceLink } from './modules/ForceLink'
import { SimulationUpload } from './simulation-upload'

/** Borrowed storage on the simulation device: four float32s per slot, [worldX, worldY, pinned, absent].
 * An absent slot may keep its last finite XY during a visual exit. Use its absence flag for membership.
 * A tick or edit changes the version and can replace the buffer. Do not destroy or write it. */
export interface PointPositionBuffer {
  device: Device;
  buffer: Buffer;
  count: number;
  pointCount: number;
  version: number;
}

export type LinkStyleUpdate = 'colors' | 'widths' | 'both' | 'arrows'

// Restore the applied model and keep pending inputs available for retry. Restoring
// references leaves caller edits to borrowed arrays visible through those references.
function withPendingData (data: GraphData, apply: () => void): void {
  const previous = { ...data }
  try { apply() } catch (error) {
    // On the first apply some resolved properties do not yet exist.
    for (const key of Object.keys(data)) if (!Object.hasOwn(previous, key)) Reflect.deleteProperty(data, key)
    Object.assign(data, previous)
    throw error
  }
}

async function requestGraphAdapter (): Promise<GPUAdapter> {
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('No matching WebGPU adapter is available.')
  return adapter
}

async function requestGraphDevice (useAdapterLimits: boolean, canvas?: HTMLCanvasElement): Promise<{ handle: GPUDevice; useAdapterLimits: boolean }> {
  let adapter = await requestGraphAdapter()
  if (useAdapterLimits) {
    const { maxBufferSize, maxStorageBufferBindingSize, maxTextureDimension2D } = adapter.limits
    const requiredLimits = { maxBufferSize, maxStorageBufferBindingSize, ...(canvas ? { maxTextureDimension2D } : {}) }
    try {
      const handle = await adapter.requestDevice({ requiredLimits })
      return { handle, useAdapterLimits }
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'OperationError') throw error
      adapter = await requestGraphAdapter()
    }
  }
  return { handle: await adapter.requestDevice(), useAdapterLimits: false }
}

async function createGraphDevice (canvas?: HTMLCanvasElement): Promise<Device> {
  if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
    throw new Error('WebGPU requires a supported browser and a secure context.')
  }

  const attach = (handle: GPUDevice): Promise<Device> => luma.attachDevice(handle, {
    adapters: [webgpuAdapter],
    featureLevel: 'core',
    ownsHandle: true,
    createCanvasContext: canvas ? { canvas, autoResize: false, useDevicePixels: false, alphaMode: 'premultiplied' } : undefined,
  })

  const { handle, useAdapterLimits } = await requestGraphDevice(true, canvas)
  try {
    return await attach(handle)
  } catch (error) {
    try {
      // Destroying a live device would itself resolve lost with reason 'destroyed'.
      const loss = await Promise.race([handle.lost, Promise.resolve(null)])
      if (!loss || loss.reason === 'destroyed') throw error
    } finally {
      handle.destroy()
    }
  }

  // Retry unexpected startup loss once, keeping core defaults if limits were rejected.
  const retry = await requestGraphDevice(useAdapterLimits, canvas)
  try {
    return await attach(retry.handle)
  } catch (error) {
    retry.handle.destroy()
    throw error
  }
}

// An external device can outlive many graphs. Remove their callbacks on dispose.
const lossListeners = new WeakMap<Device, Set<() => void>>()
function watchLoss (device: Device, listener: () => void): () => void {
  let listeners = lossListeners.get(device)
  if (!listeners) {
    const active = new Set<() => void>()
    device.lost.then(() => {
      for (const notify of active) notify()
      active.clear()
    })
    lossListeners.set(device, active)
    listeners = active
  }
  listeners.add(listener)
  return () => listeners.delete(listener)
}

interface SimulationHost {
  onDeviceLost(): void;
  onPositionEdit?(index: number, record: Float32Array): void;
  onDataApplied?(positionsChanged: boolean, topologyChanged: boolean, rendererPrepared: boolean): void;
}

enum DataUpload {
  Positions = 1,
  Samples = 2,
  Topology = 4,
  Sizes = 8,
  Clusters = 16,
  Attractors = 32,
}

// Canvas frames check before ticking. Hosts driving explicit steps check after
// the tick callback, which may itself have paused or reheated the simulation.
export function endIfCooled (simulation: GraphSimulation): void {
  if (simulation.isSimulationRunning && simulation.store.alpha < ALPHA_MIN) simulation.end()
}

export class GraphSimulation {
  public readonly config: GraphConfigInterface
  public readonly data: GraphData
  public readonly store = new Store()
  public readonly ready: Promise<void>
  public device?: Device
  public isReady = false
  public scaleX?: (value: number) => number
  public scaleY?: (value: number) => number
  private bulkPositionScales: PositionScales = {}
  private readonly shouldDestroyDevice: boolean
  private isDestroyed = false
  private forgetLoss?: () => void
  private programs?: Programs
  private state?: SimulationState
  private readonly trackers = new Set<PointTrackerImpl>()
  /** Applied membership, including when a caller mutates and resubmits the same input array. */
  private absentSlots?: Uint8Array
  private countGeneration = 0
  private version = 0
  private publishedLinkTopologyRevision = 0
  // render()/applyData() resolves the setter inputs before consuming these channels.
  private pendingUpdates = 0
  private centroidPositions: readonly number[] = []
  private isCentroidReadPending = false
  private centroidVersion = -1
  private centroidGeneration = 0
  private shouldSkipRescale = false
  private pinned = new Set<number>()
  private beforeReady: Array<() => void> = []

  public constructor (
    config?: GraphSimulationConfig, devicePromise?: Promise<Device>, sharedConfig?: GraphConfigInterface,
    canvas?: HTMLCanvasElement, private host?: SimulationHost
  ) {
    this.config = sharedConfig ?? createDefaultConfig()
    if (config) applyConfig(this.config, config, true)
    this.data = new GraphData(this.config)
    // Points use instanced quads. Shared Zoom radius queries must use their full drawn size.
    this.store.maxPointSize = Infinity
    this.store.adjustSpaceSize(this.config.spaceSize)
    if (this.config.randomSeed !== undefined) this.store.addRandomSeed(this.config.randomSeed)
    this.store.isSimulationRunning = this.config.enableSimulation
    this.shouldDestroyDevice = !devicePromise
    this.ready = (devicePromise ?? createGraphDevice(canvas)).then(device => {
      if (device.type !== 'webgpu') throw new Error('Cosmos requires a WebGPU device.')
      this.device = device
      if (this.isDestroyed) { this.releaseDevice(); return }
      if (device.isLost) throw new Error('Cannot initialize Cosmos on a lost WebGPU device.')
      this.programs = createPrograms(device)
      this.isReady = true
      this.forgetLoss = watchLoss(device, () => {
        try {
          // Graph releases its render resources before the simulation releases the device.
          this.host?.onDeviceLost()
        } finally {
          this.destroy()
        }
      })
      const pending = this.beforeReady
      this.beforeReady = []
      for (const operation of pending) operation()
    }).catch(error => {
      this.destroy()
      throw error
    })
  }

  public get ownsDevice (): boolean { return this.shouldDestroyDevice }
  public get progress (): number { return this.isDestroyed ? 0 : this.store.simulationProgress }
  public get isSimulationRunning (): boolean { return this.isReady && this.store.isSimulationRunning }

  /** @internal Setters still awaiting a layout rebuild. */
  public get hasPendingData (): boolean { return this.pendingUpdates !== 0 }

  /** @internal A pure topology replacement can keep the renderer's point records. */
  public get hasOnlyLinkTopologyUpdate (): boolean {
    return this.pendingUpdates === DataUpload.Topology
  }

  /** @internal A replacement of the live position buffer can start a Graph transition. */
  public get hasPendingPositionUpdate (): boolean {
    return !!(this.pendingUpdates & DataUpload.Positions)
  }

  public setConfig (config: GraphSimulationConfig): void {
    if (this.isDestroyed) return
    validateConfig(config)
    if (this.defer(() => this.setConfig(config))) return
    const previous = { ...this.config }
    applyConfig(this.config, config, true)
    this.applyConfigChanges(previous)
    // A host can edit the simulation directly. Its next Graph.render() must also refresh the drawn size and image fallback.
    if (previous.pointDefaultSize !== this.config.pointDefaultSize) this.host?.onDataApplied?.(false, false, false)
  }

  /** Synchronize config and let a Graph include renderer uploads in a layout rebuild. */
  public applyConfigChanges (
    previous: GraphConfigInterface,
    rebuildLayout: (alpha: number) => void = (alpha): void => this.applyData(alpha)
  ): void {
    const spaceChanged = previous.spaceSize !== this.config.spaceSize
    const enabling = !previous.enableSimulation && this.config.enableSimulation
    if (spaceChanged) this.store.adjustSpaceSize(this.config.spaceSize)
    if (previous.simulationRepulsionSamples !== this.config.simulationRepulsionSamples) this.state?.restartOccupancyMeasurement()
    if (previous.enableSimulation && !this.config.enableSimulation) {
      this.stop()
      if (!this.config.enableSimulation) this.state?.releaseForces()
    }
    if (enabling) {
      const revision = ++this.store.simulationEnableRevision
      this.pendingUpdates |= DataUpload.Samples | DataUpload.Topology | DataUpload.Attractors | DataUpload.Sizes
      rebuildLayout(1)
      if (this.isDestroyed) return
      if (this.config.enableSimulation && revision === this.store.simulationEnableRevision) {
        this.store.alpha = 1
        this.store.simulationProgress = 0
        this.store.isSimulationRunning = true
        this.config.onSimulationStart?.()
      }
    } else if (spaceChanged) {
      rebuildLayout(this.store.isSimulationRunning ? this.store.alpha : 0)
    }
    if (this.config.enableSimulation && previous.pointDefaultSize !== this.config.pointDefaultSize) {
      try {
        this.state?.updateSizes(this.data)
      } catch (error) {
        // The config is already live. Retry both the simulation and drawing records on render().
        this.pendingUpdates |= DataUpload.Sizes
        this.host?.onDataApplied?.(false, false, false)
        throw error
      }
    }
  }

  public setPointPositions (xy: Float32Array, dontRescale = false): void {
    if (this.defer(() => this.setPointPositions(xy, dontRescale))) return
    this.data.inputPointPositions = xy
    this.shouldSkipRescale = dontRescale
    this.pendingUpdates |= DataUpload.Positions | DataUpload.Samples | DataUpload.Topology | DataUpload.Sizes
  }

  public setLinks (links: Float32Array | Uint32Array): void {
    if (this.defer(() => this.setLinks(links))) return
    this.data.inputLinks = links
    this.pendingUpdates |= DataUpload.Topology
  }

  public setLinkStrength (weights: Float32Array): void {
    if (this.defer(() => this.setLinkStrength(weights))) return
    this.data.inputLinkStrength = weights
    this.pendingUpdates |= DataUpload.Topology
  }

  public setPointSizes (sizes: Float32Array): void {
    if (this.defer(() => this.setPointSizes(sizes))) return
    this.data.inputPointSizes = sizes
    this.pendingUpdates |= DataUpload.Sizes
  }

  public setPointClusters (groups: (number | undefined)[]): void {
    if (this.defer(() => this.setPointClusters(groups))) return
    this.data.inputPointClusters = groups
    this.pendingUpdates |= DataUpload.Clusters
  }

  public setClusterPositions (targets: (number | undefined)[]): void {
    if (this.defer(() => this.setClusterPositions(targets))) return
    this.data.inputClusterPositions = targets
    this.pendingUpdates |= DataUpload.Clusters
  }

  public setPointClusterStrength (strength: Float32Array): void {
    if (this.defer(() => this.setPointClusterStrength(strength))) return
    this.data.inputClusterStrength = strength
    this.pendingUpdates |= DataUpload.Clusters
  }

  public setPointAttractors (targets: Float32Array): void {
    if (this.defer(() => this.setPointAttractors(targets))) return
    this.data.inputPointAttractors = targets
    this.pendingUpdates |= DataUpload.Attractors
  }

  public setPointAttractorStrength (strength: Float32Array): void {
    if (this.defer(() => this.setPointAttractorStrength(strength))) return
    this.data.inputPointAttractorStrength = strength
    this.pendingUpdates |= DataUpload.Attractors
  }

  public setPinnedPoints (indices: number[] | null): void {
    if (this.defer(() => this.setPinnedPoints(indices))) return
    const previous = this.pinned
    this.pinned = new Set((indices ?? []).filter(i => Number.isInteger(i) && i >= 0))
    this.data.inputPinnedPoints = [...this.pinned]
    for (const i of previous) if (!this.pinned.has(i)) this.writePin(i, false)
    for (const i of this.pinned) if (!previous.has(i)) this.writePin(i, true)
  }

  public setPinnedPoint (index: number, pinned: boolean): void {
    if (this.defer(() => this.setPinnedPoint(index, pinned)) || !Number.isInteger(index) || index < 0 || this.pinned.has(index) === pinned) return
    if (pinned) this.pinned.add(index)
    else this.pinned.delete(index)
    this.data.inputPinnedPoints = [...this.pinned]
    this.writePin(index, pinned)
  }

  public isPointPinned (index: number): boolean { return !this.isDestroyed && this.pinned.has(index) }

  public setPointPosition (index: number, x: number, y: number): void { this.setPointPositionsByIndices([index], [x, y]) }

  public setPointPositionsByIndices (indices: number[], positions: Float32Array | number[]): void {
    if (this.defer(() => this.setPointPositionsByIndices(indices, positions)) || indices.length * 2 !== positions.length) return
    if (!this.state) return
    const packed = new Float32Array(4)
    for (const [i, id] of indices.entries()) {
      if (!this.hasAppliedPoint(id)) continue
      const x = Math.fround(positions[2 * i]!)
      const y = Math.fround(positions[2 * i + 1]!)
      if (Number.isNaN(x) || Number.isNaN(y)) continue
      writePosition(packed, 0, x, y, this.pinned.has(id), this.store.infiniteInputEdge)
      for (const pos of this.state.positions) pos.write(packed, 16 * id)
      this.host?.onPositionEdit?.(id, packed)
      this.version++
    }
  }

  /** @internal Apply point paint and footprints without walking link data. A direct simulation setter can still require a full update. */
  public applyPointStyleChannels (
    { colors, sizes, strokeColors, strokeWidths, ringColors, shapes }: PointChannels, alpha?: number, beforeCommit?: () => void
  ): boolean {
    if (this.pendingUpdates && !(sizes && this.pendingUpdates === DataUpload.Sizes)) return false
    withPendingData(this.data, () => {
      if (colors) this.data.updatePointColor()
      if (strokeColors) this.data.updatePointStrokeColor()
      if (strokeWidths) this.data.updatePointStrokeWidth()
      if (ringColors) this.data.updatePointRingColor()
      if (shapes) this.data.updatePointShape()
      if (sizes) {
        this.data.updatePointSize()
        this.data.updatePointImageSizes()
      }
      const batch = new SimulationUpload()
      try {
        if (sizes && this.config.enableSimulation) this.state?.updateSizes(this.data, batch)
        beforeCommit?.()
        batch.commit()
      } catch (error) { batch.discard(); throw error }
    })
    if (sizes) this.pendingUpdates &= ~DataUpload.Sizes
    if (alpha !== undefined) this.store.alpha = alpha
    return true
  }

  /** @internal Resolve link styles together when there are no queued simulation changes. */
  public applyLinkStyleUpdate (channel: LinkStyleUpdate, alpha?: number, beforeCommit?: () => void): boolean {
    if (this.pendingUpdates) return false
    withPendingData(this.data, () => {
      if (channel === 'arrows') this.data.updateArrows()
      if (channel === 'colors' || channel === 'both') this.data.updateLinkColor()
      if (channel === 'widths' || channel === 'both') this.data.updateLinkWidth()
      beforeCommit?.()
    })
    if (alpha !== undefined) this.store.alpha = alpha
    return true
  }

  public applyData (alpha?: number): void {
    this.applyValidatedData(alpha)
  }

  /** @internal A Graph sharing this model can prepare its renderer before publishing simulation data. */
  public applyValidatedData (alpha?: number, beforeCommit?: (scales: PositionScales, packedPositions?: Float32Array) => void): void {
    if (this.defer(() => this.applyValidatedData(alpha, beforeCommit))) return
    // Reject an unsupported replacement before GraphData resolves its parallel
    // channels. Keep the displayed model and GPU positions together on failure.
    const nextCount = Math.floor((this.data.inputPointPositions?.length ?? 0) / 2)
    assertStorageSize(this.device!, nextCount * 16, 'Point position buffer')
    const updates = this.pendingUpdates
    // An apply callback can queue the same channel again for the next layout.
    this.pendingUpdates = 0
    try {
      withPendingData(this.data, () => {
        this.data.update()
        this.uploadChannels(updates, beforeCommit)
      })
    } catch (error) {
      this.pendingUpdates |= updates
      throw error
    }
    if (!(this.pendingUpdates & DataUpload.Positions)) this.shouldSkipRescale = false
    if (alpha !== undefined) this.store.alpha = alpha
  }

  public getPointPositionBuffer (): PointPositionBuffer | undefined {
    if (!this.isReady || !this.state || !this.device || this.device.isLost) return undefined
    const { count } = this.state
    return { device: this.device, buffer: this.state.current(), count, pointCount: count, version: this.version }
  }

  /** @internal Membership from the last committed GPU position upload. */
  public hasAppliedPoint (index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= (this.state?.count ?? 0)) return false
    return !((this.absentSlots?.[index >>> 3] ?? 0) & (1 << (index & 7)))
  }

  /**
   * Follow point indices independently of other consumers. May be called before data or device initialization.
   * Await `positionsAsync()` for a fresh GPU snapshot. Synchronous reads use the last completed snapshot.
   */
  public trackPoints (indices: readonly number[]): PointTracker {
    const tracker = new PointTrackerImpl(indices, this, () => { this.trackers.delete(tracker) })
    if (this.isDestroyed) tracker.destroy()
    else this.trackers.add(tracker)
    return tracker
  }

  public async getPointPositionsAsync (out?: Float32Array): Promise<Float32Array> {
    const source = this.getPointPositionBuffer()
    if (!source) return new Float32Array()
    const generation = this.countGeneration
    const bytes = await this.readWhileLive(source.buffer.readAsync())
    if (!bytes) return new Float32Array()
    const packed = asFloats(bytes)
    return this.isReady && generation === this.countGeneration ? unpackPositions(packed, out) : new Float32Array()
  }

  public async getPointPositionsByIndicesAsync (indices: readonly number[]): Promise<Float32Array> {
    const source = this.getPointPositionBuffer()
    if (!source || !indices.length) return new Float32Array()
    const generation = this.countGeneration
    assertStorageSize(source.device, indices.length * 16, 'Gathered position buffer')
    const groups = workgroupGrid(Math.ceil(indices.length / 64), source.device.limits.maxComputeWorkgroupsPerDimension)
    const ids = upload(source.device, Uint32Array.from(indices, i => Number.isInteger(i) && i >= 0 && i < source.count ? i : 0xffffffff))
    let output: Buffer | undefined
    try {
      output = source.device.createBuffer({ byteLength: indices.length * 16, usage: Buffer.STORAGE | Buffer.COPY_SRC })
      const encoder = source.device.createCommandEncoder()
      try {
        const pass = encoder.beginComputePass({})
        try {
          this.programs!.gather.dispatch(pass, { ...groups, bindings: { positions: source.buffer, ids, output } })
        } finally { pass.end() }
        source.device.submit(encoder.finish())
      } finally { encoder.destroy() }
      const bytes = await this.readWhileLive(output.readAsync())
      if (!bytes) return new Float32Array()
      const packed = asFloats(bytes)
      return this.isReady && generation === this.countGeneration ? unpackPositions(packed) : new Float32Array()
    } finally { output?.destroy(); ids.destroy() }
  }

  /** Internal notification after a Graph position-transition dispatch writes the live GPU buffer. */
  public markPositionsChanged (): void { this.version++ }

  /** Latest completed centroid sample in XY order; the first call schedules a copy.
   * WebGPU always reads without blocking. Await getClusterPositionsAsync() for this invocation's coordinates.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public getClusterPositions (_options?: PositionsReadOptions): readonly number[] {
    if (!this.isReady || !this.state || !this.data.pointClusters) return []
    if (this.version !== this.centroidVersion && !this.isCentroidReadPending) {
      this.isCentroidReadPending = true
      this.getClusterPositionsAsync().catch(error => {
        if (this.isReady && !this.device?.isLost) console.error(error)
      }).finally(() => { this.isCentroidReadPending = false })
    }
    return this.centroidPositions
  }

  /** Read the centroids of the clusters applied when the call was submitted. */
  public async getClusterPositionsAsync (): Promise<number[]> {
    const state = this.state
    if (!this.isReady || !state) return []
    const generation = this.centroidGeneration
    const version = this.version
    try {
      const result = await this.readWhileLive(state.readClusters())
      if (generation !== this.centroidGeneration || !result) return []
      if (version >= this.centroidVersion) {
        this.centroidVersion = version
        this.centroidPositions = result.slice()
      }
      return result
    } catch (error) {
      // Replacing membership may release the old aggregate during readback.
      if (generation !== this.centroidGeneration) return []
      throw error
    }
  }

  public applyMouseRepulsion (worldX: number, worldY: number): void {
    if (!this.isReady || !this.state || !this.config.enableSimulation || !this.config.simulationRepulsionFromMouse) return
    if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) return
    this.state.applyPointer(this.config, worldX, worldY)
    if (this.store.isSimulationRunning) this.store.alpha = Math.max(this.store.alpha, 0.1)
    this.version++
  }

  public async getBoundsAsync (): Promise<[number, number, number, number] | undefined> {
    const state = this.state
    if (!this.isReady || !state) return undefined
    const b = await this.readWhileLive(state.readBounds())
    if (!b || state !== this.state || b[0]! > b[2]!) return undefined
    return [b[0]!, b[1]!, b[2]!, b[3]!]
  }

  public start (alpha = 1): void {
    if (this.defer(() => this.start(alpha)) || !this.config.enableSimulation || !this.state) return
    this.store.simulationEnableRevision++
    const wasRunning = this.store.isSimulationRunning
    this.store.isSimulationRunning = true
    this.store.simulationProgress = 0
    this.store.alpha = alpha
    if (!wasRunning) this.config.onSimulationStart?.()
  }

  public pause (): void {
    if (this.defer(() => this.pause()) || !this.store.isSimulationRunning) return
    this.store.isSimulationRunning = false
    this.config.onSimulationPause?.()
  }

  public unpause (): void {
    if (this.defer(() => this.unpause()) || !this.config.enableSimulation || this.store.isSimulationRunning) return
    this.store.isSimulationRunning = true
    this.config.onSimulationUnpause?.()
  }

  public stop (): void {
    if (this.defer(() => this.stop())) return
    const active = this.store.isSimulationRunning || this.store.alpha > 0 || this.store.simulationProgress > 0
    this.store.isSimulationRunning = false
    this.store.simulationProgress = 0
    this.store.alpha = 0
    if (active) this.config.onSimulationEnd?.()
  }

  public end (): void {
    if (this.defer(() => this.end())) return
    this.store.isSimulationRunning = false
    this.store.simulationProgress = 1
    this.config.onSimulationEnd?.()
  }

  public runSimulationStep (forceExecution = false, pointer?: readonly [number, number], blocked = false, measureOccupancy = false): boolean {
    if (!this.isReady || !this.state || !this.config.enableSimulation) return false
    // As in WebGL, a held right button applies its kick before the ordinary
    // forces, even when the graph is paused or the camera blocks layout.
    if (pointer && this.config.simulationRepulsionFromMouse) {
      this.state.applyPointer(this.config, ...pointer)
      this.version++
    }
    if (!forceExecution && (!this.store.isSimulationRunning || blocked)) return false
    this.state.step(this.config, measureOccupancy)
    this.version++
    this.store.alpha += this.store.addAlpha(this.config.simulationDecay)
    if (pointer) this.store.alpha = Math.max(0.1, this.store.alpha)
    this.store.simulationProgress = Math.sqrt(Math.min(1, ALPHA_MIN / this.store.alpha))
    this.config.onSimulationTick?.(this.store.alpha, this.store.hoveredPoint?.index, this.store.hoveredPoint?.position)
    return true
  }

  public step (): void {
    if (this.defer(() => this.step())) return
    if (this.runSimulationStep(true)) endIfCooled(this)
  }

  public destroy (): void {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.forgetLoss?.()
    this.forgetLoss = undefined
    this.host = undefined
    this.isReady = false
    this.beforeReady = []
    this.invalidateCentroids()
    for (const tracker of this.trackers) tracker.destroy()
    this.absentSlots = undefined
    this.scaleX = this.scaleY = undefined
    this.bulkPositionScales = {}
    this.state?.destroy()
    this.state = undefined
    this.programs?.destroy()
    this.programs = undefined
    this.store.isSimulationRunning = false
    this.releaseDevice()
  }

  private uploadChannels (channels: number, beforeCommit?: (scales: PositionScales, packedPositions?: Float32Array) => void): void {
    let next = this.state
    const count = this.data.targetPointsNumber
    const resize = count !== (next?.count ?? 0)
    const reset = !!(channels & DataUpload.Positions) || resize
    const rebuildSprings = resize || !!(channels & DataUpload.Topology)
    if (this.config.enableSimulation && rebuildSprings) ForceLink.checkCapacity(this.device!, this.data)
    const batch = new SimulationUpload()
    let absent: Uint8Array | undefined
    let packed: Float32Array | undefined
    let scales = this.bulkPositionScales
    try {
      if (reset) {
        assertStorageSize(this.device!, count * 16, 'Point position buffer')
        const xy = this.data.pointPositions ?? new Float32Array()
        const skipRescale = this.shouldSkipRescale
        const rescale = !skipRescale && (this.config.rescalePositions ?? !this.config.enableSimulation)
        scales = rescale ? positionScales(xy, this.store.referenceLength, this.store.worldOrigin) : {}
        batch.onCommit(() => {
          // dontRescale preserves the public scale getters from the previous layout.
          // Camera fits need the transform actually used for this upload.
          this.bulkPositionScales = scales
          if (!skipRescale) { this.scaleX = scales.x; this.scaleY = scales.y }
        })
        packed = new Float32Array(count * 4)
        for (let i = 0; i < count; i++) {
          const x = xy[i * 2]!; const y = xy[i * 2 + 1]!
          writePosition(packed, i * 4, scales.x ? scales.x(x) : x, scales.y ? scales.y(y) : y,
            this.pinned.has(i), this.store.infiniteInputEdge)
          if (packed[4 * i + 3]) {
            absent ??= new Uint8Array(Math.ceil(count / 8))
            absent[i >>> 3]! |= 1 << (i & 7)
          }
        }
        if (resize) next = count ? createState(this.device!, packed, this.store, this.programs!) : undefined
        else next?.stagePositions(packed, batch)
      }
      if (this.config.enableSimulation) {
        if (resize || (channels & DataUpload.Samples)) next?.stageSamples(batch)
        if (rebuildSprings) next?.stageTopology(this.data, batch)
        if (resize || (channels & DataUpload.Attractors)) next?.stageAttractors(this.data, batch)
        if (resize || (channels & DataUpload.Sizes)) next?.updateSizes(this.data, batch)
      }
      if (resize || (channels & DataUpload.Clusters)) next?.stageClusters(this.data, batch)
      beforeCommit?.(scales, packed)
      batch.commit()
    } catch (error) {
      batch.discard()
      if (next !== this.state) next?.destroy()
      throw error
    }
    if (resize) { this.state?.destroy(); this.state = next; this.countGeneration++ }
    if (reset) {
      const previous = this.absentSlots
      this.absentSlots = absent
      const pointListChanged = resize || previous?.length !== absent?.length || !!absent?.some((byte, i) => byte !== previous?.[i])
      if (pointListChanged) {
        const present = (id: number): boolean => id < count && !((absent?.[id >>> 3] ?? 0) & (1 << (id & 7)))
        for (const tracker of this.trackers) tracker.pointListChanged(present)
      }
    }
    if (reset || (channels & DataUpload.Clusters)) {
      this.version++
      this.invalidateCentroids()
    }
    const linkTopologyRevision = this.data.linkTopologyRevision
    const topologyChanged = linkTopologyRevision !== this.publishedLinkTopologyRevision
    // An interaction callback can synchronously apply another edit.
    this.publishedLinkTopologyRevision = linkTopologyRevision
    this.host?.onDataApplied?.(reset, topologyChanged, beforeCommit !== undefined)
  }

  private invalidateCentroids (): void {
    this.centroidGeneration++
    this.centroidPositions = []
    this.centroidVersion = -1
  }

  // Preserve invocation order across mixed setters, uploads, sparse writes and ticks before ready.
  private defer (operation: () => void): boolean {
    if (this.isDestroyed || this.device?.isLost) return true
    if (this.isReady) return false
    this.beforeReady.push(operation)
    return true
  }

  private async readWhileLive<T> (pending: Promise<T>): Promise<T | undefined> {
    try {
      const value = await pending
      return this.isReady && !this.device?.isLost ? value : undefined
    } catch (error) {
      if (this.isDestroyed || this.device?.isLost) return undefined
      throw error
    }
  }

  private writePin (i: number, pinned: boolean): void {
    if (!this.state || i >= this.state.count) return
    const value = new Float32Array([Number(pinned)])
    for (const pos of this.state.positions) pos.write(value, 16 * i + 8)
    this.version++
  }

  private releaseDevice (): void {
    if (this.ownsDevice) this.device?.destroy()
    this.device = undefined
  }
}
