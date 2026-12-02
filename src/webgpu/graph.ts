import type { Device, RenderPass } from '@luma.gl/core'
import { easeQuadIn, easeQuadInOut, easeQuadOut } from 'd3-ease'
import { select } from 'd3-selection'
import 'd3-transition'
import type { ZoomTransform } from 'd3-zoom'
import { applyConfig, createDefaultConfig, resetConfigToDefaults, validateConfig, type GraphConfig } from '@/graph/config'
import { resolveGraphDrawOptions, type GraphDrawOptions } from '@/graph/host-rendering'
import { GraphStartupQueue } from '@/graph/graph-startup'
import { Zoom } from '@/graph/modules/Zoom'
import { Drag } from '@/graph/modules/Drag'
import { FPSMonitor } from '@/graph/modules/FPSMonitor'
import { LongPress } from '@/graph/modules/LongPress'
import { Transition, TransitionProperty } from '@/graph/modules/Transition'
import type { GraphData } from '@/graph/modules/GraphData'
import { isPointAbsent, sanitizeHtml } from '@/graph/helper'
import type { PositionsReadOptions } from '@/graph/simulation'
import { defaultConfigValues } from '@/graph/variables'
import { clientToCanvasPosition, getCanvasPointerPosition } from './canvas-pointer'
import { endIfCooled, GraphSimulation, type PointPositionBuffer } from './simulation'
import { captureFitTargets } from './simulation-data'
import { GraphRenderer, type GraphView } from './renderer'
import { bindPressPicking } from './press-picking'
import { AreaSelection, type Area, type Pair } from './modules/Points/area-selection'
import type { PointTracker } from './modules/Points/point-tracker'
import { PositionTransition, copyPositions } from './position-transition'
import { LabelSampling } from './label-sampling'

type PointerHit = { point?: number; link?: number; position?: Pair }
type PendingClick = { event: MouseEvent; revision?: number; hit?: PointerHit | null }

const showFPSMonitorKey = 'showFPSMonitor' satisfies keyof GraphConfig
const pointSelectionModeKey = 'pointSelectionMode' satisfies keyof GraphConfig
const highlightedPointIndicesKey = 'highlightedPointIndices' satisfies keyof GraphConfig
const linkDefaultColorKey = 'linkDefaultColor' satisfies keyof GraphConfig
const pointDefaultColorKey = 'pointDefaultColor' satisfies keyof GraphConfig
const pointDefaultSizeKey = 'pointDefaultSize' satisfies keyof GraphConfig
const pickPreservingColorKeys = ['backgroundColor', pointDefaultColorKey] satisfies readonly (keyof GraphConfig)[]

export class Graph {
  public readonly config = createDefaultConfig()
  public readonly simulation: GraphSimulation
  public readonly graph: GraphData
  /** Resolves after Graph setup and replay of queued calls. Setup failures reject the promise. */
  public readonly ready: Promise<void>
  public isReady = false
  private readonly camera: Zoom
  private readonly transition = new Transition(this.config)
  private readonly drag: Drag
  private readonly listeners = new AbortController()
  private readonly startup = new GraphStartupQueue()
  private canvas?: HTMLCanvasElement
  private fpsMonitor?: FPSMonitor
  private attribution?: HTMLDivElement
  private observer?: ResizeObserver
  private renderer?: GraphRenderer
  private area?: AreaSelection
  private labels?: LabelSampling
  private tracker?: PointTracker
  private mouseRepulsion?: Pair
  private positionTransition?: PositionTransition
  private frame = 0
  private isAutomaticFrame = false
  private canvasSize?: Pair
  private isFrameInFlight = false
  private pendingFeedbackReads = 0
  private hasRequestedAreaSinceDraw = false
  private hasYieldedForSelection = false
  private isDestroyed = false
  private hasStyleUpload = false
  private shouldUpdateAllStyles = false
  private hasRendered = false
  private fitTimer?: ReturnType<typeof setTimeout>
  private fitRequest = 0
  private revision = 0
  private hoverRequest = 0
  private hasHoverSceneChanged = false
  private refreshHoverAfterDraw?: (sceneChanged: boolean) => void
  private hoveredPoint?: number
  private hoveredLink?: number
  private readonly longPress = new LongPress(event => {
    this.fireContextMenu(event).catch(error => this.reportReadError(error))
  })

  private shouldSuppressNextClick = false
  private readonly pendingClicks: PendingClick[] = []
  private pressPicking?: ReturnType<typeof bindPressPicking>
  private dragged?: { index: number; pinned: boolean; offset: Pair }

  public constructor (private readonly container: HTMLDivElement | null | undefined, config?: GraphConfig, devicePromise?: Promise<Device>) {
    if (config) applyConfig(this.config, config)
    const canvas = container && !devicePromise ? document.createElement('canvas') : undefined
    this.simulation = new GraphSimulation(undefined, devicePromise, this.config, canvas, {
      onDeviceLost: (): void => this.destroy(),
      onPositionEdit: (id, record): void => this.positionTransition?.edit(id, record),
      onDataApplied: (positionsOrTopologyChanged): void => {
        this.hasStyleUpload = this.shouldUpdateAllStyles = true
        // The public simulation can apply data directly, before Graph.render().
        this.area?.invalidateFootprints()
        if (positionsOrTopologyChanged) this.invalidateQueries()
      },
    })
    this.graph = this.simulation.data
    this.camera = new Zoom(this.simulation.store, this.config)
    this.drag = new Drag(this.simulation.store, this.config, this.transition)
    this.ready = this.simulation.ready.then(() => {
      if (this.isDestroyed) return
      const device = this.simulation.device!
      this.renderer = new GraphRenderer(device, this.graph, this.config, () => this.simulation.getPointPositionBuffer(), {
        ownsCanvas: this.simulation.ownsDevice, trackSizes: !!container,
      })
      if (container) {
        const canvasContext = device.canvasContext
        if (!(canvasContext?.canvas instanceof HTMLCanvasElement)) throw new Error('An interactive WebGPU Graph requires an HTML canvas on its device')
        const attached = canvasContext.canvas
        if (!this.simulation.ownsDevice) canvasContext.setProps({ useDevicePixels: this.config.pixelRatio })
        this.canvas = attached
        attached.style.display = 'block'
        attached.style.width = '100%'
        attached.style.height = '100%'
        if (attached.parentElement !== container) container.appendChild(attached)
        this.resize()
        this.updateLinkHoveringEnabled()
        this.bindInput(attached)
        this.observer = new ResizeObserver(() => this.resize())
        this.observer.observe(attached)
        this.updateAttribution()
        if (this.config.showFPSMonitor) this.fpsMonitor = new FPSMonitor(null, container)
      }
      this.isReady = true
      this.setZoomLevel(this.config.initialZoomLevel ?? 1)
      this.startup.replay()
    }).catch(error => {
      this.destroy()
      throw error
    })
  }

  /** The graphics backend selected at construction. */
  public get backend (): 'webgpu' { return 'webgpu' }
  public get isSimulationRunning (): boolean { return this.simulation.isSimulationRunning }
  public get progress (): number { return this.simulation.progress }
  public get maxPointSize (): number { return this.isDestroyed ? 0 : this.simulation.store.maxPointSize }

  private get needsAnotherFrame (): boolean {
    return this.isSimulationRunning || this.transition.isActive || !!this.mouseRepulsion || !!this.fpsMonitor
  }

