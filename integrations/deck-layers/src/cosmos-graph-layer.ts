import { Layer } from '@deck.gl/core'
import type {
  Accessor,
  AccessorContext,
  BinaryAttribute,
  Color,
  DefaultProps,
  GetPickingInfoParams,
  LayerContext,
  LayerProps,
  PickingInfo,
  UpdateParameters,
  Viewport,
} from '@deck.gl/core'
import { Graph, defaultConfigValues } from '@cosmos.gl/graph'
import type { GraphConfig } from '@cosmos.gl/graph'
import type { RenderPassParameters } from '@luma.gl/core'

/**
 * Binary styling channels for binary points, keyed by the accessor each one
 * replaces. Colors are RGBA per point, 4 values each: a `Uint8Array` in
 * 0..255 (deck's convention) is converted, a `Float32Array` is cosmos's own
 * 0..1 and is handed over as it is. Sizes are one value per point, handed
 * over as they are. Values are read tightly packed; `offset` and `stride` are
 * not honoured.
 */
export type CosmosPointAttributes = {
  getPointColor?: BinaryAttribute;
  getPointSize?: BinaryAttribute;
}

/**
 * Points input: an array to run accessors over, or the cosmos-native binary
 * form — a point count plus optional `[x0, y0, x1, y1, …]` initial positions
 * and binary styling channels. Points without given positions are seeded
 * randomly inside the simulation space.
 */
export type CosmosGraphPoints<PointDataT> = readonly PointDataT[] | {
  length: number;
  initialPositions?: Float32Array;
  attributes?: CosmosPointAttributes;
}

/**
 * Binary styling channels for binary links, keyed by the accessor each one
 * replaces, with the same conventions as `CosmosPointAttributes`: colors a
 * `Uint8Array` in 0..255 or a `Float32Array` in 0..1, widths one per link.
 */
export type CosmosLinkAttributes = {
  getLinkColor?: BinaryAttribute;
  getLinkWidth?: BinaryAttribute;
}

/**
 * Links input: an array to run accessors over, the cosmos-native
 * `[source0, target0, source1, target1, …]` array of point indices, or that
 * array as `pairs` with binary styling channels beside it. An array link whose
 * source or target does not resolve to a point is dropped, with one warning
 * per data change; a pair that names no point is skipped by the engine and
 * keeps its index.
 */
export type CosmosGraphLinks<LinkDataT> = readonly LinkDataT[] | Float32Array | {
  pairs: Float32Array;
  attributes?: CosmosLinkAttributes;
}

/**
 * The cosmos.gl config keys deck owns in this embedding — the canvas, the view
 * and its zoom, the frame loop, the pointer and its callbacks. The layer strips
 * them from `config`: deck's view state, controller, event callbacks and
 * `useDevicePixels` are the way to those things.
 */
export const DECK_OWNED_CONFIG_KEYS = [
  'enableRenderLoop', 'backgroundColor', 'pixelRatio', 'showFPSMonitor', 'attribution',
  'hoveredPointCursor', 'hoveredLinkCursor',
  'initialZoomLevel', 'enableZoom', 'enableSimulationDuringZoom', 'enableDrag',
  'fitViewOnInit', 'fitViewDelay', 'fitViewPadding', 'fitViewDuration', 'fitViewByPointsInRect', 'fitViewByPointIndices',
  'simulationRepulsionFromMouse', 'enableRightClickRepulsion',
  'onClick', 'onPointClick', 'onLinkClick', 'onBackgroundClick',
  'onContextMenu', 'onPointContextMenu', 'onLinkContextMenu', 'onBackgroundContextMenu',
  'onMouseMove', 'onPointMouseOver', 'onPointMouseOut', 'onLinkMouseOver', 'onLinkMouseOut',
  'onZoomStart', 'onZoom', 'onZoomEnd', 'onDragStart', 'onDrag', 'onDragEnd',
] as const satisfies readonly (keyof GraphConfig)[]

/**
 * cosmos.gl's configuration as the layer takes it: every key of `GraphConfig`
 * except the ones deck owns (`DECK_OWNED_CONFIG_KEYS`). Rendering keys work as
 * in cosmos.gl, because cosmos.gl does the rendering. The transition keys have
 * no effect: a headless `Graph` applies data changes at once.
 */
export type CosmosGraphLayerConfig = Omit<GraphConfig, (typeof DECK_OWNED_CONFIG_KEYS)[number]>

/**
 * What `onGraphDataLoaded` reports: the graph, what the load replaced, and how
 * your data maps to the graph's point and link indices. Per-point and per-link
 * arrays you hand the graph (`setLinkStrength`, `setPointShapes`,
 * `setPointClusters`, …) follow those indices. `links` and `pointIndexById`
 * are the layer's own state: read or copy them, never mutate them.
 */
export type CosmosGraphDataLoadedInfo<LinkDataT = unknown> = {
  /** The graph the data was loaded into: layer-created or provided. */
  graph: Graph<boolean>;
  /**
   * The point positions were replaced, and with them possibly the point count.
   * Per-point arrays sent before this load may no longer line up.
   */
  pointsLoaded: boolean;
  /**
   * The links were replaced. Per-link arrays sent before this load may no longer
   * line up: the engine reuses the last one it was sent whenever its length
   * matches the new link count, in the old order.
   */
  linksLoaded: boolean;
  /**
   * Point `i` is always entry `i` of `points` (or pair `i` of `initialPositions`).
   * With array points and `getPointId`, this maps each id to its index; a repeated
   * id maps to its last point. Otherwise `null`.
   */
  pointIndexById: ReadonlyMap<string | number, number> | null;
  /**
   * Array links: the links the graph holds, in its order — link `i` is
   * `info.links[i]`. Links whose endpoints name no point are not among them, so
   * an index into your `links` array can differ. Binary links, or no `links`
   * prop: `null`, and link `i` is pair `i` of your pair array.
   */
  links: readonly LinkDataT[] | null;
}

/**
 * Picking info from a CosmosGraphLayer: which kind of element was hit, with `index`
 * counting within that kind (point `i` or link `i`), and `object` the original record
 * for array data.
 */
export type CosmosGraphPickingInfo = PickingInfo & {
  elementType?: 'point' | 'link';
}

export type CosmosGraphLayerProps<PointDataT = unknown, LinkDataT = unknown> =
  CosmosGraphLayerOwnProps<PointDataT, LinkDataT> & LayerProps

