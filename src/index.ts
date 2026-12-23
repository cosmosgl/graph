import { select, Selection } from 'd3-selection'
import 'd3-transition'
import { easeQuadInOut, easeQuadIn, easeQuadOut } from 'd3-ease'
import { D3ZoomEvent } from 'd3-zoom'
import { D3DragEvent } from 'd3-drag'
import { Device, Framebuffer, type RenderPass } from '@luma.gl/core'

import { applyConfig, validateConfig, hasConfigKey, createDefaultConfig, resetConfigToDefaults, GraphConfigInterface, type GraphConfig } from '@/graph/config'
import { getRgbaColor, getMaxPointSize, readPixels, extractIndicesFromPixels, sanitizeHtml, generateRandomId } from '@/graph/helper'
import { FPSMonitor } from '@/graph/modules/FPSMonitor'
import { GraphData } from '@/graph/modules/GraphData'
import { Lines } from '@/graph/modules/Lines'
import { LongPress } from '@/graph/modules/LongPress'
import { Points } from '@/graph/modules/Points'
import { numberArraysEqual } from '@/graph/modules/Points/picking-utils'
import {
  Store, ALPHA_MIN, MAX_HOVER_DETECTION_DELAY, MIN_MOUSE_MOVEMENT_THRESHOLD, READBACK_WAIT_POLL_MS, READBACK_WAIT_CAP_MS, type Hovered,
} from '@/graph/modules/Store'
import { Transition, TransitionProperty } from '@/graph/modules/Transition'
import { Zoom } from '@/graph/modules/Zoom'
import { Drag } from '@/graph/modules/Drag'
import { GraphSimulation, type PointPositionTexture, type PositionTextureSource } from '@/graph/simulation'
import type { PositionsReadOptions } from '@/graph/simulation'
import type { PointTracker } from '@/graph/modules/Points/point-tracker'
import {
  clientToCanvasPosition, getCanvasPointerPosition, getTrackedCanvasPointerPosition, mapCanvasBitmapPosition,
  trackCanvasPointer, type CanvasPointer,
} from '@/graph/canvas-pointer'
import { resolveGraphDrawOptions, type GraphDrawOptions } from '@/graph/host-rendering'
import { GraphStartupQueue } from '@/graph/graph-startup'
import { getStyleDefaultChanges, StyleDefaultChange } from '@/graph/style-default-changes'
import { recordWebGLDraw } from '@/graph/webgl/host-rendering'
import { AreaSelection } from '@/graph/webgpu/modules/Points/area-selection'
import { applyWebGPUDataUpdates, type WebGPUDataChanges } from '@/graph/webgpu/data-updates'
import type { PositionTransition, PreparedPositionTransition } from '@/graph/webgpu/position-transition'
import { bindPressPicking } from '@/graph/webgpu/press-picking'
import { getWebGPUCanvasBitmapSize, GraphRenderer, type GraphPick, type GraphView, type WebGPUStyleAnimation } from '@/graph/webgpu/renderer'
import { GraphSimulation as WebGPUSimulation, type PointPositionBuffer } from '@/graph/webgpu/simulation'

type SelectionRect = [[number, number], [number, number]]
type SelectionPolygon = [number, number][]
type SelectionArea = { rect: SelectionRect } | { polygon: SelectionPolygon }
type WebGPUSelectionFeedback = { revision: number; pending: number; areaRequested: boolean }
type PointerTarget = GraphPick | 'background'
type PointerAction = 'click' | 'contextmenu'
type PendingWebGPUPointerAction = {
  kind: PointerAction;
  event: MouseEvent;
  revision?: number;
  linkTopologyRevision?: number;
  target?: PointerTarget | 'cancelled';
}
type RightClickPointer = CanvasPointer & { pointerType: string; pointerId?: number }
type WebGPUDragSubject = Hovered & { offset: [number, number]; hoverPointer: CanvasPointer | undefined }
type ZoomEvent = D3ZoomEvent<HTMLCanvasElement, undefined>
type InteractionEvent = ZoomEvent | D3DragEvent<HTMLCanvasElement, undefined, Hovered> | MouseEvent
type WebGPUHoverEvent = PointerEvent | ZoomEvent
type WebGPUHoverRequest = {
  event: WebGPUHoverEvent | undefined;
  position: [number, number] | null;
  view: GraphView;
  geometry: number[];
  layoutRevision: number;
  hoverRevision: number;
  linkRevision: number;
  linkProgress: number;
  positionVersion: number | undefined;
  submitted: boolean;
}

type Engine =
  | { readonly backend: 'webgl'; readonly simulation: GraphSimulation }
  | { readonly backend: 'webgpu'; readonly simulation: WebGPUSimulation }

type InitialFit = { run: () => void; reading: boolean }
type WebGPUTransitionIntent = {
  duration: number;
  positionsChanged: boolean;
  animatePositions: boolean;
  styleAnimation: WebGPUStyleAnimation;
  replacesStyleCycle: boolean;
  retiresPositionCycle: boolean;
}

const webgpuPointTransitions = [
  ['colors', TransitionProperty.PointColors],
  ['sizes', TransitionProperty.PointSizes],
  ['strokeColors', TransitionProperty.PointStrokeColors],
  ['strokeWidths', TransitionProperty.PointStrokeWidths],
] as const

const webgpuLinkTransitions = [
  ['colors', TransitionProperty.LinkColors],
  ['widths', TransitionProperty.LinkWidths],
] as const

class GraphImplementation implements PositionTextureSource {
  /** Current graph configuration. Always fully populated with default values for any unset properties. */
  public config: GraphConfigInterface = createDefaultConfig()
  /** The data model holding the ingested input arrays (owned by the simulation). */
  public readonly graph: GraphData
  /**
   * Resolves after setup and replay of queued calls. Await this before synchronous reads
   * or to handle setup errors and choose a fallback. Async Graph reads wait automatically
   * and reject with the same setup error. They read applied data without calling render().
   */
  public readonly ready: Promise<void>
  /** Whether the graph has completed initialization */
  public isReady = false
  /** WebGPU only. Returns `[]` if the graph is destroyed. */
  public readonly getClusterPositionsAsync?: () => Promise<number[]>
  /**
   * The force simulation behind this graph. It owns the device, the data model,
   * the point positions and the forces. `Graph` adds rendering, the view and
   * user input on top of it.
   *
   * It is the same `GraphSimulation` an app can run on its own. Apps that embed
   * cosmos.gl use it to reach what `Graph` does not expose: the device, the
   * seeded random generator in `store`, and the data model.
   */
  public readonly simulation: GraphSimulation | WebGPUSimulation
  private readonly engine: Engine
  // isReady lets setters run during replay. Reads wait for the entire queue.
  private startup?: GraphStartupQueue = new GraphStartupQueue()
  /** The graph's one tracker, following the set given to `trackPointPositionsByIndices`. */
  private tracker: PointTracker | undefined
  /** Invalidates position, area, and pointer reads on explicit layout edits. */
  private queryRevision = 0
  private webgpuAreaSelection?: AreaSelection
  private webgpuSelectionFeedback?: WebGPUSelectionFeedback
  private hasYieldedForWebGPUSelection = false
  private webgpuRenderer?: GraphRenderer
  private webgpuPositionTransition?: PositionTransition
  private preparingWebGPUPositionCycle?: object
  private preparingWebGPUStyleSource?: object
  private lastWebGPUCanvasView?: GraphView
  private webgpuPanView?: GraphView
  private cameraRevision = 0
  /** The last camera command that reached the canvas or scheduled a transition. */
  private cameraCommandRevision = 0
  private readonly pendingWebGPUPointerActions: PendingWebGPUPointerAction[] = []
  private interactionListeners?: AbortController
  private webgpuPressPicking?: ReturnType<typeof bindPressPicking>
  private webgpuPressSubject?: WebGPUDragSubject
  private webgpuDraggedPoint?: { index: number; pinnedAfterDrag: boolean; offset: [number, number] }
  private webgpuHoverPointer?: CanvasPointer
  private latestWebGPUHover?: WebGPUHoverRequest
  private hasPendingWebGPUHover = false
  private webgpuHoverRevision = 0
  private webgpuLinkHoverRevision = 0
  private hasPendingWebGPUClear = false
  /** Canvas element, assigned asynchronously during device initialization */
  private canvas!: HTMLCanvasElement
  private maxCanvasDimension?: number
  private attributionDivElement: HTMLElement | undefined
  private canvasD3Selection: Selection<HTMLCanvasElement, undefined, null, undefined> | undefined
  private device: Device | undefined
  private requestAnimationFrameId = 0
  /** The timer re-checking a pending copy's fence; `frame()` treats it as a frame scheduled. */
  private readbackWaitTimeoutId = 0
  /** When the hold for a pending copy began; 0 while no frame is held. */
  private readbackWaitStartedAt = 0
  /**
   * Detects canvas element resizes:
   * resize → `_shouldSyncScreenSize` + `requestRender()` → `syncScreenSize()` next frame.
   * The work always runs in-frame, so resizing behaves the same whether the
   * loop was running or idle.
   */
  private resizeObserver: ResizeObserver | undefined
  /** Set by the ResizeObserver; the next frame applies it via syncScreenSize(). */
  private _shouldSyncScreenSize = false
  private rightClickPointer?: RightClickPointer
  private readonly longPress = new LongPress((event, position) => {
    if (this._isDestroyed) return
    // Points can move beneath the pointer during the hold.
    this.findHoveredItem(true)
    this.requestRender()
    this._shouldSuppressNextClick = true
    this.fireContextMenu(event, position)
  }, event => this.engine.backend === 'webgpu' ? getCanvasPointerPosition(this.canvas, event) : undefined)

  /**
   * Set when long-press fires contextmenu (or a browser-dispatched contextmenu
   * handles itself) so the synthesized click that follows the same touch is
   * dropped instead of routed to onPointClick/onBackgroundClick/onLinkClick.
   * Consumed by onClick; also cleared on next pointerdown.
   */
  private _shouldSuppressNextClick = false

  /**
   * Namespaces the listeners this instance registers on `document`. With a
   * shared namespace, instances replace each other's handlers and one
   * instance's destroy() removes another's.
   */
  private readonly _instanceId = generateRandomId()
  /** The simulation's store — shared so both halves observe one engine state. */
  private readonly store: Store
  /** The simulation's position engine — aliased for the render/interaction code. */
  private points: Points | undefined
  private lines: Lines | undefined
  private readonly zoomInstance: Zoom
  private readonly transition: Transition
  private readonly dragInstance: Drag

  private fpsMonitor: FPSMonitor | undefined

  private currentEvent: InteractionEvent | undefined
  /**
   * The value of `_findHoveredItemExecutionCount` is incremented by 1 on each animation frame.
   * When the counter reaches MAX_HOVER_DETECTION_DELAY (default 4), it is reset to 0 and hover detection runs.
   */
  private _findHoveredItemExecutionCount = 0
  /**
   * If no pointer is over the Canvas, hover detection will not be executed.
   */
  private _isPointerOnCanvas = false
  /**
   * Last mouse position for detecting significant mouse movement
   */
  private _lastMouseX = 0
  private _lastMouseY = 0
  /**
   * Last checked mouse position for hover detection
   */
  private _lastCheckedMouseX = 0
  private _lastCheckedMouseY = 0
  /**
   * Force hover detection on next frame, bypassing mouse movement check.
   * Set when scene changes but mouse stays still (after simulation or zoom ends).
   */
  private _shouldForceHoverDetection = false
  /**
   * View transform the picking buffer was last validated against; a change
   * (zoom, resize) marks the buffer stale (see updatePickingBufferStaleness).
   */
  private _lastPickingMatrix: number[] = []
  /**
   * After setting data and render graph at a first time, the fit logic will run
   * */
  private _isFirstRenderAfterInit = true
  private _fitViewOnInitTimeoutID: number | undefined
  private pendingInitialFit?: InitialFit

  // Render-side update flags; the simulation tracks its own (positions, sizes,
  // forces, clusters) and applies them in applyDataUpdates().
  private isPointColorUpdateNeeded = false
  private isPointSizeUpdateNeeded = false
  private isPointStrokeColorUpdateNeeded = false
  private isPointRingColorUpdateNeeded = false
  private isPointStrokeWidthUpdateNeeded = false
  private isPointShapeUpdateNeeded = false
  private isPointImageIndicesUpdateNeeded = false
  private isPointRenderOrderUpdateNeeded = false
  private isLinksUpdateNeeded = false
  private isLinkColorUpdateNeeded = false
  private isLinkWidthUpdateNeeded = false
  private isLinkArrowUpdateNeeded = false
  private isLinkStyleUpdateNeeded = false
  private isPointImageSizesUpdateNeeded = false

  private _isDestroyed = false

  /**
   * Simulation-only instance (constructed without a `div`): owns no canvas, installs
   * no input handlers, and leaves frame scheduling and any canvas to the host.
   */
  private readonly _isHeadless: boolean

  /**
   * Create a new Graph instance.
   * @param div - Container element for the graph canvas. Pass `null` (or `undefined`)
   *   to create a **headless** simulation-only instance: no canvas is adopted or
   *   reparented, no input listeners are installed, and the host schedules frames.
   *   Drive the simulation with `step()` and read positions with
   *   `getPointPositionsAsync()`. For headless WebGPU area
   *   queries, supply a viewport and camera via `setViewTransform()`. Canvas zoom
   *   and fit are inert in headless mode, and transitions snap to their targets.
   * @param options - Optional configuration and backend selection. Unset properties use default values.
   */
  public constructor (
    div: HTMLDivElement | null | undefined,
    options?: GraphConfig & { webgpu?: boolean },
    devicePromise?: Promise<Device>
  ) {
    let useWebGPU = false
    if (options && 'webgpu' in options) {
      const { webgpu, ...config } = options
      useWebGPU = webgpu === true
      applyConfig(this.config, config)
    } else if (options) {
      applyConfig(this.config, options)
    }
    if (useWebGPU && new.target !== GraphImplementation) {
      throw new Error('WebGPU selection requires constructing Graph directly.')
    }
    this._isHeadless = !div
    const webgpuCanvas = useWebGPU && div && !devicePromise ? document.createElement('canvas') : undefined

    // The simulation owns the device, the data model, and the position engine.
    // Graph shares its config object with it so setConfig() reaches both halves,
    // and aliases the simulation's store/data for the render/interaction code.
    this.engine = useWebGPU
      ? {
        backend: 'webgpu',
        simulation: new WebGPUSimulation(undefined, devicePromise, this.config, webgpuCanvas, {
          onDeviceLost: (): void => this.destroy(),
          onPositionEdit: (index, record): void => {
            this.webgpuPositionTransition?.edit(index, record)
            this.queryRevision++
            this.cameraRevision++
          },
          onDataApplied: (positionsChanged, topologyChanged, rendererPrepared): void => {
            if (!rendererPrepared) this.webgpuRenderer?.invalidatePackedPointStyles()
            this.webgpuAreaSelection?.invalidateFootprints()
            if (positionsChanged) {
              this.webgpuRenderer?.invalidateLabelPositions()
              this.cameraRevision++
            }
            if (positionsChanged || topologyChanged) {
              this.queryRevision++
              this.webgpuPressSubject = undefined
              this.webgpuPanView = undefined
              if (positionsChanged && !rendererPrepared && this.webgpuPositionTransition?.activeCycle) {
                // The standalone simulation has already replaced the live positions.
                this.webgpuPositionTransition.clear()
                this.transition.end(true)
                if (this._isDestroyed || this.webgpuPositionTransition.activeCycle) return
              }
              // A Graph upload prepares its transition before cancelling the old pan.
              if (!positionsChanged || !rendererPrepared) this.webgpuPressPicking?.cancel()
            }
          },
        }),
      }
      : { backend: 'webgl', simulation: new GraphSimulation(undefined, devicePromise, this.config) }
    this.simulation = this.engine.simulation
    this.store = this.simulation.store
    this.graph = this.simulation.data
    if (this.engine.backend === 'webgpu') {
      const { simulation } = this.engine
      const readClusters = (): Promise<number[]> => {
        if (this._isDestroyed || !this.device || this.device.isLost) return Promise.resolve([])
        return simulation.getClusterPositionsAsync()
      }
      this.getClusterPositionsAsync = (): Promise<number[]> => this.startup
        ? this.startup.waitForReady(this.ready).then(readClusters)
        : readClusters()
    }
    this.zoomInstance = new Zoom(this.store, this.config, (): void => { this.cancelPendingCameraRequests() })
    this.transition = new Transition(this.config)
    this.dragInstance = new Drag(this.store, this.config, this.transition,
      useWebGPU ? (): Hovered | undefined => this.webgpuPressSubject : undefined)

    this.ready = this.simulation.ready.then(async () => {
      const device = this.simulation.device
      if (this._isDestroyed || !device) {
        this.startup?.clear()
        this.startup = undefined
        return
      }

      this.device = device

      // Headless: leave the device's canvas context, DOM, and input untouched —
      // the host owns them. The simulation already did the space-size bookkeeping.
      if (!this._isHeadless) {
        const deviceCanvasContext = this.validateDevice(device)
        if (device.type === 'webgpu') this.maxCanvasDimension = device.limits.maxTextureDimension2D

        // If external device was provided, sync its useDevicePixels with config.pixelRatio
        if (devicePromise) {
          deviceCanvasContext.setProps({ useDevicePixels: this.config.pixelRatio })
        }

        this.store.div = div as HTMLDivElement
        const deviceCanvas = deviceCanvasContext.canvas as HTMLCanvasElement
        this.canvas = deviceCanvas
        // Ensure canvas is in the div
        if (deviceCanvas.parentNode !== this.store.div) {
          if (deviceCanvas.parentNode) {
            deviceCanvas.parentNode.removeChild(deviceCanvas)
          }
          this.store.div.appendChild(deviceCanvas)
        }
        this.addAttribution()
        deviceCanvas.style.width = '100%'
        deviceCanvas.style.height = '100%'
        this.updateCanvasTouchAction()

        // Wait for luma's first canvas measurement — but never wait longer than 500 ms.
        // With autoResize, luma sizes the drawing buffer from a ResizeObserver, which
        // reports after the current frame's rAF callbacks. Waiting avoids drawing the
        // first WebGL frame into a CSS-stretched default 300×150 buffer. The timeout
        // keeps init going for hidden containers, where the observer can stay silent.
        await Promise.race([
          deviceCanvasContext.initialized,
          new Promise<void>(resolve => { setTimeout(resolve, 500) }),
        ])
        if (this._isDestroyed) return

        // This observer flags the screen-size sync and wakes the loop.
        if (typeof ResizeObserver !== 'undefined') {
          this.resizeObserver = new ResizeObserver(() => {
            this._shouldSyncScreenSize = true
            this.requestRender()
          })
          this.resizeObserver.observe(this.canvas)
        }
      }

      if (!this._isHeadless) this.initInteractions()

      if (this.engine.backend === 'webgl') {
        this.points = this.engine.simulation.points
        // Frames issue and collect the non-blocking copies. An idle loop would never run one,
        // so a read taken outside a frame (a timer, a button) asks for it here. Without a loop
        // of its own no frame can be promised, and the read issues its copy itself.
        if (this.points) {
          this.points.transition = this.transition
          this.points.requestTick = (): boolean => {
            if (this._isHeadless || !this.config.enableRenderLoop) return false
            this.requestRender()
            return true
          }
        }
        this.lines = new Lines(device, this.config, this.store, this.graph, this.points)
      } else {
        if (device.isLost) throw new Error('Cannot initialize Cosmos on a lost WebGPU device.')
        const { simulation } = this.engine
        this.webgpuRenderer = new GraphRenderer(device, this.graph, this.config, () => simulation.getPointPositionBuffer(), {
          ownsCanvas: !this._isHeadless && simulation.ownsDevice,
          trackSizes: !this._isHeadless,
        })
      }

      this.updateBackgroundColor()
      this.store.setHoveredPointRingColor(this.config.hoveredPointRingColor)
      this.store.setFocusedPointRingColor(this.config.focusedPointRingColor)
      if (this.config.focusedPointIndex !== undefined) {
        this.store.setFocusedPoint(this.config.focusedPointIndex)
      }
      this.store.setGreyoutPointColor(this.config.pointGreyoutColor)
      this.store.setOutlinedPointRingColor(this.config.outlinedPointRingColor)
      this.store.setPointDefaultStrokeColor(this.config.pointDefaultStrokeColor)
      this.store.setHoveredLinkColor(this.config.hoveredLinkColor)

      this.store.updateLinkHoveringEnabled(this.config)
      this.updateFPSMonitor()

      this.isReady = true
      // Zoom level 1 means no zoom (100% scale). defaultConfigValues.initialZoomLevel is undefined,
      // so we fall back to 1 here as the neutral zoom level when no initial zoom is configured.
      this.setZoomLevel(this.config.initialZoomLevel ?? 1)
      this.startup?.replay()
      this.startup = undefined
    })
      .catch(error => {
        // Detach the queue so destroy() leaves waiting reads to reject with ready.
        this.startup = undefined
        this.destroy()
        this.device = undefined
        console.error('Device initialization failed:', error)
        throw error
      })
  }