  public render (alpha?: number, transitionDuration?: number): void {
    this.whenReady(() => {
      this.transition.setDurationOverride(this.canvas && this.hasRendered ? transitionDuration : 0)
      const animate = this.transition.duration > 0 && this.transition.isPending
      const newPositions = this.transition.isPendingFor(TransitionProperty.Positions)
      const pointColors = this.transition.isPendingFor(TransitionProperty.PointColors)
      const pointSizes = this.transition.isPendingFor(TransitionProperty.PointSizes)
      const linkWidths = this.transition.isPendingFor(TransitionProperty.LinkWidths)
      const oldSource = this.getPointPositionBuffer()
      const from = animate && newPositions && oldSource ? copyPositions(oldSource) : undefined
      let fitTargets: Float32Array | undefined
      const finishPositions = !newPositions && this.transition.isPending && this.transition.isActiveFor(TransitionProperty.Positions)
      const partial = this.hasRendered && !this.shouldUpdateAllStyles
      const linkTopologyOnly = partial && !this.transition.isActive && !this.transition.isPending && this.simulation.hasOnlyLinkTopologyUpdate
      let pointStylesOnly = false
      let linkWidthsOnly = false
      try {
        const pointCount = Math.floor((this.graph.inputPointPositions?.length ?? 0) / 2)
        const linkCount = Math.floor((this.graph.inputLinks?.length ?? 0) / 2)
        this.renderer!.withStyleCapacityCheck(pointCount, linkCount, animate && this.transition.progress < 1, prepare => {
          const upload = (pointsOnly = false, widthsOnly = false): void => {
            const styles = widthsOnly || linkTopologyOnly ? undefined : prepare?.(pointsOnly)
            this.renderer!.update({
              pointChannels: pointsOnly ? { colors: pointColors, sizes: pointSizes } : undefined,
              linkWidthsOnly: widthsOnly,
              linkTopologyOnly,
              animate,
              previousProgress: this.transition.progress,
              animatePointSizes: pointSizes,
              animateLinkWidths: linkWidths,
              continueTransition: this.transition.isActive && !this.transition.isPending,
            }, styles)
          }
          if (partial && (pointColors || pointSizes) && !linkWidths) {
            pointStylesOnly = this.simulation.applyPointStyleUpdate(pointColors, pointSizes, alpha, () => upload(true))
          } else if (partial && linkWidths && !pointColors && !pointSizes) {
            linkWidthsOnly = this.simulation.applyLinkWidthUpdate(alpha, () => upload(false, true))
          }
          if (!pointStylesOnly && !linkWidthsOnly) {
            this.simulation.applyValidatedData(alpha, scales => {
              if (from && this.graph.pointPositions) fitTargets = captureFitTargets(this.graph.pointPositions, scales)
              upload()
            })
          }
        })
        const target = this.getPointPositionBuffer()
        // A style interruption snaps the old position target only once its own update succeeds.
        if (finishPositions && target && target.buffer === oldSource?.buffer && this.positionTransition?.write(target, 1)) {
          this.simulation.markPositionsChanged()
        }
        if (from && target && fitTargets) {
          this.positionTransition ??= new PositionTransition(target.device)
          this.positionTransition.begin(from, target, fitTargets)
          this.simulation.pause()
        } else {
          from?.destroy()
          if (newPositions) this.positionTransition?.clear()
        }
      } catch (error) {
        from?.destroy()
        throw error
      }
      this.hasStyleUpload = this.shouldUpdateAllStyles = false
      this.transition.start()
      if (!linkWidthsOnly && !pointStylesOnly) this.labels?.invalidate()
      // Full data updates already invalidated the footprints through the simulation host.
      if (pointStylesOnly && pointSizes) this.area?.invalidateFootprints()
      const isFirst = !this.hasRendered && !!this.graph.pointsNumber
      this.hasRendered = !!this.graph.pointsNumber
      this.hasHoverSceneChanged = true
      this.hoverRequest++
      if (!this.hasRendered) this.clearHover()
      this.drawFrame()
      if (isFirst && this.canvas && this.config.fitViewOnInit && this.config.initialZoomLevel === undefined) {
        this.fitTimer = setTimeout(() => {
          if (this.config.fitViewByPointIndices) this.fitViewByPointIndices(this.config.fitViewByPointIndices, this.config.fitViewDuration, this.config.fitViewPadding)
          else if (this.config.fitViewByPointsInRect) this.fitViewByPointPositions(this.flatten(this.config.fitViewByPointsInRect), this.config.fitViewDuration, this.config.fitViewPadding)
          else this.fitView(this.config.fitViewDuration, this.config.fitViewPadding)
        }, this.config.fitViewDelay)
      }
      // The updated data has already been painted. A stationary graph receives
      // another draw if a later hover read, resize or public edit changes it.
      if (this.needsAnotherFrame) this.requestFrame()
    })
  }

  /** Upload already processed channels and request a redraw. Call render() to ingest pending setters. */
  public create (): void {
    this.whenReady(() => {
      this.renderer!.withStyleCapacityCheck(this.graph.pointsNumber ?? 0, this.graph.linksNumber ?? 0, false, prepare => {
        const upload = (): void => this.renderer!.update({ continueTransition: this.transition.isActive }, prepare?.(false))
        if (!this.simulation.uploadResolvedData(upload)) {
          if (!this.hasStyleUpload) return
          upload()
        }
        this.hasStyleUpload = false
        this.hasRendered = !!this.graph.pointsNumber
        this.hasHoverSceneChanged = true
        this.hoverRequest++
        this.area?.invalidateFootprints()
        this.labels?.invalidate()
        if (!this.hasRendered) this.clearHover()
      })
      this.requestFrame()
    })
  }

  /** Return a fresh flat array of XY coordinates in input order. */
  public flatten (pointPositions: [number, number][]): number[] { return pointPositions.flat() }

  /** Return fresh XY pairs, dropping a trailing coordinate without a partner. */
  public pair (pointPositions: number[]): [number, number][] {
    const pairs: [number, number][] = []
    for (let i = 0; i + 1 < pointPositions.length; i += 2) pairs.push([pointPositions[i]!, pointPositions[i + 1]!])
    return pairs
  }

  public renderOneFrame (): void {
    if (!this.isReady) { this.whenReady(() => this.renderOneFrame()); return }
    if (!this.canvas || this.isDestroyed) return
    if (this.hasRendered) endIfCooled(this.simulation)
    if (!this.isAutomaticFrame) {
      // ResizeObserver can run after the caller’s animation callback. Draw the
      // new backing size immediately and consume any already scheduled idle paint.
      this.resize()
      if (this.frame && !this.needsAnotherFrame) {
        cancelAnimationFrame(this.frame)
        this.frame = 0
      }
    }
    this.drawFrame(true)
  }

  /** Record into the host's open pass using the viewport supplied to setViewTransform(). */
  public drawToRenderPass (pass: RenderPass, options?: GraphDrawOptions): void {
    if (!this.hasRendered || this.isDestroyed) return
    const draw = resolveGraphDrawOptions(this.config, options)
    const view = this.view(draw.pixelRatio)
    if (view.width > 0 && view.height > 0) this.renderer?.drawToRenderPass(pass, view, draw)
  }

  public setHostHoveredPoint (index?: number): void {
    if (this.isDestroyed) return
    this.simulation.store.hostHoveredPointIndex = index
    this.requestFrame()
  }