type CosmosGraphLayerOwnProps<PointDataT, LinkDataT> = {
  /**
   * One entry per point — an array of your objects, or `{ length, initialPositions?, attributes? }`.
   * The layer loads them, with `links` and the styling accessors, into the graph. Omit it to
   * draw the data the graph already holds instead: the layer then writes nothing into the
   * graph, styling accessors included — the mode for an application-loaded `graph`.
   */
  points?: CosmosGraphPoints<PointDataT> | null;
  /** One entry per link — an array of your objects, or a flat point-index pair array. Ignored without `points`. */
  links?: CosmosGraphLinks<LinkDataT> | null;
  /**
   * Stable point id accessor. When provided (with array points), link
   * accessors may return ids instead of point indices.
   */
  getPointId?: Accessor<PointDataT, string | number> | null;
  /**
   * Initial `[x, y]` position accessor for array points, in cosmos space
   * coordinates; points it leaves undefined are seeded randomly.
   */
  getPointPosition?: Accessor<PointDataT, readonly [number, number] | null | undefined> | null;
  /**
   * Point size accessor, in cosmos.gl's units: pixels at zoom 1, scaled with the view
   * when `config.scalePointsOnZoom` is on, times `config.pointSizeScale`. `0` hides the point.
   * Unset, every point draws `config.pointDefaultSize`.
   * @default null
   */
  getPointSize?: Accessor<PointDataT, number> | null;
  /**
   * Point RGBA color accessor, channels in 0..255 (deck's convention; converted for cosmos).
   * Unset, every point draws `config.pointDefaultColor`.
   * @default null
   */
  getPointColor?: Accessor<PointDataT, Color> | null;
  /**
   * Source accessor for array links: a point index, or a point id when
   * `getPointId` is set.
   * @default l => l.source
   */
  getLinkSource?: Accessor<LinkDataT, string | number>;
  /**
   * Target accessor for array links: a point index, or a point id when
   * `getPointId` is set.
   * @default l => l.target
   */
  getLinkTarget?: Accessor<LinkDataT, string | number>;
  /**
   * Link RGBA color accessor, channels in 0..255. Unset, every link draws
   * `config.linkDefaultColor`.
   * @default null
   */
  getLinkColor?: Accessor<LinkDataT, Color> | null;
  /**
   * Link width accessor, in cosmos.gl's units (see `config.scaleLinksOnZoom`, `config.linkWidthScale`).
   * Unset, every link draws `config.linkDefaultWidth`.
   * @default null
   */
  getLinkWidth?: Accessor<LinkDataT, number> | null;
  /**
   * Lets pointer drags grab a point: pinned on drag start, moved with the pointer,
   * released per `unpinOnDragEnd`. View panning is suppressed while a point is
   * grabbed. Needs `pickable`.
   * @default false
   */
  enablePointDrag?: boolean;
  /**
   * Simulation alpha to restart with when a drag starts, so the graph responds
   * to the moving point; `null` leaves the simulation untouched.
   * @default 0.1
   */
  dragReheatAlpha?: number | null;
  /**
   * Release the point on drag end; `false` keeps it pinned where dropped.
   * Removing the layer or swapping its graph mid-drag restores the original pin state.
   * @default true
   */
  unpinOnDragEnd?: boolean;
  /** Called when a point drag starts. */
  onPointDragStart?: ((info: CosmosGraphPickingInfo) => void) | null;
  /** Called for every pointer move while a point is dragged. */
  onPointDrag?: ((info: CosmosGraphPickingInfo) => void) | null;
  /** Called when a point drag ends. */
  onPointDragEnd?: ((info: CosmosGraphPickingInfo) => void) | null;
  /**
   * cosmos.gl's configuration — forces, space size, rendering options such as
   * `curvedLinks`, `pointDefaultShape`, `linkDefaultArrows`, the simulation
   * callbacks — passed to the layer-created `Graph`. A key left out goes back
   * to the engine default. Ignored when `graph` is provided.
   */
  config?: CosmosGraphLayerConfig;
  /**
   * An application-owned headless `Graph` to draw instead of creating one:
   * `new Graph(null, config, devicePromise)` with the device from deck's
   * `onDeviceInitialized`. The layer steps it while it runs (`pause()` it to
   * take over stepping, then `deck.redraw()` after each manual `step()`) and
   * draws it; it never configures or destroys it — `config` and
   * `onGraphCreated` apply only to a layer-created graph, and teardown is the
   * application's, before `deck.finalize()`.
   * For WebGPU, pass `webgpu: true` to the `Graph` constructor.
   *
   * `points` decides who loads the data. Given, the layer loads `points`,
   * `links` and the styling accessors into the graph once the device check has
   * passed, over whatever it held. Omitted, the layer draws the graph's own
   * data and writes nothing. Several layers may draw one graph — it steps once
   * per frame however many draw it — as long as at most one of them loads data.
   */
  graph?: Graph<boolean> | null;
  /**
   * Called once with the layer-created `Graph` — the whole cosmos.gl API for
   * what the props do not cover: pause, pin, reheat, shapes, clusters, trackers,
   * sparse position writes. Not called for a provided `graph`.
   * The backend matches deck's device. Check `graph.backend` before using backend-specific methods.
   */
  onGraphCreated?: ((graph: Graph<boolean>) => void) | null;
  /**
   * Called after each load of `points` or `links` into the graph, once the
   * graph holds the new data — and, with both load flags `false`, when only the
   * id map changed. Use it to send what lines up with the graph's indices —
   * link strengths, shapes, arrows, clusters, pins — again after a reload:
   * `info.pointIndexById` and `info.links` map your data to those indices.
   * Not called when the layer draws a graph's own data (no `points`).
   *
   * The first call comes when the graph is ready (and again after a `graph`
   * swap), later ones during deck's layer update. Calls on `info.graph` are
   * fine in either; defer anything that changes layer props. A throw goes to
   * deck's `onError`, and the load stands.
   * If deck reports a failed first load through `onError`, supply corrected data on the same layer to retry.
   */
  onGraphDataLoaded?: ((info: CosmosGraphDataLoadedInfo<LinkDataT>) => void) | null;
}

/**
 * deck's accessor check takes a function, or a constant of the default's type. A style
 * accessor defaults to unset, so its check also takes the constant: a number or a color.
 */
const isStyleAccessor = (constant: 'number' | 'color') => (value: unknown): boolean =>
  value == null || typeof value === 'function' ||
  (constant === 'number' ? typeof value === 'number' : Array.isArray(value) || ArrayBuffer.isView(value))

const defaultProps: DefaultProps<CosmosGraphLayerProps> = {
  points: { type: 'object', value: null, optional: true },
  links: null,
  getPointId: { type: 'accessor', value: null },
  getPointPosition: { type: 'accessor', value: null },
  getPointSize: { type: 'accessor', value: null, validate: isStyleAccessor('number') },
  getPointColor: { type: 'accessor', value: null, validate: isStyleAccessor('color') },
  getLinkSource: { type: 'accessor', value: (l: unknown) => (l as { source: number }).source },
  getLinkTarget: { type: 'accessor', value: (l: unknown) => (l as { target: number }).target },
  getLinkColor: { type: 'accessor', value: null, validate: isStyleAccessor('color') },
  getLinkWidth: { type: 'accessor', value: null, validate: isStyleAccessor('number') },
  enablePointDrag: false,
  dragReheatAlpha: 0.1,
  unpinOnDragEnd: true,
  onPointDragStart: { type: 'function', value: null, optional: true },
  onPointDrag: { type: 'function', value: null, optional: true },
  onPointDragEnd: { type: 'function', value: null, optional: true },
  config: { type: 'object', value: {}, compare: 2 },
  graph: { type: 'object', value: null, optional: true },
  onGraphCreated: { type: 'function', value: null, optional: true },
  onGraphDataLoaded: { type: 'function', value: null, optional: true },
  // cosmos draws its space coordinates as world coordinates; `modelMatrix` places the space
  coordinateSystem: 'cartesian',
}

/** The slice of a deck gesture event the drag handlers need. */
type DragGestureEvent = {
  offsetCenter?: { x: number; y: number };
  stopImmediatePropagation?: () => void;
}

// Deck's async pick identifies the grabbed point and viewport at pointer-down.
// Mjolnir supplies the current canvas-relative CSS pixels for each gesture.
function dragPickingInfo (info: PickingInfo, event: DragGestureEvent): CosmosGraphPickingInfo {
  const pointer = event.offsetCenter
  if (!pointer || (info.x === pointer.x && info.y === pointer.y)) return info
  const { x, y } = pointer
  const viewport = info.viewport
  const coordinate = viewport ? viewport.unproject([x - viewport.x, y - viewport.y]) : info.coordinate
  return { ...info, x, y, pixel: [x, y], coordinate }
}