  /** The graphics backend selected at construction. */
  public get backend (): 'webgl' | 'webgpu' {
    // Graph.prototype exposes the default label before any engine is selected.
    return this.engine?.backend ?? 'webgl'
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

  /**
   * The maximum point size.
   * This value is the maximum size of the `gl.POINTS` primitive that WebGL can render on the user's hardware.
   */
  public get maxPointSize (): number {
    if (this._isDestroyed) return 0
    return this.store.maxPointSize
  }

  private get webglSimulation (): GraphSimulation {
    const { engine } = this
    if (engine.backend !== 'webgl') {
      throw new Error('This operation requires the WebGL simulation.')
    }
    return engine.simulation
  }

  /** One scale for both axes keeps the bitmap, shaders and pointer coordinates in sync. */
  private get canvasPixelRatio (): number {
    const { pixelRatio } = this.config
    if (this.maxCanvasDimension === undefined) return pixelRatio
    const [width, height] = this.store.screenSize
    return Math.min(pixelRatio, this.maxCanvasDimension / Math.max(width, height))
  }

  /** Queued setters on Graph or its simulation, including edits from callbacks. */
  private get hasPendingData (): boolean {
    return this.simulation.hasPendingData || this.isPointRingColorUpdateNeeded || this.isPointColorUpdateNeeded ||
      this.isPointSizeUpdateNeeded || this.isPointStrokeColorUpdateNeeded || this.isPointStrokeWidthUpdateNeeded ||
      this.isPointShapeUpdateNeeded || this.isPointImageIndicesUpdateNeeded || this.isPointImageSizesUpdateNeeded ||
      this.isPointRenderOrderUpdateNeeded || this.isLinksUpdateNeeded || this.isLinkColorUpdateNeeded ||
      this.isLinkWidthUpdateNeeded || this.isLinkArrowUpdateNeeded || this.isLinkStyleUpdateNeeded
  }

  private get hasActiveLinkStyleTransition (): boolean {
    return webgpuLinkTransitions.some(([, property]) => this.transition.isActiveFor(property))
  }

  private get hasActiveWebGPUStyleTransition (): boolean {
    return this.hasActiveLinkStyleTransition || webgpuPointTransitions.some(([, property]) => this.transition.isActiveFor(property))
  }

  private get isPreparingWebGPUStyles (): boolean {
    const source = this.webgpuRenderer?.styleTransitionSource
    return !!source && source === this.preparingWebGPUStyleSource
  }

  /**
   * Apply a new configuration. Changes take effect immediately.
   *
   * **Important:** Every call fully resets the configuration to defaults first,
   * then applies the provided values on top. Properties not included in `config`
   * will revert to their default values — they are not preserved from the previous call.
   *
   * @param config - Configuration object. Only include the properties you want to set.
   */
  public setConfig (config: GraphConfig): void {
    if (this._isDestroyed) return

    // Before the device gate: a bad value throws here, not from the queued call
    validateConfig(config)
    if (this.ensureDevice(() => this.setConfig(config))) return
    const prevConfig = { ...this.config }
    resetConfigToDefaults(this.config)
    applyConfig(this.config, config)
    this.preserveInitOnlyFields(prevConfig)
    this.graph.invalidateLinkDefaultColor()
    if (this.lines) this.lines.isLinkIndexBufferStale = true
    this.updateStateFromConfig(prevConfig, config)
  }

  /**
   * Partially updates the graph configuration. Only the provided properties
   * will be changed; all other properties retain their current values.
   *
   * Properties set to `undefined` will be reset to their default values.
   *
   * @param config - A partial configuration object with the properties to update.
   */
  public setConfigPartial (config: GraphConfig): void {
    if (this._isDestroyed) return

    validateConfig(config)
    if (this.ensureDevice(() => this.setConfigPartial(config))) return
    const prevConfig = { ...this.config }
    applyConfig(this.config, config, true)
    this.preserveInitOnlyFields(prevConfig)
    if (hasConfigKey(config, 'linkDefaultColor')) {
      this.graph.invalidateLinkDefaultColor()
      if (this.lines) this.lines.isLinkIndexBufferStale = true
    }
    this.updateStateFromConfig(prevConfig, config)
  }

  /**
   * Sets the positions for the graph points.
   *
   * @param {Float32Array} pointPositions - A Float32Array representing the positions of points in the format [x1, y1, x2, y2, ..., xn, yn],
   * where `n` is the index of the point.
   * Example: `new Float32Array([1, 2, 3, 4, 5, 6])` sets the first point to (1, 2), the second point to (3, 4), and so on.
   * @param {boolean | undefined} dontRescale - For this call only, don't rescale the points.
   *   - `true`: Don't rescale.
   *   - `false` or `undefined` (default): Use the behavior defined by `config.rescalePositions`.
   * @note When `render()` rescales positions, WebGL2 writes the transformed coordinates into the
   * submitted array. WebGPU preserves the original coordinates. To keep the originals on either
   * renderer, pass `graph.setPointPositions(positions.slice())`.
   * @note If `transitionDuration > 0` and the simulation is running, the simulation is automatically
   * paused for the transition and remains paused afterwards. Call `unpause()` to resume it.
   * @note A point whose position is `NaN` (either coordinate) is treated as **absent**: it fades out in place while every
   * other point keeps its index and on-screen position (no array compaction, no slide). Set a point to
   * `NaN` to remove it, and back to a real position to add one — both animate. By default an absent point
   * fades to nothing; pass per-point `setPointSizes` / `setPointColors` to customize the exit look.
   * Absent points are excluded from the force layout, so this is safe with the simulation on or off.
   * cosmos.gl does not auto-compact the gaps — drop them yourself and snap the renumber with
   * `render(undefined, 0)`.
   * @note Positions are not bounded by `spaceSize`, but they are finite: a coordinate of
   * `±Infinity` is placed on the matching edge of the `[0, spaceSize]` square (`0` or
   * `spaceSize`). The infinite value in the input array is left as it is.
   */
  public setPointPositions (pointPositions: Float32Array, dontRescale?: boolean | undefined): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.setPointPositions(pointPositions, dontRescale))) return
    this.queryRevision++
    // The simulation ingests the array and marks its own update flags
    // (positions, sizes, forces, clusters)
    this.simulation.setPointPositions(pointPositions, dontRescale)
    if (this.engine.backend === 'webgpu') return
    const currentPositionTexture = this.points?.currentPositionTexture
    if (this.graph.pointsNumber && currentPositionTexture && !currentPositionTexture.destroyed) {
      // Only positions: the exit/enter fade of default-valued (NaN) channels is
      // driven by the exit ramp in the draw shader, so no size/color transition is
      // needed for a removal — and hover picking stays live during the fade.
      this.transition.queue(TransitionProperty.Positions)
    }
    // Links related texture depends on point positions, so we need to update it
    this.isLinksUpdateNeeded = true
    // Point related textures depend on point positions length, so we need to update them
    this.isPointColorUpdateNeeded = true
    this.isPointStrokeColorUpdateNeeded = true
    this.isPointStrokeWidthUpdateNeeded = true
    this.isPointShapeUpdateNeeded = true
    this.isPointImageIndicesUpdateNeeded = true
    this.isPointImageSizesUpdateNeeded = true
  }

  /**
   * Sets the colors for the graph points.
   *
   * @param {Float32Array} pointColors - A Float32Array representing the colors of points in the format [r1, g1, b1, a1, r2, g2, b2, a2, ..., rn, gn, bn, an],
   * where each color is represented in RGBA format.
   * Example: `new Float32Array([1, 0, 0, 1, 0, 1, 0, 1])` sets the first point to red and the second point to green.
   * An array whose length does not match the point count is ignored: every channel then
   * resolves as `NaN` does (see the note). Pass an empty array to go back to the defaults.
   * @note A `NaN` channel resolves to the config default for a normal point, or to the exit default
   * (transparent) for an **absent** point (one whose position is `NaN`) — letting you control how a
   * removed point fades out (see `setPointPositions`).
   * On the next `render()` the change animates (`transitionDuration`), or applies at once, without
   * animation, on a config change that rebuilds (`spaceSize`, `enableSimulation`).
   */
  public setPointColors (pointColors: Float32Array): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.setPointColors(pointColors))) return
    this.graph.inputPointColors = pointColors
    this.isPointColorUpdateNeeded = true
    if (this.engine.backend === 'webgl') this.transition.queue(TransitionProperty.PointColors)
  }

  /**
   * Gets the current colors of the graph points, with `NaN` channels
   * resolved to the config default (or the exit default for an absent point).
   *
   * @returns {Float32Array} A **new** Float32Array (a snapshot — safe to mutate, computed on
   * each call) of point colors in the format [r1, g1, b1, a1, r2, g2, b2, a2, ..., rn, gn, bn, an],
   * where each color is in RGBA format. Returns an empty Float32Array if no point colors are set.
   */
  public getPointColors (): Float32Array {
    if (this._isDestroyed) return new Float32Array()
    if (this.graph.pointColors === undefined || this.graph.pointsNumber === undefined) return new Float32Array()
    // Resolve on demand into a fresh array: internally colors stay raw (NaN =
    // "use the default"), and the caller's input array is never modified.
    const resolved = new Float32Array(this.graph.pointsNumber * 4)
    for (let i = 0; i < this.graph.pointsNumber; i++) {
      for (let channel = 0; channel < 4; channel++) {
        resolved[i * 4 + channel] = this.graph.getResolvedPointColorChannel(i, channel)
      }
    }
    return resolved
  }

  /**
   * Sets the sizes for the graph points.
   *
   * @param {Float32Array} pointSizes - A Float32Array representing the sizes of points in the format [size1, size2, ..., sizen],
   * where `n` is the index of the point.
   * Example: `new Float32Array([10, 20, 30])` sets the first point to size 10, the second point to size 20, and the third point to size 30.
   * An array whose length does not match the point count is ignored: every size then
   * resolves as `NaN` does (see the note). Pass an empty array to go back to the defaults.
   * @note A `NaN` size resolves to the config default for a normal point, or to the exit default (`0`)
   * for an **absent** point (one whose position is `NaN`) — letting you control how a removed point
   * fades out (see `setPointPositions`).
   * On the next `render()` the change animates (`transitionDuration`), or applies at once, without
   * animation, on a config change that rebuilds (`spaceSize`, `enableSimulation`).
   */
  public setPointSizes (pointSizes: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointSizes(pointSizes))) return
    // Sizes are a simulation channel too: the collision force derives radii from them
    this.simulation.setPointSizes(pointSizes)
    // Image sizes default to a copy of point sizes, so they follow this change.
    this.isPointImageSizesUpdateNeeded = true
    if (this.engine.backend === 'webgl') this.transition.queue(TransitionProperty.PointSizes)
    else this.isPointSizeUpdateNeeded = true
  }

  /**
   * Sets outer-ring colors: RGBA in 0..1, four values per point, aligned with positions.
   * Any NaN channel falls back to outlinedPointRingColor for that entire point.
   * Rings appear only for outlinedPointIndices. Call render() to apply; ring colors apply immediately without a transition.
   * An array whose length differs from four times the point count uses the default everywhere.
   */
  public setPointRingColors (colors: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointRingColors(colors))) return
    this.graph.inputPointRingColors = colors
    this.isPointRingColorUpdateNeeded = true
  }

  /**
   * Sets per-point stroke colors — the thin band along the inside edge of each point
   * (see `pointDefaultStrokeWidth`).
   *
   * @param {Float32Array} pointStrokeColors - RGBA per point in 0..1, `[r1, g1, b1, a1, r2, g2, b2, a2, ...]`,
   * aligned to the point index space. A `NaN` channel means "use `pointDefaultStrokeColor`" for that
   * point — so a few points can carry an explicit color while the rest follow the default, be it a color
   * or a derived shade.
   * Alpha is the stroke's opacity over the fill; the point's own alpha applies to the whole point, stroke
   * included. Greyed-out points always get the derived shade of
   * their greyed fill.
   * Example: `new Float32Array([1, 1, 1, 1, NaN, NaN, NaN, NaN])` strokes the first point white and leaves the second on the default.
   * On the next `render()` the change animates like point colors do (`transitionDuration`), or applies
   * at once, without animation, on a config change that rebuilds (`spaceSize`, `enableSimulation`).
   */
  public setPointStrokeColors (pointStrokeColors: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointStrokeColors(pointStrokeColors))) return
    this.graph.inputPointStrokeColors = pointStrokeColors
    this.isPointStrokeColorUpdateNeeded = true
    // Its own transition property: riding `PointColors` would start a fill transition
    // from the fill's source buffer, which holds the colors before the *last fill change*,
    // not the current ones — the fills would replay an old transition. Nothing to animate
    // while no point can have a stroke.
    if (this.engine.backend === 'webgl' && this.graph.hasPointStroke) this.transition.queue(TransitionProperty.PointStrokeColors)
  }

  /**
   * Sets per-point stroke widths, in CSS pixels.
   *
   * @param {Float32Array} pointStrokeWidths - One width per point, `[w1, w2, ...]`, aligned to the point index space.
   * A `NaN` means "use `pointDefaultStrokeWidth`" for that point; `0` draws no stroke. On a point too small
   * for its stroke the band narrows to half the point's depth, so some fill always shows.
   * Example: `new Float32Array([2, NaN, 0])` gives the first point a 2 px stroke, keeps the default on the second, and none on the third.
   * On the next `render()` the change animates like point sizes do (`transitionDuration`), or applies
   * at once, without animation, on a config change that rebuilds (`spaceSize`, `enableSimulation`).
   */
  public setPointStrokeWidths (pointStrokeWidths: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointStrokeWidths(pointStrokeWidths))) return
    const hadStroke = this.graph.hasPointStroke
    this.graph.inputPointStrokeWidths = pointStrokeWidths
    this.isPointStrokeWidthUpdateNeeded = true
    // See setPointStrokeColors. A stroke that is going away animates out too.
    if (this.engine.backend === 'webgl') {
      this.graph.hasPositiveStrokeWidth = pointStrokeWidths.some(width => width > 0)
      if (hadStroke || this.graph.hasPointStroke) this.transition.queue(TransitionProperty.PointStrokeWidths)
    }
  }

  /**
   * Sets the shapes for the graph points.
   *
   * @param {Float32Array} pointShapes - A Float32Array representing the shapes of points in the format [shape1, shape2, ..., shapen],
   * where `n` is the index of the point and each shape value corresponds to a PointShape enum:
   * 0 = Circle, 1 = Square, 2 = Triangle, 3 = Diamond, 4 = Pentagon, 5 = Hexagon, 6 = Star, 7 = Cross, 8 = None.
   * Example: `new Float32Array([0, 1, 2])` sets the first point to Circle, the second point to Square, and the third point to Triangle.
   * Images are rendered above shapes.
   */
  public setPointShapes (pointShapes: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointShapes(pointShapes))) return
    this.graph.inputPointShapes = pointShapes
    this.isPointShapeUpdateNeeded = true
  }

  /**
   * Sets the images for the graph points using ImageData objects.
   * Images are rendered above shapes.
   * To use images, provide image indices via setPointImageIndices().
   * A list whose images all have zero width or height cannot be packed into an atlas: it is
   * rejected with a console warning and the previous images stay in use.
   *
   * @param {ImageData[]} imageDataArray - Array of ImageData objects to use as point images.
   * Example: `setImageData([imageData1, imageData2, imageData3])`
   */
  public setImageData (imageDataArray: ImageData[]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setImageData(imageDataArray))) return
    const previousImageData = this.graph.inputImageData
    if (this.engine.backend === 'webgpu') {
      if (!this.webgpuRenderer!.setImageData(imageDataArray)) return
      this.webgpuHoverRevision++
      if (imageDataArray.length !== (previousImageData?.length ?? 0)) this.webgpuAreaSelection?.invalidateFootprints()
    } else {
      this.graph.inputImageData = imageDataArray
      // Keep selection footprints on the image list accepted by the atlas.
      if (this.points?.createAtlas() === false) this.graph.inputImageData = previousImageData
    }
    this.requestRender()
  }

  /**
   * Sets which image each point should use from the images array.
   * Images are rendered above shapes.
   *
   * @param {Float32Array} imageIndices - A Float32Array representing which image each point uses in the format [index1, index2, ..., indexn],
   * where `n` is the index of the point and each value is an index into the images array provided to `setImageData`.
   * Example: `new Float32Array([0, 1, 0])` sets the first point to use image 0, second point to use image 1, third point to use image 0.
   */
  public setPointImageIndices (imageIndices: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointImageIndices(imageIndices))) return
    this.graph.inputPointImageIndices = imageIndices
    this.isPointImageIndicesUpdateNeeded = true
  }

  /**
   * Sets the sizes for the point images.
   *
   * @param {Float32Array} imageSizes - A Float32Array representing the sizes of point images in the format [size1, size2, ..., sizen],
   * where `n` is the index of the point.
   * Example: `new Float32Array([10, 20, 30])` sets the first image to size 10, the second image to size 20, and the third image to size 30.
   * @note A size counts only for a point that draws an image (see `setPointImageIndices`); for any other point it is kept but ignored.
   */
  public setPointImageSizes (imageSizes: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointImageSizes(imageSizes))) return
    this.graph.inputPointImageSizes = imageSizes
    this.isPointImageSizesUpdateNeeded = true
  }

  /**
   * Sets the order in which points are drawn, from back to front: a point listed later is
   * drawn on top of the points listed before it. By default points draw in index order,
   * so a higher index is drawn on top.
   *
   * @param {ArrayLike<number> | null} order - Point indices from back to front, as a `number[]`
   * or any typed array (e.g. a `Uint32Array`). The list may name only some points: they are
   * drawn on top in the listed order, and every point left out is drawn underneath them in
   * index order. An index listed more than once takes its last position; values that aren't
   * point indices are ignored. Pass `null` or `[]` to restore index order.
   * Example: `graph.setPointRenderOrder([7])` brings point 7 to the front and leaves the rest in
   * index order; `graph.setPointRenderOrder([7, 2])` draws point 2 on top and point 7 just below it.
   * @note Only the drawing order changes: point indices, the simulation and every other
   * per-point array keep their meaning. Hover and click picking, and a host's pick pass
   * (`drawToRenderPass` with `picking`), follow the render order, so the
   * point on top is the one they report. While `highlightedPointIndices` is set, highlighted points
   * still draw (and pick) above greyed-out ones; the order applies within each group. Label sampling
   * (`getSampledPoints`) follows the render order only and gives highlighted points no priority.
   * The order is kept across `setPointPositions` calls and re-resolved against the current
   * point count: an index beyond it is ignored while it is out of range. The change takes
   * effect on the next `render()` call and does not animate.
   */
  public setPointRenderOrder (order: ArrayLike<number> | null): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointRenderOrder(order))) return
    this.graph.inputPointRenderOrder = order ?? undefined
    this.isPointRenderOrderUpdateNeeded = true
  }

  /**
   * Gets the current sizes of the graph points, with `NaN` sizes
   * resolved to the config default (or the exit default for an absent point).
   * While point sizes transition, these are the targets; `getPointRadiusByIndex` moves with them.
   *
   * @returns {Float32Array} A **new** Float32Array (a snapshot — safe to mutate, computed on
   * each call) of point sizes in the format [size1, size2, ..., sizen],
   * where `n` is the index of the point. Returns an empty Float32Array if no point sizes are set.
   */
  public getPointSizes (): Float32Array {
    if (this._isDestroyed) return new Float32Array()
    if (this.graph.pointSizes === undefined || this.graph.pointsNumber === undefined) return new Float32Array()
    // Resolve on demand into a fresh array — see getPointColors.
    const resolved = new Float32Array(this.graph.pointsNumber)
    for (let i = 0; i < this.graph.pointsNumber; i++) {
      resolved[i] = this.graph.getResolvedPointSize(i)
    }
    return resolved
  }

  /**
   * Sets the links for the graph.
   *
   * @param {Float32Array | Uint32Array} links - The links between points in the format
   * [source1, target1, source2, target2, ..., sourcen, targetn], where `source` and `target`
   * are the indices of the points being linked.
   * Example: `new Float32Array([0, 1, 1, 2])` creates a link from point 0 to point 1 and another link from point 1 to point 2.
   * A `Float32Array` holds every integer only up to 16,777,216 (2^24): above that, indices are
   * rounded to a neighbouring integer and links attach to the wrong points. Pass a `Uint32Array`
   * for graphs with more points than that; it is kept as is, without a copy.
   */
  public setLinks (links: Float32Array | Uint32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinks(links))) return
    this.queryRevision++
    // The simulation ingests the array and marks the link-force rebuild
    this.simulation.setLinks(links)
    if (this.engine.backend === 'webgpu') return
    this.isLinksUpdateNeeded = true
    // Links related texture depends on links length, so we need to update it
    this.isLinkColorUpdateNeeded = true
    this.isLinkWidthUpdateNeeded = true
    // Arrow modes depend on the link count and overrides, never on the endpoints.
    if (links.length !== this.graph.links?.length) this.isLinkArrowUpdateNeeded = true
    this.isLinkStyleUpdateNeeded = true
  }

  /**
   * Sets the colors for the graph links.
   *
   * @param {Float32Array} linkColors - A Float32Array representing the colors of links in the format [r1, g1, b1, a1, r2, g2, b2, a2, ..., rn, gn, bn, an],
   * where each color is in RGBA format.
   * Example: `new Float32Array([1, 0, 0, 1, 0, 1, 0, 1])` sets the first link to red and the second link to green.
   * A `NaN` channel uses the matching channel of `config.linkDefaultColor`; the input array is
   * retained verbatim and is never filled or otherwise edited by the graph.
   * An array whose length does not match the link count is ignored: every link draws
   * `config.linkDefaultColor`. Pass an empty array to go back to the default.
   * On the next `render()` the change animates (`transitionDuration`), or applies at once, without
   * animation, on a config change that rebuilds (`spaceSize`, `enableSimulation`).
   */
  public setLinkColors (linkColors: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkColors(linkColors))) return
    this.graph.inputLinkColors = linkColors
    this.isLinkColorUpdateNeeded = true
    if (this.engine.backend === 'webgl') this.transition.queue(TransitionProperty.LinkColors)
  }

  /**
   * Gets the resolved target colors of the graph links.
   *
   * Returns a new snapshot. `NaN` channels in the array passed to `setLinkColors`
   * are replaced with the matching channels of `config.linkDefaultColor`; neither
   * the snapshot nor default resolution modifies the caller's array.
   *
   * @returns {Float32Array} A Float32Array representing the colors of links in the format [r1, g1, b1, a1, r2, g2, b2, a2, ..., rn, gn, bn, an],
   * where each color is in RGBA format. Returns an empty Float32Array if there are no links.
   */
  public getLinkColors (): Float32Array {
    if (this._isDestroyed) return new Float32Array()
    const colors = this.graph.linkColors
    if (!colors) return new Float32Array()
    const resolved = new Float32Array(colors.length)
    for (let i = 0; i < colors.length; i++) resolved[i] = this.graph.getResolvedLinkColorChannel(Math.floor(i / 4), i % 4)
    return resolved
  }

  /**
   * Sets the widths for the graph links.
   *
   * @param {Float32Array} linkWidths - A Float32Array representing the widths of links in the format [width1, width2, ..., widthn],
   * where `n` is the index of the link.
   * Example: `new Float32Array([1, 2, 3])` sets the first link to width 1, the second link to width 2, and the third link to width 3.
   * A `NaN` width uses `config.linkDefaultWidth`; the input array is retained verbatim and is
   * never filled or otherwise edited by the graph.
   * An array whose length does not match the link count is ignored: every link draws
   * `config.linkDefaultWidth`. Pass an empty array to go back to the default.
   * On the next `render()` the change animates (`transitionDuration`), or applies at once, without
   * animation, on a config change that rebuilds (`spaceSize`, `enableSimulation`).
   */
  public setLinkWidths (linkWidths: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkWidths(linkWidths))) return
    this.graph.inputLinkWidths = linkWidths
    this.isLinkWidthUpdateNeeded = true
    if (this.engine.backend === 'webgl') this.transition.queue(TransitionProperty.LinkWidths)
  }

  /**
   * Gets the resolved target widths of the graph links.
   *
   * Returns a new snapshot. `NaN` entries in the array passed to `setLinkWidths`
   * are replaced with `config.linkDefaultWidth`; neither the snapshot nor default
   * resolution modifies the caller's array.
   * While link widths transition, these are the targets; `getLinkWidthByIndex` moves with them.
   *
   * @returns {Float32Array} A Float32Array representing the widths of links in the format [width1, width2, ..., widthn],
   * where `n` is the index of the link. Returns an empty Float32Array if there are no links.
   */
  public getLinkWidths (): Float32Array {
    if (this._isDestroyed) return new Float32Array()
    const widths = this.graph.linkWidths
    if (!widths) return new Float32Array()
    return Float32Array.from(widths, (_, index) => this.graph.getResolvedLinkWidth(index))
  }

  /**
   * Gets a link's width by its index, as drawn: while link widths transition, it moves with them.
   *
   * @param {number} index - The index of the link.
   * @returns {number | undefined} The width, or `undefined` for an index outside the links.
   */
  public getLinkWidthByIndex (index: number): number | undefined {
    if (this._isDestroyed) return undefined
    const width = this.graph.linkWidths?.[index]
    if (width === undefined) return undefined
    if (this.webgpuRenderer?.isAnimatingLinkStyle('widths')) {
      return this.webgpuRenderer.getLinkWidth(index, this.isPreparingWebGPUStyles ? 0 : this.transition.progress)
    }
    return this.lines && this.transition.isActiveFor(TransitionProperty.LinkWidths)
      ? this.lines.getAnimatedWidth(index, this.transition.progress)
      : this.graph.getResolvedLinkWidth(index)
  }

  /**
   * Sets whether each link draws an arrowhead.
   *
   * The graph retains the array by reference and never writes to it. Keep it valid until the
   * graph applies a replacement or you destroy the graph. Pending arrays take effect on
   * `render()` or when a configuration change rebuilds the graph data.
   *
   * After editing in place, call `setLinkArrows()` again and immediately call `render()`.
   * Getters or configuration updates may see edits sooner. For isolated changes, edit a copy of the flags.
   *
   * @param {boolean[]} linkArrows - One flag per link, in link order. For example,
   * `[true, false, true]` enables arrows on the first and third links.
   * A length mismatch uses `linkDefaultArrows` for every link.
   */
  public setLinkArrows (linkArrows: boolean[]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkArrows(linkArrows))) return
    this.graph.linkArrowsBoolean = linkArrows
    this.isLinkArrowUpdateNeeded = true
  }

  /**
   * Sets where each arrowhead sits. Only links with arrows enabled by `setLinkArrows()` or `linkDefaultArrows` draw one.
   *
   * The graph retains the array by reference and never writes to it. Keep it valid until the
   * graph applies a replacement or you destroy the graph. Pending arrays take effect on
   * `render()` or when a configuration change rebuilds the graph data.
   *
   * After editing in place, call `setLinkArrowPositions()` again and immediately call `render()`.
   * Getters or configuration updates may see edits sooner. To keep changes pending, edit an
   * independent copy such as `linkArrowPositions.slice()`.
   *
   * @param {Float32Array} linkArrowPositions - One `LinkArrowPosition` per link, in link order
   * (`0` = Midpoint, `1` = Target). For example, `new Float32Array([LinkArrowPosition.Midpoint, LinkArrowPosition.Target])`.
   * Invalid entries use `linkDefaultArrowPosition`. A length mismatch uses the default for every link.
   */
  public setLinkArrowPositions (linkArrowPositions: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkArrowPositions(linkArrowPositions))) return
    this.graph.inputLinkArrowPositions = linkArrowPositions
    this.isLinkArrowUpdateNeeded = true
  }

  /**
   * Resolves arrowhead positions for all current links, including those with arrows disabled.
   * Each call reads the applied array and the current `linkDefaultArrowPosition`, so edits
   * to that array may be visible before `render()`.
   *
   * @returns {Float32Array} A new snapshot with one `LinkArrowPosition` per link, in link order,
   * or an empty array if there are no links. Editing the snapshot leaves the graph and input array unchanged.
   */
  public getLinkArrowPositions (): Float32Array {
    if (this._isDestroyed) return new Float32Array()
    const positions = new Float32Array(this.graph.linksNumber ?? 0)
    for (let i = 0; i < positions.length; i++) positions[i] = this.graph.getResolvedLinkArrowPosition(i)
    return positions
  }

  /**
   * Sets the styles (stroke patterns) for the graph links.
   *
   * @param {Float32Array} linkStyles - A Float32Array representing the style of each link in the format [style1, style2, ..., stylen],
   * where `n` is the index of the link. Each value is a `LinkStyle` enum value: `0` = Solid, `1` = Dashed, `2` = Dotted.
   * Example: `new Float32Array([0, 1, 2])` sets the first link to solid, the second to dashed, and the third to dotted.
   * Invalid values fall back to the `linkDefaultStyle` config value.
   * Dash length and gap are controlled globally via the `linkDashLength` and `linkDashGap` config options.
   */
  public setLinkStyles (linkStyles: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkStyles(linkStyles))) return
    this.graph.inputLinkStyles = linkStyles
    this.isLinkStyleUpdateNeeded = true
  }

  /**
   * Gets the current styles of the graph links.
   *
   * @returns {Float32Array} A Float32Array representing the style of each link in the format [style1, style2, ..., stylen],
   * where `n` is the index of the link. Returns an empty Float32Array if no link styles are set.
   */
  public getLinkStyles (): Float32Array {
    if (this._isDestroyed) return new Float32Array()
    return this.graph.linkStyles ?? new Float32Array()
  }

  /**
   * Sets the strength for the graph links.
   *
   * @param {Float32Array} linkStrength - A Float32Array representing the strength of each link in the format [strength1, strength2, ..., strengthn],
   * where `n` is the index of the link.
   * Example: `new Float32Array([1, 2, 3])` sets the first link to strength 1, the second link to strength 2, and the third link to strength 3.
   */
  public setLinkStrength (linkStrength: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setLinkStrength(linkStrength))) return
    this.simulation.setLinkStrength(linkStrength)
  }

  /**
   * Sets the point clusters for the graph.
   *
   * @param {(number | undefined)[]} pointClusters - Array of cluster indices for each point in the graph.
   *   - Index: Each index corresponds to a point.
   *   - Values: Integers starting from 0; `undefined` indicates that a point does not belong to any cluster and will not be affected by cluster forces.
   * @example
   *   `[0, 1, 0, 2, undefined, 1]` maps points to clusters: point 0 and 2 to cluster 0, point 1 to cluster 1, and point 3 to cluster 2.
   * Points 4 is unclustered.
   * @note Clusters without specified positions via `setClusterPositions` will be positioned at their centermass by default.
   */
  public setPointClusters (pointClusters: (number | undefined)[]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointClusters(pointClusters))) return
    this.simulation.setPointClusters(pointClusters)
  }

  /**
   * Sets the positions of the point clusters for the graph.
   *
   * @param {(number | undefined)[]} clusterPositions - Array of cluster positions.
   *   - Every two elements represent the x and y coordinates for a cluster position.
   *   - `undefined` means the cluster's position is not defined and will use centermass positioning instead.
   *     So does a non-finite coordinate (`NaN`, `±Infinity`); any finite one is a position, negative ones included.
   * @example
   *   `[10, 20, 30, 40, undefined, undefined]` places the first cluster at (10, 20) and the second at (30, 40);
   * the third cluster will be positioned at its centermass automatically.
   */
  public setClusterPositions (clusterPositions: (number | undefined)[]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setClusterPositions(clusterPositions))) return
    this.simulation.setClusterPositions(clusterPositions)
  }

  /**
   * Sets the force strength coefficients for clustering points in the graph.
   *
   * This method allows you to customize the forces acting on individual points during the clustering process.
   * The force coefficients determine the strength of the forces applied to each point.
   *
   * @param {Float32Array} clusterStrength - A Float32Array of force strength coefficients for each point in the format [coeff1, coeff2, ..., coeffn],
   * where `n` is the index of the point.
   * Example: `new Float32Array([1, 0.4, 0.3])` sets the force coefficient for point 0 to 1, point 1 to 0.4, and point 2 to 0.3.
   */
  public setPointClusterStrength (clusterStrength: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointClusterStrength(clusterStrength))) return
    this.simulation.setPointClusterStrength(clusterStrength)
  }

  /**
   * Sets an attractor for each point in the graph.
   *
   * Every point is pulled toward its own attractor by the attractor force, on top of
   * the other simulation forces (links, repulsion, gravity, …) — a per-point layout constraint
   * rather than a fixed position. The pull grows linearly with the distance to the
   * attractor and is scaled by `simulationAttractor` and the point's coefficient from
   * `setPointAttractorStrength`.
   *
   * @param {Float32Array} attractors - A Float32Array of attractor positions in the format [x1, y1, x2, y2, ..., xn, yn],
   * where `n` is the index of the point, in simulation space after any position rescaling.
   * `rescalePositions` transforms point positions only, not attractor targets. Set `rescalePositions: false`
   * to supply point positions and attractors in the original data coordinate space.
   * A non-finite value (`NaN`, `±Infinity`) in either coordinate means that point has no attractor.
   * The array must hold exactly one pair per point; otherwise it is ignored.
   * Example: `new Float32Array([100, 100, NaN, NaN, 300, 250])` pulls point 0 toward (100, 100) and point 2 toward (300, 250); point 1 is free.
   */
  public setPointAttractors (attractors: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointAttractors(attractors))) return
    this.simulation.setPointAttractors(attractors)
  }

  /**
   * Sets the attractor force strength coefficient for each point in the graph.
   *
   * Multiplies the pull of a point toward its attractor (see `setPointAttractors`),
   * so different points can be held with different firmness. Points without a coefficient
   * (a missing array or a non-finite entry) use `1`.
   *
   * @param {Float32Array} attractorStrength - A Float32Array of force strength coefficients for each point in the format [coeff1, coeff2, ..., coeffn],
   * where `n` is the index of the point. The array must hold exactly one value per point; otherwise it is ignored.
   * Example: `new Float32Array([1, 0.4, 0.3])` sets the coefficient for point 0 to 1, point 1 to 0.4, and point 2 to 0.3.
   */
  public setPointAttractorStrength (attractorStrength: Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointAttractorStrength(attractorStrength))) return
    this.simulation.setPointAttractorStrength(attractorStrength)
  }

  /**
   * Sets which points are pinned (fixed) in position.
   *
   * Pinned points:
   * - Do not move due to physics forces (gravity, repulsion, link forces, etc.)
   * - Still participate in force calculations (other nodes are attracted to/repelled by them)
   * - Can still be dragged by the user if `enableDrag` is true
   *
   * @param {number[] | null} pinnedIndices - Array of point indices to pin. Set to `[]` or `null` to unpin all points.
   * @example
   *   // Pin points 0 and 5
   *   graph.setPinnedPoints([0, 5])
   *
   *   // Unpin all points
   *   graph.setPinnedPoints([])
   *   graph.setPinnedPoints(null)
   */
  public setPinnedPoints (pinnedIndices: number[] | null): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPinnedPoints(pinnedIndices))) return
    const dragged = this.webgpuDraggedPoint
    let effectivePins = pinnedIndices
    if (dragged) {
      dragged.pinnedAfterDrag = pinnedIndices?.includes(dragged.index) ?? false
      if (!dragged.pinnedAfterDrag) effectivePins = [...(pinnedIndices ?? []), dragged.index]
    }
    this.simulation.setPinnedPoints(effectivePins)
    this.requestRender()
  }

  /**
   * Pins or unpins a single point without replacing the whole pinned set —
   * a one-texel GPU write instead of the full rebuild `setPinnedPoints` performs.
   * Designed for interactive hosts that pin a point on drag start and unpin it
   * on drag end (pair with `setPointPosition` to move it while pinned; check
   * `isPointPinned` first to restore a deliberate pin on release).
   * See `setPinnedPoints` for what pinning means.
   *
   * @param index - The index of the point.
   * @param pinned - `true` to pin, `false` to unpin.
   * @note Each call clones the tracked pinned set to keep later full rebuilds
   * in sync — fine at gesture rate; to change many pins at once, use
   * `setPinnedPoints`.
   */
  public setPinnedPoint (index: number, pinned: boolean): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPinnedPoint(index, pinned))) return
    const dragged = this.webgpuDraggedPoint
    // The gesture keeps its temporary pin while remembering the app's explicit choice.
    if (dragged?.index === index) dragged.pinnedAfterDrag = pinned
    else this.simulation.setPinnedPoint(index, pinned)
    this.requestRender()
  }

  /**
   * Whether a point index is currently pinned. Lets a host that pins during a
   * drag gesture restore the point's deliberate pinned state on release.
   */
  public isPointPinned (index: number): boolean {
    if (this._isDestroyed) return false
    return this.simulation.isPointPinned(index)
  }

  /**
   * Moves a single point to a new position with a one-texel GPU write — no
   * full-array upload, no `render()` round trip. Together with the batched
   * `setPointPositionsByIndices` this is the API for mapping host-driven drag
   * interactions onto a live simulation.
   *
   * The write targets the **live** simulation state, like an interactive drag:
   * it does not modify the input array passed to `setPointPositions`, so a later
   * full data update starts from the input positions again. While the simulation
   * is running, forces move the point on the next tick unless it is pinned
   * (`setPinnedPoint`). While positions animate after `setPointPositions`, the
   * point stays where the write put it and the other points finish their
   * animation. A `setPointPositions` applied by a later `render()` moves it to
   * the position in that array.
   *
   * @param index - The index of the point.
   * @param x - New X coordinate, in space coordinates (as returned by `getPointPositions`).
   * @param y - New Y coordinate, in space coordinates.
   * @note An **absent** point (NaN position — see `setPointPositions`) is not a valid
   * target: the call is a no-op. No-op before the first `render()` call as well.
   * @note A `NaN` coordinate is ignored too — this call cannot remove a point — and
   * `±Infinity` is placed on the matching edge of the `[0, spaceSize]` square, as in
   * `setPointPositions`.
   */
  public setPointPosition (index: number, x: number, y: number): void {
    this.setPointPositionsByIndices([index], [x, y])
  }

  /**
   * Batched form of `setPointPosition`: moves a sparse set of points in one call.
   * @param indices - Indices of the points to move.
   * @param positions - New positions aligned with `indices`, flat `[x0, y0, x1, y1, …]`
   *   in space coordinates.
   * @note Intended for interactive updates of a few points per frame. Bulk position
   * changes should go through `setPointPositions()` + `render()`, which upload one
   * texture instead of one texel per point.
   */
  public setPointPositionsByIndices (indices: number[], positions: number[] | Float32Array): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setPointPositionsByIndices(indices, positions))) return
    this.simulation.setPointPositionsByIndices(indices, positions)
    // Points moved: the picking buffers no longer match them
    this.markPickingBuffersStale()
    this.requestRender()
  }

  /**
   * Applies pending data changes and requests a frame when the render loop is enabled.
   * With `enableRenderLoop: false`, call `renderOneFrame()` to draw the updated layout on a mounted graph.
   * Does not start or stop the simulation — use start(), stop(), pause(), unpause() for that.
   * Two exceptions: the `simulationAlpha` argument sets the alpha when provided, and a position
   * transition started with a positive `transitionDuration` (or its `config.transitionDuration`
   * fallback) pauses a running simulation (see `setPointPositions`).
   *
   * @param {number} [simulationAlpha] - Optional alpha value to set.
   *   - If 0: Sets alpha to 0 and ends a running simulation on the next frame, or immediately for an empty layout.
   *   - If positive: Sets alpha to that value.
   *   - If undefined: Keeps current alpha value.
   * @param {number} [transitionDuration] - Duration in milliseconds for any transition started by
   *   this render (from a preceding `setPointPositions` / `setPointColors` / … update), for this call
   *   only. `0` snaps with no animation; `undefined` (default) uses `config.transitionDuration`.
   *   To snap without changing the alpha, pass `render(undefined, 0)`.
   */
  public render (simulationAlpha?: number, transitionDuration?: number): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.render(simulationAlpha, transitionDuration))) return
    const { engine } = this
    // Headless graphs snap because they have no animation frame loop.
    const duration = this.transition.resolveDuration(this._isHeadless ? 0 : transitionDuration)
    if (engine.backend === 'webgpu') {
      this.applyWebGPULayout(engine.simulation, simulationAlpha, { duration })
      if (this.graph.pointsNumber) {
        this.scheduleInitialFit()
        this._isFirstRenderAfterInit = false
      }
      if (!this._isDestroyed && simulationAlpha === 0 && !this.graph.pointsNumber && this.store.isSimulationRunning) {
        this.end()
      }
      return
    }
    // Only the counts, for the empty check: update() resolves every channel once
    this.graph.updatePoints()
    this.graph.updateLinks()
    if (!this.graph.pointsNumber && !this.graph.linksNumber) {
      // Nothing to upload, so update() won't run: resolve here so the getters see the empty graph
      this.updateGraphData()
      this.points?.updateRingColor()
      this.points?.resetSampledReadback()
      this.points?.releaseStatusState()
      this.lines?.releaseStatusState()
      this.stopFrames()
      // Headless: the canvas belongs to the host — never clear or submit its device.
      if (!this._isHeadless) {
        select(this.canvas).style('cursor', null)
        if (this.device) {
          const clearPass = this.device.beginRenderPass({
            clearColor: this.store.backgroundColor,
            clearDepth: 1,
            clearStencil: 0,
          })
          clearPass.end()
          this.device.submit()
        }
      }
      this.transition.dequeueAll()
      this.transition.end(true)
      if (!this._isDestroyed && !this.graph.pointsNumber && !this.graph.linksNumber && simulationAlpha === 0) {
        this.store.alpha = 0
        if (this.store.isSimulationRunning) this.end()
      }
      return
    }

    this.scheduleInitialFit()
    // Set the override before the pipeline: `updatePositions()` (inside `this.update()` below) reads
    // `transition.duration` to decide animate vs. snap, then `start()` consumes the override.
    this.transition.setDurationOverride(duration)

    // Update graph and start frames; the one rebuild that may animate, since start() follows
    this.update(simulationAlpha, { animate: true })

    // Position transitions must not compete with live force updates — pause the simulation
    // so physics and GPU interpolation don't fight over the same coordinates.
    // The simulation is intentionally left paused after the transition ends: calling
    // setPointPositions() implies the user wants to explore a specific layout, not have
    // forces immediately pull nodes away from it. Call unpause() to resume explicitly.
    // Color/size transitions are independent of physics and must not pause the simulation.
    this.pauseForPositionTransition()

    const currentPositionTexture = this.points?.currentPositionTexture
    if (this.transition.isPending && (!currentPositionTexture || currentPositionTexture.destroyed)) {
      this.transition.abort()
    }

    this.transition.start(this.activateTransition)
    // Re-detect hover on the next frame since data may have changed under a stationary mouse
    this._shouldForceHoverDetection = true
    this.requestRender()

    this._isFirstRenderAfterInit = false
  }

  /**
   * Center the view on a point and zoom in, by point index.
   * On WebGPU, the transition starts after the GPU returns the point's position.
   * @param index The index of the point in the array of points.
   * @param duration Duration of the animation transition in milliseconds (`700` by default).
   * @param scale Scale value to zoom in or out (`3` by default).
   * @param canZoomOut Set to `false` to prevent zooming out from the point (`true` by default).
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   * @note An **absent** point (removed via a `NaN` position — see `setPointPositions`) is not a
   * zoom target: the call is a no-op, same as hover and selection never landing on one.
   */
  public zoomToPointByIndex (index: number, duration = 700, scale = 3, canZoomOut = true, enableSimulation = true): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.zoomToPointByIndex(index, duration, scale, canZoomOut, enableSimulation))) return
    const { engine, device, canvasD3Selection } = this
    if (!device || !canvasD3Selection || !this.graph.isPointIndex(index)) return
    // An absent point can still have a finite position during its exit transition.
    if (engine.backend === 'webgpu') {
      if (!engine.simulation.hasAppliedPoint(index)) return
      this.readWebGPUCameraPositions(() => engine.simulation.getPointPositionsByIndicesAsync([index]), ([x, y]) => {
        if (x !== undefined && y !== undefined && Number.isFinite(x) && Number.isFinite(y)) {
          this.zoomToPointPosition([x, y], duration, scale, canZoomOut, enableSimulation)
        }
      })
      return
    }
    if (!this.points?.hasAppliedPoint(index)) return
    const positionPixels = readPixels(device, this.points.currentPositionFbo as Framebuffer)
    const posX = positionPixels[index * 4 + 0]
    const posY = positionPixels[index * 4 + 1]
    if (posX === undefined || posY === undefined) return
    this.zoomToPointPosition([posX, posY], duration, scale, canZoomOut, enableSimulation)
  }

  /**
   * Zoom the view in or out to the specified zoom level.
   * @param value Zoom level
   * @param duration Duration of the zoom in/out transition.
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   */

  public zoom (value: number, duration = 0, enableSimulation = true): void {
    if (this._isDestroyed) return
    this.setZoomLevel(value, duration, enableSimulation)
  }

  /**
   * Zoom the view in or out to the specified zoom level.
   * @param value Zoom level
   * @param duration Duration of the zoom in/out transition.
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   */
  public setZoomLevel (value: number, duration = 0, enableSimulation = true): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.setZoomLevel(value, duration, enableSimulation))) return

    if (!this.canvasD3Selection) return

    this.cameraCommandRevision = this.cancelPendingCameraRequests()
    // Override the config's `enableSimulationDuringZoom` for this programmatic zoom transition.
    this.zoomInstance.shouldEnableSimulationDuringZoomOverride = enableSimulation
    if (duration === 0) {
      this.canvasD3Selection
        .call(this.zoomInstance.behavior.scaleTo, value)
    } else {
      this.canvasD3Selection
        .transition()
        .duration(duration)
        .call(this.zoomInstance.behavior.scaleTo, value)
    }
  }

  /**
   * Get zoom level.
   * @returns Zoom level value of the view.
   */
  public getZoomLevel (): number {
    if (this._isDestroyed) return 0
    return this.zoomInstance.eventTransform.k
  }

  /**
   * Get current X and Y coordinates of the points synchronously on WebGL.
   * Await `graph.ready` first to include data applied during startup.
   * @returns Array of point positions.
   * @note Use `getPointPositionsAsync()` to read fresh positions on WebGPU or to
   * avoid blocking on pending GPU work on WebGL. WebGL hosts can sample positions
   * directly with `getPointPositionTexture()`.
   * @note An **absent** point (removed via a `NaN` position — see `setPointPositions`) reads back
   * as `NaN`, mirroring the input — not as its last on-screen coordinate. This keeps removal
   * detectable from the read-back and keeps absent points out of `fitView`.
   */
  public getPointPositions (): number[] {
    if (this._isDestroyed) return []
    return this.webglSimulation.getPointPositions()
  }

  /**
   * Get current X and Y coordinates of the points as a `Float32Array` in
   * `[x0, y0, x1, y1, …]` order — same data as `getPointPositions()` without the
   * `number[]` conversion.
   * @param out - Optional destination array. Reused when it holds at least
   *   `2 × pointCount` values (extra tail values are left untouched); otherwise a
   *   new array is allocated and returned.
   * @returns The filled destination array (empty when there is nothing to read).
   * @note WebGL only. Reads the GPU synchronously — see `getPointPositions()`. Prefer
   * `getPointPositionsAsync()` while the simulation is running.
   */
  public getPointPositionsArray (out?: Float32Array): Float32Array {
    if (this._isDestroyed) return new Float32Array(0)
    return this.webglSimulation.getPointPositionsArray(out)
  }

  /**
   * Read current positions as a flat `Float32Array` in `[x0, y0, x1, y1, …]` order.
   * The copy starts immediately if the graph is ready. Use `render()` to apply pending data.
   * @param out - Optional destination array, as in `getPointPositionsArray()`.
   *   Keep it available for this read alone until the promise settles.
   * @returns Promise of the filled destination array (empty when there is nothing to read,
   *   or when a data rebuild changed the point count while the copy was in flight).
   */
  public async getPointPositionsAsync (out?: Float32Array): Promise<Float32Array> {
    if (this.startup) await this.startup.waitForReady(this.ready)
    if (this._isDestroyed || !this.device || this.device.isLost) return new Float32Array(0)
    return await this.simulation.getPointPositionsAsync(out)
  }

  /**
   * Get a read-only view of the WebGL position texture for hosts that sample
   * positions directly on the GPU. See `PointPositionTexture` for the texel layout
   * and ping-pong/version contract. WebGPU hosts use `getPointPositionBuffer()`.
   * @returns The texture view when a WebGL layout is available, or `undefined`.
   */
  public getPointPositionTexture (): PointPositionTexture | undefined {
    const { engine } = this
    if (this._isDestroyed || engine.backend !== 'webgl') return undefined
    return engine.simulation.getPointPositionTexture()
  }

  /** Get the active WebGPU position buffer for GPU-side consumers. */
  public getPointPositionBuffer (): PointPositionBuffer | undefined {
    const { engine } = this
    if (this._isDestroyed || engine.backend !== 'webgpu') return undefined
    return engine.simulation.getPointPositionBuffer()
  }

  /**
   * Get cluster centroids in `[x0, y0, x1, y1, ...]` order.
   * WebGPU returns the latest completed sample, initially `[]`. For fresh centroids, await
   * `getClusterPositionsAsync()` on the WebGPU graph. A layout or membership change can
   * invalidate a pending read.
   * @param options On WebGL, use `{ nonBlocking: true }` to reuse a recent sample when available.
   * @returns A read-only array. Do not mutate it.
   */
  public getClusterPositions (options?: PositionsReadOptions): Readonly<number[]> {
    if (this._isDestroyed) return []
    return this.simulation.getClusterPositions(options)
  }

  /**
   * Center and zoom in/out the view to fit all points in the scene.
   * On WebGPU, the transition starts after the GPU returns the bounds.
   * @param duration Duration of the center and zoom in/out animation in milliseconds (`250` by default).
   * @param padding Padding around the viewport in percentage (`0.1` by default).
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   */
  public fitView (duration = 250, padding = 0.1, enableSimulation = true): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.fitView(duration, padding, enableSimulation))) return
    if (this.engine.backend === 'webgpu') {
      this.fitWebGPUView(this.engine.simulation, duration, padding, enableSimulation)
      return
    }
    this.setZoomTransformByPointPositions(this.getFitViewPositions(), duration, undefined, padding, enableSimulation)
  }

  /**
   * Center and zoom in/out the view to fit points by their indices in the scene.
   * On WebGPU, the transition starts after the GPU returns the requested positions.
   * @param indices Point indices to fit in the view.
   * @param duration Duration of the center and zoom in/out animation in milliseconds (`250` by default).
   * @param padding Padding around the viewport in percentage (`0.1` by default).
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   */
  public fitViewByPointIndices (indices: number[], duration = 250, padding = 0.1, enableSimulation = true): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.fitViewByPointIndices(indices, duration, padding, enableSimulation))) return
    if (this.engine.backend === 'webgpu') {
      this.fitWebGPUView(this.engine.simulation, duration, padding, enableSimulation, indices)
      return
    }
    const positionsArray = this.getFitViewPositions()
    const positions = new Float32Array(indices.length * 2)
    for (const [i, index] of indices.entries()) {
      positions[i * 2] = positionsArray[index * 2] as number
      positions[i * 2 + 1] = positionsArray[index * 2 + 1] as number
    }
    this.setZoomTransformByPointPositions(positions, duration, undefined, padding, enableSimulation)
  }

  /**
   * Center and zoom in/out the view to fit points by their positions in the scene.
   * @param positions Flat array of point coordinates as `[x0, y0, x1, y1, ...]`.
   * @param duration Duration of the center and zoom in/out animation in milliseconds (`250` by default).
   * @param padding Padding around the viewport in percentage (`0.1` by default).
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   */
  public fitViewByPointPositions (positions: number[], duration = 250, padding = 0.1, enableSimulation = true): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.fitViewByPointPositions(positions, duration, padding, enableSimulation))) return

    this.setZoomTransformByPointPositions(new Float32Array(positions), duration, undefined, padding, enableSimulation)
  }

  /**
   * Sets the zoom transform so that the given point positions fit in the viewport, with optional animation.
   *
   * @param positions Flat array of point coordinates as `[x0, y0, x1, y1, ...]`.
   * @param duration Animation duration in milliseconds. Default `250`.
   * @param scale Optional scale factor; if omitted, scale is chosen to fit the positions.
   * @param padding Padding around the viewport as a fraction (e.g. `0.1` = 10%). Default `0.1`.
   * @param enableSimulation Whether to run the simulation during the zoom transition (`true` by default).
   */
  public setZoomTransformByPointPositions (positions: Float32Array, duration = 250, scale?: number, padding = 0.1, enableSimulation = true): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.setZoomTransformByPointPositions(positions, duration, scale, padding, enableSimulation))) return

    const cameraRevision = this.cancelPendingCameraRequests()
    // Override the config's `enableSimulationDuringZoom` for this programmatic zoom transition.
    this.zoomInstance.shouldEnableSimulationDuringZoomOverride = enableSimulation
    this.syncScreenSize()
    if (this._isDestroyed || cameraRevision !== this.cameraRevision) return
    const transform = this.zoomInstance.getTransform(positions, scale, padding)
    this.cameraCommandRevision = cameraRevision
    this.canvasD3Selection
      ?.transition()
      .ease(easeQuadInOut)
      .duration(duration)
      .call(this.zoomInstance.behavior.transform, transform)
  }

  /**
   * Find point indices in a rectangular area using `pointSelectionMode`.
   * The default `'touch'` mode selects footprints that touch or overlap the rectangle.
   * In `'center'` mode, a point's center must be inside the rectangle or on its boundary.
   * Touch mode uses resolved target sizes throughout size transitions, with the current zoom,
   * pixel-size floor and hardware size cap. Outline rings are excluded.
   * Circles and squares use their shape geometry; other shapes and images use a circle.
   * Shape None retains a circular selection footprint even without an image.
   *
   * This synchronous method is available on WebGL. For either backend, use
   * `findPointsInRectAsync()`.
   *
   * Ensure `await graph.ready` has resolved (or use the result inside `graph.ready.then(...)`) before
   * calling. If called before initialization completes, returns an empty array.
   *
   * @param rect - Two opposite corners, typically `[[left, top], [right, bottom]]`.
   * Reversed coordinates are normalized automatically.
   * The coordinates should be from 0 to the width/height of the canvas.
   * @returns Array of point indices matching the selection rule.
   */
  public findPointsInRect (rect: SelectionRect): number[] {
    const target = this.renderAreaQuery({ rect })
    return target && this.device ? extractIndicesFromPixels(readPixels(this.device, target), this.graph.pointsNumber) : []
  }

  /**
   * Finds point indices in the rectangle using `pointSelectionMode` on either backend.
   * Keep the rectangle and its corners unchanged until the promise settles.
   * Headless WebGPU returns an empty selection until a viewport is set via `setViewTransform()`.
   * Returns `null` when the graph is unavailable or the read result is stale.
   */
  public async findPointsInRectAsync (rect: SelectionRect): Promise<number[] | null> {
    return await this.selectArea({ rect })
  }

  /**
   * Find point indices in a polygon area using `pointSelectionMode`.
   * The default `'touch'` mode selects footprints that touch or overlap the polygon.
   * In `'center'` mode, a point's center must be inside the polygon or on its boundary.
   * Collapsed paths with at least three vertices are tested against their segments,
   * including a single location when all vertices coincide.
   * Touch mode uses resolved target sizes throughout size transitions, with the current zoom,
   * pixel-size floor and hardware size cap. Outline rings are excluded.
   * Circles and squares use their shape geometry; other shapes and images use a circle.
   * Shape None retains a circular selection footprint even without an image.
   *
   * This synchronous method is available on WebGL. For either backend, use
   * `findPointsInPolygonAsync()`.
   *
   * Ensure `await graph.ready` has resolved (or use the result inside `graph.ready.then(...)`) before
   * calling. If called before initialization completes, returns an empty array.
   *
   * @param polygonPath - Array of points `[[x1, y1], [x2, y2], ..., [xn, yn]]` that defines the polygon.
   * The coordinates should be from 0 to the width/height of the canvas.
   * @returns Array of point indices matching the selection rule.
   */
  public findPointsInPolygon (polygonPath: SelectionPolygon): number[] {
    const target = this.renderAreaQuery({ polygon: polygonPath })
    return target && this.device ? extractIndicesFromPixels(readPixels(this.device, target), this.graph.pointsNumber) : []
  }

  /**
   * Finds point indices in the polygon using `pointSelectionMode` on either backend.
   * Keep the polygon and its vertices unchanged until the promise settles.
   * Headless WebGPU returns an empty selection until a viewport is set via `setViewTransform()`.
   * Returns `null` when the graph is unavailable or the read result is stale.
   */
  public async findPointsInPolygonAsync (polygonPath: SelectionPolygon): Promise<number[] | null> {
    return await this.selectArea({ polygon: polygonPath })
  }

  /**
   * Get point indices that are neighbors of the given point(s) — connected by a link in either direction.
   * @param pointIndices A single point index or an array of point indices.
   * @returns Deduplicated array of neighboring point indices.
   */
  public getNeighboringPointIndices (pointIndices: number | number[]): number[] {
    if (this._isDestroyed) return []
    return this.graph.getNeighboringPointIndices(pointIndices)
  }

  /**
   * Get link indices where both endpoints are within the given point(s).
   * @param pointIndices A single point index or an array of point indices.
   * @returns Deduplicated array of link indices connecting points within the provided set.
   */
  public getConnectedLinkIndices (pointIndices: number | number[]): number[] {
    if (this._isDestroyed) return []
    return this.graph.getConnectedLinkIndices(pointIndices)
  }

  /**
   * Get point indices at the endpoints of the given link(s).
   * @param linkIndices A single link index or an array of link indices.
   * @returns Deduplicated array of point indices at the ends of the provided links.
   */
  public getConnectedPointIndices (linkIndices: number | number[]): number[] {
    if (this._isDestroyed) return []
    return this.graph.getConnectedPointIndices(linkIndices)
  }

  /**
   * Converts the X and Y point coordinates from the space coordinate system to the screen coordinate system.
   * @param spacePosition Array of x and y coordinates in the space coordinate system.
   * @returns Array of x and y coordinates in the screen coordinate system.
   */
  public spaceToScreenPosition (spacePosition: [number, number]): [number, number] {
    if (this._isDestroyed) return [0, 0]
    return this.zoomInstance.convertSpaceToScreenPosition(spacePosition)
  }

  /**
   * Converts the X and Y point coordinates from the screen coordinate system to the space coordinate system.
   * @param screenPosition Array of x and y coordinates in the screen coordinate system.
   * @returns Array of x and y coordinates in the space coordinate system.
   */
  public screenToSpacePosition (screenPosition: [number, number]): [number, number] {
    if (this._isDestroyed) return [0, 0]
    return this.zoomInstance.convertScreenToSpacePosition(screenPosition)
  }

  /**
   * Converts the point radius value from the space coordinate system to the screen coordinate system.
   * @param spaceRadius Radius of point in the space coordinate system.
   * @returns Radius of point in the screen coordinate system.
   */
  public spaceToScreenRadius (spaceRadius: number): number {
    if (this._isDestroyed) return 0
    return this.zoomInstance.convertSpaceToScreenRadius(spaceRadius, this.canvasPixelRatio)
  }

  /**
   * Get point radius by its index, as drawn: the point size, or the image size when the
   * point draws an image and that is larger. While point sizes transition, it moves with them.
   * @param index Index of the point.
   * @returns Radius of the point.
   */
  public getPointRadiusByIndex (index: number): number | undefined {
    if (this._isDestroyed) return undefined
    if (this.graph.pointSizes === undefined && this.graph.pointImageSizes === undefined) return undefined
    if (!this.graph.isPointIndex(index)) return undefined
    let shapeSize: number | undefined
    if (this.preparingWebGPUStyleSource && this.preparingWebGPUStyleSource === this.webgpuRenderer?.styleTransitionSource) {
      shapeSize = this.webgpuRenderer.getPointSize(index, 0)
    } else if (this.transition.isActiveFor(TransitionProperty.PointSizes)) {
      shapeSize = this.engine.backend === 'webgpu'
        ? this.webgpuRenderer?.getPointSize(index, this.transition.progress)
        : this.points?.getAnimatedSize(index, this.transition.progress)
    }
    return this.graph.getResolvedPointFootprint(index, shapeSize)
  }

  /**
   * Track multiple point positions by their indices on each Cosmos tick.
   *
   * The tracked set is declarative: an index follows its point whenever that
   * point exists. Growing or shrinking the point count later keeps tracking
   * correct — an index past the current count simply reports nothing until the
   * count grows to include it. Tracking may also be set up before the first
   * `setPointPositions` call.
   * @param indices Array of points indices.
   */
  public trackPointPositionsByIndices (indices: number[]): void {
    if (this._isDestroyed) return
    // Untyped callers pass nothing to stop tracking
    const tracked = (indices as number[] | undefined) ?? []
    if (this.tracker) this.tracker.setIndices(tracked)
    else this.tracker = this.simulation.trackPoints(tracked)
  }

  /**
   * Get the coordinates of tracked points, keyed by point index.
   * WebGPU returns the latest completed sample, which may be empty. A missing key can mean
   * that a read is still pending. Await `getTrackedPointPositionsMapAsync()` for a fresh sample.
   * @param options On WebGL, use `{ nonBlocking: true }` to reuse a recent sample when available.
   * @returns A read-only map of point indices to `[x, y]` pairs. Mutating the map can affect later reads.
   * @see trackPointPositionsByIndices To set which points should be tracked
   * @note Points removed with a `NaN` position are omitted even while fading out. An index
   * outside the current point count is omitted until the layout grows to include it.
   */
  public getTrackedPointPositionsMap (options?: PositionsReadOptions): ReadonlyMap<number, [number, number]> {
    if (this._isDestroyed || !this.tracker) return new Map()
    return this.tracker.positions(options)
  }

  /** Returns current tracked positions, or `null` if the read is invalidated. */
  public async getTrackedPointPositionsMapAsync (): Promise<ReadonlyMap<number, [number, number]> | null> {
    if (this.startup) await this.startup.waitForReady(this.ready)
    if (this._isDestroyed || !this.device || this.device.isLost) return null
    const { tracker, queryRevision } = this
    if (!tracker) return new Map()
    const feedback = this.engine.backend === 'webgpu' ? this.beginWebGPUFeedbackRead() : undefined
    try {
      const positions = await tracker.positionsAsync?.()
      return !this._isDestroyed && this.queryRevision === queryRevision && this.tracker === tracker ? positions ?? null : null
    } finally {
      if (feedback) this.finishWebGPUFeedbackRead(feedback)
    }
  }

  /**
   * Get tracked point coordinates as a flat array.
   * On WebGPU, a tracked point awaiting its first sample keeps its slot as `[NaN, NaN]`.
   * Await `getTrackedPointPositionsMapAsync()` for fresh coordinates.
   * @returns Array of point positions in the format [x1, y1, x2, y2, ..., xn, yn] for tracked points only.
   * The positions are ordered by the tracking indices (same order as provided to trackPointPositionsByIndices).
   * Returns an empty array if no points are being tracked.
   * @note An **absent** tracked point (removed via a `NaN` position) reads back as `NaN` — the slot
   * is kept so positions stay aligned with the tracked indices.
   */
  public getTrackedPointPositionsArray (): number[] {
    if (this._isDestroyed || !this.tracker) return []
    return this.tracker.positionsArray()
  }

  /**
   * For the points that are currently visible on the screen, get a sample of point indices with their coordinates.
   * The resulting number of points will depend on the `pointSamplingDistance` configuration property,
   * and the sampled points will be evenly distributed.
   * WebGPU always returns the latest completed sample without blocking.
   * @param options Pass `{ nonBlocking: true }` for the latest completed sample, which may
   * reflect an earlier view. Returns an empty result until the first copy completes.
   * @returns A Map object where keys are the index of the points and values are their corresponding X and Y coordinates in the [number, number] format.
   */
  public getSampledPointPositionsMap (options?: PositionsReadOptions): Map<number, [number, number]> {
    if (this.engine.backend === 'webgpu') {
      const result = new Map<number, [number, number]>()
      for (const [index, [x, y]] of this.sampleWebGPULabels('points') ?? []) result.set(index, [x, y])
      return result
    }
    const points = this.points
    if (this._isDestroyed || !points) return new Map()
    return this.webglSimulation.withExternalDeviceState(() => points.getSampledPointPositionsMap(options?.nonBlocking))
  }

  /**
   * For the points that are currently visible on the screen, get a sample of point indices and positions.
   * The resulting number of points will depend on the `pointSamplingDistance` configuration property,
   * and the sampled points will be evenly distributed.
   * WebGPU always returns the latest completed sample without blocking.
   * @param options Pass `{ nonBlocking: true }` for the latest completed sample, which may
   * reflect an earlier view. Returns an empty result until the first copy completes.
   * @returns An object containing arrays of point indices and positions.
   */
  public getSampledPoints (options?: PositionsReadOptions): { indices: number[]; positions: number[] } {
    if (this.engine.backend === 'webgpu') {
      const indices: number[] = []
      const positions: number[] = []
      for (const [index, [x, y]] of this.sampleWebGPULabels('points') ?? []) {
        indices.push(index)
        positions.push(x, y)
      }
      return { indices, positions }
    }
    const points = this.points
    if (this._isDestroyed || !points) return { indices: [], positions: [] }
    return this.webglSimulation.withExternalDeviceState(() => points.getSampledPoints(options?.nonBlocking))
  }

  /**
   * For the links that are currently visible on the screen, get a sample of link indices with their midpoint coordinates and angle.
   * The resulting number of links will depend on the `linkSamplingDistance` configuration property,
   * and the sampled links will be evenly distributed (one link per grid cell, based on link midpoint in screen space).
   * Each value is [x, y, angle]: position in data space; angle in radians for screen-space rotation (0 = right, positive = clockwise, e.g. for CSS rotation).
   * WebGPU returns the latest completed sample, or an empty map until the first copy completes.
   */
  public getSampledLinkPositionsMap (): Map<number, [number, number, number]> {
    if (this.engine.backend === 'webgpu') {
      const result = new Map<number, [number, number, number]>()
      for (const [index, [x, y, angle]] of this.sampleWebGPULabels('links') ?? []) result.set(index, [x, y, angle])
      return result
    }
    if (this._isDestroyed || !this.lines) return new Map()
    return this.lines.getSampledLinkPositionsMap()
  }

  /**
   * For the links that are currently visible on the screen, get a sample of link indices, midpoint positions, and angles.
   * The resulting number of links will depend on the `linkSamplingDistance` configuration property,
   * and the sampled links will be evenly distributed.
   * Positions are in data space; angles are in radians for screen-space rotation (0 = right, positive = clockwise, e.g. for CSS rotation).
   * WebGPU returns the latest completed sample, or empty arrays until the first copy completes.
   */
  public getSampledLinks (): { indices: number[]; positions: number[]; angles: number[] } {
    if (this.engine.backend === 'webgpu') {
      const indices: number[] = []
      const positions: number[] = []
      const angles: number[] = []
      for (const [index, [x, y, angle]] of this.sampleWebGPULabels('links') ?? []) {
        indices.push(index)
        positions.push(x, y)
        angles.push(angle)
      }
      return { indices, positions, angles }
    }
    if (this._isDestroyed || !this.lines) return { indices: [], positions: [], angles: [] }
    return this.lines.getSampledLinks()
  }

  /**
   * Gets the X-axis of rescaling function.
   *
   * This scale is automatically created when position rescaling is enabled.
   */
  public getScaleX (): ((x: number) => number) | undefined {
    if (this._isDestroyed) return undefined
    return this.engine.backend === 'webgpu' ? this.engine.simulation.scaleX : this.points?.scaleX
  }

  /**
   * Gets the Y-axis of rescaling function.
   *
   * This scale is automatically created when position rescaling is enabled.
   */
  public getScaleY (): ((y: number) => number) | undefined {
    if (this._isDestroyed) return undefined
    return this.engine.backend === 'webgpu' ? this.engine.simulation.scaleY : this.points?.scaleY
  }

  /**
   * Start the simulation. Data ingest and the initial render belong to `render()`;
   * this method sets the simulation running and requests frames to drive it.
   * An active position transition is ended immediately (`onTransitionEnd`
   * fires with `interrupted: true`).
   * If the simulation is already running, calling `start(alpha)` reheats it by
   * resetting `alpha` and `simulationProgress` without firing
   * `onSimulationStart` again.
   * @param alpha Value from 0 to 1. The higher the value, the more initial energy the simulation will get.
   */
  public start (alpha = 1): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.start(alpha))) return

    if (!this.config.enableSimulation) return
    if (!this.graph.pointsNumber) return
    if (!this.interruptPositionTransition()) return
    this.simulation.start(alpha)

    // No-op before the first render() — frame() bails while there's nothing renderable
    this.requestRender()
  }

  /**
   * Stop the simulation. This stops the simulation and resets its state.
   * Use start() to begin a new simulation cycle.
   */
  public stop (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.stop())) return
    this.simulation.stop()
  }

  /**
   * Pause the simulation. When paused, the simulation stops running
   * but preserves its current state (progress, alpha).
   * Can be resumed using the unpause method.
   */
  public pause (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.pause())) return
    this.simulation.pause()
  }

  /**
   * Unpause the simulation. This method resumes a paused
   * simulation and continues its execution.
   * An active position transition is ended immediately (`onTransitionEnd`
   * fires with `interrupted: true`).
   */
  public unpause (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.unpause())) return
    if (!this.config.enableSimulation) return
    if (this.store.isSimulationRunning) return
    if (!this.interruptPositionTransition()) return
    this.simulation.unpause()
    this.requestRender()
  }

  /**
   * Run one step of the simulation manually.
   * Works even when the simulation is paused.
   * A manual step never starts a near-field cell occupancy measurement. WebGL
   * also drops a measurement the loop has in flight. An unset
   * `simulationRepulsionSamples` uses the last measured count or the point-count tiers.
   */
  public step (): void {
    if (this._isDestroyed) return

    if (this.ensureDevice(() => this.step())) return

    // Run one simulation step, forcing execution regardless of isSimulationRunning
    if (!this.runSimulationStep(true)) return

    // Without an internal loop nothing else performs the alpha-floor check that
    // frame() normally runs, so a host-driven simulation would never fire
    // onSimulationEnd. Checking after the step keeps the same invariant: no
    // step ever runs with alpha already below ALPHA_MIN.
    if ((this._isHeadless || !this.config.enableRenderLoop) &&
        this.store.alpha < ALPHA_MIN && this.store.isSimulationRunning) {
      this.end()
    }
    // A manual step outside the loop is invisible until drawn
    this.requestRender()
  }

  /**
   * Sets the view directly without starting a zoom lifecycle — for hosts
   * (deck.gl layers, map renderers) that own the camera and want cosmos.gl's full
   * rendering (`drawToRenderPass`) to follow it. Updates everything the zoom
   * gesture would: the shader projection matrix, picking, point-radius zoom
   * scaling, and the space↔screen conversion methods.
   *
   * The transform follows the d3-zoom convention. With `[ox, oy]` the world
   * origin — the centre of the `spaceSize` square, `ox = oy = S / 2`, where `S` is the
   * `spaceSize` the engine runs at: the configured one, except the default when that is
   * not a positive finite number, and 2 when it is below 2 — and `[w, h] = screenSize`
   * in CSS pixels, a point at space position `(spaceX, spaceY)` lands on screen
   * (y down) at:
   * ```
   * screenX = k * (spaceX - ox + w / 2) + x
   * screenY = k * (oy - spaceY + h / 2) + y
   * ```
   * At the identity transform the world origin sits at the centre of the screen and
   * one space unit is one CSS pixel. (cosmos space y points up; screen y points down.)
   *
   * @param transform - View transform: `k` scale (screen pixels per space unit),
   *   `x`/`y` translation in screen pixels.
   * @param screenSize - Viewport size in CSS pixels. Required for headless
   *   instances (they have no canvas to measure); ignored when omitted on a
   *   non-headless instance, whose canvas remains the source of truth.
   */
  public setViewTransform (transform: { k: number; x: number; y: number }, screenSize?: [number, number]): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.setViewTransform(transform, screenSize))) return
    this.cameraCommandRevision = this.cancelPendingCameraRequests()
    if (screenSize) {
      const [width, height] = screenSize
      const [previousWidth, previousHeight] = this.store.screenSize
      this.store.updateScreenSize(width, height)
      if (width !== previousWidth || height !== previousHeight) {
        this.points?.updateSampledPointsGrid()
        this.lines?.updateSampledLinksGrid()
      }
    }
    this.zoomInstance.applyHostTransform(transform, this.canvas)
    // The view moved under the points — picking buffers rasterized for the old
    // view no longer match (same invalidation the zoom handler relies on).
    this.markPickingBuffersStale()
    this.requestRender()
  }

  /**
   * Records the point and link draws into a render pass owned by the host,
   * without clearing, ending, or submitting it. Lets an embedding application
   * (deck.gl layer, map renderer) compose cosmos.gl's rendering into its own
   * frame: begin a pass, call this, draw other content, end and submit.
   *
   * Draws with cosmos.gl's current view transform and screen size. A headless
   * instance has no view of its own — the host supplies one through
   * `setViewTransform()` before drawing. A custom renderer can sample
   * `getPointPositionTexture()` on WebGL or `getPointPositionBuffer()` on WebGPU.
   * This method draws once data has been provided and `render()` called.
   *
   * With `picking`, the pass draws picking colors instead of the graph: every fragment a
   * point or link covers carries its index + 1 as RGB bytes (point `i` as `i + 1`, link
   * `j` as `linkIndexOffset + j + 1`) and `picking.alpha`, with hard edges and no blending.
   * That is the encoding deck.gl decodes — a deck layer records this in deck's pick pass
   * with the pass's constant alpha — and most hosts can. Decode as
   * `r + g * 256 + b * 65536 - 1`; 0 is "nothing here". Dash gaps count as covered, as in
   * the engine's own hover picking.
   *
   * @param renderPass - The host's open render pass to record into.
   * @param options - Set `points` or `links` to `false` to draw only the other; `picking`
   *   draws picking colors with the given `alpha`, links offset by `linkIndexOffset`.
   *   Set `pixelRatio` to the host's backing pixels per CSS pixel for this pass.
   */
  public drawToRenderPass (renderPass: RenderPass, options?: GraphDrawOptions): void {
    if (this._isDestroyed || !this.device) return
    const draw = resolveGraphDrawOptions(this.config, options)
    if (this.engine.backend === 'webgpu') {
      const view = this.getWebGPUView(draw.pixelRatio)
      if (view) this.webgpuRenderer?.drawToRenderPass(renderPass, this.withWebGPUTransition(view), draw)
      return
    }
    if (!this.store.pointsTextureSize) return

    const lines = this.store.linksTextureSize && (this.graph.linksNumber ?? 0) > 0 ? this.lines : undefined
    recordWebGLDraw(renderPass, draw, this.points, lines, {
      pixelRatio: this.config.pixelRatio,
      maxPointSize: this.store.maxPointSize,
    })
  }

  /**
   * Hover a point that a host found with its own picking, such as deck.gl's pick pass.
   * The point gets the hover ring (`hoveredPointRingColor`), whatever
   * `renderHoveredPointRing` says — that flag gates only cosmos.gl's own pointer hover.
   * Kept apart from the pointer hover: no mouse callbacks fire, and focus is not touched.
   * A config update keeps it.
   * @param index - The point to hover, or `undefined` to clear.
   */
  public setHostHoveredPoint (index?: number): void {
    if (this._isDestroyed) return
    this.store.hostHoveredPointIndex = index
    this.requestRender()
  }

  /**
   * Hover a link that a host found with its own picking. The link gets the hovered-link
   * width and color (`hoveredLinkWidthIncrease`, `hoveredLinkColor`); while set, it is the
   * hovered link cosmos.gl draws. Same rules as `setHostHoveredPoint`.
   * @param index - The link to hover, or `undefined` to clear.
   */
  public setHostHoveredLink (index?: number): void {
    if (this._isDestroyed) return
    this.store.hostHoveredLinkIndex = index
    this.requestRender()
  }

  /**
   * Render a single frame immediately, without scheduling any further frames.
   * Intended for hosts that drive cosmos.gl from their own scheduler
   * (`enableRenderLoop: false`): call `renderOneFrame()` from the host's frame
   * callback. Performs the same per-frame work as the internal loop — screen-size
   * sync, transitions, hover detection, one simulation step (when the simulation
   * is running), and the draw, including the simulation-end check. New near-field
   * cell occupancy measurements run in automatically scheduled frames on a device
   * Graph created. An unset `simulationRepulsionSamples` uses the last measured
   * count or the point-count tiers.
   * No-op on headless instances (they own no canvas to draw into).
   */
  public renderOneFrame (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.renderOneFrame())) return
    if (this._isHeadless) return
    if (this.engine.backend === 'webgpu') {
      if (this.device?.isLost || (!this.graph.pointPositions && !this.hasPendingWebGPUClear)) return
    } else if (!this.store.pointsTextureSize || (!this.graph.pointsNumber && !this.graph.linksNumber)) return
    // Same alpha-floor check the internal loop performs before rendering.
    if (this.store.alpha < ALPHA_MIN && this.store.isSimulationRunning) {
      this.end()
    }
    this.renderFrame()
  }

  /**
   * Destroy this Cosmos instance.
   */
  public destroy (): void {
    if (this._isDestroyed) return
    this._isDestroyed = true
    this.isReady = false
    this.startup?.clear()
    this.startup = undefined
    this.pendingWebGPUPointerActions.length = 0
    this.webgpuHoverPointer = undefined
    this.latestWebGPUHover = undefined
    this.transition.abort()
    this.cancelPendingCameraRequests()
    // Detach callbacks before ending a gesture or interrupting an animation.
    this.zoomInstance.behavior.on('start zoom end start.detect zoom.detect end.detect', null)
    if (this.simulation.ownsDevice) this.canvasD3Selection?.interrupt()
    this.longPress.cancel()
    this.interactionListeners?.abort()
    this.stopFrames()
    this.resizeObserver?.disconnect()
    this.resizeObserver = undefined

    // Remove all event listeners — `.on('.cosmos', null)` clears every handler
    // in the `.cosmos` namespace at once (canvas pointer/click/contextmenu and
    // document key listeners), same trick we use for `.drag` / `.zoom`.
    if (this.canvasD3Selection) {
      if (this.engine.backend === 'webgl') this.canvasD3Selection.on('.drag', null)
      this.canvasD3Selection
        .on('.cosmos', null)
        .on('.zoom', null)
    }

    select(document).on(`.cosmos-${this._instanceId}`, null)

    if (this.dragInstance?.behavior) {
      this.dragInstance.behavior
        .on('start.detect', null)
        .on('drag.detect', null)
        .on('end.detect', null)
    }

    this.fpsMonitor?.destroy()

    // Render-side module resources go first, then the simulation tears down its
    // modules and — only when it owns it — clears and destroys the device.
    this.lines?.destroy()
    this.webgpuPositionTransition?.destroy()
    this.webgpuPositionTransition = undefined
    this.webgpuRenderer?.destroy()
    this.webgpuRenderer = undefined
    this.webgpuAreaSelection?.destroy()
    this.webgpuAreaSelection = undefined
    this.simulation.destroy()

    // Only remove canvas if the simulation owned the device (the canvas was created internally)
    if (this.simulation.ownsDevice && this.canvas && this.canvas.parentNode) {
      this.canvas.parentNode.removeChild(this.canvas)
    }

    if (this.attributionDivElement && this.attributionDivElement.parentNode) {
      this.attributionDivElement.parentNode.removeChild(this.attributionDivElement)
    }

    this.canvasD3Selection = undefined
    this.attributionDivElement = undefined
  }

  /**
   * On WebGL, uploads processed data and requests a redraw. WebGPU skips both. This stage
   * of the render pipeline does not ingest pending input arrays. Call `render()` to apply them.
   * A config change that rebuilds graph data, such as changing `spaceSize` or enabling
   * simulation, also applies pending inputs immediately without animation.
   * Use `render(undefined)` to keep the current simulation alpha or `render(undefined, 0)`
   * to also disable animation for this update.
   */
  public create (): void {
    if (this._isDestroyed) return
    if (this.ensureDevice(() => this.create())) return
    if (!this.points) return
    if (!this.lines) return

    // The simulation applies its side first: positions, sizes, forces, clusters
    const { positionsUpdated } = this.webglSimulation.applyDataUpdates()
    if (positionsUpdated) {
      // Links are rasterized from the point positions — new positions (and the
      // exit status derived from them) invalidate the link index buffer.
      this.lines.isLinkIndexBufferStale = true
    }

    // Reconcile this render-only channel once, after positions establish the point count.
    if (this.isPointRingColorUpdateNeeded || positionsUpdated) this.points.updateRingColor()
    if (this.isPointColorUpdateNeeded) this.points.updateColor()
    if (this.isPointStrokeColorUpdateNeeded) this.points.updateStrokeColor()
    if (this.isPointStrokeWidthUpdateNeeded) this.points.updateStrokeWidth()
    if (this.isPointImageIndicesUpdateNeeded) this.points.updateImageIndices()
    if (this.isPointImageSizesUpdateNeeded) this.points.updateImageSizes()
    // Unconditional: a no-op unless the resolved order or the point count changed
    this.points.updateRenderOrder()

    if (this.isLinksUpdateNeeded) this.lines.updatePointsBuffer()
    if (this.isLinkColorUpdateNeeded) this.lines.updateColor()
    if (this.isLinkWidthUpdateNeeded) this.lines.updateWidth()
    if (this.isLinkStyleUpdateNeeded) this.lines.updateStyle()

    this.clearRenderUpdateFlags()

    // create() presents what it uploads — callers don't need a separate frame kick
    this.requestRender()
  }

  /**
   * Converts an array of tuple positions to a single array containing all coordinates sequentially
   * @param pointPositions An array of tuple positions
   * @returns A flatten array of coordinates
   */
  public flatten (pointPositions: [number, number][]): number[] {
    return pointPositions.flat()
  }

  /**
   * Converts a flat array of point positions to a tuple pairs representing coordinates
   * @param pointPositions A flattened array of coordinates
   * @returns An array of tuple positions
   */
  public pair (pointPositions: number[]): [number, number][] {
    // A trailing x with no y has no pair — `new Array()` throws on a fractional
    // length, so the odd value is dropped rather than taking the caller down.
    const pairsNumber = Math.floor(pointPositions.length / 2)
    const arr = new Array(pairsNumber) as [number, number][]
    for (let i = 0; i < pairsNumber; i++) {
      arr[i] = [pointPositions[i * 2] as number, pointPositions[i * 2 + 1] as number]
    }

    return arr
  }

  private async selectArea (area: SelectionArea): Promise<number[] | null> {
    if (this.startup) await this.startup.waitForReady(this.ready)
    if (this._isDestroyed || !this.device || this.device.isLost) return null
    if ('polygon' in area && area.polygon.length < 3) return []
    const { engine, queryRevision } = this
    const isLayoutCurrent = (): boolean => !this._isDestroyed && this.queryRevision === queryRevision

    if (engine.backend === 'webgl') return await this.readAreaQuery(this.renderAreaQuery(area), isLayoutCurrent)

    const source = engine.simulation.getPointPositionBuffer()
    const [width, height] = this.store.screenSize
    if (!source || width <= 0 || height <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) return []
    this.webgpuAreaSelection ??= new AreaSelection(source.device)
    const feedback = this.beginWebGPUFeedbackRead(true)
    try {
      const indices = await this.webgpuAreaSelection.select(source.buffer, this.graph, this.config, this.store, area, this.canvasPixelRatio)
      return isLayoutCurrent() && !source.device.isLost ? indices : null
    } catch (error) {
      if (!isLayoutCurrent() || source.device.isLost) return null
      throw error
    } finally {
      if (feedback) this.finishWebGPUFeedbackRead(feedback)
    }
  }

  private beginWebGPUFeedbackRead (areaRequested = false): WebGPUSelectionFeedback | undefined {
    if (this._isHeadless || !this.config.enableRenderLoop) return undefined
    const revision = this.queryRevision
    let feedback = this.webgpuSelectionFeedback
    if (feedback?.revision !== revision) {
      feedback = this.webgpuSelectionFeedback = { revision, pending: 0, areaRequested: false }
    }
    feedback.pending++
    feedback.areaRequested ||= areaRequested
    return feedback
  }

  private finishWebGPUFeedbackRead (feedback: WebGPUSelectionFeedback): void {
    // Settle the record the read joined, even if frames stopped or the layout changed.
    if (--feedback.pending === 0) feedback.areaRequested = false
  }

  private renderAreaQuery (area: SelectionArea): Framebuffer | undefined {
    if (this._isDestroyed || !this.isReady || !this.device || !this.points) return undefined
    const h = this.store.screenSize[1]
    if ('rect' in area) {
      const [[x0, y0], [x1, y1]] = area.rect
      const left = Math.min(x0, x1)
      const right = Math.max(x0, x1)
      const top = Math.min(y0, y1)
      const bottom = Math.max(y0, y1)
      // Order bounds before the Y flip so both read paths pass valid bounds to GLSL clamp.
      this.store.searchArea = [[left, h - bottom], [right, h - top]]
      return this.points.findPointsInRect() ? this.points.searchFbo : undefined
    }
    if (area.polygon.length < 3) {
      console.warn('Polygon path requires at least 3 points to form a polygon.')
      return undefined
    }
    this.points.updatePolygonPath(area.polygon.map(([x, y]) => [x, h - y]))
    return this.points.findPointsInPolygon() ? this.points.searchFbo : undefined
  }

  private async readAreaQuery (target: Framebuffer | undefined, isLayoutCurrent: () => boolean): Promise<number[] | null> {
    const { points } = this
    if (!target || !points) return null
    const pointCount = this.graph.pointsNumber
    const pointList = points.pointListVersion
    const isCurrent = (): boolean => isLayoutCurrent() &&
      this.points === points && this.graph.pointsNumber === pointCount && points.pointListVersion === pointList
    const pixels = await points.readFramebufferPixelsAsync(target, isCurrent)
    return pixels && isCurrent() ? extractIndicesFromPixels(pixels, pointCount) : null
  }

  /**
   * Restores init-only fields (`initialZoomLevel`, `randomSeed`, `attribution`)
   * to their pre-update values, preventing runtime changes via setConfig/setConfigPartial.
   */
  private preserveInitOnlyFields (prevConfig: GraphConfigInterface): void {
    this.config.initialZoomLevel = prevConfig.initialZoomLevel
    this.config.randomSeed = prevConfig.randomSeed
    this.config.attribution = prevConfig.attribution
  }

  private cancelPendingCameraRequests (): number {
    window.clearTimeout(this._fitViewOnInitTimeoutID)
    this._fitViewOnInitTimeoutID = undefined
    this.pendingInitialFit = undefined
    return ++this.cameraRevision
  }

  private scheduleInitialFit (): void {
    if (this._isDestroyed || this._isHeadless || !this._isFirstRenderAfterInit) return
    const { fitViewOnInit, fitViewDelay, fitViewPadding, fitViewDuration, fitViewByPointsInRect, fitViewByPointIndices, initialZoomLevel } = this.config
    if (!fitViewOnInit || initialZoomLevel !== undefined) return
    const run = (): void => {
      if (fitViewByPointsInRect && !fitViewByPointIndices) {
        this.setZoomTransformByPointPositions(
          new Float32Array(this.flatten(fitViewByPointsInRect)),
          fitViewDuration,
          undefined,
          fitViewPadding
        )
      } else if (this.engine.backend === 'webgpu') {
        this.fitWebGPUView(this.engine.simulation, fitViewDuration, fitViewPadding, true, fitViewByPointIndices, fit)
      } else if (fitViewByPointIndices) {
        this.fitViewByPointIndices(fitViewByPointIndices, fitViewDuration, fitViewPadding)
      } else this.fitView(fitViewDuration, fitViewPadding)
    }
    const fit = { run, reading: false }
    this.pendingInitialFit = fit
    this._fitViewOnInitTimeoutID = window.setTimeout(() => {
      this._fitViewOnInitTimeoutID = undefined
      this.fitInitialViewIfVisible()
    }, fitViewDelay)
  }

  private fitInitialViewIfVisible (): void {
    const fit = this.pendingInitialFit
    if (!fit || fit.reading || this._fitViewOnInitTimeoutID !== undefined || !this.graph.pointsNumber || !this.hasCanvasSize()) return
    fit.run()
  }

  private hasCanvasSize (): boolean {
    return this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0
  }

  private getFitViewPositions (): Float32Array {
    const useTargetPositions =
      this.transition.isActive &&
      this.transition.isActiveFor(TransitionProperty.Positions) &&
      !!this.graph.pointPositions

    if (useTargetPositions && this.graph.pointPositions) {
      return new Float32Array(this.graph.pointPositions)
    }

    return new Float32Array(this.getPointPositions())
  }

  private fitWebGPUView (
    simulation: WebGPUSimulation, duration: number, padding: number, enableSimulation: boolean, indices?: number[],
    initialFit?: InitialFit
  ): void {
    this.readWebGPUCameraPositions(
      () => {
        const targets = this.webgpuPositionTransition?.positionsForFit(indices)
        if (targets) return Promise.resolve(targets)
        if (indices) return simulation.getPointPositionsByIndicesAsync(indices)
        return simulation.getBoundsAsync().then(bounds => bounds && Float32Array.from(bounds))
      },
      positions => this.setZoomTransformByPointPositions(positions, duration, undefined, padding, enableSimulation),
      initialFit
    )
  }

  private async readWebGPUCameraPositions (
    read: () => Promise<Float32Array | undefined>, apply: (positions: Float32Array) => void, initialFit?: InitialFit
  ): Promise<void> {
    if (!this.canvasD3Selection) return
    const cameraRevision = initialFit ? this.cameraRevision : this.cancelPendingCameraRequests()
    if (initialFit) initialFit.reading = true
    const isCurrent = (): boolean => !this._isDestroyed && !this.device?.isLost &&
      cameraRevision === this.cameraRevision
    try {
      const positions = await read()
      if (!isCurrent() || (initialFit && !this.hasCanvasSize())) return
      if (initialFit) this.pendingInitialFit = undefined
      if (positions?.some(Number.isFinite)) apply(positions)
    } catch (error) {
      if (isCurrent()) {
        if (initialFit) this.pendingInitialFit = undefined
        console.error(error)
      }
    } finally {
      if (initialFit) {
        initialFit.reading = false
        // A layout edit invalidates the sample while leaving startup fit eligible.
        if (this.pendingInitialFit === initialFit && cameraRevision !== this.cameraRevision && !this.device?.isLost) {
          this.fitInitialViewIfVisible()
        }
      }
    }
  }

  private zoomToPointPosition (position: [number, number], duration: number, scale: number, canZoomOut: boolean, enableSimulation: boolean): void {
    const { canvasD3Selection } = this
    if (!canvasD3Selection) return
    const cameraRevision = this.cancelPendingCameraRequests()
    this.syncScreenSize()
    if (this._isDestroyed || cameraRevision !== this.cameraRevision) return
    const { screenSize } = this.store
    const distance = this.zoomInstance.getDistanceToPoint(position)
    const zoomLevel = canZoomOut ? scale : Math.max(this.getZoomLevel(), scale)
    if (distance < Math.min(screenSize[0], screenSize[1])) {
      this.setZoomTransformByPointPositions(new Float32Array(position), duration, zoomLevel, undefined, enableSimulation)
    } else {
      // Override the config's `enableSimulationDuringZoom` for this programmatic zoom transition.
      this.zoomInstance.shouldEnableSimulationDuringZoomOverride = enableSimulation
      const transform = this.zoomInstance.getTransform(position, zoomLevel)
      const middle = this.zoomInstance.getMiddlePointTransform(position)
      this.cameraCommandRevision = cameraRevision
      canvasD3Selection
        .transition()
        .ease(easeQuadIn)
        .duration(duration / 2)
        .call(this.zoomInstance.behavior.transform, middle)
        .transition()
        .ease(easeQuadOut)
        .duration(duration / 2)
        .call(this.zoomInstance.behavior.transform, transform)
    }
  }

  private getWebGPUView (pixelRatio = this.canvasPixelRatio): GraphView | undefined {
    const { screenSize: [width, height], worldOrigin, transform } = this.store
    if (!(width > 0 && height > 0)) return undefined
    const [x, y] = this.zoomInstance.convertSpaceToScreenPosition([0, 0])
    return {
      width,
      height,
      pixelRatio,
      scale: this.zoomInstance.eventTransform.k,
      x,
      y,
      hoveredPoint: this.config.renderHoveredPointRing ? this.store.hoveredPoint?.index : undefined,
      hostHoveredPoint: this.store.hostHoveredPointIndex,
      hoveredLink: this.store.hostHoveredLinkIndex ?? this.store.hoveredLinkIndex,
      pointProjection: { origin: worldOrigin, transform: [transform[0], transform[4], transform[6], transform[7]] },
    }
  }

  private sampleWebGPULabels (kind: 'points' | 'links'): ReturnType<GraphRenderer['sampleLabels']> {
    const { webgpuRenderer } = this
    if (this._isDestroyed || !this.isReady || !webgpuRenderer) return undefined
    const view = this.getWebGPUView()
    return view ? webgpuRenderer.sampleLabels(kind, view) : undefined
  }

  private withWebGPUTransition (view: GraphView): GraphView {
    const positionTransition = this.webgpuPositionTransition
    const previousPositions = positionTransition?.source
    const isPreparing = (this.preparingWebGPUPositionCycle && this.preparingWebGPUPositionCycle === positionTransition?.activeCycle) ||
      this.isPreparingWebGPUStyles
    if (!previousPositions && !isPreparing && !this.hasActiveWebGPUStyleTransition) return view
    const styleProgress = isPreparing ? 0 : this.transition.progress
    return { ...view, previousPositions, styleProgress }
  }

  private clearRenderUpdateFlags (): void {
    this.isPointRingColorUpdateNeeded = false
    this.isPointColorUpdateNeeded = false
    this.isPointSizeUpdateNeeded = false
    this.isPointStrokeColorUpdateNeeded = false
    this.isPointStrokeWidthUpdateNeeded = false
    this.isPointImageIndicesUpdateNeeded = false
    this.isPointImageSizesUpdateNeeded = false
    this.isPointRenderOrderUpdateNeeded = false
    this.isLinksUpdateNeeded = false
    this.isLinkColorUpdateNeeded = false
    this.isLinkWidthUpdateNeeded = false
    this.isLinkStyleUpdateNeeded = false
  }

  private interruptPositionTransition (): boolean {
    if (!this.transition.isActiveFor(TransitionProperty.Positions)) return true
    this.webgpuPositionTransition?.clear()
    this.transition.end(true)
    // onTransitionEnd can start a replacement layout.
    return !this._isDestroyed && !this.transition.isActiveFor(TransitionProperty.Positions)
  }

  private readonly activateTransition = (properties: Set<TransitionProperty>): boolean => {
    if (this._isDestroyed) return false
    // A pause or interruption callback can resume forces before this cycle starts.
    if (this.store.isSimulationRunning && properties.delete(TransitionProperty.Positions)) {
      this.webgpuPositionTransition?.clear()
    }
    return true
  }

  private pauseForPositionTransition (
    animate = this.transition.isPendingFor(TransitionProperty.Positions) && this.transition.duration > 0
  ): void {
    if (animate && this.store.isSimulationRunning && !this._isFirstRenderAfterInit) {
      this.store.isSimulationRunning = false
      this.config.onSimulationPause?.()
    }
  }

  private hasPendingWebGPUStrokeTransition (pointCount = Math.floor((this.graph.inputPointPositions?.length ?? 0) / 2)): boolean {
    if (!this.isPointStrokeColorUpdateNeeded && !this.isPointStrokeWidthUpdateNeeded) return false
    const renderer = this.webgpuRenderer
    // An outgoing stroke still needs its source even if the queued widths are zero.
    const widths = this.graph.inputPointStrokeWidths
    return this.graph.hasPointStroke || this.transition.isActiveFor(TransitionProperty.PointStrokeWidths) ||
      (this.isPreparingWebGPUStyles && !!renderer?.isAnimatingPointStyle('strokeWidths')) || (widths?.length === pointCount && widths.some(width => width > 0))
  }

  private resolveWebGPUTransition (simulation: WebGPUSimulation, changes: WebGPUDataChanges, duration: number): WebGPUTransitionIntent {
    const pointCount = Math.floor((this.graph.inputPointPositions?.length ?? 0) / 2)
    const linkCount = Math.floor((this.graph.inputLinks?.length ?? 0) / 2)
    const linkChannels = { colors: changes.linkColors, widths: changes.linkWidths }
    const linkStylesChanged = linkCount > 0 && (linkChannels.colors || linkChannels.widths)
    const isPreparingStyles = this.isPreparingWebGPUStyles
    const strokeVisible = this.hasPendingWebGPUStrokeTransition(pointCount)
    const pointChannels = {
      colors: changes.pointColors,
      sizes: changes.pointSizes,
      strokeColors: strokeVisible && changes.pointStrokeColors,
      strokeWidths: strokeVisible && changes.pointStrokeWidths,
    }
    const pointStylesChanged = webgpuPointTransitions.some(([channel]) => pointChannels[channel])
    const positionsChanged = simulation.hasPendingPositionUpdate
    const canAnimate = !this._isFirstRenderAfterInit && pointCount > 0 && duration > 0
    const positionCycle = this.webgpuPositionTransition?.activeCycle
    const isPreparing = isPreparingStyles || (!!positionCycle && positionCycle === this.preparingWebGPUPositionCycle)
    const animatePointChannels = canAnimate && pointStylesChanged ? pointChannels : undefined
    const animateLinkChannels = canAnimate && linkStylesChanged ? linkChannels : undefined
    const wasAnimatingStyles = this.hasActiveWebGPUStyleTransition
    const replacesStyleCycle = !isPreparing && ((pointStylesChanged && wasAnimatingStyles) ||
      (linkStylesChanged && this.hasActiveLinkStyleTransition))
    const animatesStyles = !!(animatePointChannels || animateLinkChannels)
    const continueTransition = !positionsChanged && !animatesStyles && !replacesStyleCycle && (isPreparing || wasAnimatingStyles)
    // A link-only snap can update its style without ending a position-only cycle.
    const retiresPositionCycle = !positionsChanged && !!positionCycle && (animatesStyles || replacesStyleCycle || (pointStylesChanged && !isPreparing))
    return {
      duration,
      positionsChanged,
      animatePositions: positionsChanged && canAnimate,
      styleAnimation: {
        // A prepared style target is still at progress zero during interruption callbacks.
        previousProgress: isPreparingStyles ? 0 : this.transition.progress,
        animatePointChannels,
        animateLinkChannels,
        dropPointTransition: pointStylesChanged,
        dropLinkTransition: linkStylesChanged,
        continueTransition,
      },
      replacesStyleCycle,
      retiresPositionCycle,
    }
  }

  private applyWebGPUData (
    simulation: WebGPUSimulation, renderer: GraphRenderer, changes: WebGPUDataChanges,
    intent: WebGPUTransitionIntent, isRender: boolean, alpha?: number
  ): { position?: PreparedPositionTransition; styleSource?: object } {
    // Edits queued by an apply callback belong to the next render.
    this.isPointShapeUpdateNeeded = false
    this.isLinkArrowUpdateNeeded = false
    this.clearRenderUpdateFlags()
    let styleSource: object | undefined
    try {
      const { position, pointFootprintsUpdated } = applyWebGPUDataUpdates({
        simulation,
        renderer,
        changes,
        isRender,
        alpha,
        styleAnimation: intent.styleAnimation,
        animatePositions: intent.animatePositions,
        positionTransition: this.webgpuPositionTransition,
        onStylesPrepared: source => { this.preparingWebGPUStyleSource = styleSource = source },
      })
      if (pointFootprintsUpdated) this.webgpuAreaSelection?.invalidateFootprints()
      return { position, styleSource }
    } catch (error) {
      if (this.preparingWebGPUStyleSource === styleSource) this.preparingWebGPUStyleSource = undefined
      this.isPointRingColorUpdateNeeded ||= changes.pointRingColors
      this.isPointColorUpdateNeeded ||= changes.pointColors
      this.isPointSizeUpdateNeeded ||= changes.pointSizes
      this.isPointStrokeColorUpdateNeeded ||= changes.pointStrokeColors
      this.isPointStrokeWidthUpdateNeeded ||= changes.pointStrokeWidths
      this.isLinkArrowUpdateNeeded ||= changes.linkArrows
      this.isLinkColorUpdateNeeded ||= changes.linkColors
      this.isLinkWidthUpdateNeeded ||= changes.linkWidths
      throw error
    }
  }

  private applyWebGPULayout (simulation: WebGPUSimulation, alpha?: number, render?: { duration: number }): void {
    const renderer = this.webgpuRenderer
    // A config callback can destroy the Graph before the rebuild.
    if (!renderer) return
    // A redraw keeps pending hover reads valid, including their original pointer event.
    if (render && !this.hasPendingData && !renderer.hasPendingStyleUpdates) {
      if (alpha !== undefined) this.store.alpha = alpha
      this.requestWebGPURedraw()
      return
    }
    const changes = {
      pointColors: this.isPointColorUpdateNeeded,
      pointSizes: this.isPointSizeUpdateNeeded,
      pointStrokeColors: this.isPointStrokeColorUpdateNeeded,
      pointStrokeWidths: this.isPointStrokeWidthUpdateNeeded,
      pointRingColors: this.isPointRingColorUpdateNeeded,
      pointShapes: this.isPointShapeUpdateNeeded,
      pointImageIndices: this.isPointImageIndicesUpdateNeeded,
      pointImageSizes: this.isPointImageSizesUpdateNeeded,
      pointRenderOrder: this.isPointRenderOrderUpdateNeeded,
      linkColors: this.isLinkColorUpdateNeeded,
      linkWidths: this.isLinkWidthUpdateNeeded,
      linkArrows: this.isLinkArrowUpdateNeeded,
      linkStyles: this.isLinkStyleUpdateNeeded,
    }
    const intent = this.resolveWebGPUTransition(simulation, changes, render?.duration ?? 0)
    const { positionsChanged, duration, styleAnimation: { animatePointChannels, animateLinkChannels } } = intent
    const positionCycle = this.webgpuPositionTransition?.activeCycle
    const { position, styleSource } = this.applyWebGPUData(simulation, renderer, changes, intent, !!render, alpha)
    const transition = this.transition
    let preparedCycle: object | undefined
    let animatePositions = false
    try {
      if (this._isDestroyed) return
      // A topology upload can cancel a pan and let onZoomEnd start a new cycle.
      if (!positionsChanged && (styleSource || intent.retiresPositionCycle || intent.replacesStyleCycle) &&
        (positionCycle !== this.webgpuPositionTransition?.activeCycle || styleSource !== renderer.styleTransitionSource)) return
      if (positionsChanged) {
        if (position) {
          const positionTransition = this.webgpuPositionTransition = position.commit()
          const cycle = positionTransition.activeCycle
          this.preparingWebGPUPositionCycle = preparedCycle = cycle
          // A redraw or replacement from onZoomEnd must see the displayed source.
          positionTransition.applyProgress(simulation, cycle, 0)
          // Cancelling a pan can submit another layout from onZoomEnd.
          this.webgpuPressPicking?.cancel()
          if (this._isDestroyed || this.webgpuPositionTransition?.activeCycle !== cycle) return
          // Leave the shared queue untouched until callbacks have finished.
          this.pauseForPositionTransition(true)
          if (this._isDestroyed || this.webgpuPositionTransition?.activeCycle !== cycle) return
          animatePositions = true
        } else {
          this.webgpuPositionTransition?.clear()
          transition.dequeue(TransitionProperty.Positions)
          // The snap has replaced the position and style sources of the old cycle.
          transition.end(true)
          if (!this._isDestroyed && !this.webgpuPositionTransition?.activeCycle && renderer.styleTransitionSource === styleSource) {
            this.webgpuPressPicking?.cancel()
          }
        }
      }
      if (this._isDestroyed) return
      const animateStyles = !!styleSource && styleSource === renderer.styleTransitionSource
      if (!animatePositions && styleSource && !animateStyles) return
      if (intent.retiresPositionCycle) this.webgpuPositionTransition?.clear()
      if (animatePositions || animateStyles) {
        transition.setDurationOverride(duration)
        if (animatePositions) transition.queue(TransitionProperty.Positions)
        if (animateStyles && animatePointChannels) {
          for (const [channel, property] of webgpuPointTransitions) if (animatePointChannels[channel]) transition.queue(property)
        }
        if (animateStyles && animateLinkChannels) {
          for (const [channel, property] of webgpuLinkTransitions) if (animateLinkChannels[channel]) transition.queue(property)
        }
        transition.start(properties => {
          if (preparedCycle && preparedCycle !== this.webgpuPositionTransition?.activeCycle) return false
          if (!this.activateTransition(properties)) return false
          if (animateStyles) {
            // A callback can snap one family of styles while the other keeps its source.
            const ownsStyles = styleSource === renderer.styleTransitionSource
            for (const [channel, property] of webgpuPointTransitions) {
              if (!ownsStyles || !renderer.isAnimatingPointStyle(channel)) properties.delete(property)
            }
            for (const [channel, property] of webgpuLinkTransitions) {
              if (!ownsStyles || !renderer.isAnimatingLinkStyle(channel)) properties.delete(property)
            }
          }
          if (this.preparingWebGPUPositionCycle === preparedCycle) this.preparingWebGPUPositionCycle = undefined
          if (this.preparingWebGPUStyleSource === styleSource) this.preparingWebGPUStyleSource = undefined
          return true
        })
      } else if (intent.retiresPositionCycle || (!positionsChanged && intent.replacesStyleCycle)) {
        transition.end(true)
      }
    } catch (error) {
      renderer.invalidatePackedPointStyles()
      throw error
    } finally {
      if (this.preparingWebGPUPositionCycle === preparedCycle) this.preparingWebGPUPositionCycle = undefined
      if (this.preparingWebGPUStyleSource === styleSource) this.preparingWebGPUStyleSource = undefined
      position?.discard()
    }
    if (this._isDestroyed) return
    this.webgpuHoverRevision++
    this.requestWebGPURedraw()
  }

  private requestWebGPURedraw (): void {
    if (this._isHeadless) return
    this.hasPendingWebGPUClear = !this.graph.pointsNumber
    if (this.hasPendingWebGPUClear && !this.config.enableRenderLoop) {
      this.stopFrames()
      this.renderFrame()
    } else {
      this.requestRender()
    }
  }

  /**
   * Compares the previous config snapshot with the current `this.config` and
   * applies any necessary side effects (updating renderers, store, behaviors, etc.).
   */
  private updateStateFromConfig (prevConfig: GraphConfigInterface, suppliedConfig: GraphConfig): void {
    const { engine } = this
    const enabling = !prevConfig.enableSimulation && this.config.enableSimulation
    const dragEligibilityChanged = prevConfig.enableDrag !== this.config.enableDrag
    const wasLinkHoveringEnabled = this.store.isLinkHoveringEnabled
    const backgroundColorChanged = prevConfig.backgroundColor !== this.config.backgroundColor || Array.isArray(suppliedConfig.backgroundColor)
    if (prevConfig.onLinkClick !== this.config.onLinkClick ||
        prevConfig.onLinkContextMenu !== this.config.onLinkContextMenu ||
        prevConfig.onLinkMouseOver !== this.config.onLinkMouseOver ||
        prevConfig.onLinkMouseOut !== this.config.onLinkMouseOut) {
      this.store.updateLinkHoveringEnabled(this.config)
    }
    if (engine.backend === 'webgpu') {
      // Record invalidation before a config change can synchronously rebuild the layout.
      this.webgpuRenderer?.recordPackedStyleConfigChanges(prevConfig)
      engine.simulation.applyConfigChanges(prevConfig, alpha => {
        const revision = this.store.simulationEnableRevision
        if (enabling || engine.simulation.hasPendingPositionUpdate || this.isPointColorUpdateNeeded || this.isPointSizeUpdateNeeded ||
            this.hasPendingWebGPUStrokeTransition() || this.isLinkColorUpdateNeeded || this.isLinkWidthUpdateNeeded) {
          this.webgpuPositionTransition?.clear()
          this.transition.end(true)
        }
        if (this._isDestroyed) return
        if (enabling && this.transition.isActiveFor(TransitionProperty.Positions)) this.store.simulationEnableRevision++
        const replaced = revision !== this.store.simulationEnableRevision
        if (replaced && !this.hasPendingData) return
        // Cancelling a pan during upload can also re-enter Graph. Reheat only at the guarded start.
        this.applyWebGPULayout(engine.simulation, enabling || replaced ? undefined : alpha)
      })
      if (this._isDestroyed) return
      // A resubmitted color tuple can have new channels under the same reference.
      const pointColorChanged = prevConfig.pointDefaultColor !== this.config.pointDefaultColor || Array.isArray(suppliedConfig.pointDefaultColor)
      const pointSizeChanged = prevConfig.pointDefaultSize !== this.config.pointDefaultSize
      if (pointColorChanged) this.graph.invalidatePointDefaultColor()
      if (pointSizeChanged) {
        this.graph.refreshPointImageSizes()
        this.webgpuAreaSelection?.invalidateFootprints()
      }
      const linkHoveringEnabled = this.store.isLinkHoveringEnabled
      const linkHoveringChanged = wasLinkHoveringEnabled !== linkHoveringEnabled
      if (backgroundColorChanged) this.updateBackgroundColor()
      const linkChanges = this.webgpuRenderer?.applyConfigChanges(
        prevConfig, suppliedConfig, { colors: pointColorChanged, sizes: pointSizeChanged },
        { enabled: linkHoveringEnabled, hasHoveredLink: this.store.hoveredLinkIndex !== undefined },
        displayed => {
          // Commit a successful shape refresh even if a subsequent link upload fails.
          if (displayed) this.isPointShapeUpdateNeeded = false
          this.webgpuAreaSelection?.invalidateFootprints()
        },
        (points, links) => {
          if (points) this.webgpuHoverRevision++
          if (links || (this.graph.linksNumber && linkHoveringChanged)) this.webgpuLinkHoverRevision++
        },
        this.hasActiveWebGPUStyleTransition || this.isPreparingWebGPUStyles
      ) ?? 0
      if (linkChanges & StyleDefaultChange.LinkStyle) this.isLinkStyleUpdateNeeded = false
      if (!this._isHeadless && !engine.simulation.ownsDevice && prevConfig.pixelRatio !== this.config.pixelRatio) {
        this.device?.canvasContext?.setProps({ useDevicePixels: this.config.pixelRatio })
      }
      if (!this._isHeadless && (linkHoveringChanged || dragEligibilityChanged ||
          prevConfig.hoveredPointCursor !== this.config.hoveredPointCursor ||
          prevConfig.hoveredLinkCursor !== this.config.hoveredLinkCursor)) this.updateCanvasCursor()
      if (!this._isHeadless && (dragEligibilityChanged ||
          prevConfig.enableZoom !== this.config.enableZoom)) this.updateCanvasTouchAction()
      this.updateFPSMonitor()
      if (prevConfig.enableRenderLoop && !this.config.enableRenderLoop) {
        this.stopFrames()
        if (this.hasPendingWebGPUClear) this.renderFrame()
      }
      this.requestRender()
      return
    }

    // Rebuilds apply pending overrides first. Ordinary config changes use the displayed arrays.
    const styleDefaults = getStyleDefaultChanges(prevConfig, this.config, this.graph.linkArrowOverrides)
    if (styleDefaults & StyleDefaultChange.LinkArrows) {
      if (enabling || prevConfig.spaceSize !== this.config.spaceSize) this.isLinkArrowUpdateNeeded = true
      else this.lines?.updateArrow()
      this._shouldForceHoverDetection = true
    }
    // A combined change needs the new space for the enable's layout upload.
    if (enabling && prevConfig.spaceSize !== this.config.spaceSize) this.store.adjustSpaceSize(this.config.spaceSize)
    this.applyEnableSimulationConfigChange(prevConfig)
    if (this._isDestroyed) return
    if (prevConfig.simulationRepulsionSamples !== this.config.simulationRepulsionSamples) {
      this.webglSimulation.restartOccupancyMeasurement()
    }

    if (prevConfig.pointDefaultColor !== this.config.pointDefaultColor) {
      this.graph.updatePointColor()
      this.points?.updateColor()
    }
    if (prevConfig.pointDefaultSize !== this.config.pointDefaultSize) {
      // Point shaders read the default directly. Refresh the applied image sizes that inherit it.
      this.graph.refreshPointImageSizes()
      this.points?.updateImageSizes()
    }
    // Simulation callbacks may have changed the defaults before this refresh.
    if (prevConfig.pointDefaultShape !== this.config.pointDefaultShape) {
      this.graph.updatePointShape()
      this.points?.updateShape()
      this._shouldForceHoverDetection = true
    }
    if (prevConfig.linkDefaultColor !== this.config.linkDefaultColor) {
      this.graph.invalidateLinkDefaultColor()
      if (this.lines) this.lines.isLinkIndexBufferStale = true
    }
    if (prevConfig.linkDefaultWidth !== this.config.linkDefaultWidth) {
      if (this.lines) this.lines.isLinkIndexBufferStale = true
    }
    if (prevConfig.linkDefaultStyle !== this.config.linkDefaultStyle) {
      this.graph.updateLinkStyles()
      this.lines?.updateStyle()
    }
    if (prevConfig.linkColorInterpolateFromEndpoints !== this.config.linkColorInterpolateFromEndpoints) {
      // updateColor reconciles the endpoint-color texture with the flag:
      // it builds the texture when the gradient turns on and frees it when off.
      this.points?.updateColor()
    }
    if (prevConfig.linkBlending !== this.config.linkBlending) {
      this.lines?.updateLinkBlending()
    }
    if (prevConfig.curvedLinkSegments !== this.config.curvedLinkSegments ||
      prevConfig.curvedLinks !== this.config.curvedLinks) {
      this.lines?.updateCurveLineGeometry()
    }

    if (backgroundColorChanged) this.updateBackgroundColor()
    if (prevConfig.hoveredPointRingColor !== this.config.hoveredPointRingColor) {
      this.store.setHoveredPointRingColor(this.config.hoveredPointRingColor)
    }
    if (prevConfig.focusedPointRingColor !== this.config.focusedPointRingColor) {
      this.store.setFocusedPointRingColor(this.config.focusedPointRingColor)
    }
    if (prevConfig.pointGreyoutColor !== this.config.pointGreyoutColor) {
      this.store.setGreyoutPointColor(this.config.pointGreyoutColor)
    }
    if (prevConfig.hoveredLinkColor !== this.config.hoveredLinkColor) {
      this.store.setHoveredLinkColor(this.config.hoveredLinkColor)
    }
    if (prevConfig.focusedPointIndex !== this.config.focusedPointIndex) {
      this.store.setFocusedPoint(this.config.focusedPointIndex)
    }
    if (prevConfig.outlinedPointRingColor !== this.config.outlinedPointRingColor) {
      this.store.setOutlinedPointRingColor(this.config.outlinedPointRingColor)
    }
    if (prevConfig.pointDefaultStrokeColor !== this.config.pointDefaultStrokeColor) {
      this.store.setPointDefaultStrokeColor(this.config.pointDefaultStrokeColor)
    }
    if (prevConfig.highlightedPointIndices !== this.config.highlightedPointIndices ||
        prevConfig.outlinedPointIndices !== this.config.outlinedPointIndices) {
      this.points?.updatePointStatus()
    }
    if (prevConfig.highlightedLinkIndices !== this.config.highlightedLinkIndices) {
      this.lines?.updateLinkStatus()
    }
    // The collision grid's cell size is derived from the collision radius and
    // padding, so a change to either must recompute it before the next
    // collision pass. In derived-radius mode (radius 0/undefined) the radius —
    // and the size texture — come from point sizes, so a pointDefaultSize
    // change must also invalidate the collision resources.
    if (prevConfig.simulationCollisionRadius !== this.config.simulationCollisionRadius ||
        prevConfig.simulationCollisionPadding !== this.config.simulationCollisionPadding ||
        ((this.config.simulationCollisionRadius === undefined || this.config.simulationCollisionRadius === 0) &&
         prevConfig.pointDefaultSize !== this.config.pointDefaultSize)) {
      this.webglSimulation.invalidateCollisionResources()
    }
    if (prevConfig.pixelRatio !== this.config.pixelRatio) {
      // Update device's canvas context useDevicePixels
      if (this.device?.canvasContext) {
        this.device.canvasContext.setProps({ useDevicePixels: this.config.pixelRatio })

        // Recalculate maxPointSize with new pixelRatio
        this.store.maxPointSize = getMaxPointSize(this.device, this.config.pixelRatio)
      }
    }
    if (prevConfig.spaceSize !== this.config.spaceSize) {
      if (!enabling) this.store.adjustSpaceSize(this.config.spaceSize)
      this.syncScreenSize(true)
      if (!enabling) this.update(this.store.isSimulationRunning ? this.store.alpha : 0)
      else if (this.hasPendingData) this.update()
      if (this._isDestroyed) return
    }
    this.updateFPSMonitor()
    if (prevConfig.enableRenderLoop !== this.config.enableRenderLoop && !this.config.enableRenderLoop) {
      // The loop may have a frame in flight — cancel it so the host takes over
      // scheduling immediately. (Turning the loop back on needs no special case:
      // the requestRender() below reschedules it.)
      this.stopFrames()
    }
    if (prevConfig.enableZoom !== this.config.enableZoom || dragEligibilityChanged) {
      this.updateZoomDragBehaviors()
      if (!this._isHeadless && dragEligibilityChanged) this.updateCanvasCursor()
    }
    // The sampling grids are otherwise only rebuilt on screen resize, which
    // would silently ignore a runtime change of the sampling distances.
    if (prevConfig.pointSamplingDistance !== this.config.pointSamplingDistance) {
      this.points?.updateSampledPointsGrid()
    }
    if (prevConfig.linkSamplingDistance !== this.config.linkSamplingDistance) {
      this.lines?.updateSampledLinksGrid()
    }

    // Many config options (sizes, widths, arrows, curvature, focused/hovered
    // emphasis, zoom scaling…) feed the picking passes — re-rasterize both
    // buffers rather than tracking each key individually.
    this.markPickingBuffersStale()

    // Config changes above apply visual state immediately — draw it
    this.requestRender()
  }

  private updateBackgroundColor (): void {
    const color = getRgbaColor(this.config.backgroundColor)
    this.store.backgroundColor = color
    this.webgpuRenderer?.updateBackgroundColor(color)
  }

  private updateFPSMonitor (): void {
    if (this._isHeadless || this._isDestroyed) return
    if (this.config.showFPSMonitor) {
      this.fpsMonitor ??= new FPSMonitor(this.engine.backend === 'webgl' ? this.canvas : null, this.store.div)
    } else if (this.fpsMonitor) {
      this.fpsMonitor.destroy()
      this.fpsMonitor = undefined
    }
  }

  /**
   * Applies `enableSimulation` lifecycle changes triggered by config updates.
   */
  private applyEnableSimulationConfigChange (prevConfig: GraphConfigInterface): void {
    if (prevConfig.enableSimulation === this.config.enableSimulation) return

    if (this.config.enableSimulation) {
      const revision = ++this.store.simulationEnableRevision
      // Avoids running simulation against mid-interpolation positions.
      this.transition.end(true)
      // onTransitionEnd may have destroyed the graph.
      if (this._isDestroyed) return
      if (!this.config.enableSimulation || revision !== this.store.simulationEnableRevision) {
        // Apply pending data without restarting a simulation changed by the callback.
        if (this.hasPendingData) this.update()
        return
      }
      this.webglSimulation.ensureSimulationModules()
      this.webglSimulation.markForcesDirty()
      this.update()
      if (this._isDestroyed || !this.config.enableSimulation || revision !== this.store.simulationEnableRevision) return
      if (this.transition.isActiveFor(TransitionProperty.Positions)) return
      this.store.alpha = 1
      this.store.simulationProgress = 0
      this.store.isSimulationRunning = true
      this._shouldForceHoverDetection = true
      this.config.onSimulationStart?.()
      return
    }

    const wasSimulationActive = this.store.isSimulationRunning || this.store.alpha > 0 || this.store.simulationProgress > 0
    this.store.isSimulationRunning = false
    this.store.alpha = 0
    this.store.simulationProgress = 0
    this._shouldForceHoverDetection = true
    if (wasSimulationActive) this.config.onSimulationEnd?.()
    if (this._isDestroyed) return
    this.webglSimulation.destroySimulationModules()
  }

  /**
   * Ensures device is initialized before executing a method.
   * If device is not ready, queues the method to run after initialization.
   * @param callback - Function to execute once device is ready
   * @returns true if device was not ready and operation was queued, false if device is ready
   */
  private ensureDevice (callback: () => void): boolean {
    if (this.isReady) return false
    this.startup?.enqueue(callback)
    return true
  }

  /**
   * Installs the pointer/keyboard/zoom/drag handlers on the canvas and document.
   * Never called for headless instances — they own no canvas and no input.
   */
  private initInteractions (): void {
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    this.store.updateScreenSize(w, h)
    const canvas = select<HTMLCanvasElement, undefined>(this.canvas)
    const listeners = this.interactionListeners = new AbortController()
    if (this.engine.backend === 'webgl') canvas.call(this.dragInstance.behavior)

    this.canvasD3Selection = canvas
      .call(this.zoomInstance.behavior)
      .on('pointerenter.cosmos', (event: PointerEvent) => {
        if (!event.isPrimary) return
        this._isPointerOnCanvas = true
        this._lastMouseX = event.clientX
        this._lastMouseY = event.clientY
        if (this.engine.backend === 'webgpu') this.updateWebGPUHover(event)
        // Drain any hover work that accumulated while the pointer was away
        // (forced hover check or unchecked mouse movement).
        this.requestRender()
      })
      .on('pointermove.cosmos', (event: PointerEvent) => {
        if (!event.isPrimary) return
        this._isPointerOnCanvas = true
        this._lastMouseX = event.clientX
        this._lastMouseY = event.clientY
        this.currentEvent = event
        this.updateMousePosition(event)
        this.updateRightClickPointer(event)

        this.longPress.move(event)

        this.config.onMouseMove?.(
          this.store.hoveredPoint?.index,
          this.store.hoveredPoint?.position,
          this.currentEvent
        )

        if (this.engine.backend === 'webgpu') this.updateWebGPUHover(event)
        this.requestRender()
      })
      .on('pointerleave.cosmos pointercancel.cosmos', (event: PointerEvent) => {
        // Non-primary pointers (e.g. second finger of a pinch) leaving must not
        // flip _isPointerOnCanvas or clear hover — the primary pointer is still down.
        if (!event.isPrimary) return
        this.longPress.cancel(event.pointerId)
        if (this.isRightClickPointer(event)) this.rightClickPointer = undefined
        this._isPointerOnCanvas = false
        if (this.engine.backend === 'webgpu') {
          this.webgpuHoverPointer = undefined
          this.latestWebGPUHover = undefined
          this.webgpuHoverRevision++
          this.applyWebGPUHover(null, event)
          return
        }
        // Touch tap: pointerdown → pointerup → pointerleave → click
        // Clearing here would empty hoveredPoint before click reads it.
        // Keep it — the next tap overwrites it anyway.
        if (event.pointerType !== 'mouse') return
        this.currentEvent = event

        // Clear point hover state and trigger callback if needed
        if (this.store.hoveredPoint !== undefined && this.config.onPointMouseOut) {
          this.config.onPointMouseOut(event)
        }

        // Clear link hover state and trigger callback if needed
        if (this.store.hoveredLinkIndex !== undefined && this.config.onLinkMouseOut) {
          this.config.onLinkMouseOut(event)
        }

        // Clear hover states
        this.store.hoveredPoint = undefined
        this.store.hoveredLinkIndex = undefined
        // The hovered link was drawn wider in the index pass (hover
        // hysteresis) — clearing the hover invalidates that buffer.
        if (this.lines) this.lines.isLinkIndexBufferStale = true

        // Update cursor style after clearing hover states
        this.updateCanvasCursor()

        // Hover ring / link highlight was cleared — redraw without it
        this.requestRender()
      })
      .on('pointerdown.cosmos', (event: PointerEvent) => {
        this.longPress.pointerDown(event)
        if (!event.isPrimary) return
        this.currentEvent = event
        // A new gesture starts fresh — drop any stale suppress flag.
        this._shouldSuppressNextClick = false
        // Touch fires no pointermove before touchstart, so hoveredPoint is empty
        // when d3-drag checks it. Pick here so drag starts, not zoom.
        // updateMousePosition first — findHoveredItem reads what it writes.
        this._lastMouseX = event.clientX
        this._lastMouseY = event.clientY
        this.updateMousePosition(event)
        this.updateRightClickPointer(event)
        this.findHoveredItem(true)
        // The immediate pick may have shown/moved the hover ring
        this.requestRender()
      })
      .on('pointerup.cosmos', (event: PointerEvent) => {
        if (!event.isPrimary) return
        // Finger lifted before the long-press window expired — it's a tap.
        this.longPress.cancel(event.pointerId)
      })
      .on('click.cosmos', this.onClick.bind(this))
      .on('contextmenu.cosmos', this.onContextMenu.bind(this))

    // Release may happen outside the canvas or while D3 owns the window gesture.
    const win = this.canvas.ownerDocument.defaultView!
    const options = { capture: true, signal: listeners.signal }
    win.addEventListener('pointerup', event => {
      if (this.isRightClickPointer(event) && !(event.buttons & 2)) this.rightClickPointer = undefined
    }, options)
    win.addEventListener('pointercancel', event => {
      if (this.isRightClickPointer(event)) this.rightClickPointer = undefined
    }, options)
    win.addEventListener('mouseup', event => {
      const pointer = this.rightClickPointer
      if (pointer?.pointerType === 'mouse' && !(event.buttons & 2) &&
          (event.button === 2 || (!event.isTrusted && pointer.pointerId === undefined))) this.rightClickPointer = undefined
    }, options)
    win.addEventListener('blur', event => {
      if (event.target === win) this.rightClickPointer = undefined
    }, options)

    select(document)
      .on(`keydown.cosmos-${this._instanceId}`, (event) => { if (event.code === 'Space') this.setSpaceKeyPressed(true) })
      .on(`keyup.cosmos-${this._instanceId}`, (event) => { if (event.code === 'Space') this.setSpaceKeyPressed(false) })

    this.zoomInstance.behavior
      .on('start.detect', (e: D3ZoomEvent<HTMLCanvasElement, undefined>) => {
        if (this.zoomInstance.isApplyingHostTransform) return
        this.currentEvent = e
        this.requestRender()
      })
      .on('zoom.detect', (e: D3ZoomEvent<HTMLCanvasElement, undefined>) => {
        if (this.zoomInstance.isApplyingHostTransform) return
        if (this.engine.backend === 'webgpu' && (e.sourceEvent?.type === 'mousemove' || e.sourceEvent?.type === 'touchmove')) {
          this.webgpuPanView = this.getWebGPUView()
          this.updateWebGPUHover(e)
        }
        const userDriven = !!e.sourceEvent
        if (userDriven) this.updateMousePosition(e.sourceEvent)
        this.currentEvent = e
        this.requestRender()
      })
      .on('end.detect', (e: D3ZoomEvent<HTMLCanvasElement, undefined>) => {
        if (this.zoomInstance.isApplyingHostTransform) return
        this.currentEvent = e
        // Force hover detection on next frame since zoom may have changed what's under the mouse
        this._shouldForceHoverDetection = true
        this.requestRender()
      })

    this.dragInstance.behavior
      .on('start.detect', (e: D3DragEvent<HTMLCanvasElement, undefined, Hovered>) => {
        const subject = this.webgpuPressSubject
        if (subject && !this._isDestroyed) {
          this.webgpuHoverRevision++
          this.latestWebGPUHover = undefined
          this.webgpuDraggedPoint = {
            index: subject.index,
            pinnedAfterDrag: this.isPointPinned(subject.index),
            offset: subject.offset,
          }
          this.simulation.setPinnedPoint(subject.index, true)
        }
        this.currentEvent = e
        this.updateCanvasCursor()
        this.requestRender()
      })
      .on('drag.detect', (e: D3DragEvent<HTMLCanvasElement, undefined, Hovered>) => {
        if (this.dragInstance.isActive) this.updateMousePosition(e)
        const point = this.webgpuDraggedPoint
        if (point && this.webgpuPressPicking?.canWritePoint) {
          const position = this.getWebGPUDragPosition(e, point.offset)
          if (position) this.setPointPosition(point.index, ...position)
        }
        this.currentEvent = e
        this.requestRender()
      })
      .on('end.detect', (e: D3DragEvent<HTMLCanvasElement, undefined, Hovered>) => {
        const point = this.webgpuDraggedPoint
        this.webgpuDraggedPoint = undefined
        if (point) this.setPinnedPoint(point.index, point.pinnedAfterDrag)
        this.currentEvent = e
        this.updateCanvasCursor()
        // WebGL writes the dragged position after its draw pass.
        this.requestRender()
      })

    if (this.engine.backend === 'webgpu') {
      this.bindWebGPUPressPicking(canvas, listeners.signal)
      this.bindWebGPURightClick(canvas)
      this.updateCanvasTouchAction()
    } else if (!this.config.enableZoom || !this.config.enableDrag) {
      this.updateZoomDragBehaviors()
    }
  }

  private bindWebGPURightClick (canvas: Selection<HTMLCanvasElement, undefined, null, undefined>): void {
    canvas.on('mousedown.cosmos mousemove.cosmos', (event: MouseEvent) => {
      // Keep the fractional pointer position when a compatibility mouse event follows it.
      // A native mousedown can still start a right-button chord without a pointerdown.
      if (!(event.buttons & 2) || this.rightClickPointer?.pointerId !== undefined ||
          (event.isTrusted && (event.type !== 'mousedown' || this.rightClickPointer))) return
      this.rightClickPointer = { ...trackCanvasPointer(this.canvas, event), pointerType: 'mouse' }
      this.requestRender()
    })
  }

  private isRightClickPointer (event: PointerEvent): boolean {
    const pointer = this.rightClickPointer
    return pointer?.pointerType === event.pointerType && (pointer.pointerId === undefined || pointer.pointerId === event.pointerId)
  }

  private updateRightClickPointer (event: PointerEvent): void {
    if (this.rightClickPointer && !this.isRightClickPointer(event)) return
    this.rightClickPointer = event.buttons & 2
      ? { ...trackCanvasPointer(this.canvas, event), pointerType: event.pointerType, pointerId: event.pointerId }
      : undefined
  }

  private bindWebGPUPressPicking (canvas: Selection<HTMLCanvasElement, undefined, null, undefined>, signal: AbortSignal): void {
    // Capture Graph's D3 callbacks without replacing the canvas owner's drag listeners.
    const drag = select<HTMLCanvasElement, undefined>(this.canvas.ownerDocument.createElement('canvas'))
      .call(this.dragInstance.behavior.container(this.canvas))
    this.webgpuPressPicking = bindPressPicking<WebGPUDragSubject>(canvas, drag, {
      signal,
      canDrag: event => this.config.enableDrag && !this.store.isSpaceKeyPressed && !event.ctrlKey &&
        (!('button' in event) || event.button === 0) &&
        !this.transition.isActiveFor(TransitionProperty.Positions) && !this.transition.isActiveFor(TransitionProperty.PointSizes),
      onInput: event => this.zoomInstance.recordUserInput(event),
      getCameraCommandRevision: () => this.cameraCommandRevision,
      preparePick: ({ position, dragPosition }) => {
        const hoverPointer = this.webgpuHoverPointer
        return async afterReplay => {
          const { device, queryRevision, webgpuRenderer } = this
          if (this._isDestroyed || !device || device.isLost || !webgpuRenderer) return null
          const sample = this.getWebGPUCanvasSample(position, afterReplay)
          if (!sample) return null
          if (!sample.position) return undefined
          const { view, position: cursor } = sample
          // Drag moves can arrive on the window. Anchor their client-coordinate mapping at press time.
          const dragCursor = mapCanvasBitmapPosition(this.canvas, dragPosition, view, false)
          if (!dragCursor) return null
          const hit = await webgpuRenderer.pick(...cursor, this.withWebGPUTransition(view), false)
          if (hit === undefined || this._isDestroyed || device.isLost || queryRevision !== this.queryRevision) return null
          if (hit?.kind !== 'point') return undefined
          // Keep the original screen-space grab offset even if the camera moves during readback.
          const [x, y] = hit.position
          return {
            index: hit.index,
            position: hit.position,
            offset: [view.x + x * view.scale - dragCursor[0], view.y - y * view.scale - dragCursor[1]],
            hoverPointer,
          }
        }
      },
      setSubject: (point, event) => {
        if (this._isPointerOnCanvas && point.hoverPointer === this.webgpuHoverPointer) {
          this.applyWebGPUHover({ kind: 'point', index: point.index, position: point.position }, 'clientX' in event ? event : undefined)
        }
        this.webgpuPressSubject = point
        return () => {
          if (this.webgpuPressSubject === point) this.webgpuPressSubject = undefined
        }
      },
      requestFrame: () => this.requestRender(),
      onIdle: () => this.updateWebGPUHover(),
      onError: error => { if (!this._isDestroyed && !this.device?.isLost) console.error(error) },
    })
  }

  private getWebGPUDragPosition (
    event: D3DragEvent<HTMLCanvasElement, undefined, Hovered>, offset: [number, number]
  ): [number, number] | null {
    const source: MouseEvent | TouchEvent = event.sourceEvent
    const pointer = 'changedTouches' in source
      ? Array.from(source.changedTouches).find(touch => touch.identifier === event.identifier)
      : source
    const view = this.getWebGPUView()
    if (!pointer || !view) return null
    // Keep dragging beyond the bitmap while using the same scale as the press pick.
    const position = mapCanvasBitmapPosition(this.canvas, clientToCanvasPosition(this.canvas, pointer), view, false)
    return position && this.screenToSpacePosition([position[0] + offset[0], position[1] + offset[1]])
  }

  /**
   * Validates that a device has the required HTMLCanvasElement canvas context.
   * Cosmos requires an HTMLCanvasElement canvas context and does not support
   * OffscreenCanvas or compute-only devices.
   * @param device - The device to validate
   * @returns The validated canvas context (guaranteed to be non-null and HTMLCanvasElement type)
   * @throws Error if the device does not meet Cosmos requirements
   */
  private validateDevice (device: Device): NonNullable<Device['canvasContext']> {
    const deviceCanvasContext = device.canvasContext
    // Cosmos requires an HTMLCanvasElement canvas context.
    // OffscreenCanvas and compute-only devices are not supported.
    if (deviceCanvasContext === null || deviceCanvasContext.type === 'offscreen-canvas') {
      throw new Error('Device must have an HTMLCanvasElement canvas context. OffscreenCanvas and compute-only devices are not supported.')
    }
    return deviceCanvasContext
  }

  /**
  * Updates and recreates the graph visualization based on pending changes.
  *
  * @param simulationAlpha - Optional alpha value to set. If not provided, keeps current alpha.
  */
  private update (simulationAlpha?: number, { animate = false } = {}): void {
    // Only render() starts a transition, so only render() may upload in animate mode. Any
    // other rebuild applies every pending channel at once: a running cycle ends (the same
    // interrupt start() gives a cycle that new data pre-empts, onTransitionEnd(true)
    // included), the whole queue is dropped, updatePositions() writes the resolved
    // positions straight into the drawn textures, and the other channels' targets show by
    // themselves, since the draw mixes with a progress of 1 while no cycle is active. A
    // queue entry left behind would make the next render() start it from progress 0 and
    // rewind that channel to its old value. This runs before the resolve below, so a
    // setter called from onTransitionEnd is part of this rebuild: resolved, uploaded, and
    // not animated — resolved first, its input would be skipped and its flag spent.
    if (!animate && this.transition.isPending) {
      this.transition.end(true)
      if (this._isDestroyed) return
      this.transition.dequeueAll()
    }
    // Every rebuild comes through here, from render() or from a config change, so the
    // pending inputs are resolved here, before the texture sizes and the uploads read them
    this.updateGraphData()
    this.webglSimulation.updateTextureSizes()
    this.create()
    this.initPrograms()
    if (simulationAlpha !== undefined) this.store.alpha = simulationAlpha
  }

  /**
   * Resolve pending inputs before uploading point shapes and arrow modes.
   * A direct create() must leave these replacements pending.
   */
  private updateGraphData (): void {
    this.graph.update()
    if (this.isPointShapeUpdateNeeded && this.points && this.graph.pointsNumber) {
      this.points.updateShape()
      this.isPointShapeUpdateNeeded = false
    }
    if (this.isLinkArrowUpdateNeeded && this.lines) {
      this.lines.updateArrow()
      this.isLinkArrowUpdateNeeded = false
    }
  }

  /**
   * Runs one step of the simulation (forces, position updates, alpha decay).
   * This is the core simulation logic that can be called by step() or during rendering.
   *
   * @param forceExecution - Controls whether to run the simulation step when paused.
   *   - If true: Always runs the simulation step, even when isSimulationRunning is false.
   *     Used by step() to allow manual stepping while the simulation is paused.
   *   - If false: Only runs if isSimulationRunning is true. Used during rendering
   *     to respect pause/unpause state.
   * @param isOwnedAutomaticFrame - Allows occupancy measurement in a scheduled frame on
   *   Graph's own device. WebGL can hold for the copy, and WebGPU reads it asynchronously.
   * @returns Whether the simulation forces ran.
   */
  private runSimulationStep (forceExecution = false, isOwnedAutomaticFrame = false): boolean {
    if (!this.config.enableSimulation) return false
    const { engine } = this
    if (engine.backend === 'webgl' && forceExecution && !this.store.pointsTextureSize) return false

    // A zoom gesture suspends the forces unless configured otherwise.
    const enableSimulationDuringZoom = this.zoomInstance.shouldEnableSimulationDuringZoomOverride ?? this.config.enableSimulationDuringZoom
    const blockedByInteraction = this.zoomInstance.isRunning && !enableSimulationDuringZoom
    // Right-click repulsion runs regardless of isSimulationRunning.
    const pointer = this.getRightClickRepulsionPosition()
    if (engine.backend === 'webgpu') {
      const blocked = blockedByInteraction || this.transition.isActiveFor(TransitionProperty.Positions)
      return engine.simulation.runSimulationStep(forceExecution, pointer, blocked, isOwnedAutomaticFrame)
    }

    if (pointer) this.store.mousePosition = pointer
    const forcesRan = engine.simulation.runSimulationStep(forceExecution, {
      applyMouseRepulsion: !!pointer, blockedByInteraction, held: isOwnedAutomaticFrame,
    })

    // The step moved the points — the picking buffers no longer match them
    if (forcesRan || pointer) this.markPickingBuffersStale()
    return forcesRan
  }

  private getRightClickRepulsionPosition (): [number, number] | undefined {
    if (!this.rightClickPointer || !this.config.enableRightClickRepulsion) return undefined
    const [width, height] = this.store.screenSize
    const local = getTrackedCanvasPointerPosition(this.canvas, this.rightClickPointer)
    // The simulation uses the next frame's view; the canvas may still hold the previous bitmap.
    const bitmapSize = this.engine.backend === 'webgpu'
      ? getWebGPUCanvasBitmapSize(width, height, this.canvasPixelRatio)
      : this.device?.canvasContext?.getDrawingBufferSize()
    const position = mapCanvasBitmapPosition(this.canvas, local, { width, height }, true, bitmapSize)
    return position ? this.screenToSpacePosition(position) : undefined
  }

  private initPrograms (): void {
    if (this._isDestroyed || !this.points || !this.lines) return
    this.webglSimulation.initPrograms()
    this.lines.initPrograms()
  }

  /**
   * Schedules a frame if none is pending. The RAF callback renders once and
   * reschedules only while `shouldKeepRendering()` — when the scene is static,
   * no frames run at all.
   */
  private frame (): void {
    if (this._isDestroyed) return
    // Headless instances have nothing to draw; with `enableRenderLoop: false` the
    // host schedules frames instead (`step()` / `renderOneFrame()`).
    if (this._isHeadless || !this.config.enableRenderLoop) return
    // A frame already scheduled, or held for a pending copy — the held frame runs the request
    if (this.requestAnimationFrameId || this.readbackWaitTimeoutId) return
    // Schedule a WebGPU clear even when the applied layout has no points.
    if (this.engine.backend === 'webgpu') {
      if (!this.graph.pointsNumber && !this.hasPendingWebGPUClear) return
    } else if (!this.store.pointsTextureSize || (!this.graph.pointsNumber && !this.graph.linksNumber)) return

    this.requestAnimationFrameId = window.requestAnimationFrame((now) => {
      this.requestAnimationFrameId = 0
      this.runFrame(now)
    })
  }

  /**
   * Runs the scheduled frame when the backend is ready for more work.
   *
   * On WebGL, a frame ends by issuing non-blocking copies behind a fence, and the next
   * frame collects them. Chrome's `getBufferSubData` waits for the GPU process to run
   * every command queued before it, and a GPU-bound loop queues several frames ahead, so a
   * copy collected behind those frames stalls the main thread for all of them and holds
   * positions as many frames old. Holding the next frame until the fence signals keeps one
   * frame in flight: the copy is collected with nothing queued ahead of it, one frame behind
   * the drawn points. The timer catches the fence sooner than the next animation frame would.
   * A fence that never signals is given up on after `READBACK_WAIT_CAP_MS`.
   */
  private runFrame (now: number): void {
    if (this._isDestroyed || this.device?.isLost) return

    let heldMs: number | undefined
    if (this.engine.backend === 'webgl') {
      // Whether this hold waits for an occupancy copy, read before the cap can drop it: only
      // then is the hold an occupancy reading's cost
      const isOccupancyInFlight = this.webglSimulation.hasPendingOccupancyReadback
      // The simulation's copies (point pick, tracked positions, centroids, many-body cell
      // occupancy) and the link pick, which lives on the renderer
      if (this.webglSimulation.isReadbackPending || this.lines?.isPickReadbackPending) {
        if (!this.readbackWaitStartedAt) this.readbackWaitStartedAt = now
        if (now - this.readbackWaitStartedAt < READBACK_WAIT_CAP_MS) {
          this.readbackWaitTimeoutId = window.setTimeout(() => {
            this.readbackWaitTimeoutId = 0
            this.runFrame(performance.now())
          }, READBACK_WAIT_POLL_MS)
          return
        }
        this.webglSimulation.cancelPendingReadbacks()
        this.lines?.discardPendingPick()
      }
      // What the occupancy reading collected now cost: the whole hold, when one waited for it
      heldMs = this.readbackWaitStartedAt && isOccupancyInFlight ? now - this.readbackWaitStartedAt : 0
      this.readbackWaitStartedAt = 0
    } else if (this.webgpuRenderer?.isFrameInFlight) {
      this.frame()
      return
    } else if (!this.graph.pointsNumber) {
      if (this.hasPendingWebGPUClear) {
        this.renderFrame(now)
        if (!this.hasPendingWebGPUClear) {
          this.hasYieldedForWebGPUSelection = false
          this.webgpuRenderer?.trackFrameCompletion()
        } else if (!this.resizeObserver) {
          this.frame()
        }
      }
      return
    } else {
      // After the GPU is ready, give area feedback at most one refresh before drawing.
      const feedback = this.webgpuSelectionFeedback
      if (feedback?.revision === this.queryRevision && feedback.areaRequested) {
        if (!this.hasYieldedForWebGPUSelection) {
          this.hasYieldedForWebGPUSelection = true
          this.frame()
          return
        }
        feedback.areaRequested = false
      }
      this.hasYieldedForWebGPUSelection = false
    }

    // Check if simulation should end BEFORE rendering
    // This prevents one extra simulation step after alpha decays below ALPHA_MIN
    const { store: { alpha, isSimulationRunning } } = this
    if (alpha < ALPHA_MIN && isSimulationRunning) {
      this.end()
    }

    // Held only on a device the graph created: a host may draw to one it was given, and its
    // work would queue behind the copy
    this.renderFrame(now, this.simulation.ownsDevice ? heldMs : undefined)
    this.webgpuRenderer?.trackFrameCompletion()

    if (!this._isDestroyed && this.shouldKeepRendering()) {
      this.frame()
    }
  }

  /**
   * Request a redraw. No-op if a frame is already scheduled. All internal
   * events that can change visual state funnel through this.
   */
  private requestRender (): void {
    if (this._isDestroyed) return
    this.frame()
  }

  /**
   * Whether the loop must continue past the current frame — true while any
   * continuous activity can still change visual state.
   */
  private shouldKeepRendering (): boolean {
    // No ResizeObserver (jsdom, legacy embeds): nothing can wake the loop on a
    // resize, so keep it running — the per-frame size check in renderFrame then
    // works exactly like it did before on-demand rendering.
    if (!this.resizeObserver) return true
    // gl-bench derives FPS from frame cadence; keep the loop continuous while
    // the monitor is shown so its numbers stay meaningful.
    if (this.fpsMonitor) return true
    if (this.store.isSimulationRunning) return true // alpha floor handled by end() in frame()
    // Not isPending: only render()'s transition.start() activates a pending
    // transition, and render() schedules frames right after — while a
    // queued-but-never-rendered transition must not keep the loop alive.
    if (this.transition.isActive) return true
    if (this.dragInstance.isActive) return true
    if (this.zoomInstance.isRunning) return true // user gesture or programmatic d3 transition
    // Right-click repulsion runs regardless of isSimulationRunning (see runSimulationStep)
    if (this.rightClickPointer && this.config.enableRightClickRepulsion && this.config.enableSimulation) return true
    if (this.engine.backend === 'webgpu') return false
    // An issued async pick lands in resolvePendingPick() one or more frames
    // AFTER detection ran — by which time hasPendingHoverWork() is already
    // false. Keep the loop alive until the readback is collected, or the last
    // hover before the scene settles would never apply (and the readback slot
    // would stay occupied, blocking the next pick until something else wakes
    // the loop).
    if (this.points?.hasPendingPickReadback || this.lines?.hasPendingPickReadback) return true
    // Same for a non-blocking tracked, sampled or cluster-centroid readback: the
    // one issued after the simulation's last step must still be collected, or an
    // overlay reading with `nonBlocking` would stay a tick behind the settled layout.
    // An occupancy copy too, so its fence is not left open across an idle loop.
    if (this.points?.hasPendingTrackedReadback || this.points?.hasPendingSampledReadback ||
      this.webglSimulation.hasPendingCentroidReadback ||
      this.webglSimulation.hasPendingOccupancyReadback) return true
    return this.hasPendingHoverWork()
  }

  /**
   * Whether findHoveredItem() still has work to do. Keeps the loop alive
   * through the hover throttle (up to MAX_HOVER_DETECTION_DELAY frames) until
   * detection actually executes — which updates _lastCheckedMouseX/Y and
   * consumes _shouldForceHoverDetection, turning this false.
   */
  private hasPendingHoverWork (): boolean {
    if (!this._isPointerOnCanvas) return false
    if (this._shouldForceHoverDetection) return true
    const deltaX = Math.abs(this._lastMouseX - this._lastCheckedMouseX)
    const deltaY = Math.abs(this._lastMouseY - this._lastCheckedMouseY)
    return deltaX > MIN_MOUSE_MOVEMENT_THRESHOLD || deltaY > MIN_MOUSE_MOVEMENT_THRESHOLD
  }

  /**
   * Renders a single frame. This does NOT schedule the next frame.
   * On an external device the frame runs under cosmos's GL state and hands the
   * host its own back afterwards.
   * @param now - The scheduler timestamp for an automatic frame.
   * @param heldMs - Set for a WebGL frame on the graph's own device, whose next
   *   frame waits for the copies this one issues: how long it waited for an occupancy copy,
   *   0 when it did not. Unset for a frame that does not hold (`renderOneFrame()`, a device the
   *   host was given), which neither measures the occupancy nor collects a copy of it.
   */
  private renderFrame (now?: number, heldMs?: number): void {
    if (this._isDestroyed) return
    if (this.engine.backend === 'webgpu') {
      if (!this.device?.isLost) this.drawFrame(now)
      return
    }
    if (!this.store.pointsTextureSize) return

    this.webglSimulation.withExternalDeviceState(() => this.drawFrame(now, heldMs))
  }

  private advanceTransition (interpolatePositions: boolean): void {
    if (!this.transition.isActive) return
    const cycle = this.webgpuPositionTransition?.activeCycle
    // A nested frame can arrive before the replacement has started its own clock.
    if (cycle && cycle === this.preparingWebGPUPositionCycle) return
    if (this.isPreparingWebGPUStyles) return
    this.transition.step(() => {
      if (this._isDestroyed || !interpolatePositions) return
      if (this.engine.backend === 'webgpu') {
        this.webgpuPositionTransition?.applyProgress(this.engine.simulation, cycle, this.transition.progress)
      } else {
        this.points?.interpolatePosition(this.transition.progress)
        this.points?.gatherTrackers()
        this.markPickingBuffersStale()
      }
    })
  }

  /** The actual rendering logic of a frame. */
  private drawFrame (now?: number, heldMs?: number): void {
    const frameNow = now ?? performance.now()
    const eventBeforeResize = this.currentEvent
    // Frame callbacks can replace the monitor.
    const monitor = this.fpsMonitor
    monitor?.begin()
    // A manual WebGPU frame can arrive before the resize observer reports.
    // For the WebGL loop, the observer flags changes or we check on every frame
    // when no observer is available (see shouldKeepRendering).
    if (this.engine.backend === 'webgpu' || this._shouldSyncScreenSize || !this.resizeObserver) {
      this._shouldSyncScreenSize = false
      this.syncScreenSize()
    }
    this.fitInitialViewIfVisible()
    if (this.engine.backend === 'webgpu') {
      this.webgpuPressPicking?.recordFrame()
      const eventBeforeStep = this.currentEvent
      const simulation = this.engine.simulation
      this.advanceTransition(this.transition.isActiveFor(TransitionProperty.Positions))
      if (this._isDestroyed || this.device?.isLost) return
      this.runSimulationStep(false, now !== undefined && simulation.ownsDevice)
      const view = this.getWebGPUView()
      if (view && this.webgpuRenderer?.draw(this.withWebGPUTransition(view))) {
        this.lastWebGPUCanvasView = view
        this.webgpuPanView = undefined
        this.hasPendingWebGPUClear = false
      }
      // Resizing synchronizes the D3 transform. Keep the event that requested the frame or changed its view during the tick.
      const event = eventBeforeStep === this.currentEvent ? eventBeforeResize : this.currentEvent
      this.updateWebGPUHover(event && 'transform' in event ? event : undefined)
      monitor?.end(frameNow)
      this.currentEvent = undefined
      return
    }
    // Collect before the frame queues GPU work: `getBufferSubData` waits behind
    // whatever commands are already queued. An occupancy copy only a held frame
    // collects (SimulationStepOptions.held); any other drops it.
    this.webglSimulation.collectReadbacks(heldMs)

    const shouldInterpolatePositions = this.transition.isActiveFor(TransitionProperty.Positions)
    const shouldAnimatePointColors = this.transition.isActiveFor(TransitionProperty.PointColors)
    const shouldAnimatePointSizes = this.transition.isActiveFor(TransitionProperty.PointSizes)
    const shouldAnimateStrokeColors = this.transition.isActiveFor(TransitionProperty.PointStrokeColors)
    const shouldAnimateStrokeWidths = this.transition.isActiveFor(TransitionProperty.PointStrokeWidths)
    const shouldAnimateLinkColors = this.transition.isActiveFor(TransitionProperty.LinkColors)
    const shouldAnimateLinkWidths = this.transition.isActiveFor(TransitionProperty.LinkWidths)
    this.advanceTransition(shouldInterpolatePositions)
    if (this._isDestroyed) return

    this.points?.setTransitionProgress(
      this.transition.progress, shouldAnimatePointColors, shouldAnimatePointSizes, shouldInterpolatePositions,
      shouldAnimateStrokeColors, shouldAnimateStrokeWidths
    )
    this.lines?.setTransitionProgress(
      this.transition.progress, shouldAnimateLinkColors, shouldAnimateLinkWidths, shouldInterpolatePositions,
      shouldAnimatePointSizes
    )

    if (!this.dragInstance.isActive) {
      // Collect the result of a previously issued async pick (if the GPU is done)
      // before possibly issuing a new one.
      this.resolvePendingPick()
      this.findHoveredItem()
    }

    // Run simulation step (respects isSimulationRunning)
    // When simulation ends, forces stop but rendering continues
    this.runSimulationStep(false, heldMs !== undefined)

    // Create a single render pass for drawing (points, lines, etc.)
    // Simulation will use separate render passes later
    if (this.device) {
      const backgroundColor = this.store.backgroundColor ?? [0, 0, 0, 1]
      const drawRenderPass = this.device.beginRenderPass({
        clearColor: backgroundColor,
        clearDepth: 1,
        clearStencil: 0,
      })

      this.drawToRenderPass(drawRenderPass)

      if (this.dragInstance.isActive) {
        // Swap-before-write: after the swap, `previous` holds the freshest positions so drag()
        // reads those and writes the drag result into `current`. This runs
        // after points.draw() above — the drag result becomes visible on
        // the next frame; gatherTrackers() picks it up immediately below.
        this.points?.swapFbo()
        this.points?.drag()
        // Update tracked positions after drag, even when simulation is disabled
        this.points?.gatherTrackers()
        this.markPickingBuffersStale()
      }

      drawRenderPass.end()
      this.device.submit()
    }

    // After every position write this frame (transition, simulation step, drag) and its
    // gatherTrackers(), so a non-blocking read collected next frame sees the newest of them.
    // The centroid readback sums those positions itself before it is issued.
    this.webglSimulation.issueReadbacks()

    monitor?.end(frameNow)

    this.currentEvent = undefined
  }

  private stopFrames (): void {
    this.webgpuSelectionFeedback = undefined
    this.hasYieldedForWebGPUSelection = false
    if (this.requestAnimationFrameId) {
      window.cancelAnimationFrame(this.requestAnimationFrameId)
      this.requestAnimationFrameId = 0 // Reset to 0
    }
    if (this.readbackWaitTimeoutId) {
      window.clearTimeout(this.readbackWaitTimeoutId)
      this.readbackWaitTimeoutId = 0
    }
    this.readbackWaitStartedAt = 0
  }

  /**
   * Called automatically when simulation completes (alpha < ALPHA_MIN).
   * Rendering continues after this is called (for rendering/interaction).
   */
  private end (): void {
    this.simulation.end()
    // Force hover detection on next frame since points may have moved under stationary mouse
    this._shouldForceHoverDetection = true
  }

  private onClick (event: MouseEvent): void {
    if (this._shouldSuppressNextClick) {
      // Long-press just fired contextmenu for this same touch; drop the
      // synthesized click so callers don't see a click + contextmenu pair.
      this._shouldSuppressNextClick = false
      return
    }
    if (this.engine.backend === 'webgpu') {
      this.pickWebGPUPointerAction('click', event).catch(error => console.error(error))
      return
    }
    this.dispatchClick(event, () => this.getHoveredTarget())
  }

  private getHoveredTarget (): PointerTarget {
    const { hoveredPoint, hoveredLinkIndex } = this.store
    if (hoveredPoint) return { kind: 'point', ...hoveredPoint }
    return hoveredLinkIndex === undefined ? 'background' : { kind: 'link', index: hoveredLinkIndex }
  }

  private getWebGPUCanvasSample (
    canvasPosition: [number, number], afterReplay: boolean
  ): { view: GraphView; position: [number, number] | null } | undefined {
    const drawnView = this.getWebGPUInteractionView(afterReplay)
    const { clientWidth, clientHeight } = this.canvas
    if (!drawnView || !clientWidth || !clientHeight || !this.webgpuRenderer) return undefined
    const view = { ...drawnView, hoveredLink: this.store.hoveredLinkIndex }
    const position = mapCanvasBitmapPosition(this.canvas, canvasPosition, view)
    return { view, position }
  }

  private getWebGPUInteractionView (afterReplay = false): GraphView | undefined {
    // Deferred picks and pan gestures use the updated camera before the next canvas draw.
    if (afterReplay) return this.getWebGPUView()
    return this.webgpuPanView ?? this.lastWebGPUCanvasView ?? this.getWebGPUView()
  }

  private async pickWebGPUPointerAction (
    kind: PointerAction, event: MouseEvent, position?: [number, number]
  ): Promise<void> {
    const { webgpuRenderer, device, config } = this
    if (this._isDestroyed || !webgpuRenderer || !device || device.isLost) return
    const hasCallback = kind === 'click'
      ? config.onClick || config.onPointClick || config.onLinkClick || config.onBackgroundClick
      : config.onContextMenu || config.onPointContextMenu || config.onLinkContextMenu || config.onBackgroundContextMenu
    if (!hasCallback) return
    const canvasPosition = position ?? getCanvasPointerPosition(this.canvas, event)

    const action: PendingWebGPUPointerAction = { kind, event }
    this.pendingWebGPUPointerActions.push(action)
    try {
      // Replay can move the point under the pointer before a dependent pick starts.
      const sample = async (afterReplay: boolean): Promise<PointerTarget | 'cancelled'> => {
        if (this._isDestroyed || device.isLost) return 'cancelled'
        action.revision = this.queryRevision
        const pick = this.getWebGPUCanvasSample(canvasPosition, afterReplay)
        if (!pick) return 'cancelled'
        if (!pick.position) return 'background'
        const view = this.withWebGPUTransition(pick.view)
        action.linkTopologyRevision = webgpuRenderer.appliedLinkTopologyRevision
        const hit = await webgpuRenderer.pick(...pick.position, view, this.store.isLinkHoveringEnabled)
        return hit === null ? 'background' : hit ?? 'cancelled'
      }
      action.target = (this.webgpuPressPicking ? await this.webgpuPressPicking.afterRelease(sample) : await sample(false)) ?? 'cancelled'
    } catch (error) {
      action.target = 'cancelled'
      if (!this._isDestroyed && !device.isLost && (action.revision === undefined || action.revision === this.queryRevision)) console.error(error)
    }
    this.deliverWebGPUPointerActions()
  }

  private deliverWebGPUPointerActions (): void {
    while (this.pendingWebGPUPointerActions.length) {
      if (this._isDestroyed || this.device?.isLost) {
        this.pendingWebGPUPointerActions.length = 0
        return
      }
      const { target, revision, linkTopologyRevision, event, kind } = this.pendingWebGPUPointerActions[0]!
      const stale = revision !== undefined && revision !== this.queryRevision
      if (target === undefined && !stale) return
      this.pendingWebGPUPointerActions.shift()
      if (stale || target === undefined || target === 'cancelled') continue
      if (target !== 'background' && target.kind === 'link' &&
        linkTopologyRevision !== this.webgpuRenderer?.appliedLinkTopologyRevision) continue
      try {
        if (kind === 'click') this.dispatchClick(event, () => target)
        else this.dispatchContextMenu(event, () => target)
      } catch (error) {
        console.error(error)
      }
    }
  }

  private dispatchClick (event: MouseEvent, getTarget: () => PointerTarget): void {
    const initialTarget = getTarget()
    const point = initialTarget !== 'background' && initialTarget.kind === 'point' ? initialTarget : undefined
    this.config.onClick?.(point?.index, point?.position, event)

    // A WebGL callback can change hover synchronously. WebGPU supplies the same sampled target to both callbacks.
    const target = getTarget()
    if (target === 'background') this.config.onBackgroundClick?.(event)
    else if (target.kind === 'point') this.config.onPointClick?.(target.index, target.position, event)
    else this.config.onLinkClick?.(target.index, event)
  }

  private updateMousePosition (event: MouseEvent | D3DragEvent<HTMLCanvasElement, undefined, Hovered>): void {
    if (!event) return
    const mouseX = (event as MouseEvent).offsetX ?? (event as D3DragEvent<HTMLCanvasElement, undefined, Hovered>).x
    const mouseY = (event as MouseEvent).offsetY ?? (event as D3DragEvent<HTMLCanvasElement, undefined, Hovered>).y
    if (mouseX === undefined || mouseY === undefined) return
    this.store.mousePosition = this.zoomInstance.convertScreenToSpacePosition([mouseX, mouseY])
    this.store.screenMousePosition = [mouseX, (this.store.screenSize[1] - mouseY)]
  }

  private onContextMenu (event: MouseEvent): void {
    event.preventDefault()
    if (!this.longPress.acceptContextMenu(event)) return
    this._shouldSuppressNextClick = true
    this.fireContextMenu(event)
  }

  /**
   * Dispatch the contextmenu callback chain — shared between the desktop
   * `contextmenu` handler and the touch/pen long-press timer.
   */
  private fireContextMenu (event: MouseEvent, position?: [number, number]): void {
    if (this.engine.backend === 'webgpu') {
      this.pickWebGPUPointerAction('contextmenu', event, position).catch(error => console.error(error))
      return
    }
    this.dispatchContextMenu(event, () => this.getHoveredTarget())
  }

  private dispatchContextMenu (event: MouseEvent, getTarget: () => PointerTarget): void {
    const initialTarget = getTarget()
    const point = initialTarget !== 'background' && initialTarget.kind === 'point' ? initialTarget : undefined
    this.config.onContextMenu?.(point?.index, point?.position, event)

    const target = getTarget()
    if (target === 'background') this.config.onBackgroundContextMenu?.(event)
    else if (target.kind === 'point') this.config.onPointContextMenu?.(target.index, target.position, event)
    else this.config.onLinkContextMenu?.(target.index, event)
  }

  /**
   * Updates cosmos state to match the canvas's CSS size:
   * - `store.screenSize`
   * - the zoom transform — re-centered so the view keeps looking at the same spot
   * - the screen-sized sampling grids and picking FBOs
   *
   * WebGL uses luma.gl's autoResize for the drawing buffer. WebGPU sizes it
   * through the renderer when it draws the canvas.
   *
   * Skips the work when the CSS size is unchanged. Pass `force` when state must
   * be rebuilt at the same size (e.g. a new `spaceSize` moves the world origin).
   */
  private syncScreenSize (force = false): void {
    // Headless: no canvas, no screen — every view-dependent quantity stays inert.
    if (this._isHeadless || !this.canvas) return
    if (this._isDestroyed) return
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    const [prevW, prevH] = this.store.screenSize

    if (force || prevW !== w || prevH !== h) {
      const { k } = this.zoomInstance.eventTransform
      const centerPosition = this.zoomInstance.convertScreenToSpacePosition([prevW / 2, prevH / 2])

      this.store.updateScreenSize(w, h)
      this.canvasD3Selection
        ?.call(this.zoomInstance.behavior.transform, this.zoomInstance.getTransform(centerPosition, k))
      this.points?.updateSampledPointsGrid()
      this.lines?.updateSampledLinksGrid()
      // Only update link index FBO if link hovering is enabled
      if (this.store.isLinkHoveringEnabled) {
        this.lines?.updateLinkIndexFbo()
      }
      // The picking buffers are sized to the screen; a resize invalidates them.
      this.markPickingBuffersStale()
    }
  }

  private updateZoomDragBehaviors (): void {
    if (this._isHeadless) return
    if (this.engine.backend === 'webgl') {
      if (this.config.enableDrag) {
        this.canvasD3Selection?.call(this.dragInstance.behavior)
      } else {
        this.canvasD3Selection
          ?.call(this.dragInstance.behavior)
          .on('.drag', null)
      }
    }

    if (this.config.enableZoom) {
      this.canvasD3Selection?.call(this.zoomInstance.behavior)
    } else {
      this.canvasD3Selection
        ?.call(this.zoomInstance.behavior)
        .on('wheel.zoom', null)
    }

    this.updateCanvasTouchAction()
  }

  /**
   * Only steal touch gestures when cosmos uses them. With both flags off
   * the page can scroll over the canvas.
   */
  private updateCanvasTouchAction (): void {
    this.canvas.style.touchAction =
      this.config.enableDrag || this.config.enableZoom ? 'none' : ''
  }

  private findHoveredItem (immediate = false): void {
    if (this._isDestroyed || this.engine.backend === 'webgpu') return
    if (!immediate && !this._isPointerOnCanvas) return
    // TODO: Hover can stay enabled during point size transitions once point picking
    // consumes the same interpolated point sizes as the draw pass.
    // Picking is unreliable mid-transition, so we skip even when called immediately.
    if (this.transition.isActiveFor(TransitionProperty.PointSizes)) return
    if (!immediate && this._findHoveredItemExecutionCount < MAX_HOVER_DETECTION_DELAY) {
      this._findHoveredItemExecutionCount += 1
      return
    }

    // Check if mouse has moved significantly since last hover detection
    const deltaX = Math.abs(this._lastMouseX - this._lastCheckedMouseX)
    const deltaY = Math.abs(this._lastMouseY - this._lastCheckedMouseY)
    const mouseMoved = deltaX > MIN_MOUSE_MOVEMENT_THRESHOLD || deltaY > MIN_MOUSE_MOVEMENT_THRESHOLD

    // Skip if mouse hasn't moved AND not forced
    if (!immediate && !mouseMoved && !this._shouldForceHoverDetection) {
      return
    }

    // The view transform is an input to the picking buffer — a zoom or resize
    // since the last detection invalidates it.
    this.updatePickingBufferStaleness()

    const isLinkPickingActive = !!this.graph.linksNumber && this.store.isLinkHoveringEnabled
    if (immediate) {
      // Clicks, drag starts and long-presses need the result within the same
      // event — take the small synchronous window reads. A pick still in
      // flight from the hover path is now superseded: left pending, it would
      // land a frame later and overwrite this fresh result (clearing the
      // hovered point right before its click callback fires).
      this.points?.discardPendingPick()
      this.lines?.discardPendingPick()
      const picked = this.points?.pickPointSync() ?? null
      let pickedLink: number | null | undefined
      // Points win over links, so the link read is only needed with no point hit
      if (!picked && isLinkPickingActive) pickedLink = this.lines?.pickLinkSync() ?? null
      this.processHoverResult(picked, pickedLink, this.currentEvent)
    } else {
      // Frame-loop hover reads asynchronously (PBO + fence): the results are
      // collected by resolvePendingPick() one or more frames later, so the
      // pipeline never stalls on a readback. When a readback slot is still
      // draining a previous pick, the request reports failure — leave the
      // detection trigger armed (checked position, force flag) so the
      // detection retries once the slot frees instead of being lost.
      const pointIssued = this.points ? this.points.requestPickPoint() : true
      const linkIssued = isLinkPickingActive && this.lines ? this.lines.requestPickLink() : true
      if (!pointIssued || !linkIssued) return
    }

    // Detection executed (or its async reads were issued) — consume the
    // triggers so hasPendingHoverWork() lets the loop idle again. The throttle
    // counter resets only here: a failed issue above keeps it at the
    // threshold, so the retry runs on the next frame instead of waiting out
    // another full throttle cycle.
    this._findHoveredItemExecutionCount = 0
    this._lastCheckedMouseX = this._lastMouseX
    this._lastCheckedMouseY = this._lastMouseY
    this._shouldForceHoverDetection = false
  }

  /** Marks both picking buffers stale when the view transform changed since the last check. */
  private updatePickingBufferStaleness (): void {
    const matrix = this.store.transformationMatrix4x4
    if (numberArraysEqual(this._lastPickingMatrix, matrix)) return
    this._lastPickingMatrix = Array.from(matrix)
    this.markPickingBuffersStale()
  }

  /**
   * Marks the point and link picking buffers stale — the scene they were
   * rasterized from (positions, sizes/widths, status, view transform) changed.
   */
  private markPickingBuffersStale (): void {
    if (this.points) this.points.isPickingBufferStale = true
    if (this.lines) this.lines.isLinkIndexBufferStale = true
  }

  /** Applies the results of async picks once the GPU readbacks complete. */
  private resolvePendingPick (): void {
    // Always drain the readbacks (take* consumes them), but discard a result
    // that landed after the pointer left the canvas: pointerleave already
    // cleared hover, and re-applying a pick for a cursor that's gone would leave
    // it stuck. The synchronous hover path likewise skips when off-canvas.
    // Reads are issued point-first, and fences signal in submission order, so a
    // ready link result implies the point result of the same detection is ready.
    const picked = this.points?.takePickResult()
    const pickedLink = this.lines?.takePickLinkResult()
    if (picked === undefined && pickedLink === undefined) return
    if (!this._isPointerOnCanvas) return
    this.processHoverResult(picked, pickedLink, this.currentEvent)
  }

  private getWebGPULinkHoverProgress (view: GraphView): number {
    const renderer = this.webgpuRenderer
    if (!this.store.isLinkHoveringEnabled || !this.config.renderLinks ||
        (!renderer?.isAnimatingLinkStyle('colors') && !renderer?.isAnimatingLinkStyle('widths'))) return 1
    return view.styleProgress ?? this.withWebGPUTransition(view).styleProgress ?? 1
  }

  private updateWebGPUHover (event?: WebGPUHoverEvent): void {
    if (this._isDestroyed || this.device?.isLost || !this.webgpuRenderer) return
    const hoverPaused = this.dragInstance.isActive || this.webgpuPressPicking?.isPending ||
      this.transition.isActiveFor(TransitionProperty.PointSizes)
    let canvasPosition: [number, number] | undefined
    if (event && 'pointerId' in event) {
      canvasPosition = getCanvasPointerPosition(this.canvas, event)
      const previous = this.webgpuHoverPointer
      const pointer = trackCanvasPointer(this.canvas, event, canvasPosition)
      this.webgpuHoverPointer = pointer
      if (hoverPaused && previous && (previous.clientX !== pointer.clientX || previous.clientY !== pointer.clientY ||
          previous.offsetX !== pointer.offsetX || previous.offsetY !== pointer.offsetY)) {
        this.webgpuHoverRevision++
        this.latestWebGPUHover = undefined
      }
    }
    const pointer = this.webgpuHoverPointer
    if (!pointer || hoverPaused) return
    const view = this.getWebGPUInteractionView()
    if (!view) return
    canvasPosition ??= getTrackedCanvasPointerPosition(this.canvas, pointer)
    const { clientWidth, clientHeight } = this.canvas
    const position = clientWidth && clientHeight ? mapCanvasBitmapPosition(this.canvas, canvasPosition, view) : null
    const geometry = [view.width, view.height, view.pixelRatio, view.x, view.y, view.scale, ...(position ?? [])]
    const latest = this.latestWebGPUHover
    // A return to the same pixel still supersedes a sample taken before the pointer left.
    if (!latest || !numberArraysEqual(latest.geometry, geometry)) this.webgpuHoverRevision++
    const layoutRevision = this.queryRevision
    const hoverRevision = this.webgpuHoverRevision
    const linkRevision = this.webgpuLinkHoverRevision
    // Animation progress requests a newer sample while allowing an in-flight read to finish.
    const linkProgress = position ? this.getWebGPULinkHoverProgress(view) : 1
    const positionVersion = this.getPointPositionBuffer()?.version
    if (latest && latest.layoutRevision === layoutRevision && latest.hoverRevision === hoverRevision &&
        latest.linkRevision === linkRevision && latest.linkProgress === linkProgress && latest.positionVersion === positionVersion) {
      // A press can pause this request before it reaches the GPU.
      if (latest.position && !latest.submitted && !this.hasPendingWebGPUHover) this.readWebGPUHover(latest)
      return
    }

    const request = { event, position, view, geometry, layoutRevision, hoverRevision, linkRevision, linkProgress, positionVersion, submitted: false }
    this.latestWebGPUHover = request
    if (!position) this.applyWebGPUHover(null, event)
    else if (!this.hasPendingWebGPUHover) this.readWebGPUHover(request)
  }

  private async readWebGPUHover (request: WebGPUHoverRequest): Promise<void> {
    const { webgpuRenderer, device } = this
    const { position, view, layoutRevision, hoverRevision, event } = request
    if (this._isDestroyed || !webgpuRenderer || !device || device.isLost || !position ||
        this.dragInstance.isActive || this.webgpuPressPicking?.isPending || this.transition.isActiveFor(TransitionProperty.PointSizes) ||
        layoutRevision !== this.queryRevision || hoverRevision !== this.webgpuHoverRevision) return

    this.hasPendingWebGPUHover = true
    // A queued request samples the link styles in effect when its GPU read starts.
    const linkRevision = this.webgpuLinkHoverRevision
    request.linkRevision = linkRevision
    let retryLinkPick = false
    try {
      const pickView = this.withWebGPUTransition({ ...view, hoveredLink: this.store.hoveredLinkIndex })
      request.linkProgress = this.getWebGPULinkHoverProgress(pickView)
      // Graph checks the dependencies of this sample, including changes made after readback.
      const hit = await webgpuRenderer.pick(...position, pickView, this.store.isLinkHoveringEnabled)
      request.submitted = true
      // A physics tick asks for another sample. Pointer, view, and explicit layout changes supersede this one.
      if (hit === undefined || this._isDestroyed || device.isLost ||
          layoutRevision !== this.queryRevision || hoverRevision !== this.webgpuHoverRevision) return
      // Points take precedence over links, so only link hits and misses need a fresh link sample.
      if (hit?.kind === 'point' || linkRevision === this.webgpuLinkHoverRevision) this.applyWebGPUHover(hit, event)
      else retryLinkPick = true
    } catch (error) {
      if (!this._isDestroyed && !device.isLost) console.error(error)
    } finally {
      this.hasPendingWebGPUHover = false
      const latest = this.latestWebGPUHover
      if (latest && latest !== request) this.readWebGPUHover(latest)
      else if (retryLinkPick) this.updateWebGPUHover()
    }
  }

  private applyWebGPUHover (hit: GraphPick | null, event: InteractionEvent | undefined): void {
    if (this.processHoverResult(hit?.kind === 'point' ? hit : null, hit?.kind === 'link' ? hit.index : null, event)) {
      this.requestRender()
    }
  }

  /**
   * Applies point and link pick results and fires the hover callbacks —
   * `undefined` for either means "no new information, keep the current state".
   * Frame-driven picks can resolve without a triggering event.
   */
  private processHoverResult (picked: Hovered | null | undefined, pickedLink: number | null | undefined, event: InteractionEvent | undefined): boolean {
    if (this._isDestroyed) return false
    // Two-phase hover detection: first update state, then fire callbacks.
    // This guarantees mouseout fires before mouseover when transitioning
    // between element types (e.g. link → point).
    const point = picked === undefined ? { mouseover: false, mouseout: false } : this.applyPickedPoint(picked)
    let link = { mouseover: false, mouseout: false }

    if (this.graph.linksNumber && this.store.isLinkHoveringEnabled) {
      if (this.store.hoveredPoint) {
        // A hovered point takes priority — a link is never hovered through it
        link = this.applyPickedLink(null)
      } else if (pickedLink !== undefined) {
        link = this.applyPickedLink(pickedLink)
      }
    } else if (this.store.hoveredLinkIndex !== undefined) {
      // Clear stale hoveredLinkIndex when there are no links
      link = this.applyPickedLink(null)
    }

    // Fire mouseout events first
    if (point.mouseout) this.config.onPointMouseOut?.(event)
    if (link.mouseout) this.config.onLinkMouseOut?.(event)

    // Then fire mouseover events
    if (point.mouseover && this.store.hoveredPoint) {
      const idx = this.store.hoveredPoint.index
      this.config.onPointMouseOver?.(
        this.store.hoveredPoint.index,
        this.store.hoveredPoint.position,
        event,
        this.points?.isPointHighlighted(idx) ?? this.webgpuRenderer?.isPointHighlighted(idx) ?? false,
        this.points?.isPointOutlined(idx) ?? this.webgpuRenderer?.isPointOutlined(idx) ?? false
      )
    }
    if (link.mouseover && this.store.hoveredLinkIndex !== undefined) {
      this.config.onLinkMouseOver?.(this.store.hoveredLinkIndex)
    }

    this.updateCanvasCursor()
    return point.mouseover || point.mouseout || link.mouseover || link.mouseout
  }

  /** Applies a picked point to the store. Returns flags for deferred callback firing. */
  private applyPickedPoint (picked: Hovered | null): { mouseover: boolean; mouseout: boolean } {
    let isMouseover = false
    let isMouseout = false

    // A result read against a dataset that has since been replaced can carry
    // an index past the current point count — never let it reach user
    // callbacks. (Data updates cancel in-flight picks; this is the backstop.)
    if (picked && picked.index >= (this.graph.pointsNumber ?? 0)) picked = null

    if (picked) {
      if (this.store.hoveredPoint === undefined || this.store.hoveredPoint.index !== picked.index) {
        isMouseover = true
      }
      this.store.hoveredPoint = picked
    } else {
      if (this.store.hoveredPoint) isMouseout = true
      this.store.hoveredPoint = undefined
    }

    return { mouseover: isMouseover, mouseout: isMouseout }
  }

  /** Applies a picked link to the store. Returns flags for deferred callback firing. */
  private applyPickedLink (pickedLinkIndex: number | null): { mouseover: boolean; mouseout: boolean } {
    let isMouseover = false
    let isMouseout = false

    // Backstop against a stale async result decoded from a replaced link set —
    // an out-of-range index must never reach store state or user callbacks.
    if (pickedLinkIndex !== null && pickedLinkIndex >= (this.graph.linksNumber ?? 0)) pickedLinkIndex = null

    if (pickedLinkIndex !== null) {
      if (this.store.hoveredLinkIndex !== pickedLinkIndex) isMouseover = true
      this.store.hoveredLinkIndex = pickedLinkIndex
    } else {
      if (this.store.hoveredLinkIndex !== undefined) isMouseout = true
      this.store.hoveredLinkIndex = undefined
    }

    // The hovered link is drawn wider in the index pass (hover hysteresis), so
    // a hover change invalidates the link picking buffer.
    if ((isMouseover || isMouseout) && this.lines) this.lines.isLinkIndexBufferStale = true

    return { mouseover: isMouseover, mouseout: isMouseout }
  }

  private updateCanvasCursor (): void {
    const { hoveredPointCursor, hoveredLinkCursor } = this.config
    if (this.dragInstance.isActive) select(this.canvas).style('cursor', 'grabbing')
    else if (this.store.hoveredPoint) {
      const canDragPoint = this.config.enableDrag && !this.store.isSpaceKeyPressed
      select(this.canvas).style('cursor', canDragPoint ? 'grab' : hoveredPointCursor)
    } else if (this.store.isLinkHoveringEnabled && this.store.hoveredLinkIndex !== undefined) {
      select(this.canvas).style('cursor', hoveredLinkCursor)
    } else select(this.canvas).style('cursor', null)
  }

  private setSpaceKeyPressed (pressed: boolean): void {
    if (this.store.isSpaceKeyPressed === pressed) return
    this.store.isSpaceKeyPressed = pressed
    this.updateCanvasCursor()
  }

  private addAttribution (): void {
    if (!this.config.attribution) return
    this.attributionDivElement = document.createElement('div')
    this.attributionDivElement.style.cssText = `
      user-select: none;
      position: absolute;
      bottom: 0;
      right: 0;
      color: var(--cosmosgl-attribution-color);
      margin: 0 0.6rem 0.6rem 0;
      font-size: 0.7rem;
      font-family: inherit;
    `
    // Sanitize the attribution HTML content to prevent XSS attacks
    // Use more permissive settings for attribution since it's controlled by the library user
    this.attributionDivElement.innerHTML = sanitizeHtml(this.config.attribution, {
      ALLOWED_TAGS: ['a', 'b', 'i', 'em', 'strong', 'span', 'div', 'p', 'br', 'img'],
      ALLOWED_ATTR: ['href', 'target', 'class', 'id', 'style', 'src', 'alt', 'title'],
    })
    this.store.div?.appendChild(this.attributionDivElement)
  }
}