  public setHostHoveredLink (index?: number): void {
    if (this.isDestroyed) return
    this.simulation.store.hostHoveredLinkIndex = index
    this.requestFrame()
  }

  public start (alpha = 1): void {
    this.whenReady(() => {
      if (!this.config.enableSimulation || !this.graph.pointsNumber) return
      this.interruptPositionTransition()
      this.simulation.start(alpha)
      this.requestFrame()
    })
  }

  public stop (): void { this.whenReady(() => this.simulation.stop()) }
  public pause (): void { this.whenReady(() => this.simulation.pause()) }
  public unpause (): void {
    this.whenReady(() => {
      if (!this.config.enableSimulation || this.isSimulationRunning) return
      this.interruptPositionTransition()
      this.simulation.unpause()
      this.requestFrame()
    })
  }

  public step (): void {
    this.whenReady(() => {
      if (!this.runSimulationStep(true)) return
      if (!this.canvas || !this.config.enableRenderLoop) endIfCooled(this.simulation)
      this.requestFrame()
    })
  }

  public setPointPositions (positions: Float32Array, dontRescale?: boolean): void {
    this.queueStyleData(() => {
      this.simulation.setPointPositions(positions, dontRescale)
      this.transition.queue(TransitionProperty.Positions)
    })
  }

  public setLinks (links: Float32Array): void {
    this.queueStyleData(() => this.simulation.setLinks(links), false)
  }

  public setPointPosition (id: number, x: number, y: number): void { this.setPointPositionsByIndices([id], [x, y]) }
  public setPointPositionsByIndices (ids: number[], positions: number[] | Float32Array): void {
    this.whenReady(() => {
      this.revision++
      this.tracker?.setIndices(this.tracker.indices)
      this.simulation.setPointPositionsByIndices(ids, positions)
      this.requestFrame()
    })
  }

  public setPinnedPoints (ids: number[] | null): void { this.whenReady(() => this.simulation.setPinnedPoints(ids)) }
  public setPinnedPoint (id: number, pinned: boolean): void { this.whenReady(() => this.simulation.setPinnedPoint(id, pinned)) }
  public isPointPinned (id: number): boolean { return this.simulation.isPointPinned(id) }
  public setPointSizes (sizes: Float32Array): void {
    this.queueStyleData(() => { this.simulation.setPointSizes(sizes); this.transition.queue(TransitionProperty.PointSizes) }, false)
  }

  public setLinkStrength (weights: Float32Array): void { this.whenReady(() => this.simulation.setLinkStrength(weights)) }
  public setPointClusters (ids: (number | undefined)[]): void { this.whenReady(() => this.simulation.setPointClusters(ids)) }
  public setClusterPositions (xy: (number | undefined)[]): void { this.whenReady(() => this.simulation.setClusterPositions(xy)) }
  public setPointClusterStrength (value: Float32Array): void { this.whenReady(() => this.simulation.setPointClusterStrength(value)) }
  public setPointAttractors (xy: Float32Array): void { this.whenReady(() => this.simulation.setPointAttractors(xy)) }
  public setPointAttractorStrength (value: Float32Array): void { this.whenReady(() => this.simulation.setPointAttractorStrength(value)) }
  public getClusterPositionsAsync (): Promise<number[]> { return this.simulation.getClusterPositionsAsync() }
  /** WebGPU always returns the latest completed sample. Await getClusterPositionsAsync for a fresh one. */
  public getClusterPositions (options?: PositionsReadOptions): readonly number[] { return this.simulation.getClusterPositions(options) }

  public setPointColors (value: Float32Array): void {
    this.queueStyleData(() => { this.graph.inputPointColors = value; this.transition.queue(TransitionProperty.PointColors) }, false)
  }

  public setPointShapes (value: Float32Array): void { this.queueStyleData(() => { this.graph.inputPointShapes = value }) }
  public setPointRenderOrder (value: ArrayLike<number> | null): void { this.queueStyleData(() => { this.graph.inputPointRenderOrder = value ?? undefined }) }
  public setPointRingColors (value: Float32Array): void { this.queueStyleData(() => { this.graph.inputPointRingColors = value }) }
  public setPointStrokeColors (value: Float32Array): void {
    this.queueStyleData(() => { this.graph.inputPointStrokeColors = value; this.transition.queue(TransitionProperty.PointStrokeColors) })
  }

  public setPointStrokeWidths (value: Float32Array): void {
    this.queueStyleData(() => { this.graph.inputPointStrokeWidths = value; this.transition.queue(TransitionProperty.PointStrokeWidths) })
  }

  public setLinkWidths (value: Float32Array): void {
    this.queueStyleData(() => { this.graph.inputLinkWidths = value; this.transition.queue(TransitionProperty.LinkWidths) }, false)
  }

  public setLinkColors (value: Float32Array): void {
    this.queueStyleData(() => { this.graph.inputLinkColors = value; this.transition.queue(TransitionProperty.LinkColors) })
  }

  public setImageData (images: ImageData[]): void {
    this.whenReady(() => {
      const previousCount = this.graph.inputImageData?.length ?? 0
      if (!this.renderer!.setImageData(images)) return
      if (images.length !== previousCount) this.area?.invalidateFootprints()
      this.hasHoverSceneChanged = true
      this.hoverRequest++
      this.requestFrame()
    })
  }

  public setPointImageIndices (value: Float32Array): void { this.queueStyleData(() => { this.graph.inputPointImageIndices = value }) }
  public setPointImageSizes (value: Float32Array): void { this.queueStyleData(() => { this.graph.inputPointImageSizes = value }) }
  public setLinkStyles (value: Float32Array): void { this.queueStyleData(() => { this.graph.inputLinkStyles = value }) }
  public setLinkArrows (value: boolean[]): void { this.queueStyleData(() => { this.graph.linkArrowsBoolean = value }) }

  public getPointPositionBuffer (): PointPositionBuffer | undefined { return this.simulation.getPointPositionBuffer() }
  public getPointPositionsAsync (out?: Float32Array): Promise<Float32Array> { return this.simulation.getPointPositionsAsync(out) }
  public getNeighboringPointIndices (ids: number | number[]): number[] { return this.isDestroyed ? [] : this.graph.getNeighboringPointIndices(ids) }
  public getConnectedLinkIndices (ids: number | number[]): number[] { return this.isDestroyed ? [] : this.graph.getConnectedLinkIndices(ids) }
  public getConnectedPointIndices (ids: number | number[]): number[] { return this.isDestroyed ? [] : this.graph.getConnectedPointIndices(ids) }
  /** The displayed shape size or, for a point with a larger image, its image size. */
  public getPointRadiusByIndex (index: number): number | undefined {
    if (this.isDestroyed || !this.graph.isPointIndex(index)) return undefined
    const size = this.transition.isActiveFor(TransitionProperty.PointSizes) ? this.renderer?.getPointSize(index, this.transition.progress) : undefined
    return this.graph.getResolvedPointFootprint(index, size)
  }

  /** The width at the current animation frame, in the same units as setLinkWidths(). */
  public getLinkWidthByIndex (index: number): number | undefined {
    if (this.isDestroyed || this.graph.linkWidths?.[index] === undefined) return undefined
    const width = this.transition.isActiveFor(TransitionProperty.LinkWidths) ? this.renderer?.getLinkWidth(index, this.transition.progress) : undefined
    return width ?? this.graph.getResolvedLinkWidth(index)
  }