/** The update-trigger keys the layer reads. */
type CosmosUpdateTriggers = {
  all?: unknown;
  getPointId?: unknown;
  getPointPosition?: unknown;
  getPointSize?: unknown;
  getPointColor?: unknown;
  getLinkSource?: unknown;
  getLinkTarget?: unknown;
  getLinkColor?: unknown;
  getLinkWidth?: unknown;
}

/** Resolves a deck accessor (function or constant) for one object. */
const resolveAccessor = <In, Out>(accessor: Accessor<In, Out>, object: In, info: AccessorContext<In>): Out =>
  typeof accessor === 'function' ? (accessor as (o: In, i: AccessorContext<In>) => Out)(object, info) : accessor

/**
 * As deck compares its own accessors: replacing a function counts only through
 * the update trigger; replacing a constant, or switching to or from one, counts.
 */
const accessorReplaced = (next: unknown, previous: unknown): boolean =>
  next !== previous && !(typeof next === 'function' && typeof previous === 'function')

/** deck's `compare: 2` for the config: keys shallow, arrays by element. */
const configEquals = (a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => {
    const x = a[key]
    const y = b[key]
    if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => v === y[i])
    return x === y
  })
}

/**
 * RGBA per element as cosmos takes it (0..1), from a binary attribute or an
 * accessor. A `Float32Array` attribute is cosmos's own form and passes through.
 */
const toColorArray = <In>(
  count: number,
  accessor: Accessor<In, Color> | null,
  objects: readonly In[] | null,
  attribute: BinaryAttribute | undefined
): Float32Array => {
  if (attribute) {
    const { value } = attribute
    return value instanceof Float32Array ? value : Float32Array.from(value as ArrayLike<number>, (channel) => channel / 255)
  }
  const colors = new Float32Array(count * 4)
  const data = objects ?? { length: count }
  for (let i = 0; i < count; i += 1) {
    const color = resolveAccessor(accessor as Accessor<In, Color>, objects?.[i] as In, { index: i, data, target: [] })
    colors[i * 4] = (color[0] as number) / 255
    colors[i * 4 + 1] = (color[1] as number) / 255
    colors[i * 4 + 2] = (color[2] as number) / 255
    colors[i * 4 + 3] = (color[3] ?? 255) / 255
  }
  return colors
}

/** One value per element, from a binary attribute (passed through) or an accessor. */
const toValueArray = <In>(
  count: number,
  accessor: Accessor<In, number> | null,
  objects: readonly In[] | null,
  attribute: BinaryAttribute | undefined
): Float32Array => {
  if (attribute) {
    const { value } = attribute
    return value instanceof Float32Array ? value : Float32Array.from(value as ArrayLike<number>)
  }
  const values = new Float32Array(count)
  const data = objects ?? { length: count }
  for (let i = 0; i < count; i += 1) {
    values[i] = resolveAccessor(accessor as Accessor<In, number>, objects?.[i] as In, { index: i, data, target: [] })
  }
  return values
}

/**
 * When each graph last stepped, by timeline time: layers drawing the same graph
 * share one step per frame instead of each taking their own.
 */
const steppedAt = new WeakMap<Graph<boolean>, number>()

/**
 * Bounds reads on their way per graph, from every layer drawing it: while one is, no layer
 * steps the graph, or the read would wait for the step (`getBounds`).
 */
const pendingBoundsReads = new WeakMap<Graph<boolean>, number>()

/**
 * Unseeded points are drawn in the middle half of the space, around the world origin
 * gravity pulls toward: these fractions of the engine's `spaceSize`. A default placement,
 * not a bound; `_load` draws inside it and `getBounds` reports it before anything settles.
 */
const UNSEEDED_PLACEMENT: readonly [number, number] = [0.25, 0.75]

/**
 * The length `_viewTransform` projects to read deck's scale: any length long enough for the
 * projected pixels to resolve it does, so it is not tied to the engine.
 */
const VIEW_PROBE_LENGTH = 4096

/**
 * A present point's coordinate as the engine stores it: rounded to float32, an infinity
 * (also one the rounding makes) on the matching edge — `0` or `infiniteEdge`, the engine's
 * `toFiniteCoordinate` in position-utils, which is not public. The edge is the space's
 * width today; a bad-input rule, not a bound.
 */
const toEngineCoordinate = (value: number, infiniteEdge: number): number => {
  const rounded = Math.fround(value)
  if (rounded === Infinity) return infiniteEdge
  if (rounded === -Infinity) return 0
  return rounded
}

/** A 2D bounding box grown one point at a time; non-finite points are left out. */
class BoundsBox {
  private minX = Infinity
  private minY = Infinity
  private maxX = -Infinity
  private maxY = -Infinity

  public add (x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (x < this.minX) this.minX = x
    if (x > this.maxX) this.maxX = x
    if (y < this.minY) this.minY = y
    if (y > this.maxY) this.maxY = y
  }

  /** Layer.getBounds' shape, z = 0; `null` when no point was added. */
  public bounds (): [number[], number[]] | null {
    if (this.minX > this.maxX) return null
    return [[this.minX, this.minY, 0], [this.maxX, this.maxY, 0]]
  }
}

/** What the layer loaded when binary points carried no `initialPositions`: a seed of its own. */
const SEEDED = Symbol('seeded')
const NO_LINKS = new Float32Array(0)
/** An empty style array: the engine takes it as no data and draws the config default. */
const NO_STYLE = new Float32Array(0)

/** A style channel is the app's per-element data when an accessor or a binary attribute gives it. */
const isChannelSet = (accessor: unknown, attribute: BinaryAttribute | undefined): boolean =>
  accessor != null || attribute != null

/** The binary styling channels of a `points` prop, if it is in binary form. */
const pointAttributesOf = (points: unknown): CosmosPointAttributes | undefined =>
  points && !Array.isArray(points) ? (points as { attributes?: CosmosPointAttributes }).attributes : undefined

/** The binary styling channels of a `links` prop, if it is `{ pairs, attributes }`. */
const linkAttributesOf = (links: unknown): CosmosLinkAttributes | undefined =>
  links && !Array.isArray(links) && !(links instanceof Float32Array)
    ? (links as { attributes?: CosmosLinkAttributes }).attributes
    : undefined

/**
 * The cosmos.gl graph layer: give it points and links, and cosmos.gl lays them
 * out and draws them under deck's camera. The layer creates a headless `Graph`
 * on deck's device (or draws the application's, via `graph`), loads the data —
 * or, without `points`, leaves the graph's own data alone — advances the
 * simulation once per animation frame from deck's shared timeline while it runs
 * (deck goes idle when it settles), hands deck's view to cosmos.gl before each
 * draw and records cosmos.gl's own point and link draws into deck's render
 * pass. Everything cosmos.gl renders is available through `config` and the
 * `Graph` handle: shapes, arrows, dashes, curves, greyout, rings.
 *
 * The view: cosmos.gl's is a uniform scale plus a translation with y up, so
 * the layer draws under an `OrthographicView({ flipY: false })` or a map view
 * at pitch 0 and bearing 0, with `modelMatrix` placing the space in the world.
 * A rotated, pitched or y-down view is reported once and not drawn.
 *
 * Picking is deck's: in deck's pick pass cosmos.gl draws its picking colors
 * (an index per point and per link, hard-edged), so `pickable` gives hover and
 * click with `info.elementType`, `info.index` and, for array data, `info.object`.
 * `autoHighlight` lights the hovered point or link with cosmos.gl's own hover
 * ring and hovered-link width (`config.hoveredPointRingColor`,
 * `config.hoveredLinkWidthIncrease`, `config.hoveredLinkColor`) and leaves focus
 * to the application; `highlightColor` is not used.
 * `enablePointDrag` grabs a point and moves it, on a map as well.
 */