/** Constructor options. Omit `webgpu` or pass `false` to use WebGL 2. */
export type GraphOptions<WebGPU extends boolean = false> = GraphConfig & (
  { webgpu: WebGPU } | ([WebGPU] extends [false] ? { webgpu?: false } : never)
)

// Consumer declarations need public names for inferred instances and constructor references.
export type WebGLGraphInstance = GraphImplementation & { readonly backend: 'webgl'; readonly simulation: GraphSimulation }
export type WebGPUGraphInstance = Omit<
  GraphImplementation,
  'simulation' | 'getPointPositions' | 'getPointPositionsArray' | 'getPointPositionTexture' | 'findPointsInRect' | 'findPointsInPolygon'
> & {
  readonly backend: 'webgpu';
  readonly simulation: Omit<WebGPUSimulation,
    'applyValidatedData' | 'applyPointStyleChannels' | 'applyLinkStyleUpdate' | 'markPositionsChanged' |
    'hasOnlyLinkTopologyUpdate' | 'hasPendingData' | 'hasPendingPositionUpdate' | 'hasAppliedPoint' | 'applyConfigChanges'
  >;
  /** Returns current cluster centroids, or `[]` if the read is invalidated. */
  readonly getClusterPositionsAsync: () => Promise<number[]>;
}