  public getPointSizes (): Float32Array {
    if (this.isDestroyed || !this.graph.pointSizes) return new Float32Array()
    return this.graph.pointSizes.map((_, id) => this.graph.getResolvedPointSize(id))
  }

  public getLinkWidths (): Float32Array {
    if (this.isDestroyed || !this.graph.linkWidths) return new Float32Array()
    return this.graph.linkWidths.map((_, i) => this.graph.getResolvedLinkWidth(i))
  }

  public getPointColors (): Float32Array {
    if (this.isDestroyed || !this.graph.pointColors) return new Float32Array()
    return this.graph.pointColors.map((_, i) => this.graph.getResolvedPointColorChannel(Math.floor(i / 4), i % 4))
  }

  public getLinkColors (): Float32Array {
    if (this.isDestroyed || !this.graph.linkColors) return new Float32Array()
    return this.graph.linkColors.map((_, i) => this.graph.getResolvedLinkColorChannel(Math.floor(i / 4), i % 4))
  }

  public getLinkStyles (): Float32Array { return this.isDestroyed ? new Float32Array() : this.graph.linkStyles ?? new Float32Array() }

  public setConfig (config: GraphConfig): void { this.updateConfig(config, true) }
  public setConfigPartial (config: GraphConfig): void { this.updateConfig(config, false) }

  public spaceToScreenPosition (point: Pair): Pair { return this.isDestroyed ? [0, 0] : this.camera.convertSpaceToScreenPosition(point) }
  public screenToSpacePosition (point: Pair): Pair { return this.isDestroyed ? [0, 0] : this.camera.convertScreenToSpacePosition(point) }
  public spaceToScreenRadius (radius: number): number { return this.isDestroyed ? 0 : this.camera.convertSpaceToScreenRadius(radius) }
  public getScaleX (): ((x: number) => number) | undefined { return this.simulation.scaleX }
  public getScaleY (): ((y: number) => number) | undefined { return this.simulation.scaleY }
  public getZoomLevel (): number { return this.isDestroyed ? 0 : this.camera.eventTransform.k }

  public setViewTransform (transform: { k: number; x: number; y: number }, size?: Pair): void {
    this.whenReady(() => {
      this.fitRequest++
      if (size) this.simulation.store.updateScreenSize(...size)
      this.camera.applyHostTransform(transform, this.canvas)
      if (this.canvas) this.updateViewAfterTransform()
    })
  }

  public zoom (scale: number, duration = 0, enableSimulation = true): void { this.setZoomLevel(scale, duration, enableSimulation) }
  public setZoomLevel (scale: number, duration = 0, enableSimulation = true): void {
    this.whenReady(() => {
      if (!this.canvas || !Number.isFinite(scale) || scale <= 0) return
      this.fitRequest++
      this.camera.shouldEnableSimulationDuringZoomOverride = enableSimulation
      const selection = select<HTMLCanvasElement, undefined>(this.canvas)
      if (duration > 0) selection.transition().duration(duration).call(this.camera.behavior.scaleTo, scale)
      else selection.call(this.camera.behavior.scaleTo, scale)
    })
  }

  public fitView (duration = 250, padding = 0.1, enableSimulation = true): void {
    this.fitResult(undefined, duration, padding, enableSimulation)
  }

  public fitViewByPointIndices (ids: number[], duration = 250, padding = 0.1, enableSimulation = true): void {
    this.fitResult(ids, duration, padding, enableSimulation)
  }

  public fitViewByPointPositions (xy: number[], duration = 250, padding = 0.1, enableSimulation = true): void {
    if (this.isDestroyed) return
    this.setZoomTransformByPointPositions(Float32Array.from(xy), duration, undefined, padding, enableSimulation)
  }

  public setZoomTransformByPointPositions (xy: Float32Array, duration = 250, scale?: number, padding = 0.1, enableSimulation = true): void {
    this.whenReady(() => {
      this.fitRequest++
      this.camera.shouldEnableSimulationDuringZoomOverride = enableSimulation
      this.applyView(this.camera.getTransform(xy, scale, padding), duration)
    })
  }

  public zoomToPointByIndex (id: number, duration = 700, scale = 3, canZoomOut = true, enableSimulation = true): void {
    this.readViewPositions(() => {
      const positions = this.graph.pointPositions
      if (!this.canvas || !this.graph.isPointIndex(id) || !positions || isPointAbsent(positions, id)) return undefined
      return this.simulation.getPointPositionsByIndicesAsync([id])
    }, enableSimulation, xy => {
      const point: Pair = [xy[0]!, xy[1]!]
      if (!this.canvas || !point.every(Number.isFinite)) return
      const zoom = canZoomOut ? scale : Math.max(this.getZoomLevel(), scale)
      const target = this.camera.getTransform(point, zoom)
      if (this.camera.getDistanceToPoint(point) < Math.min(...this.simulation.store.screenSize)) {
        this.applyView(target, duration)
        return
      }
      const selection = select<HTMLCanvasElement, undefined>(this.canvas)
      selection.interrupt().transition().ease(easeQuadIn).duration(duration / 2)
        .call(this.camera.behavior.transform, this.camera.getMiddlePointTransform(point))
        .transition().ease(easeQuadOut).duration(duration / 2)
        .call(this.camera.behavior.transform, target)
    })
  }

  public findPointsInRectAsync (rect: [Pair, Pair]): Promise<number[] | null> { return this.selectArea({ rect }) }
  public findPointsInPolygonAsync (polygon: Pair[]): Promise<number[] | null> { return this.selectArea({ polygon }) }
  /** Set the indices followed by this Graph's tracker. Other simulation trackers keep their own sets. */
  public trackPointPositionsByIndices (ids: number[]): void {
    if (this.isDestroyed) return
    if (this.tracker) this.tracker.setIndices(ids ?? [])
    else this.tracker = this.simulation.trackPoints(ids ?? [])
  }

  /** Capture the tracked positions now. A data replacement or disposal can invalidate the result. */
  public async getTrackedPointPositionsMapAsync (): Promise<ReadonlyMap<number, Pair> | null> {
    if (this.isDestroyed) return null
    if (!this.tracker) return new Map()
    const revision = this.revision
    this.pendingFeedbackReads++
    try {
      const positions = await this.tracker.positionsAsync()
      return revision === this.revision && !this.isDestroyed ? positions : null
    } finally {
      if (--this.pendingFeedbackReads === 0) this.hasRequestedAreaSinceDraw = false
    }
  }

  /** The last completed gather. Use getTrackedPointPositionsMapAsync for a fresh snapshot. */
  public getTrackedPointPositionsMap (options?: PositionsReadOptions): ReadonlyMap<number, Pair> {
    return this.tracker?.positions(options) ?? new Map()
  }

  public getTrackedPointPositionsArray (): number[] {
    return this.tracker?.positionsArray() ?? []
  }

