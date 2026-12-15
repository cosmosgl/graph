import { select } from 'd3-selection'
import 'd3-transition'
import { zoom, ZoomTransform, zoomIdentity, D3ZoomEvent } from 'd3-zoom'
import { mat3 } from 'gl-matrix'
import { Store } from '@/graph/modules/Store'
import { type GraphConfigInterface } from '@/graph/config'
import { clamp } from '@/graph/helper'

export class Zoom {
  public readonly store: Store
  public readonly config: GraphConfigInterface
  public eventTransform = zoomIdentity
  public behavior = zoom<HTMLCanvasElement, undefined>()
    // The zoom-out floor bounds the largest span a view can frame: at slope 1 (one world
    // unit is one CSS pixel at zoom 1), fitting span W into width w at padding p needs
    // w(1 − 2p)/W. A floor of 0.001 silently cut fits short above ~800k units on a 1000px
    // viewport; 1e-6 frames ~8e8 units, far past where float32 positions stop resolving
    // a layout (~1e6 units), so the floor is never what limits a fit. It is d3-zoom's
    // only extent, so it bounds every zoom: wheel, pinch, double-click, setZoomLevel and
    // initialZoomLevel reach it too (a separate gesture floor would snap a deeper fit
    // back up to it on the next wheel event).
    .scaleExtent([1e-6, Infinity])
    .filter((event: MouseEvent | WheelEvent | TouchEvent): boolean => {
      // With zooming disabled only `wheel.zoom` used to be detached, leaving
      // double-click and pinch zoom active. Panning must keep working, so
      // block just the scale-changing gestures here instead.
      if (!this.config.enableZoom) {
        // `touchend` blocks double-tap: d3-zoom reroutes the second tap's
        // touchend into its dblclick handler, which re-applies this filter.
        // Pan gestures never reach the filter with a touchend, so this only
        // stops the double-tap zoom.
        if (event.type === 'wheel' || event.type === 'dblclick' || event.type === 'touchend') return false
        if ('touches' in event && event.touches.length > 1) return false
      }
      // Mirrors d3-zoom's default filter.
      if ((event.ctrlKey && event.type !== 'wheel') || ((event as MouseEvent).button ?? 0) !== 0) return false
      // D3 can interrupt an animation before it reports this event through its zoom callbacks.
      this.recordUserInput(event)
      return true
    })
    .on('start', (e: D3ZoomEvent<HTMLCanvasElement, undefined>) => {
      if (this.isHostTransformInProgress) return
      this.isRunning = true
      // User-driven zooms (scroll, pinch) clear any programmatic override
      // so they fall back to the config value.
      const userDriven = !!e.sourceEvent
      if (userDriven) {
        this.shouldEnableSimulationDuringZoomOverride = undefined
        this.recordUserInput(e.sourceEvent)
      }
      this.config.onZoomStart?.(e, userDriven)
    })
    .on('zoom', (e: D3ZoomEvent<HTMLCanvasElement, undefined>) => {
      this.applyEventTransform(e.transform)
      if (this.isHostTransformInProgress) return

      const userDriven = !!e.sourceEvent
      if (userDriven) this.recordUserInput(e.sourceEvent)
      this.config.onZoom?.(e, userDriven)
    })
    .on('end', (e: D3ZoomEvent<HTMLCanvasElement, undefined>) => {
      if (this.isHostTransformInProgress) return
      this.isRunning = false

      const userDriven = !!e.sourceEvent
      this.config.onZoomEnd?.(e, userDriven)
    })

  public isRunning = false
  /** Per-call override for `enableSimulationDuringZoom` config, set by programmatic zoom methods.
   * Stale value after transition ends is harmless since `isRunning` is `false` at that point.
   * Cleared on user-driven zoom start. */
  public shouldEnableSimulationDuringZoomOverride: boolean | undefined = undefined
  private isHostTransformInProgress = false
  private readonly seenUserInput = new WeakSet<Event>()

  public constructor (store: Store, config: GraphConfigInterface, private readonly onUserInput: () => void) {
    this.store = store
    this.config = config
  }

  public get isApplyingHostTransform (): boolean { return this.isHostTransformInProgress }

  /** @internal Preserve the order of native camera input even when D3 receives it later. */
  public recordUserInput (event: Event): void {
    if (event.type === 'wheel' && (event as WheelEvent).deltaY === 0) return
    // A gesture may emit start, zoom and later animation ticks with the same native event.
    if (this.seenUserInput.has(event)) return
    this.seenUserInput.add(event)
    this.onUserInput()
  }

  /** Applies a silent host view and rebases D3's gesture anchors. */
  public applyHostTransform (transform: { k: number; x: number; y: number }, canvas?: HTMLCanvasElement): void {
    const view = zoomIdentity.translate(transform.x, transform.y).scale(transform.k)
    if (!canvas) {
      this.applyEventTransform(view)
      return
    }

    const selection = select<HTMLCanvasElement, undefined>(canvas)
    // A previously started animation ends before the silent host write.
    selection.interrupt()
    this.isHostTransformInProgress = true
    try {
      selection.call(this.behavior.transform, view)
    } finally {
      this.isHostTransformInProgress = false
    }
  }