/** `Graph` uses WebGL 2 by default. `new Graph(div, { webgpu: true })` returns a `Graph<true>`. */
export type Graph<WebGPU extends boolean = false> = WebGPU extends true ? WebGPUGraphInstance : WebGLGraphInstance

type GraphContainer = HTMLDivElement | null | undefined

export interface GraphConstructor {
  readonly prototype: Graph;

  /**
   * Select WebGPU at construction with `{ webgpu: true }`. A borrowed device must
   * match the selected backend. Initialization failures reject `ready`.
   * Pass `null` or `undefined` for a headless Graph.
   */
  new <WebGPU extends boolean = false> (
    div: GraphContainer,
    options: GraphOptions<WebGPU>,
    devicePromise?: Promise<Device>
  ): Graph<WebGPU>;

  // A conditional options object can omit the flag and select WebGL. Keep this
  // overload generic so subclasses inherit only the WebGL constructor.
  new <Container extends GraphContainer, Flag extends boolean | undefined> (
    div: Container,
    options: GraphConfig & { webgpu?: Flag },
    devicePromise?: Promise<Device>
  ): Graph<Flag extends true ? boolean : false>;

  /** Create a WebGL 2 Graph. Pass `null` or `undefined` for a headless Graph. */
  new (div: GraphContainer, options?: GraphOptions, devicePromise?: Promise<Device>): Graph;

  [Symbol.hasInstance]<Prototype extends Graph> (
    this: { prototype: Prototype }, value: unknown
  ): value is Graph extends Prototype ? Graph<boolean> : Prototype;
}

// TypeScript shares the Graph name between instance types and the constructor.
// eslint-disable-next-line no-redeclare
export const Graph = GraphImplementation as unknown as GraphConstructor

export type { GraphConfig, GraphSimulationConfig, GraphSimulationConfigInterface, PointStrokeShade, RepulsionQuality } from './config'
export type { GraphDrawOptions } from '@/graph/host-rendering'
export { GraphSimulation } from './simulation'
export type { PointPositionTexture, PositionTextureSource } from './simulation'
export type { PositionsReadOptions } from './simulation'
export type { PointTracker } from './modules/Points/point-tracker'
export type { PointPositionBuffer } from './webgpu/simulation'
export { WebGPUCapacityError } from './webgpu/modules/Shared/compute'
export { PointShape, LinkStyle, LinkArrowPosition } from './modules/GraphData'
export type { LinksByPoint } from './modules/GraphData'
export { TransitionEasing } from './modules/Transition'

export * from './variables'
export * from './helper'