export class CosmosGraphLayer<PointDataT = unknown, LinkDataT = unknown> extends Layer<
  Required<CosmosGraphLayerOwnProps<PointDataT, LinkDataT>>
> {
  public static layerName = 'CosmosGraphLayer'
  public static defaultProps = defaultProps

  declare public state: {
    graph?: Graph<boolean>;
    /** The `graph` prop this state was built from; `null` when the layer created its own. */
    providedGraph: Graph<boolean> | null;
    isReady: boolean;
    /** `points` changed before the graph was ready: load them once it is. */
    isIngestPending: boolean;
    pointCount: number;
    linkCount: number;
    /**
     * Load mode: what the graph holds, so a channel reloads only when its own input
     * changes and a restyle leaves the layout alone. `loadedPositions` is the
     * `initialPositions` array, `SEEDED`, or the points array; `loadedPairs` the pair
     * array sent last; `idToIndex` the id map of the loaded points; `keptLinks` the
     * array links the graph holds, in its order.
     */
    hasLoaded: boolean;
    loadedPositions?: unknown;
    loadedPairs?: Float32Array | null;
    idToIndex?: Map<string | number, number> | null;
    keptLinks: readonly LinkDataT[] | null;
    /**
     * `getBounds`' measured box: the last one read back (`null` when nothing finite was
     * there), the position version it was asked at, and whether a read is on its
     * way. Unset until the first read lands, and again when a new dataset is loaded. The
     * serial counts the datasets loaded: a read of the previous one that lands after the
     * next is dropped.
     */
    measuredBounds?: [number[], number[]] | null;
    measuredBoundsVersion?: number;
    isMeasuringBounds?: boolean;
    loadSerial?: number;
    /** The view was found unsupported and said so; said once. */
    viewWarned?: boolean;
    linksWarned?: boolean;
    drag: { graph: Graph<boolean>; index: number; wasPinned: boolean } | null;
    /**
     * This layer's last auto-highlight write was a hover. Several layers may draw one
     * graph, and the hover lives on the graph: only the layer holding it clears it.
     */
    holdsHover: boolean;
    animationHandle?: number;
  }

  public get isLoaded (): boolean {
    return super.isLoaded && this._canUseGraph()
  }

  public initializeState (): void {
    const { device, timeline } = this.context
    if (device.type !== 'webgl' && device.type !== 'webgpu') {
      throw new Error(
        `@cosmos.gl/deck-layers requires a WebGL 2 or WebGPU device, got '${device.type}'`
      )
    }

    this.state = {
      providedGraph: null,
      isReady: false,
      isIngestPending: false,
      hasLoaded: false,
      pointCount: 0,
      linkCount: 0,
      keptLinks: null,
      drag: null,
      holdsHover: false,
      // Step the simulation exactly once per animation frame, independent of
      // draw passes (draw runs per viewport)
      animationHandle: timeline.attachAnimation({ setTime: (time) => this._onTimelineTick(time) }),
    }
    this._attachGraph(this.props.graph ?? null)
  }

  public updateState (params: UpdateParameters<this>): void {
    super.updateState(params)
    const { props, oldProps, changeFlags } = params
    // Swapping graphs loads the current data into the new one, or follows it
    const providedGraph = props.graph ?? null
    const graphSwapped = providedGraph !== this.state.providedGraph
    if (graphSwapped) {
      this._releaseGraph()
      this._attachGraph(providedGraph)
    }
    const graph = this.state.graph
    if (!graph) return

    if (!providedGraph && !graphSwapped && !configEquals(props.config, oldProps.config)) {
      // Graph.setConfig starts from the defaults: a key left out goes back to its default
      graph.setConfig(this._graphConfig())
    }

    const triggers = typeof changeFlags.updateTriggersChanged === 'object'
      ? changeFlags.updateTriggersChanged as CosmosUpdateTriggers
      : undefined
    const triggered = (key: keyof CosmosUpdateTriggers): boolean => Boolean(triggers?.all || triggers?.[key])
    // Array links resolve against the id map and the position accessor at load,
    // so a change to either counts as a change of that channel
    const pointsChanged = graphSwapped || props.points !== oldProps.points || triggered('getPointPosition')
    const idsChanged = triggered('getPointId')
    const linksChanged = graphSwapped || props.links !== oldProps.links ||
      triggered('getLinkSource') || triggered('getLinkTarget') || idsChanged
    // Styles follow their accessors (a constant by value, a function by trigger) and
    // ride along with a new points or links object, which may carry new attributes
    const pointStyleChanged = pointsChanged || triggered('getPointColor') || triggered('getPointSize') ||
      accessorReplaced(props.getPointColor, oldProps.getPointColor) || accessorReplaced(props.getPointSize, oldProps.getPointSize)
    const linkStyleChanged = linksChanged || triggered('getLinkColor') || triggered('getLinkWidth') ||
      accessorReplaced(props.getLinkColor, oldProps.getLinkColor) || accessorReplaced(props.getLinkWidth, oldProps.getLinkWidth)
    if (!pointsChanged && !linksChanged && !pointStyleChanged && !linkStyleChanged) return

    // A channel the layer uploaded and the app no longer gives goes back to the config
    // default. Only the layer's own upload is cleared: it had data to load (`points`) on
    // this graph, so an array the application set itself is never touched
    const uploaded = Boolean(oldProps.points) && !graphSwapped
    const oldPoints = pointAttributesOf(oldProps.points)
    const newPoints = pointAttributesOf(props.points)
    const oldLinks = linkAttributesOf(oldProps.links)
    const newLinks = linkAttributesOf(props.links)
    const stopped = (before: boolean, now: boolean): boolean => uploaded && before && !now
    const unsetChannels = {
      pointColorUnset: stopped(isChannelSet(oldProps.getPointColor, oldPoints?.getPointColor), isChannelSet(props.getPointColor, newPoints?.getPointColor)),
      pointSizeUnset: stopped(isChannelSet(oldProps.getPointSize, oldPoints?.getPointSize), isChannelSet(props.getPointSize, newPoints?.getPointSize)),
      linkColorUnset: stopped(isChannelSet(oldProps.getLinkColor, oldLinks?.getLinkColor), isChannelSet(props.getLinkColor, newLinks?.getLinkColor)),
      linkWidthUnset: stopped(isChannelSet(oldProps.getLinkWidth, oldLinks?.getLinkWidth), isChannelSet(props.getLinkWidth, newLinks?.getLinkWidth)),
    }

    if (props.points) {
      // The layer's data goes into the graph — once the device check has passed
      if (this.state.isReady) this._load({ pointsChanged, linksChanged, idsChanged, pointStyleChanged, linkStyleChanged, ...unsetChannels })
      else this.state.isIngestPending = true
    } else {
      // No data of its own: the layer draws what the graph holds and writes nothing
      if (props.links && !this.state.linksWarned) {
        this.state.linksWarned = true
        console.warn('@cosmos.gl/deck-layers: `links` is ignored without `points` — load them into the graph instead')
      }
      this.state.isIngestPending = false
      this.state.hasLoaded = false
    }
  }

  public draw (opts: {
    shaderModuleProps?: { picking?: { isActive?: number | boolean }; project?: { devicePixelRatio?: number } };
    renderPassParameters?: RenderPassParameters;
  }): void {
    const { graph } = this.state
    if (!graph || !this._canUseGraph()) return

    const { viewport } = this.context
    const view = this._viewTransform(graph, viewport)
    if (!view) return
    graph.setViewTransform(view, [viewport.width, viewport.height])
    // Draw at the current Deck viewport's backing scale. An app-supplied
    // Graph can have a different configured pixel ratio on the same device.
    const drawOptions = {
      pixelRatio: opts.shaderModuleProps?.project?.devicePixelRatio ?? this._pixelRatio(),
      // deck's pick pass: cosmos draws its picking colors with the alpha deck uses to tell
      // layers apart (the pass's blend constant), links offset past the points so one layer
      // carries both index spaces — getPickingInfo splits them again
      picking: opts.shaderModuleProps?.picking?.isActive
        ? {
          alpha: opts.renderPassParameters?.blendConstant?.[3] ?? 1,
          linkIndexOffset: graph.graph.pointsNumber ?? 0,
        }
        : undefined,
    }
    graph.drawToRenderPass(this.context.renderPass, drawOptions)
  }

  public getPickingInfo ({ info }: GetPickingInfoParams): CosmosGraphPickingInfo {
    const picked: CosmosGraphPickingInfo = info
    const graph = this.state.graph
    if (!graph || info.index < 0) return picked
    const pointCount = graph.graph.pointsNumber ?? 0
    const { points, links } = this.props
    if (info.index >= pointCount) {
      picked.elementType = 'link'
      picked.index = info.index - pointCount
      picked.object = Array.isArray(links) ? this.state.keptLinks?.[picked.index] : undefined
    } else {
      picked.elementType = 'point'
      picked.object = Array.isArray(points) ? points[info.index] : undefined
    }
    return picked
  }

  public onDragStart (info: PickingInfo, event: DragGestureEvent): boolean {
    const { graph } = this.state
    const { enablePointDrag, dragReheatAlpha } = this.props
    const picked = info as CosmosGraphPickingInfo
    if (!enablePointDrag || !graph || picked.elementType !== 'point' || info.index < 0) return false

    this._cancelDrag()
    // A direct field write: per-gesture state must not re-run the layer's update
    this.state.drag = { graph, index: info.index, wasPinned: graph.isPointPinned(info.index) }
    graph.setPinnedPoint(info.index, true)
    if (dragReheatAlpha !== null) graph.start(dragReheatAlpha)
    // A grabbed point must not also pan the view
    event.stopImmediatePropagation?.()
    this.props.onPointDragStart?.(dragPickingInfo(picked, event))
    return true
  }

  public onDrag (info: PickingInfo, event: DragGestureEvent): boolean {
    const { drag } = this.state
    if (!drag) return false

    const picked = dragPickingInfo(info, event)
    const position = this._dragPosition(drag.graph, picked)
    if (position) drag.graph.setPointPosition(drag.index, position[0], position[1])
    event.stopImmediatePropagation?.()
    // Repaint even when the simulation is settled and the ticker is idle
    ;(this.getCurrentLayer() ?? this).setNeedsRedraw()
    this.props.onPointDrag?.(picked)
    return true
  }

  public onDragEnd (info: PickingInfo, event: DragGestureEvent): boolean {
    const { drag } = this.state
    if (!drag) return false

    this.state.drag = null
    if (this.props.unpinOnDragEnd) drag.graph.setPinnedPoint(drag.index, false)
    event.stopImmediatePropagation?.()
    this.props.onPointDragEnd?.(dragPickingInfo(info, event))
    return true
  }

  /**
   * The box around the graph's points, `[[minX, minY, 0], [maxX, maxY, 0]]`, for an
   * application to frame the layer with. In space coordinates, before `modelMatrix`: map it
   * through `modelMatrix` (and, on a map, unproject it) before fitting a viewport to it.
   * deck.gl's core does not call it; its mask effect reads it from every mask layer and its
   * collision-filter effect from every layer carrying that extension, each on every frame.
   *
   * `spaceSize` bounds no position — a layout grows past its square as far as its forces
   * take it — so the box is measured from the live positions, read back from the GPU. The
   * read does not stall the frame: it is asynchronous, started by a call that finds the
   * positions changed since the box was measured, one at a time, and the box it returns is
   * the last one measured. While a read is on its way the layer holds the graph's step, as
   * the engine's own render loop holds its frame for a copy: the read that completes a copy
   * waits for every command queued before it, and a step queued behind the copy would be
   * that wait. (A graph the application steps itself is not held.) While points move the
   * box trails the drawn frame, by a frame or so, and a call made before the first read
   * lands — or before the first read of a newly loaded dataset — gets the input box below.
   * When a read lands the layer asks for a redraw, so a consumer reading the box every
   * frame has the new one on the next. A layer nobody asks reads nothing. Absent points
   * (NaN) are left out.
   *
   * Until the graph holds positions (its device is still initializing) or the first read
   * has landed, the box is that of the positions the layer is about to load or has loaded:
   * `initialPositions`, or `getPointPosition` over the point objects, plus the middle half
   * of the space where unseeded points are placed — where the points start, so a view can
   * be framed before the first frame.
   *
   * When there is nothing to measure — no points yet, every point absent, or positions the
   * graph rescales on load (`rescalePositions: true`), which it centres on the space — the
   * box is the space's square, `[[0, 0, 0], [spaceSize, spaceSize, 0]]`: where the graph
   * starts, and what this method returned before layouts could leave the square. It is
   * never `null`; the declared type keeps deck's `Layer.getBounds` contract, so a subclass
   * may still override it with deck's own signature.
   */
  public getBounds (): [number[], number[]] | null {
    const { state } = this
    const graph = state?.graph
    const positions = graph?.backend === 'webgpu' ? graph.getPointPositionBuffer() : graph?.getPointPositionTexture()
    if (graph && positions && positions.pointCount > 0) {
      if (positions.version !== state.measuredBoundsVersion && !state.isMeasuringBounds) this._measureBounds(graph, positions.version)
      if (state.measuredBounds !== undefined) return state.measuredBounds ?? this._spaceSquare()
    }
    const box = new BoundsBox()
    this._addInputPositions(box)
    return box.bounds() ?? this._spaceSquare()
  }

  public finalizeState (context: LayerContext): void {
    if (this.state?.animationHandle !== undefined) {
      this.context.timeline.detachAnimation(this.state.animationHandle)
    }
    if (this.state) this._releaseGraph()
    super.finalizeState(context)
  }

  /** No deck attributes: cosmos.gl holds every channel and draws them itself. */
  protected _getAttributeManager (): null {
    return null
  }

  /**
   * deck's auto-highlight, through cosmos.gl's own hover emphasis: the hovered point
   * gets the hover ring, the hovered link the hovered-link width and color. It is the
   * graph's host hover, so the graph's config — focus included — stays the
   * application's. deck's picking module has no model of ours to tint, so
   * `highlightColor` does not apply.
   */
  protected _updateAutoHighlight (info: PickingInfo): void {
    const { graph } = this.state
    if (!graph || !this._canUseGraph()) return
    const type = info.picked && info.index >= 0 ? (info as CosmosGraphPickingInfo).elementType : undefined
    const pointIndex = type === 'point' ? info.index : undefined
    const linkIndex = type === 'link' ? info.index : undefined
    graph.setHostHoveredPoint(pointIndex)
    graph.setHostHoveredLink(linkIndex)
    // A direct field write, as for a drag: hover state must not re-run the layer's update
    this.state.holdsHover = pointIndex !== undefined || linkIndex !== undefined
    this.setNeedsRedraw()
  }

  /**
   * The pointer in space coordinates, through the view of the viewport the pointer
   * is in — the same derivation `draw` hands cosmos, inverted — under a map as well
   * as an orthographic view. Not through the view cosmos holds: that is whichever
   * viewport drew the graph last, a thumbnail's as easily as the one being dragged
   * in. Pixels are relative to that viewport. Where the view cannot be derived the
   * point stays where it is.
   */
  private _dragPosition (graph: Graph<boolean>, info: PickingInfo): [number, number] | null {
    const viewport = info.viewport ?? this.context.viewport
    const view = this._viewTransform(graph, viewport)
    if (!view) return null
    // Space is y up; the space origin's pixel and the scale are the whole affine map
    return [(info.x - viewport.x - view.originX) / view.k, (view.originY - (info.y - viewport.y)) / view.k]
  }

  private _cancelDrag (): void {
    const { drag } = this.state
    if (!drag) return
    this.state.drag = null
    drag.graph.setPinnedPoint(drag.index, drag.wasPinned)
  }

  private _canUseGraph (): boolean {
    const { state } = this
    return Boolean(state?.isReady && (!this.props.points || state.hasLoaded))
  }

  /** Adopts the provided graph, or creates a headless one on deck's device when `provided` is `null`. */
  private _attachGraph (provided: Graph<boolean> | null): void {
    const { device } = this.context
    const graph = provided ?? new Graph(null, {
      ...this._graphConfig(),
      webgpu: device.type === 'webgpu',
    }, Promise.resolve(device))
    this.setState({
      graph,
      providedGraph: provided,
      isReady: false,
      hasLoaded: false,
      loadedPositions: undefined,
      loadedPairs: null,
      idToIndex: null,
      keptLinks: null,
    })

    if (!provided) this.props.onGraphCreated?.(graph)

    graph.ready.then(() => {
      // `this` may be a stale descriptor by now; state is the stable identity
      if (this.state?.graph !== graph) return
      const layer = (this.getCurrentLayer() ?? this) as CosmosGraphLayer<PointDataT, LinkDataT>
      // cosmos records its draws into deck's render pass: that needs deck's device
      if (graph.simulation.device !== layer.context.device) {
        console.error(
          '@cosmos.gl/deck-layers: the provided graph runs on a different device than deck — construct it with the device from deck\'s onDeviceInitialized'
        )
        return
      }
      // Only now may the layer touch the graph's data
      // Mark it ready before loading so the same Graph can retry a failed upload.
      const loadPending = layer.state.isIngestPending
      layer.setState({ isReady: true, isIngestPending: false })
      if (!loadPending) return

      try {
        layer._load({
          pointsChanged: true,
          linksChanged: true,
          idsChanged: true,
          pointStyleChanged: true,
          linkStyleChanged: true,
          pointColorUnset: false,
          pointSizeUnset: false,
          linkColorUnset: false,
          linkWidthUnset: false,
        })
      } catch (error) {
        layer.raiseError(error instanceof Error ? error : new Error(String(error)), 'loading initial graph data')
      }
    }).catch((error: Error) => {
      console.error('@cosmos.gl/deck-layers: the graph failed to initialize', error)
    })
  }

  /**
   * Destroys a layer-created graph; a provided one is left to the application, without
   * the hover this layer put on it. deck sends no leave to a layer it removes.
   */
  private _releaseGraph (): void {
    this._cancelDrag()
    const { graph, providedGraph, holdsHover } = this.state
    if (graph && providedGraph) {
      if (holdsHover) {
        graph.setHostHoveredPoint(undefined)
        graph.setHostHoveredLink(undefined)
      }
    } else if (graph) graph.destroy()
    this.state.graph = undefined
    this.state.holdsHover = false
    // Another graph's position versions would not mean the same box
    this.state.measuredBounds = undefined
    this.state.measuredBoundsVersion = undefined
    this.state.isMeasuringBounds = false
  }

  /**
   * Starts one asynchronous read of the live positions and keeps its box for `getBounds`,
   * stamped with the position version the read was asked at. A read that lands after the
   * layer let go of the graph is dropped; an empty result (nothing to read, or the point
   * count changed under the copy) leaves the box as it was, and the next call asks again.
   */
  private _measureBounds (graph: Graph<boolean>, version: number): void {
    const { state } = this
    const serial = state.loadSerial
    state.isMeasuringBounds = true
    pendingBoundsReads.set(graph, (pendingBoundsReads.get(graph) ?? 0) + 1)
    const settled = (): void => { pendingBoundsReads.set(graph, Math.max(0, (pendingBoundsReads.get(graph) ?? 1) - 1)) }
    graph.getPointPositionsAsync().then((positions) => {
      settled()
      if (state.graph !== graph) return
      state.isMeasuringBounds = false
      // Another dataset has been loaded since: not its box. The next frame starts a read of
      // the dataset there now
      if (state.loadSerial !== serial) {
        ;(this.getCurrentLayer() ?? this).setNeedsRedraw()
        return
      }
      if (positions.length === 0) return
      const box = new BoundsBox()
      for (let i = 0; i < positions.length; i += 2) box.add(positions[i] as number, positions[i + 1] as number)
      state.measuredBounds = box.bounds()
      state.measuredBoundsVersion = version
      // A consumer that reads the box every frame has the new one on the next
      ;(this.getCurrentLayer() ?? this).setNeedsRedraw()
    }, () => {
      settled()
      if (state.graph !== graph) return
      state.isMeasuringBounds = false
      // Nothing was measured: the next frame asks again
      ;(this.getCurrentLayer() ?? this).setNeedsRedraw()
    })
  }

  /** The space's square, the stand-in extent when there is nothing to measure (see `getBounds`). */
  private _spaceSquare (): [number[], number[]] {
    const spaceSize = this._spaceSize()
    return [[0, 0, 0], [spaceSize, spaceSize, 0]]
  }

  /**
   * Adds the positions the layer would load to `box` (see `getBounds`): the given ones,
   * placed as the engine will place them, and the square unseeded points are drawn in.
   * Nothing when they are rescaled on load.
   */
  private _addInputPositions (box: BoundsBox): void {
    const { points, getPointPosition } = this.props
    if (!points) return
    // Loaded positions are space coordinates unless the graph's config asks to rescale them
    if ((this.state?.graph?.config ?? this.props.config)?.rescalePositions === true) return
    const spaceSize = this._spaceSize()
    // The engine stores float32 and puts an infinite coordinate of a present point on the
    // matching edge of the space (position-utils' toFiniteCoordinate); NaN marks it absent
    const add = (x: number, y: number): void => {
      if (Number.isNaN(x) || Number.isNaN(y)) return
      box.add(toEngineCoordinate(x, spaceSize), toEngineCoordinate(y, spaceSize))
    }
    let unseeded = false
    if (Array.isArray(points)) {
      const pointArray = points as readonly PointDataT[]
      for (let i = 0; i < pointArray.length; i += 1) {
        const info: AccessorContext<PointDataT> = { index: i, data: pointArray, target: [] }
        const position = getPointPosition ? resolveAccessor(getPointPosition, pointArray[i] as PointDataT, info) : null
        if (position) add(position[0], position[1])
        else unseeded = true
      }
    } else {
      const { length, initialPositions } = points as { length: number; initialPositions?: Float32Array }
      if (initialPositions) {
        for (let i = 0; i < length; i += 1) add(initialPositions[i * 2] as number, initialPositions[i * 2 + 1] as number)
      } else unseeded = length > 0
    }
    if (unseeded) {
      // _load's randomCoordinate draws inside this square
      box.add(spaceSize * UNSEEDED_PLACEMENT[0], spaceSize * UNSEEDED_PLACEMENT[0])
      box.add(spaceSize * UNSEEDED_PLACEMENT[1], spaceSize * UNSEEDED_PLACEMENT[1])
    }
  }

  /**
   * The length the engine's placement rules are fractions of: the infinite-input edge, the
   * unseeded square, and the stand-in extent. The graph's own, validated, length once
   * there is a graph — from its construction, so the default when its config's `spaceSize`
   * is not a usable size, and authoritative for a provided graph — the config's before.
   * It sizes nothing.
   */
  private _spaceSize (): number {
    const engine = this.state?.graph?.simulation.store.referenceLength
    if (engine !== undefined) return engine
    // Before a graph exists, the config's, resolved as the engine will resolve it: the
    // default unless it is a positive finite number, and at least 2
    const configured = this.props.config?.spaceSize
    if (configured === undefined || !Number.isFinite(configured) || configured <= 0) return defaultConfigValues.spaceSize
    return Math.max(configured, 2)
  }

  /**
   * The config for a layer-created graph: the prop without the keys deck owns,
   * and the pixel ratio deck's canvas draws at, so cosmos sizes pixels alike.
   */
  private _graphConfig (): GraphConfig {
    const config: Partial<Record<keyof GraphConfig, unknown>> = { ...this.props.config }
    for (const key of DECK_OWNED_CONFIG_KEYS) delete config[key]
    config.pixelRatio = this._pixelRatio()
    return config as GraphConfig
  }

  /** deck's device pixels per CSS pixel, as its canvas context reports them. */
  private _pixelRatio (): number {
    const canvasContext = this.context.device.canvasContext as { cssToDeviceRatio?: () => number } | null
    const ratio = canvasContext?.cssToDeviceRatio?.()
    if (ratio && Number.isFinite(ratio)) return ratio
    return typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  }

  /**
   * cosmos's view for a deck viewport: a uniform scale `k` (pixels per space
   * unit) and a translation, per `setViewTransform`'s space → screen formula,
   * inverted. Three anchors through deck's projection — the space origin, its
   * x axis, its y axis — give the scale and tell whether the view is one cosmos
   * can draw: unrotated, unpitched, y up. The translation then follows from where
   * the space origin lands and the world origin cosmos centres its screen on, read
   * from the engine (`spaceSize / 2` on both axes, after the engine's own space-size
   * adjustment). The space origin's pixel is returned too, for mapping the other way.
   */
  private _viewTransform (
    graph: Graph<boolean>,
    viewport: Viewport
  ): { k: number; x: number; y: number; originX: number; originY: number } | null {
    // The engine's own origin, not the config's: it is what cosmos draws with, and it stays
    // valid when `config.spaceSize` is not (the engine falls back to a default)
    const { worldOrigin } = graph.simulation.store
    const probeLength = VIEW_PROBE_LENGTH
    const modelMatrix = this.props.modelMatrix
    const toPixel = (sx: number, sy: number): [number, number] => {
      // Space → common (through modelMatrix, column-major, z = 0) → world → pixel.
      // On a map, common is Web Mercator and world is lng/lat; elsewhere both are
      // common, and unprojectPosition is the identity
      const cx = modelMatrix ? (modelMatrix[0] as number) * sx + (modelMatrix[4] as number) * sy + (modelMatrix[12] as number) : sx
      const cy = modelMatrix ? (modelMatrix[1] as number) * sx + (modelMatrix[5] as number) * sy + (modelMatrix[13] as number) : sy
      const world = viewport.unprojectPosition([cx, cy, 0])
      const pixel = viewport.project(world)
      return [pixel[0] as number, pixel[1] as number]
    }
    const [originX, originY] = toPixel(0, 0)
    const [eastX, eastY] = toPixel(probeLength, 0)
    const [northX, northY] = toPixel(0, probeLength)
    const k = (eastX - originX) / probeLength
    const tolerance = 1e-3 * Math.max(1, Math.abs(eastX - originX))
    const rotated = Math.abs(eastY - originY) > tolerance || Math.abs(northX - originX) > tolerance
    const yDown = northY > originY
    if (rotated || yDown || !(k > 0)) {
      if (!this.state.viewWarned) {
        this.state.viewWarned = true
        console.warn(
          '@cosmos.gl/deck-layers: cosmos.gl draws under a flat, north-up, y-up view only — ' +
          'use OrthographicView({ flipY: false }) or a map at pitch 0 and bearing 0. The graph is not drawn.'
        )
      }
      return null
    }
    this.state.viewWarned = false
    // setViewTransform's formula at the space origin (0, 0), solved for the translation:
    // originX = k * (w / 2 - ox) + x, originY = k * (oy + h / 2) + y, with (ox, oy) the
    // world origin cosmos centres the screen on
    const [worldOriginX, worldOriginY] = worldOrigin
    return {
      k,
      x: originX - k * (viewport.width / 2 - worldOriginX),
      y: originY - k * (worldOriginY + viewport.height / 2),
      originX,
      originY,
    }
  }

  private _onTimelineTick (time: number): void {
    // The animation survives layer replacements. Read the current layer's points prop when checking readiness.
    const layer = (this.getCurrentLayer() ?? this) as CosmosGraphLayer<PointDataT, LinkDataT>
    const graph = layer.state?.graph
    if (!graph || !layer._canUseGraph() || !graph.isSimulationRunning) return
    // One step per frame per graph, however many layers draw it — and none while a bounds
    // read of any of them is on its way, which would otherwise wait for the step (getBounds)
    if (steppedAt.get(graph) !== time && !pendingBoundsReads.get(graph)) {
      steppedAt.set(graph, time)
      graph.step()
    }
    // Repaint the frame this step just computed; when the simulation settles,
    // the flag stops being set and deck goes idle on its own
    layer.setNeedsRedraw()
  }

  /**
   * Load mode: puts the layer's `points`, `links` and styles into the graph.
   * Each channel is sent only when its own input changed — a restyle leaves the
   * layout alone, a changed id map re-resolves array links without touching the
   * positions.
   */
  private _load (changes: {
    pointsChanged: boolean;
    linksChanged: boolean;
    idsChanged: boolean;
    pointStyleChanged: boolean;
    linkStyleChanged: boolean;
    pointColorUnset: boolean;
    pointSizeUnset: boolean;
    linkColorUnset: boolean;
    linkWidthUnset: boolean;
  }): void {
    const graph = this.state.graph
    if (!graph) return
    const { points, links, getPointId, getPointPosition } = this.props
    if (!points) return
    const firstLoad = !this.state.hasLoaded
    const spaceSize = this._spaceSize()

    // Unseeded points land in UNSEEDED_PLACEMENT, around the world origin gravity pulls
    // toward. They are drawn from the graph's own RNG, so a `randomSeed` reproduces the
    // layout
    const randomCoordinate = (): number =>
      spaceSize * graph.simulation.store.getRandomFloat(UNSEEDED_PLACEMENT[0], UNSEEDED_PLACEMENT[1])

    let pointCount: number
    let pointObjects: readonly PointDataT[] | null = null
    let pointAttributes: CosmosPointAttributes | undefined
    let positions: Float32Array | null = null // to load; null leaves the graph's
    let loadedPositions = this.state.loadedPositions
    let idToIndex = this.state.idToIndex ?? null

    if (Array.isArray(points)) {
      const pointArray = points as readonly PointDataT[]
      pointCount = pointArray.length
      pointObjects = pointArray
      // Object points carry positions and ids together: a change reloads both
      if (firstLoad || changes.pointsChanged) {
        positions = new Float32Array(pointCount * 2)
        idToIndex = getPointId ? new Map() : null
        for (let i = 0; i < pointCount; i += 1) {
          const point = pointArray[i] as PointDataT
          const info: AccessorContext<PointDataT> = { index: i, data: pointArray, target: [] }
          const position = getPointPosition ? resolveAccessor(getPointPosition, point, info) : null
          positions[i * 2] = position ? position[0] : randomCoordinate()
          positions[i * 2 + 1] = position ? position[1] : randomCoordinate()
          if (idToIndex && getPointId) idToIndex.set(resolveAccessor(getPointId, point, info), i)
        }
        loadedPositions = pointArray
      } else if (changes.idsChanged) {
        idToIndex = getPointId ? new Map() : null
        if (idToIndex && getPointId) {
          for (let i = 0; i < pointCount; i += 1) {
            const info: AccessorContext<PointDataT> = { index: i, data: pointArray, target: [] }
            idToIndex.set(resolveAccessor(getPointId, pointArray[i] as PointDataT, info), i)
          }
        }
      }
    } else {
      const binaryPoints = points as { length: number; initialPositions?: Float32Array; attributes?: CosmosPointAttributes }
      pointCount = binaryPoints.length
      pointAttributes = binaryPoints.attributes
      idToIndex = null
      // Positions reload when their input changed: another `initialPositions`
      // array, a seed the layer must draw again for a new count, or a first load
      const positionsInput: unknown = binaryPoints.initialPositions ?? SEEDED
      if (firstLoad || positionsInput !== this.state.loadedPositions || pointCount !== this.state.pointCount) {
        if (binaryPoints.initialPositions) {
          positions = binaryPoints.initialPositions
        } else {
          positions = new Float32Array(pointCount * 2)
          for (let i = 0; i < positions.length; i += 1) positions[i] = randomCoordinate()
        }
        loadedPositions = positionsInput
      }
    }

    let pairs: Float32Array | null = null // to load; null leaves the graph's
    let linkCount = this.state.linkCount
    let keptLinks: readonly LinkDataT[] | null = this.state.keptLinks
    let linkAttributes: CosmosLinkAttributes | undefined
    if (links instanceof Float32Array || (links && !Array.isArray(links) && 'pairs' in links)) {
      const pairArray = links instanceof Float32Array ? links : links.pairs
      linkAttributes = links instanceof Float32Array ? undefined : links.attributes
      keptLinks = null
      linkCount = pairArray.length / 2
      if (firstLoad || pairArray !== this.state.loadedPairs) pairs = pairArray
    } else if (Array.isArray(links)) {
      // Array links resolve against the loaded points, so they reload with them
      if (firstLoad || changes.linksChanged || positions) {
        const linkObjects = links as readonly LinkDataT[]
        const { getLinkSource, getLinkTarget } = this.props
        // An endpoint is a point index, or a point id when the id map exists;
        // anything that does not name a point drops the whole link
        const resolveEndpoint = (endpoint: string | number): number | undefined => {
          const index = idToIndex ? idToIndex.get(endpoint) : endpoint
          return typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < pointCount
            ? index
            : undefined
        }
        const kept: LinkDataT[] = []
        const keptIndices: number[] = []
        for (let i = 0; i < linkObjects.length; i += 1) {
          const link = linkObjects[i] as LinkDataT
          const info: AccessorContext<LinkDataT> = { index: i, data: linkObjects, target: [] }
          const source = resolveEndpoint(resolveAccessor(getLinkSource, link, info))
          const target = resolveEndpoint(resolveAccessor(getLinkTarget, link, info))
          if (source === undefined || target === undefined) continue
          kept.push(link)
          keptIndices.push(source, target)
        }
        const dropped = linkObjects.length - kept.length
        if (dropped > 0) {
          const hint = idToIndex ? 'getLinkSource / getLinkTarget against getPointId' : 'getLinkSource / getLinkTarget'
          console.warn(
            `@cosmos.gl/deck-layers: dropped ${dropped} of ${linkObjects.length} links whose source or target is not a point — check ${hint}`
          )
        }
        pairs = Float32Array.from(keptIndices)
        keptLinks = kept
        linkCount = kept.length
      }
    } else {
      keptLinks = null
      linkCount = 0
      if (firstLoad || this.state.loadedPairs !== NO_LINKS) pairs = NO_LINKS
    }

    // Positions are space coordinates by contract: not rescaled unless the graph's config asks
    if (positions) {
      graph.setPointPositions(positions, graph.config.rescalePositions === undefined ? true : undefined)
      // The box measured from the previous dataset is not this one's: until its first read
      // lands, getBounds serves the input box, and a read of the old positions is dropped
      this.state.measuredBounds = undefined
      this.state.measuredBoundsVersion = undefined
      this.state.loadSerial = (this.state.loadSerial ?? 0) + 1
    }
    if (pairs) graph.setLinks(pairs)
    // Styles: deck accessors and attributes, as cosmos's arrays. A channel the app gives
    // follows a reload (the count may have changed) and its own accessor; a channel it
    // does not give is left to the config default, and cleared when it just stopped
    const { getPointColor, getPointSize, getLinkColor, getLinkWidth } = this.props
    if (positions || changes.pointStyleChanged) {
      if (isChannelSet(getPointColor, pointAttributes?.getPointColor)) {
        graph.setPointColors(toColorArray(pointCount, getPointColor, pointObjects, pointAttributes?.getPointColor))
      } else if (changes.pointColorUnset) graph.setPointColors(NO_STYLE)
      if (isChannelSet(getPointSize, pointAttributes?.getPointSize)) {
        graph.setPointSizes(toValueArray(pointCount, getPointSize, pointObjects, pointAttributes?.getPointSize))
      } else if (changes.pointSizeUnset) graph.setPointSizes(NO_STYLE)
    }
    if (pairs || changes.linkStyleChanged) {
      if (isChannelSet(getLinkColor, linkAttributes?.getLinkColor)) {
        graph.setLinkColors(toColorArray(linkCount, getLinkColor, keptLinks, linkAttributes?.getLinkColor))
      } else if (changes.linkColorUnset) graph.setLinkColors(NO_STYLE)
      if (isChannelSet(getLinkWidth, linkAttributes?.getLinkWidth)) {
        graph.setLinkWidths(toValueArray(linkCount, getLinkWidth, keptLinks, linkAttributes?.getLinkWidth))
      } else if (changes.linkWidthUnset) graph.setLinkWidths(NO_STYLE)
    }
    // A headless graph applies at once: no transition, and the simulation keeps its alpha
    graph.render()

    // A new id map with nothing reloaded still changes how ids reach indices
    const idsRemapped = idToIndex !== this.state.idToIndex
    this.setState({
      hasLoaded: true,
      pointCount,
      linkCount,
      keptLinks,
      loadedPositions,
      loadedPairs: pairs ?? this.state.loadedPairs,
      idToIndex,
    })

    // After the graph holds the data, so what the callback sends lines up with it.
    // A throw is the app's error, not the layer's: it goes to deck's onError and leaves
    // the load, and the layer's readiness after a first load, intact.
    if (positions || pairs || idsRemapped) {
      try {
        this.props.onGraphDataLoaded?.({
          graph,
          pointsLoaded: Boolean(positions),
          linksLoaded: Boolean(pairs),
          pointIndexById: idToIndex,
          links: Array.isArray(links) ? keptLinks : null,
        })
      } catch (error) {
        this.raiseError(error as Error, 'onGraphDataLoaded')
      }
    }
  }
}