  /**
   * Makes `transform` the current view: stores it as `eventTransform` (read by
   * picking, radius scaling, and space↔screen conversion) and bakes it together
   * with the screen size into `store.transform`, the matrix every draw shader
   * projects with. The d3-zoom `'zoom'` handler routes through here; hosts that
   * drive the view themselves (`Graph.setViewTransform`) use `applyHostTransform`.
   */
  public applyEventTransform (transform: ZoomTransform): void {
    this.eventTransform = transform
    const { eventTransform: { x, y, k }, store: { transform: matrix, screenSize } } = this
    const w = screenSize[0]
    const h = screenSize[1]
    if (!w || !h) return
    mat3.projection(matrix, w, h)
    mat3.translate(matrix, matrix, [x, y])
    mat3.scale(matrix, matrix, [k, k])
    mat3.translate(matrix, matrix, [w / 2, h / 2])
    mat3.scale(matrix, matrix, [w / 2, h / 2])
    mat3.scale(matrix, matrix, [1, -1])
  }

  /**
   * Returns the zoom transform that fits the given point positions into the viewport.
   *
   * @param positions Flat array of point coordinates as `[x0, y0, x1, y1, ...]` (number[] or Float32Array).
   * @param scale Optional scale factor to apply to the transform.
   * @param padding Padding around the viewport as a fraction of the viewport size (e.g. 0.1 = 10%).
   * @returns The zoom transform that fits the positions.
   */
  public getTransform (positions: number[] | Float32Array, scale?: number, padding = 0.1): ZoomTransform {
    if (positions.length === 0) return this.eventTransform
    const { store: { screenSize } } = this
    const width = screenSize[0]
    const height = screenSize[1]

    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (let i = 0; i < positions.length; i += 2) {
      const x = positions[i] as number
      const y = positions[i + 1] as number
      // Skip non-finite positions (absent/removed points) — they must not affect the extent.
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }

    // No finite position to fit (e.g. every given point is absent): keep the current view.
    // Proceeding would produce a NaN transform and blank the canvas.
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return this.eventTransform

    const xExtent: [number, number] = [this.store.scaleX(minX), this.store.scaleX(maxX)]
    const yExtent: [number, number] = [this.store.scaleY(minY), this.store.scaleY(maxY)]
    // Adjust extent with one screen pixel if one point coordinate is set
    if (xExtent[0] === xExtent[1]) {
      xExtent[0] -= 0.5
      xExtent[1] += 0.5
    }
    if (yExtent[0] === yExtent[1]) {
      yExtent[0] += 0.5
      yExtent[1] -= 0.5
    }

    const xScale = (width * (1 - padding * 2)) / (xExtent[1] - xExtent[0])
    const yScale = (height * (1 - padding * 2)) / (yExtent[0] - yExtent[1])
    const clampedScale = clamp(scale ?? Math.min(xScale, yScale), ...this.behavior.scaleExtent())
    const xCenter = (xExtent[1] + xExtent[0]) / 2
    const yCenter = (yExtent[1] + yExtent[0]) / 2
    const translateX = width / 2 - xCenter * clampedScale
    const translateY = height / 2 - yCenter * clampedScale

    const transform = zoomIdentity
      .translate(translateX, translateY)
      .scale(clampedScale)

    return transform
  }

  public getDistanceToPoint (position: [number, number]): number {
    const { x, y, k } = this.eventTransform
    const point = this.getTransform(position, k)
    const dx = x - point.x
    const dy = y - point.y
    return Math.sqrt(dx * dx + dy * dy)
  }

  public getMiddlePointTransform (position: [number, number]): ZoomTransform {
    // A non-finite target has no middle point — keep the current view rather than
    // emitting a NaN transform.
    if (!Number.isFinite(position[0]) || !Number.isFinite(position[1])) return this.eventTransform
    const { store: { screenSize }, eventTransform: { x, y, k } } = this
    const width = screenSize[0]
    const height = screenSize[1]
    const currX = (width / 2 - x) / k
    const currY = (height / 2 - y) / k
    const pointX = this.store.scaleX(position[0])
    const pointY = this.store.scaleY(position[1])
    const centerX = (currX + pointX) / 2
    const centerY = (currY + pointY) / 2

    const scale = 1
    const translateX = width / 2 - centerX * scale
    const translateY = height / 2 - centerY * scale

    return zoomIdentity
      .translate(translateX, translateY)
      .scale(scale)
  }

  /**
   * Inverse of `convertSpaceToScreenPosition`: undoes the zoom transform, then the slope-1
   * translation `Store.scaleX`/`scaleY` make around `worldOrigin` — offsets from the world
   * position at the screen's top-left corner, y flipped.
   */
  public convertScreenToSpacePosition (screenPosition: [number, number]): [number, number] {
    const { eventTransform: { x, y, k }, store: { screenSize, worldOrigin } } = this
    const w = screenSize[0]
    const h = screenSize[1]
    const invertedX = (screenPosition[0] - x) / k
    const invertedY = (screenPosition[1] - y) / k
    const left = worldOrigin[0] - w / 2
    const top = worldOrigin[1] + h / 2
    return [left + invertedX, top - invertedY]
  }

  public convertSpaceToScreenPosition (spacePosition: [number, number]): [number, number] {
    const screenPointX = this.eventTransform.applyX(this.store.scaleX(spacePosition[0]))
    const screenPointY = this.eventTransform.applyY(this.store.scaleY(spacePosition[1]))
    return [screenPointX, screenPointY]
  }

  public convertSpaceToScreenRadius (spaceRadius: number): number {
    const { config: { scalePointsOnZoom, pixelRatio }, store: { maxPointSize }, eventTransform: { k } } = this
    let size = spaceRadius * 2
    if (scalePointsOnZoom) {
      size *= k
    } else {
      size *= Math.min(5.0, Math.max(1.0, k * 0.01))
    }
    // The drawn size (draw-points.vert): a size of 0 draws nothing, a shape is never under a
    // device pixel, and the hardware sprite limit caps it.
    if (size <= 0) return 0
    return Math.min(Math.max(size, 1 / pixelRatio), maxPointSize) / 2
  }
}