  /** The WebGPU sample is always non-blocking. The first request schedules a GPU copy. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public getSampledPointPositionsMap (_options?: PositionsReadOptions): Map<number, Pair> {
    const samples = new Map<number, Pair>()
    for (const [id, [x, y]] of this.sampleLabels(false)) samples.set(id, [x, y])
    return samples
  }

  public getSampledPoints (options?: PositionsReadOptions): { indices: number[]; positions: number[] } {
    const points = this.getSampledPointPositionsMap(options)
    return { indices: [...points.keys()], positions: [...points.values()].flat() }
  }

  public getSampledLinkPositionsMap (): Map<number, [number, number, number]> { return new Map(this.sampleLabels(true)) }
  public getSampledLinks (): { indices: number[]; positions: number[]; angles: number[] } {
    const indices: number[] = []; const positions: number[] = []; const angles: number[] = []
    for (const [id, [x, y, angle]] of this.sampleLabels(true)) {
      indices.push(id); positions.push(x, y); angles.push(angle)
    }
    return { indices, positions, angles }
  }

  public destroy (): void {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.isReady = false
    this.fitRequest++
    this.revision++
    this.startup.clear()
    this.pendingClicks.length = 0
    cancelAnimationFrame(this.frame)
    clearTimeout(this.fitTimer)
    this.longPress.cancel()
    this.observer?.disconnect()
    this.fpsMonitor?.destroy()
    this.fpsMonitor = undefined
    this.listeners.abort()
    this.pressPicking = undefined
    this.refreshHoverAfterDraw = undefined
    if (this.canvas) select(this.canvas).interrupt().on('.zoom', null).on('.drag', null)
    this.area?.destroy()
    this.labels?.destroy()
    this.positionTransition?.destroy()
    this.renderer?.destroy()
    if (this.simulation.ownsDevice) this.canvas?.remove()
    this.simulation.destroy()
    this.tracker = undefined
    this.attribution?.remove()
  }

  private drawFrame (stepSimulation = false): void {
    const device = this.simulation.device
    if (!this.canvas || this.isDestroyed || !device || device.isLost) return
    const monitor = this.fpsMonitor
    monitor?.begin()
    if (stepSimulation) this.runSimulationStep(false, this.isAutomaticFrame && this.simulation.ownsDevice)
    // A simulation callback can tear down the graph or its borrowed device.
    if (this.isDestroyed || device.isLost) return
    const refreshHover = this.hasHoverSceneChanged || this.transition.isActive
    this.hasHoverSceneChanged = false
    if (this.transition.isActive) {
      const positions = this.transition.isActiveFor(TransitionProperty.Positions)
      this.transition.step()
      const live = this.getPointPositionBuffer()
      if (positions && live && this.positionTransition?.write(live, this.transition.progress)) this.simulation.markPositionsChanged()
    }
    // A borrowed context can queue its own resize after Graph measures the canvas.
    if (!this.simulation.ownsDevice && this.canvasSize) this.syncDrawingBufferSize(...this.canvasSize)
    this.renderer?.draw(this.view())
    this.pressPicking?.recordFrame()
    this.refreshHoverAfterDraw?.(refreshHover)
    monitor?.end(performance.now())
  }

  private runSimulationStep (forceExecution = false, measureOccupancy = false): boolean {
    if (!this.hasRendered) return false
    const simulateDuringZoom = this.camera.shouldEnableSimulationDuringZoomOverride ?? this.config.enableSimulationDuringZoom
    const blocked = this.transition.isActiveFor(TransitionProperty.Positions) || (this.camera.isRunning && !simulateDuringZoom)
    const pointer = this.config.enableRightClickRepulsion ? this.mouseRepulsion : undefined
    return this.simulation.runSimulationStep(forceExecution, pointer, blocked, measureOccupancy)
  }

  private queueStyleData (setter: () => void, updateAll = true): void {
    this.whenReady(() => {
      if (updateAll) this.shouldUpdateAllStyles = true
      this.hasStyleUpload = true
      setter()
    })
  }

  private whenReady (operation: () => void): void {
    if (this.isDestroyed) return
    if (this.isReady) operation()
    else this.startup.enqueue(operation)
  }

  private view (pixelRatio = this.config.pixelRatio): GraphView {
    const {
      screenSize: [width, height], worldOrigin, transform, hostHoveredPointIndex, hostHoveredLinkIndex,
    } = this.simulation.store
    const { x, y, k } = this.camera.eventTransform
    return {
      width,
      height,
      pixelRatio,
      scale: k,
      x: x + k * (width / 2 - worldOrigin[0]),
      y: y + k * (height / 2 + worldOrigin[1]),
      hoveredPoint: this.config.renderHoveredPointRing ? this.hoveredPoint : undefined,
      hostHoveredPoint: hostHoveredPointIndex,
      hoveredLink: hostHoveredLinkIndex ?? this.hoveredLink,
      pointProjection: { origin: worldOrigin, transform: [transform[0], transform[4], transform[6], transform[7]] },
      styleProgress: this.transition.progress,
      previousPositions: this.positionTransition?.source,
    }
  }

  private resize (): void {
    const canvas = this.canvas
    if (!canvas || this.isDestroyed) return
    const cssWidth = Math.max(1, canvas.clientWidth)
    const cssHeight = Math.max(1, canvas.clientHeight)
    const backingSizeChanged = this.syncDrawingBufferSize(cssWidth, cssHeight)
    if (backingSizeChanged === undefined) return
    if (this.canvasSize?.[0] === cssWidth && this.canvasSize[1] === cssHeight && !backingSizeChanged) return
    const { store } = this.simulation
    this.canvasSize = [cssWidth, cssHeight]
    const center = this.screenToSpacePosition([store.screenSize[0] / 2, store.screenSize[1] / 2])
    const hadSize = store.screenSize[0] > 0
    store.updateScreenSize(cssWidth, cssHeight)
    if (hadSize) this.applyView(this.camera.getTransform(center, this.getZoomLevel()), 0)
    this.requestFrame()
  }

  private syncDrawingBufferSize (cssWidth: number, cssHeight: number): boolean | undefined {
    const canvas = this.canvas
    const device = this.simulation.device
    const context = device?.canvasContext
    // luma clears the canvas context before the asynchronous loss handler runs.
    if (!canvas || !context || device?.isLost) return undefined
    const width = Math.max(1, Math.round(cssWidth * this.config.pixelRatio))
    const height = Math.max(1, Math.round(cssHeight * this.config.pixelRatio))
    const widthChanged = canvas.width !== width
    const heightChanged = canvas.height !== height
    if (widthChanged) canvas.width = width
    if (heightChanged) canvas.height = height
    const [requestedWidth, requestedHeight] = context.getDrawingBufferSize()
    if (widthChanged || heightChanged || requestedWidth !== width || requestedHeight !== height) {
      context.setDrawingBufferSize(width, height)
    }
    return widthChanged || heightChanged
  }

  private updateAttribution (): void {
    this.attribution?.remove()
    if (!this.container || !this.config.attribution) return
    this.attribution = document.createElement('div')
    this.attribution.style.cssText = 'position:absolute;right:0;bottom:0;margin:0.6rem;font-size:0.7rem'
    this.attribution.innerHTML = sanitizeHtml(this.config.attribution, {
      ALLOWED_TAGS: ['a', 'b', 'i', 'em', 'strong', 'span', 'div', 'p', 'br', 'img'],
      ALLOWED_ATTR: ['href', 'target', 'class', 'id', 'style', 'src', 'alt', 'title'],
    })
    this.container.append(this.attribution)
  }

  private requestFrame (): void {
    if (this.isDestroyed || !this.canvas || !this.config.enableRenderLoop || this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      const device = this.simulation.device
      if (this.isDestroyed || !device || device.isLost) return
      // A pointer read joins the same GPU queue. Leave at most one autonomous
      // simulation and draw ahead of it, even when a frame spans many refreshes.
      if (this.isFrameInFlight) {
        this.requestFrame()
        return
      }
      // Let an area read and companion tracked-position read reach their caller
      // before the next costly paint. Continuous input can defer only one refresh.
      if (this.hasRequestedAreaSinceDraw && this.pendingFeedbackReads && !this.hasYieldedForSelection) {
        this.hasYieldedForSelection = true
        this.requestFrame()
        return
      }
      this.hasRequestedAreaSinceDraw = false
      this.hasYieldedForSelection = false
      this.isAutomaticFrame = true
      try { this.renderOneFrame() } finally { this.isAutomaticFrame = false }
      if (this.isDestroyed || device.isLost) return
      const fence = device.createFence()
      this.isFrameInFlight = true
      const release = (): void => {
        fence.destroy()
        this.isFrameInFlight = false
      }
      fence.signaled.then(release, release)
      if (this.hasRendered && this.needsAnotherFrame) this.requestFrame()
    })
  }

  private interruptPositionTransition (): void {
    if (this.transition.isActiveFor(TransitionProperty.Positions)) {
      this.transition.end(true)
      this.positionTransition?.clear()
    }
  }

  private invalidateQueries (): void {
    this.pressPicking?.invalidate()
    this.revision++
    this.fitRequest++
    this.tracker?.setIndices(this.tracker.indices)
    this.labels?.invalidate()
    this.hoverRequest++
  }

  private updateConfig (config: GraphConfig, reset: boolean): void {
    validateConfig(config)
    this.whenReady(() => {
      const previous = { ...this.config }
      if (reset) resetConfigToDefaults(this.config)
      applyConfig(this.config, config, !reset)
      this.config.initialZoomLevel = previous.initialZoomLevel
      this.config.randomSeed = previous.randomSeed
      this.config.attribution = previous.attribution

      const keys = Object.keys(config)
      if (this.container && this.config.showFPSMonitor !== previous.showFPSMonitor) {
        this.fpsMonitor?.destroy()
        this.fpsMonitor = this.config.showFPSMonitor ? new FPSMonitor(null, this.container) : undefined
      }
      if (!reset && keys.length === 1 && keys[0] === showFPSMonitorKey) {
        if (this.fpsMonitor) this.requestFrame()
        return
      }
      // The next area query reads its mode directly. Rebuilding styles here
      // would discard a size transition's displayed value when changing modes.
      if (!reset && keys.length === 1 && keys[0] === pointSelectionModeKey) return
      if (this.canvas) this.updateLinkHoveringEnabled()
      this.hasHoverSceneChanged = true
      this.hoverRequest++
      if (!reset && this.hasRendered && keys.length === 1 && keys[0] === highlightedPointIndicesKey) {
        // Highlights change paint and picking order. The selection footprint stays valid.
        this.renderer?.updatePointHighlights()
        this.requestFrame()
        return
      }

      const enablingSimulation = !previous.enableSimulation && this.config.enableSimulation
      const rebuilding = previous.spaceSize !== this.config.spaceSize || enablingSimulation
      if (rebuilding && (enablingSimulation || this.transition.isPending)) {
        // End the cycle before resolving data so setters in onTransitionEnd join
        // this rebuild. A space change alone leaves a running transition intact.
        this.positionTransition?.clear()
        this.transition.end(true)
        if (this.isDestroyed) return
        this.transition.dequeueAll()
      }
      this.simulation.applyConfigChanges(previous)
      if (this.isDestroyed) return // A simulation lifecycle callback can tear down the graph.
      if (rebuilding) this.hasRendered = !!this.graph.pointsNumber
      if (!reset && keys.every(key => key.startsWith('on') || key.startsWith('simulation'))) {
        this.requestFrame()
        return
      }

      // Applying unrelated config must not consume point or link data queued for the next render.
      if (previous.pointDefaultColor !== this.config.pointDefaultColor) this.graph.updatePointColor()
      if (previous.pointDefaultSize !== this.config.pointDefaultSize) this.graph.updatePointImageSizes()
      if (previous.pointDefaultShape !== this.config.pointDefaultShape) this.graph.updatePointShape()
      if (reset || linkDefaultColorKey in config) this.graph.invalidateLinkDefaultColor()
      if (previous.linkDefaultStyle !== this.config.linkDefaultStyle) this.graph.updateLinkStyles()
      if (previous.linkDefaultArrows !== this.config.linkDefaultArrows) this.graph.updateArrows()
      const defaultsOnly = !reset && this.hasRendered && !this.shouldUpdateAllStyles && keys.length > 0 &&
        keys.every(key => key === pointDefaultColorKey || key === pointDefaultSizeKey)
      const pointChannels = defaultsOnly ? { colors: keys.includes(pointDefaultColorKey), sizes: keys.includes(pointDefaultSizeKey) } : undefined
      const colorOnly = keys.length === 1 && pickPreservingColorKeys.some(key => keys.includes(key))
      const preservePendingPicks = !reset && colorOnly && !this.hasStyleUpload && !this.shouldUpdateAllStyles
      this.renderer?.update({ pointChannels, continueTransition: this.transition.isActive, preservePendingPicks })
      if (!pointChannels || pointChannels.sizes) this.area?.invalidateFootprints()
      if (previous.pixelRatio !== this.config.pixelRatio) {
        if (this.canvas && !this.simulation.ownsDevice) {
          this.simulation.device?.canvasContext?.setProps({ useDevicePixels: this.config.pixelRatio })
        }
        this.resize()
      }
      if (!this.config.enableRenderLoop && this.frame) {
        cancelAnimationFrame(this.frame)
        this.frame = 0
      }
      if (this.canvas) this.canvas.style.touchAction = this.config.enableDrag || this.config.enableZoom ? 'none' : ''
      this.requestFrame()
    })
  }

  private applyView (transform: ZoomTransform, duration: number): void {
    if (!this.canvas) {
      this.camera.applyEventTransform(transform)
      return
    }
    const selection = select<HTMLCanvasElement, undefined>(this.canvas)
    selection.interrupt()
    if (duration > 0) selection.transition().ease(easeQuadInOut).duration(duration).call(this.camera.behavior.transform, transform)
    else selection.call(this.camera.behavior.transform, transform)
  }

  private updateViewAfterTransform (): void {
    this.hasHoverSceneChanged = true
    this.hoverRequest++
    this.requestFrame()
  }

  private fitResult (ids: readonly number[] | undefined, duration: number, padding: number, enableSimulation: boolean): void {
    this.readViewPositions(() => {
      if (this.transition.isActiveFor(TransitionProperty.Positions)) {
        const targets = this.positionTransition?.positionsForFit(ids)
        if (targets) return Promise.resolve(targets)
      }
      return ids ? this.simulation.getPointPositionsByIndicesAsync(ids) : this.simulation.getBoundsAsync()
    }, enableSimulation, xy => this.applyView(this.camera.getTransform(xy, undefined, padding), duration))
  }

  private readViewPositions (
    read: () => Promise<Float32Array | number[] | undefined> | undefined, enableSimulation: boolean, apply: (xy: Float32Array | number[]) => void
  ): void {
    this.whenReady(() => {
      const pending = read()
      if (!pending) return
      const token = ++this.fitRequest
      if (this.canvas) select(this.canvas).interrupt()
      pending.then(positions => {
        if (positions?.length && token === this.fitRequest && !this.isDestroyed) {
          this.camera.shouldEnableSimulationDuringZoomOverride = enableSimulation
          apply(positions)
        }
      }).catch(error => { if (!this.isDestroyed && !this.simulation.device?.isLost) console.error(error) })
    })
  }

  private async selectArea (area: Area): Promise<number[] | null> {
    if ('polygon' in area && area.polygon.length < 3) return []
    const source = this.getPointPositionBuffer()
    if (!source || !this.canvas || this.isDestroyed) return this.isReady ? [] : null
    const revision = this.revision
    this.area ??= new AreaSelection(source.device)
    this.hasRequestedAreaSinceDraw = true
    this.pendingFeedbackReads++
    try {
      const ids = await this.area.select(source.buffer, this.graph, this.config, this.simulation.store, area)
      return this.isDestroyed || this.revision !== revision || source.device.isLost ? null : ids
    } catch (error) {
      if (this.isDestroyed || this.revision !== revision || source.device.isLost) return null
      throw error
    } finally {
      if (--this.pendingFeedbackReads === 0) this.hasRequestedAreaSinceDraw = false
    }
  }

  private reportReadError (error: unknown): void {
    if (!this.isDestroyed && !this.simulation.device?.isLost) console.error(error)
  }

  private sampleLabels (links: boolean): ReadonlyMap<number, [number, number, number]> {
    const source = this.getPointPositionBuffer()
    if (!source || (links && !this.graph.links?.length)) return new Map()
    const { curvedLinks, curvedLinkWeight, curvedLinkSegments, curvedLinkControlPointDistance } = this.config
    const bend = curvedLinks && curvedLinkSegments > 1 ? curvedLinkControlPointDistance * curvedLinkWeight / (1 + curvedLinkWeight) : 0
    const spacing = links ? this.config.linkSamplingDistance : this.config.pointSamplingDistance
    this.labels ??= new LabelSampling(source.device)
    const fallback = links ? defaultConfigValues.linkSamplingDistance : defaultConfigValues.pointSamplingDistance
    return this.labels.sample(source, this.view(), spacing || fallback, links ? this.graph.links : undefined, bend, this.graph.pointRenderOrder)
  }

  private updateLinkHoveringEnabled (): void {
    const { store } = this.simulation
    store.updateLinkHoveringEnabled(this.config)
    if (!store.isLinkHoveringEnabled && this.hoveredLink !== undefined) {
      this.hoveredLink = undefined
      if (this.canvas && this.hoveredPoint === undefined) this.canvas.style.cursor = ''
    }
  }

  private clearHover (event?: MouseEvent): void {
    this.hoverRequest++
    this.applyHover({}, event)
  }

  private async pickAt (pointer: Pair): Promise<PointerHit | null> {
    if (!this.renderer || !this.canvas || this.isDestroyed || this.simulation.device?.isLost) return null
    if (!this.hasRendered) return {}
    const revision = this.revision
    // A submitted pick keeps its link eligibility if the callbacks change during readback.
    const pickLinks = this.simulation.store.isLinkHoveringEnabled
    const view = this.view()
    // Only the pointer's own hover changes the link index used by canvas events.
    // A host hover affects the visible and borrowed-pass draws.
    view.hoveredLink = this.hoveredLink
    const hit = await this.renderer.pick(...pointer, view, pickLinks)
    if (this.isDestroyed || this.simulation.device?.isLost || revision !== this.revision || hit === undefined) return null
    if (hit?.kind === 'point') {
      if (!hit.position.every(Number.isFinite)) return null
      return { point: hit.index, position: hit.position }
    }
    return hit ? { link: hit.index } : {}
  }

  private applyHover ({ point, link, position }: PointerHit, event?: MouseEvent): void {
    const prevPoint = this.hoveredPoint
    const prevLink = this.hoveredLink
    this.hoveredPoint = point
    this.hoveredLink = link
    this.simulation.store.hoveredPoint = point !== undefined && position ? { index: point, position } : undefined
    this.simulation.store.hoveredLinkIndex = link
    if (point === prevPoint && link === prevLink) return
    if (this.canvas) this.canvas.style.cursor = point !== undefined ? this.config.hoveredPointCursor : link !== undefined ? this.config.hoveredLinkCursor : ''
    // Like WebGL, moving directly between two points (or two links) reports
    // the new index. Switching between a point and a link sends out before over.
    if (prevPoint !== undefined && point === undefined) this.config.onPointMouseOut?.(event)
    if (prevLink !== undefined && link === undefined) this.config.onLinkMouseOut?.(event)
    if (point !== undefined && position && prevPoint !== point) {
      this.config.onPointMouseOver?.(point, position, event,
        !!this.config.highlightedPointIndices?.includes(point), !!this.config.outlinedPointIndices?.includes(point))
    }
    if (link !== undefined && prevLink !== link) this.config.onLinkMouseOver?.(link)
    this.requestFrame()
  }

  private onClick (event: MouseEvent): void {
    if (this.shouldSuppressNextClick) {
      this.shouldSuppressNextClick = false
      return
    }
    if (!this.canvas || !this.pressPicking) return
    const pointer = getCanvasPointerPosition(this.canvas, event)
    const click: PendingClick = { event }
    // Start each pick after its gesture dependency. Only callback delivery is ordered.
    this.pendingClicks.push(click)
    this.pressPicking.afterRelease(() => {
      click.revision = this.revision
      return this.pickAt(pointer)
    }).catch(error => {
      this.reportReadError(error)
      return null
    }).then(hit => {
      click.hit = hit
      this.deliverClicks()
    })
  }

  private deliverClicks (): void {
    // Callbacks can queue new clicks. Limit this pass to the current queue length.
    for (let remaining = this.pendingClicks.length; remaining > 0 && this.pendingClicks.length > 0; remaining--) {
      const { event, revision, hit } = this.pendingClicks[0]!
      const stale = revision !== undefined && revision !== this.revision
      if (!stale && hit === undefined) return
      this.pendingClicks.shift()
      if (!hit || stale || this.isDestroyed || this.simulation.device?.isLost) continue
      const { point, link, position } = hit
      try {
        this.config.onClick?.(point, position, event)
        if (point !== undefined && position) this.config.onPointClick?.(point, position, event)
        else if (link !== undefined) this.config.onLinkClick?.(link, event)
        else this.config.onBackgroundClick?.(event)
      } catch (error) { this.reportReadError(error) }
    }
  }

  private async fireContextMenu (event: MouseEvent): Promise<void> {
    // Release can generate a click before the GPU pick resolves.
    this.shouldSuppressNextClick = true
    const { canvas, config } = this
    if (!canvas || !(config.onContextMenu || config.onPointContextMenu || config.onLinkContextMenu || config.onBackgroundContextMenu)) return
    const hit = await this.pickAt(getCanvasPointerPosition(canvas, event))
    if (!hit) return
    const { point, link, position } = hit
    config.onContextMenu?.(point, position, event)
    if (point !== undefined && position) config.onPointContextMenu?.(point, position, event)
    else if (link !== undefined) config.onLinkContextMenu?.(link, event)
    else config.onBackgroundContextMenu?.(event)
  }

  private bindInput (canvas: HTMLCanvasElement): void {
    const options = { signal: this.listeners.signal }
    let cursor: MouseEvent | undefined
    let pointerEvent: MouseEvent | undefined
    let positionVersion: number | undefined
    let lastHover: { request: number; x: number; y: number; link?: number } | undefined
    let picking = false
    let needsPick = false
    // A moving layout can draw again before the readback completes. Keep one
    // read in flight and sample the latest scene once when it finishes.
    const refreshHover = (pointer?: Pair): void => {
      if (!cursor || this.drag.isActive || pressPicking.isPending || this.isDestroyed) return
      if (picking) { needsPick = true; lastHover = undefined; return }
      positionVersion = this.getPointPositionBuffer()?.version
      picking = true
      needsPick = false
      const token = this.hoverRequest
      const event = pointerEvent
      pointerEvent = undefined
      const local = pointer ?? clientToCanvasPosition(canvas, cursor)
      lastHover = { request: token, x: local[0], y: local[1], link: this.hoveredLink }
      this.pickAt(local).then(hit => {
        if (hit && token === this.hoverRequest) this.applyHover(hit, event)
        else lastHover = undefined
      }).catch(error => {
        lastHover = undefined
        this.reportReadError(error)
      }).finally(() => {
        picking = false
        if (needsPick) refreshHover()
      })
    }
    this.refreshHoverAfterDraw = (sceneChanged): void => {
      if (cursor && (sceneChanged || positionVersion !== this.getPointPositionBuffer()?.version)) refreshHover()
    }
    const updateMouseRepulsion = (event: MouseEvent): void => {
      const pointer = event instanceof PointerEvent
      // Native mouse events follow pointer events with integer client coordinates.
      // Also accept a standalone mouse event dispatched by a host.
      if (pointer ? !event.isPrimary : event.isTrusted) return
      if (!(event.buttons & 2) || !this.config.enableRightClickRepulsion) {
        this.mouseRepulsion = undefined
        return
      }
      this.mouseRepulsion = this.screenToSpacePosition(getCanvasPointerPosition(canvas, event))
      this.requestFrame()
    }
    canvas.addEventListener('pointerdown', event => {
      if (event.isPrimary) {
        this.shouldSuppressNextClick = false
        this.longPress.start(event)
      }
      updateMouseRepulsion(event)
    }, options)
    canvas.addEventListener('pointermove', event => {
      updateMouseRepulsion(event)
      if (!event.isPrimary) return
      this.longPress.move(event)
      const hovered = this.simulation.store.hoveredPoint
      this.config.onMouseMove?.(hovered?.index, hovered?.position, event)
    }, options)
    canvas.addEventListener('mousedown', updateMouseRepulsion, options)
    window.addEventListener('pointerup', event => {
      this.longPress.cancel(event.pointerId)
      if (event.isPrimary && !(event.buttons & 2)) this.mouseRepulsion = undefined
    }, options)
    window.addEventListener('pointercancel', event => {
      this.longPress.cancel(event.pointerId)
      if (event.isPrimary) this.mouseRepulsion = undefined
    }, options)
    canvas.addEventListener('pointerleave', event => { this.longPress.cancel(event.pointerId) }, options)
    window.addEventListener('mouseup', () => { this.mouseRepulsion = undefined }, options)
    const leave = (event?: MouseEvent): void => {
      cursor = pointerEvent = undefined
      needsPick = false
      this.mouseRepulsion = undefined
      this.clearHover(event)
    }
    window.addEventListener('blur', () => {
      this.longPress.cancel()
      leave()
      this.simulation.store.isSpaceKeyPressed = false
    }, options)
    window.addEventListener('keydown', event => { if (event.code === 'Space') this.simulation.store.isSpaceKeyPressed = true }, options)
    window.addEventListener('keyup', event => { if (event.code === 'Space') this.simulation.store.isSpaceKeyPressed = false }, options)
    canvas.addEventListener('mousemove', event => {
      updateMouseRepulsion(event)
      cursor = event
      const local = getCanvasPointerPosition(canvas, event)
      // Repeated mouse moves at the same canvas pixel in the same scene share
      // one hover read. Clicks and presses perform their own current-position pick.
      if (lastHover && lastHover.request === this.hoverRequest && lastHover.link === this.hoveredLink &&
        !this.hasHoverSceneChanged && !this.transition.isActive && positionVersion === this.getPointPositionBuffer()?.version) {
        if (lastHover.x === local[0] && lastHover.y === local[1]) return
      }
      this.hoverRequest++
      if (!this.drag.isActive && !pressPicking.isPending) {
        pointerEvent = event
        refreshHover(local)
      }
    }, options)
    canvas.addEventListener('mouseleave', leave, options)
    canvas.addEventListener('click', event => this.onClick(event), options)
    canvas.addEventListener('contextmenu', event => {
      event.preventDefault()
      if (!this.longPress.acceptContextMenu(event)) return
      this.fireContextMenu(event).catch(error => this.reportReadError(error))
    }, options)
    const behavior = this.drag.behavior.container(canvas)
    behavior.filter(event => this.config.enableDrag && !event.ctrlKey && !event.button)
    behavior.on('start.webgpu', event => {
      const index = this.simulation.store.draggingPointIndex
      if (index === undefined) return
      const mouse = this.screenToSpacePosition([event.x, event.y])
      const center = this.simulation.store.hoveredPoint?.position ?? mouse
      this.dragged = { index, pinned: this.isPointPinned(index), offset: [center[0] - mouse[0], center[1] - mouse[1]] }
      this.setPinnedPoint(index, true)
    }).on('drag.webgpu', event => {
      if (this.dragged && pressPicking.canWritePoint) {
        const [x, y] = this.screenToSpacePosition([event.x, event.y])
        this.setPointPosition(this.dragged.index, x + this.dragged.offset[0], y + this.dragged.offset[1])
      }
    }).on('end.webgpu', event => {
      if (this.dragged) this.setPinnedPoint(this.dragged.index, this.dragged.pinned)
      this.dragged = undefined
      if (cursor && event.sourceEvent && 'clientX' in event.sourceEvent) cursor = event.sourceEvent
      this.hasHoverSceneChanged = true
      this.requestFrame()
    })
    this.camera.behavior.on('zoom.webgpu', event => {
      if (this.camera.isApplyingHostTransform) return
      if (event.sourceEvent) this.fitRequest++
      if (cursor && event.sourceEvent && 'clientX' in event.sourceEvent) cursor = event.sourceEvent
      this.updateViewAfterTransform()
    })
    const node = select<HTMLCanvasElement, undefined>(canvas)
    node.call(behavior).call(this.camera.behavior)
    const pressPicking = bindPressPicking(node, {
      signal: this.listeners.signal,
      canDrag: event => this.config.enableDrag && !event.ctrlKey && (!('button' in event) || !event.button) &&
        !this.simulation.store.isSpaceKeyPressed && !this.transition.isActiveFor(TransitionProperty.Positions) &&
        !this.transition.isActiveFor(TransitionProperty.PointSizes),
      pick: async pointer => {
        pointerEvent = undefined
        needsPick = false
        this.hoverRequest++
        const hit = await this.pickAt(pointer)
        if (!hit) return null
        return hit.point !== undefined && hit.position ? { index: hit.point, position: hit.position } : undefined
      },
      requestFrame: () => this.requestFrame(),
      setSubject: point => { this.simulation.store.hoveredPoint = point },
      onError: error => { if (!this.isDestroyed && !this.simulation.device?.isLost) console.error(error) },
    })
    this.pressPicking = pressPicking
    canvas.style.touchAction = this.config.enableDrag || this.config.enableZoom ? 'none' : ''
  }
}
