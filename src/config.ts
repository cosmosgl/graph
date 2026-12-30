/* eslint-disable @typescript-eslint/naming-convention */
import { D3ZoomEvent } from 'd3-zoom'
import { D3DragEvent } from 'd3-drag'
import { type Hovered } from '@/graph/modules/Store'
import { defaultConfigValues } from '@/graph/variables'
import { PointShape, LinkStyle } from '@/graph/modules/GraphData'
import { type TransitionEasing } from '@/graph/modules/Transition'

/**
 * Rules for deriving a point's stroke or outer-ring color from its own fill.
 */
export type PointStrokeShade = 'auto' | 'darken' | 'lighten'

/**
 * Any color string, for a union with named rules. A plain `string` would absorb the rule
 * literals and hide them from completions (TypeScript #29729); the intersection keeps them
 * and still accepts every string. `Record<never, never>` rather than `{}`: the lint rule
 * bans `{}`, and the literals survive `NonNullable` only with this spelling.
 */
type ColorString = string & Record<never, never>

/**
 * How far the many-body force keeps its far-field approximation from the point
 * it acts on (`simulationRepulsionQuality`).
 */
export type RepulsionQuality = 'auto' | 'precise' | 'fast'

/**
 * The most near-field samples per cell, configured or measured: a cost cap, one render pass
 * over every point per tick each on WebGL2. At 64 each of the two slot arrays holds 32 layers, inside
 * the 256 every WebGL 2 device guarantees; the memory of a configured count is not capped
 * (64 samples at the 512² grid take about 128 MiB, where the automatic count keeps to 32 MiB).
 */
export const MAX_REPULSION_SAMPLES = 64

/**
 * The fewest near-field samples per cell a configured `simulationRepulsionSamples`
 * may ask for. The near field's estimate scales the force of the sampled points by
 * the cell's other points over the others sampled, conditioned on whether the point
 * itself was among the slots (force-nearfield.frag). With a single slot a cell's one
 * sample can be the point itself, leaving no other to scale, and the estimate falls
 * short by one part in the cell's count; from two slots up a cell with another point
 * always samples one, and the estimate is exact in expectation.
 */
export const MIN_REPULSION_SAMPLES = 2

export interface GraphConfigInterface {
  /**
   * If set to `false`, the simulation will not run.
   * Can be toggled at runtime using `setConfig` or `setConfigPartial`.
   * Default value: `true`
   */
  enableSimulation: boolean;
  /**
   * If set to `false`, cosmos.gl never schedules its own `requestAnimationFrame`
   * loop. On a mounted graph, call `renderOneFrame()` to advance a running
   * simulation and draw, or `step()` to advance without drawing. Use this when
   * embedding cosmos.gl in an application with its own frame scheduler (deck.gl,
   * map renderers, game engines, notebooks).
   * Can be toggled at runtime using `setConfig` or `setConfigPartial`.
   * Default value: `true`
   */
  enableRenderLoop: boolean;
  /**
   * Transition duration in milliseconds.
   * Default value: `800`
   * @note When a position transition is triggered via `setPointPositions()`, the simulation
   * is automatically paused for the duration and remains paused afterwards so forces do not
   * pull nodes away from the target layout. Call `unpause()` to resume the simulation explicitly.
   */
  transitionDuration: number;
  /**
   * Easing curve for transitions.
   * Default value: `TransitionEasing.CubicInOut`
   */
  transitionEasing: TransitionEasing | `${TransitionEasing}`;
  /**
   * Callback function that will be called when a transition starts.
   * Default value: `undefined`
   */
  onTransitionStart?: () => void;
  /**
   * Callback function that will be called on every transition frame.
   * The `progress` value ranges from 0 to 1.
   * Default value: `undefined`
   */
  onTransition?: (progress: number) => void;
  /**
   * Callback function that will be called when a transition ends.
   * `interrupted` is `true` when a transition was replaced or aborted before completion.
   * Default value: `undefined`
   */
  onTransitionEnd?: (interrupted: boolean) => void;
  /**
   * Canvas background color.
   * Can be either a hex color string (e.g., '#b3b3b3') or an array of RGBA values.
   * Default value: '#222222'
   */
  backgroundColor: string | [number, number, number, number];
  /**
   * @deprecated Goes away in the next major. It sets no size: positions are not bounded by
   * it, and nothing is dimensioned by it. It places the world origin — the point the
   * screen is centred on at the identity view, and gravity pulls toward — at
   * `spaceSize / 2`, and a few internal lengths are still fractions of it (the initial
   * rescale's targets, the per-step guard, the many-body kick span, where an infinite
   * input coordinate lands). Leave it at the default: a non-default value logs a warning,
   * and a layout saved around another origin will need shifting when the key goes.
   * Positions are float32, so keep it at most 2,097,152 (2^21) either way.
   * Default value: `4096`
   */
  spaceSize: number;

  /**
   * The default color for present points when no matching point-color array is provided,
   * or for each `NaN` channel in that array.
   * This can be either a hex color string (e.g., '#b3b3b3') or an array of RGBA values
   * in the format `[red, green, blue, alpha]` where each value is a number between 0 and 1.
   * Default value: '#b3b3b3'
   */
  pointDefaultColor: string | [number, number, number, number];

  /**
   * The color to use for points when they are greyed out (when highlighting is active).
   * This can be either a hex color string (e.g., '#b3b3b3') or an array of RGBA values
   * in the format `[red, green, blue, alpha]` where each value is a number between 0 and 1.
   *
   * If not provided, the color will be the same as the point's original color,
   * but darkened or lightened depending on the background color.
   *
   * If `pointGreyoutOpacity` is also defined, it will be multiplied with the final alpha
   * of this color.
   *
   * Default value: `undefined`
   */
  pointGreyoutColor?: string | [number, number, number, number];

  /**
   * Opacity of greyed-out points when highlighting is active.
   * Range: 0 (fully transparent) to 1 (fully opaque).
   * When set, used instead of `pointOpacity` for greyed-out points.
   * Default value: `undefined`
   */
  pointGreyoutOpacity?: number;

  /**
   * The default size for present points when no matching point-size array is provided,
   * or for a `NaN` entry in that array.
   * Default value: `4`
  */
  pointDefaultSize: number;

  /**
   * The default shape when no matching array is provided via `setPointShapes()`,
   * or for an invalid entry such as `NaN`.
   * Accepts a `PointShape` enum value (e.g., `PointShape.Circle`), a plain number (e.g., `2`), or a numeric string (e.g., `"2"`).
   * Default value: `PointShape.Circle`
   */
  pointDefaultShape: PointShape | `${PointShape}`;

  /**
   * Universal opacity value applied to all points.
   * This value multiplies with individual point alpha values (if set via setPointColors).
   * Useful for dynamically controlling opacity of all points without updating individual RGBA arrays.
   * Default value: `1.0`
   */
  pointOpacity: number;

  /**
   * Scale factor for the point size.
   * Default value: `1`
   */
  pointSizeScale: number;

  /**
   * Default width, in CSS pixels, of the stroke drawn along the inside edge of a point: a thin
   * band in a shade of the point's own color (see `pointDefaultStrokeColor`) that separates
   * overlapping points. Used for every point that has no width of its own from
   * `setPointStrokeWidths` (a `NaN` there means "use this default"). The stroke is inset, so it
   * never enlarges the point, and its width stays constant while zooming even with
   * `scalePointsOnZoom`. On a point too small for its stroke the band narrows to half the
   * point's depth, so some fill always shows (a 4 px circle asked for 3 px gets a 1 px band)
   * and nothing switches off as points shrink. Points with an image get the stroke on
   * the shape only, underneath the image. `0` disables the stroke; with no per-point widths
   * either, the stroke costs nothing to draw.
   * Default value: `0`
   */
  pointDefaultStrokeWidth: number;

  /**
   * Default stroke color, used for every point that has no color of its own from
   * `setPointStrokeColors` (a `NaN` channel there means "use this default"). Either a color —
   * a hex string (e.g. `'#ffffff'`) or RGBA values in 0..1 — used as is, or a rule that derives
   * the color from the point's own fill by a step of `pointStrokeContrast` in OKLab lightness:
   * `'darken'` and `'lighten'` apply that direction to every point, `'auto'` decides per point
   * from its own lightness (light points darken, dark points lighten) so the step always has
   * room — a forced direction has none on a fill already at that end, where the stroke then
   * matches the fill. A color's alpha is its opacity over the fill, so a translucent stroke
   * tints the band rather than fading it toward the background; the point's own alpha, from
   * its color, `pointOpacity` or greyout, applies to the whole point, stroke included.
   * Greyed-out points always get the derived shade of their greyed fill, so the stroke fades
   * with the point.
   * Default value: `'auto'`
   */
  pointDefaultStrokeColor: PointStrokeShade | ColorString | [number, number, number, number];

  /**
   * Size of the OKLab lightness step (`L`, 0..1) between a point's fill and its derived stroke
   * color. The step is perceptual, so every hue gets an equally visible stroke: `0.1` reads as
   * a clear outline, `0.05` as a hint. Hue is preserved; chroma is reduced only where the
   * shifted color would leave the sRGB gamut. Applies to the `'auto'`, `'darken'` and
   * `'lighten'` rules of `pointDefaultStrokeColor`; explicit colors are used as given.
   * Default value: `0.03`
   */
  pointStrokeContrast: number;

  /**
   * Depth-based occlusion culling: skips shading and blending of point
   * fragments hidden underneath other opaque points. Greatly improves
   * performance when many large opaque points overlap; rendering output stays
   * visually identical (point edges remain antialiased and per-point
   * translucent colors still blend correctly). Applies automatically only
   * while it is safe: `pointOpacity` is `1` and `highlightedPointIndices` is
   * not set. Set to `false` to always use the standard single-pass rendering.
   * Default value: `true`
   */
  pointOcclusionCulling: boolean;

  /**
   * Cursor style to use when hovering over a point
   * Default value: `auto`
   */
  hoveredPointCursor: string;

  /**
   * Cursor style to use when hovering over a link
   * Default value: `auto`
   */
  hoveredLinkCursor: string;

  /**
   * Turns ring rendering around a point on hover on / off
   * Default value: `false`
   */
  renderHoveredPointRing: boolean;

  /**
   * Hovered point ring color hex value.
   * Can be either a hex color string (e.g., '#b3b3b3') or an array of RGBA values.
   * Default value: `white`
   */
  hoveredPointRingColor: string | [number, number, number, number];

  /**
   * Focused point ring color hex value.
   * Can be either a hex color string (e.g., '#b3b3b3') or an array of RGBA values.
   * Default value: `white`
   */
  focusedPointRingColor: string | [number, number, number, number];

  /**
   * Set focus on a point by index. A ring will be rendered around the focused point.
   * The focused ring is larger than outline rings to create a clear visual hierarchy.
   * When set to `undefined`, no point is focused.
   * Default value: `undefined`
   */
  focusedPointIndex?: number;

  /**
   * How `findPointsInRect` and `findPointsInPolygon` select points.
   * `'touch'` selects when the point's selection footprint overlaps or touches the area.
   * `'center'` requires the point's center to be inside the area or on its boundary.
   * Can be changed at runtime with `setConfig` or `setConfigPartial`.
   * Default value: `'touch'`
   */
  pointSelectionMode: 'touch' | 'center';

  /**
   * Array of point indices to highlight. When set, all points NOT in this array will be
   * greyed out. An empty array `[]` activates highlighting with all points greyed out.
   * Set to `undefined` to clear highlighting and show all points normally.
   * Default value: `undefined`
   */
  highlightedPointIndices?: number[];

  /**
   * Array of point indices to draw an outline ring around. The outline ring is a circle
   * rendered around the point regardless of the point's shape. When a point is both
   * outlined and greyed out (not highlighted), the ring color is dimmed to match.
   * This is a selection mark drawn *outside* the body. Its color comes from
   * `outlinedPointRingColor` or per-point overrides from `setPointRingColors`.
   * For a stroke along the inside edge of each point's shape, see `pointDefaultStrokeColor`
   * and `setPointStrokeColors`.
   * Default value: `undefined`
   */
  outlinedPointIndices?: number[];

  /**
   * Default outline ring color, or auto/darken/lighten derived from each point’s fill.
   * Per-point colors from setPointRingColors override this; any NaN channel uses this default.
   * Derived colors use the original fill, then greyout dims the resolved ring RGB.
   * Ring alpha is independent of `pointOpacity` and `pointGreyoutOpacity`.
   * Can be either a hex color string (e.g., '#b3b3b3') or an array of RGBA values.
   * Default value: `'white'`
   */
  outlinedPointRingColor: PointStrokeShade | ColorString | [number, number, number, number];

  /**
   * OKLab lightness step for automatic outline ring colors, clamped to 0..1.
   * Non-finite values use the default. Default: `0.1`.
   */
  outlinedPointRingContrast: number;

  /**
   * Turns link rendering on / off.
   * Default value: `true`
   */
  renderLinks: boolean;

  /**
   * The default color to use for links when no matching link-color array is provided,
   * or for each `NaN` channel in that array.
   * This can be either a hex color string (e.g., '#666666') or an array of RGBA values
   * in the format `[red, green, blue, alpha]` where each value is a number between 0 and 1.
   * Default value: '#666666'
   */
  linkDefaultColor: string | [number, number, number, number];

  /**
   * Universal opacity value applied to all links.
   * This value multiplies with individual link alpha values (if set via setLinkColors).
   * Useful for dynamically controlling opacity of all links without updating individual RGBA arrays.
   * Default value: `1.0`
   */
  linkOpacity: number;

  /**
   * Greyed-out link opacity value when link highlighting is active.
   * Default value: `0.1`
  */
  linkGreyoutOpacity: number;

  /**
   * Array of link indices to highlight. When set, all links NOT in this array will be
   * greyed out. An empty array `[]` activates highlighting with all links greyed out.
   * Set to `undefined` to clear highlighting and show all links normally.
   * Link highlighting is independent of point highlighting.
   * Default value: `undefined`
   */
  highlightedLinkIndices?: number[];

  /**
   * Set focus on a link by index. The focused link will be rendered with extra width.
   * When set to `undefined`, no link is focused.
   * Default value: `undefined`
   */
  focusedLinkIndex?: number;

  /**
   * Number of pixels to add to the link width when focused.
   * The focused width is calculated as: originalWidth + focusedLinkWidthIncrease
   * Default value: `5`
   */
  focusedLinkWidthIncrease: number;
  /**
   * The default width value to use for links when no matching link-width array is provided,
   * or for a `NaN` entry in that array.
   * Default value: `1`
  */
  linkDefaultWidth: number;

  /**
   * The default style (stroke pattern) when no matching array is provided via `setLinkStyles()`,
   * or for an invalid entry such as `NaN`.
   * Accepts a `LinkStyle` enum value (e.g., `LinkStyle.Solid`), a plain number (e.g., `1`), or a numeric string (e.g., `"1"`).
   * `0` = Solid, `1` = Dashed, `2` = Dotted.
   * Default value: `LinkStyle.Solid`
   */
  linkDefaultStyle: LinkStyle | `${LinkStyle}`;
  /**
   * Dash length for dashed links (`LinkStyle.Dashed`).
   * When `scaleLinksOnZoom` is `false` (default), this is a size in screen pixels: dashes keep a
   * constant on-screen size, but the pattern shifts along a link as its on-screen length changes
   * with zoom. When `scaleLinksOnZoom` is `true`, it is measured in graph space, which locks the
   * pattern to the link so it scales with zoom instead of shifting.
   * Default value: `8`
   */
  linkDashLength: number;
  /**
   * Gap between dashes (dashed links) or between dots (dotted links). Uses the same units as
   * `linkDashLength` — screen pixels, or graph space when `scaleLinksOnZoom` is `true`.
   * Default value: `4`
   */
  linkDashGap: number;
  /**
   * If `true`, each link's color is interpolated along its length from the color of its source point
   * to the color of its target point (derived from the point colors set via `setPointColors()`).
   * This overrides the per-link RGB color from `setLinkColors()` (link opacity, greyout, and hover still apply).
   * It works orthogonally to the link stroke pattern, so a dashed or dotted link can also be a gradient.
   * Note: on curved links the gradient (and dash/dot spacing) is approximate.
   * Default value: `false`
   */
  linkColorInterpolateFromEndpoints: boolean;

  /**
   * The color to use for links when they are hovered.
   * This can be either a hex color string (e.g., '#ff3333') or an array of RGBA values
   * in the format `[red, green, blue, alpha]` where each value is a number between 0 and 1.
   * Default value: `undefined`
   */
  hoveredLinkColor?: string | [number, number, number, number];
  /**
   * Number of pixels to add to the link width when hovered.
   * The hovered width is calculated as: originalWidth + hoveredLinkWidthIncrease
   * Default value: `5`
   */
  hoveredLinkWidthIncrease: number;
  /**
   * Scale factor for the link width. After scaling and zoom, WebGPU caps links
   * at 64 CSS pixels without arrows or 128 including the arrowhead.
   * Hover and focus increases apply afterward.
   * Default value: `1`
   */
  linkWidthScale: number;
  /**
   * Increase or decrease the size of the links when zooming in or out.
   * Default value: `false`
   */
  scaleLinksOnZoom: boolean;
  /**
   * Controls alpha blending for link rendering.
   *
   * When `true` (default), links are drawn with standard source-over alpha blending
   * for transparency and soft antialiased edges.
   * When `false`, links are drawn as opaque hard edges (faster for dense graphs),
   * and greyed-out links (`highlightedLinkIndices`) are hidden entirely instead
   * of dimmed — dash gaps stay transparent.
   * Default value: `true`
   */
  linkBlending: boolean;
  /**
   * If set to true, links are rendered as curved lines.
   * Otherwise as straight lines.
   * Default value: `false`
   */
  curvedLinks: boolean;
  /**
   * Number of segments in a curved line, rounded up to a whole number with a minimum of 1.
   * Default value: `19`.
   */
  curvedLinkSegments: number;
  /**
   * Weight affects the shape of the curve.
   * Default value: `0.8`.
   */
  curvedLinkWeight: number;
  /**
   * Defines the position of the control point of the curve on the normal from the centre of the line.
   * If set to 1 then the control point is at a distance equal to the length of the line.
   * Default value: `0.5`
   */
  curvedLinkControlPointDistance: number;
  /**
   * The default link arrow value that controls whether or not to display link arrows.
   * Default value: `false`
   */
  linkDefaultArrows: boolean;

  /**
   * Where the arrowhead of a link sits, for every link that has an arrow (`linkDefaultArrows`,
   * `setLinkArrows`) and no position of its own from `setLinkArrowPositions`.
   * `'midpoint'` centres the arrowhead on the link's midpoint.
   * `'target'` follows the point's shape, size and zoom. Curved links estimate the edge
   * from their final segment, so short or sharply curved links can leave a gap or overlap the point.
   * Strokes are inset. Outline, focus and hover rings draw over links without moving the tip.
   * Points with images keep their circular footprint.
   * Default value: `'midpoint'`
   */
  linkDefaultArrowPosition: 'midpoint' | 'target';

  /**
   * Scale factor for the link arrows size.
   * Default value: `1`
   */
  linkArrowsSizeScale: number;
  /**
   * The range defines the minimum and maximum link visibility distance in pixels.
   * The link will be fully opaque when its length is less than the first number in the array,
   * and will have `linkVisibilityMinTransparency` transparency when its length is greater than
   * the second number in the array.
   * This distance is defined in screen space coordinates and will change as you zoom in and out
   * (e.g. links become longer when you zoom in, and shorter when you zoom out).
   * Default value: `[50, 150]`
   */
  linkVisibilityDistanceRange: number[];
  /**
   * The transparency value that the link will have when its length reaches
   * the maximum link distance value from `linkVisibilityDistanceRange`.
   * Default value: `0.25`
   */
  linkVisibilityMinTransparency: number;

  /**
   * Decay coefficient. Use smaller values if you want the simulation to "cool down" slower.
   * Default value: `5000`
   */
  simulationDecay: number;
    /**
   * Gravity force coefficient.
   * Default value: `0.25`
   */
  simulationGravity: number;
  /**
   * Centering to center mass force coefficient.
   * Default value: `0`
   */
  simulationCenter: number;
  /**
   * Repulsion force coefficient.
   * Default value: `1.0`
   */
  simulationRepulsion: number;
  /**
   * Near-field repulsion samples per grid cell, an integer from 2 to 64. A cell holding at
   * most this many points is repelled exactly; a denser one is sampled anew every tick, which
   * can show as shimmer. Each sample is one render pass over all points per tick and one layer
   * of the slot textures on WebGL2. WebGPU loops over samples in a compute shader.
   *
   * Leave it unset and `Graph`'s own render loop measures how full the cells are every 30
   * steps and picks the smallest count that samples the cells of all but 1 % of the points
   * whole: 8 to 64 up to 16,384 points, 8 or 16 up to 100,000, and 8 above, where nothing is
   * measured. A WebGL2 measurement can hold a frame on a busy GPU, and the next then waits a hundred
   * times that hold. Until the first lands, and where none is taken (a deck.gl layer or
   * another host driving the frames, a graph given its device, `enableRenderLoop: false`, a
   * `GraphSimulation`), the count is 32 up to 16,384 points, 16 up to 65,536 and 8 above.
   * WebGPU reads occupancy asynchronously.
   * Has no effect on graphs of 4,096 points or fewer, which repel every pair exactly.
   * Default value: `undefined`
   */
  simulationRepulsionSamples?: number;
  /**
   * @deprecated No longer used. The many-body force now repels close points
   * individually — a grid pyramid closed by an unbiased Monte-Carlo near field
   * that stays exact while cells are sparse and only approximates once a cell
   * holds more points than sampling slots — so there is no theta approximation
   * to tune. This option is kept for backward compatibility and has no effect.
   * Default value: `1.15`
   */
  simulationRepulsionTheta: number;
  /**
   * How the many-body force sums distant points. Above 4,096 points the far field
   * is a grid of cell centroids. `'precise'` keeps every centroid at least two
   * cells away from the point it acts on; `'fast'` allows one. One cell away is
   * accurate on evenly spread data, but on clustered data, while the simulation
   * is hot, it shows as a shimmer that moves whole lines of points; two cells
   * away removes it and costs about a third more per step on WebGL2 above 25,000 points,
   * a few percent below. `'auto'` is `'precise'` up to 25,000 points and `'fast'` above.
   * The shimmer scales with alpha, so a settled layout looks the same either way.
   * Default value: `'auto'`
   */
  simulationRepulsionQuality: RepulsionQuality;
  /**
   * Link spring force coefficient.
   * Default value: `1`
   */
  simulationLinkSpring: number;
  /**
   * Minimum link distance. While `simulationCollision` is on, a link's rest
   * length is never less than the sum of the two endpoints' effective collision
   * radii, each including `simulationCollisionPadding`, so a spring cannot demand overlap.
   * Default value: `10`
   */
  simulationLinkDistance: number;
  /**
   * Range of random link distance values.
   * Default value: `[1, 1.2]`
   */
  simulationLinkDistRandomVariationRange: number[];
  /**
   * Repulsion coefficient from mouse position.
   * The repulsion force is activated by pressing the right mouse button.
   * Default value: `2`
   */
  simulationRepulsionFromMouse: number;
  /**
   * Enable or disable the repulsion force from mouse when right-clicking.
   * When set to `true`, holding the right mouse button will activate the mouse repulsion force.
   * When set to `false`, right-clicking will not trigger any repulsion force.
   * Default value: `false`
   */
  enableRightClickRepulsion: boolean;
  /**
   * Friction coefficient.
   * Values range from 0 (high friction, stops quickly) to 1 (no friction, keeps moving).
   * Default value: `0.85`
   */
  simulationFriction: number;
  /**
   * Cluster coefficient.
   * Default value: `0.1`
   */
  simulationCluster: number;
  /**
   * Attractor force coefficient. Scales the pull of every point toward its
   * own attractor (set with `setPointAttractors`, per-point weights
   * with `setPointAttractorStrength`). The force only runs for points that have
   * an attractor; it does nothing when none are set.
   * Default value: `0.1`
   */
  simulationAttractor: number;
  /**
   * Collision force coefficient. When set to a value greater than 0,
   * points will push each other apart when they overlap.
   *
   * Unlike the other forces, collision is a constraint: its correction is not
   * scaled by the simulation's alpha (unless `simulationCollisionCooling` says
   * so) and is integrated without friction, so overlap keeps resolving at full
   * strength while the layout cools. While it
   * is on, link rest lengths are floored at the contact distance (see
   * `simulationLinkDistance`).
   *
   * `1` applies the full pairwise correction before the per-point radius cap;
   * deep overlaps can require multiple passes. Values up to `2` over-relax,
   * which settles jammed piles faster. At or below 4,096 points every
   * pair is tested; above that a spatial hash (with depth-peeled neighbour slots on WebGL2)
   * takes over — still pairwise, exhaustive while each queried hash bucket
   * holds at most 32 points (16 above 16,384 points, 8 above 65,536), and sampled
   * afresh every pass in denser buckets. Distant cells can share a bucket's
   * slot budget; candidates are checked against their world cell.
   * Default value: `0`
   */
  simulationCollision: number;
  /**
   * Collision radius. When set to undefined or 0, the collision radius is derived from
   * point sizes (half of the point size). When set to a positive value,
   * all points use this fixed collision radius.
   * Default value: `undefined`
   */
  simulationCollisionRadius: number | undefined;
  /**
   * Extra padding added to each point's collision radius, in space units.
   * Without padding, points settle just touching; with padding, two points
   * keep a gap of twice this value between their visual edges.
   * Default value: `0`
   */
  simulationCollisionPadding: number;
  /**
   * Collision passes per simulation tick. Each pass re-runs the collision on
   * the latest positions — every pair at or below 4,096 points, a fresh
   * spatial-hash build above — and applies one bounded correction, so more
   * passes unwind a dense pile in fewer ticks, with the cost linear in the
   * number of passes.
   * `1` suits sparse graphs; dense clusters with many links pulling inward
   * resolve noticeably better at `2`–`4`. Fractions are truncated; values
   * below `1`, `NaN` and `Infinity` run a single pass.
   * Higher finite counts are supported, with cost proportional to the count;
   * the typical `1`–`8` range is guidance, not an upper limit.
   * Default value: `1`
   */
  simulationCollisionIterations: number;
  /**
   * How much the collision correction cools with the simulation's alpha, as the
   * power alpha is raised to. `0` keeps collision at full strength until the
   * simulation ends — overlap goes on resolving after every other force has
   * faded. `1` scales it by alpha like the other forces, so a layout that is
   * still being compressed (gravity past the packing limit, for instance) stops
   * jittering as it cools, at the price of overlap that remains when alpha is
   * low. Values between take alpha to that power: `0.5` cools half as fast.
   * Default value: `0`
   */
  simulationCollisionCooling: number;

  /**
   * Callback function that will be called when the simulation starts.
   * Default value: `undefined`
   */
  onSimulationStart?: () => void;
  /**
   * Callback function that will be called on every simulation tick.
   * The value of the first argument `alpha` will decrease over time as the simulation "cools down".
   * If there's a point under the mouse pointer, its index will be passed as the second argument
   * and position as the third argument:
   * `(alpha: number, hoveredIndex: number | undefined, pointPosition: [number, number] | undefined) => void`.
   * Default value: `undefined`
   */
  onSimulationTick?: (
    alpha: number, hoveredIndex?: number, pointPosition?: [number, number]
    ) => void;
  /**
   * Callback function that will be called when the simulation stops.
   * Default value: `undefined`
   */
  onSimulationEnd?: () => void;
  /**
   * Callback function that will be called when the simulation gets paused.
   * Default value: `undefined`
   */
  onSimulationPause?: () => void;

  /**
   * Callback function that will be called when the simulation is unpaused.
   * Default value: `undefined`
   */
  onSimulationUnpause?: () => void;

  /**
   * Callback function that will be called on every canvas click.
   * If clicked on a point, its index will be passed as the first argument,
   * position as the second argument and the corresponding mouse event as the third argument:
   * `(index: number | undefined, pointPosition: [number, number] | undefined, event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onClick?: (
    index: number | undefined, pointPosition: [number, number] | undefined, event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a point is clicked.
   * The point index will be passed as the first argument,
   * position as the second argument and the corresponding mouse event as the third argument:
   * `(index: number, pointPosition: [number, number], event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onPointClick?: (
    index: number,
    pointPosition: [number, number],
    event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a link is clicked.
   * The link index will be passed as the first argument and the corresponding mouse event as the second argument:
   * `(linkIndex: number, event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onLinkClick?: (
    linkIndex: number,
    event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when the background (empty space) is clicked.
   * The mouse event will be passed as the first argument:
   * `(event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onBackgroundClick?: (
    event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a context menu trigger (typically right click) happens on the canvas.
   * If triggered on a point, its index will be passed as the first argument,
   * position as the second argument and the corresponding mouse event as the third argument:
   * `(index: number | undefined, pointPosition: [number, number] | undefined, event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onContextMenu?: (
    index: number | undefined, pointPosition: [number, number] | undefined, event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a context menu trigger (typically right click) happens on a point.
   * The point index will be passed as the first argument,
   * position as the second argument and the corresponding mouse event as the third argument:
   * `(index: number, pointPosition: [number, number], event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onPointContextMenu?: (
    index: number,
    pointPosition: [number, number],
    event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a context menu trigger (typically right click) happens on a link.
   * The link index will be passed as the first argument and the corresponding mouse event as the second argument:
   * `(linkIndex: number, event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onLinkContextMenu?: (
    linkIndex: number,
    event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a context menu trigger (typically right click) happens on the background (empty space).
   * The mouse event will be passed as the first argument:
   * `(event: MouseEvent) => void`.
   * Default value: `undefined`
   */
  onBackgroundContextMenu?: (
    event: MouseEvent
  ) => void;

  /**
   * Called when the primary mouse, pen, or touch pointer moves.
   * Receives the last resolved hovered point's index and position, if available,
   * followed by the original `PointerEvent` (a subtype of `MouseEvent`).
   * Default value: `undefined`
   */
  onMouseMove?: (
    index: number | undefined, pointPosition: [number, number] | undefined, event: MouseEvent
  ) => void;

  /**
   * Callback function that will be called when a point appears under the mouse
   * as a result of a mouse event, zooming and panning, or movement of points.
   * The point index will be passed as the first argument, position as the second argument,
   * the corresponding mouse event or D3's zoom event as the third argument,
   * whether the hovered point is highlighted as the fourth argument,
   * and whether the hovered point is outlined as the fifth argument:
   * `(index, pointPosition, event, isHighlighted, isOutlined) => void`.
   * Default value: `undefined`
   */
  onPointMouseOver?: (
    index: number,
    pointPosition: [number, number],
    event: MouseEvent | D3DragEvent<HTMLCanvasElement, undefined, Hovered> | D3ZoomEvent<HTMLCanvasElement, undefined> | undefined,
    isHighlighted: boolean,
    isOutlined: boolean
  ) => void;

  /**
   * Callback function that will be called when a point is no longer underneath
   * the mouse pointer because of a mouse event, zoom/pan event, or movement of points.
   * The corresponding mouse event or D3's zoom event will be passed as the first argument:
   * `(event: MouseEvent | D3ZoomEvent<HTMLCanvasElement, undefined> | D3DragEvent<HTMLCanvasElement, undefined, Hovered> | undefined) => void`.
   * Default value: `undefined`
   */
  onPointMouseOut?: (event: MouseEvent | D3ZoomEvent<HTMLCanvasElement, undefined> | D3DragEvent<HTMLCanvasElement, undefined, Hovered> | undefined) => void;

  /**
   * Callback function that will be called when the mouse moves over a link.
   * The link index will be passed as the first argument:
   * `(linkIndex: number) => void`.
   * Default value: `undefined`
   */
  onLinkMouseOver?: (linkIndex: number) => void;

  /**
   * Callback function that will be called when the mouse moves out of a link.
   * The event will be passed as the first argument:
   * `(event: MouseEvent | D3ZoomEvent<HTMLCanvasElement, undefined> | D3DragEvent<HTMLCanvasElement, undefined, Hovered> | undefined) => void`.
   * Default value: `undefined`
   */
  onLinkMouseOut?: (event: MouseEvent | D3ZoomEvent<HTMLCanvasElement, undefined> | D3DragEvent<HTMLCanvasElement, undefined, Hovered> | undefined) => void;

  /**
   * Callback function that will be called when zooming or panning starts.
   * First argument is a D3 Zoom Event and second indicates whether
   * the event has been initiated by a user interaction (e.g. a mouse event):
   * `(event: D3ZoomEvent, userDriven: boolean) => void`.
   * Default value: `undefined`
   */
  onZoomStart?: (e: D3ZoomEvent<HTMLCanvasElement, undefined>, userDriven: boolean) => void;

  /**
   * Callback function that will be called continuously during zooming or panning.
   * First argument is a D3 Zoom Event and second indicates whether
   * the event has been initiated by a user interaction (e.g. a mouse event):
   * `(event: D3ZoomEvent, userDriven: boolean) => void`.
   * Default value: `undefined`
   */
  onZoom?: (e: D3ZoomEvent<HTMLCanvasElement, undefined>, userDriven: boolean) => void;

  /**
   * Callback function that will be called when zooming or panning ends.
   * First argument is a D3 Zoom Event and second indicates whether
   * the event has been initiated by a user interaction (e.g. a mouse event):
   * `(event: D3ZoomEvent, userDriven: boolean) => void`.
   * Default value: `undefined`
   */
  onZoomEnd?: (e: D3ZoomEvent<HTMLCanvasElement, undefined>, userDriven: boolean) => void;

  /**
   * Callback function that will be called when dragging starts.
   * First argument is a D3 Drag Event:
   * `(event: D3DragEvent) => void`.
   * Default value: `undefined`
   */
  onDragStart?: (e: D3DragEvent<HTMLCanvasElement, undefined, Hovered>) => void;

  /**
   * Callback function that will be called continuously during dragging.
   * First argument is a D3 Drag Event:
   * `(event: D3DragEvent) => void`.
   * Default value: `undefined`
   */
  onDrag?: (e: D3DragEvent<HTMLCanvasElement, undefined, Hovered>) => void;

  /**
   * Callback function that will be called when dragging ends.
   * First argument is a D3 Drag Event:
   * `(event: D3DragEvent) => void`.
   * Default value: `undefined`
   */
  onDragEnd?: (e: D3DragEvent<HTMLCanvasElement, undefined, Hovered>) => void;

  /**
   * Show performance monitor (frame rate and CPU frame load only on WebGPU).
   * Default value: `false`
   */
  showFPSMonitor: boolean;
  /**
   * Pixel ratio for the canvas. Higher values use more GPU memory but provide better quality on high-DPI displays.
   * Default value: `window.devicePixelRatio || 2`
   */
  pixelRatio: number;
  /**
   * Increase or decrease the size of the points when zooming in or out.
   * Default value: `false`
   */
  scalePointsOnZoom: boolean;
  /**
   * Initial zoom level. This property will be applied only on component initialization and it
   * can't be changed using the `setConfig` or `setConfigPartial` methods.
   * If set, `fitViewOnInit` value will be ignored.
   * Default value: `undefined`
   */
  initialZoomLevel?: number;
  /**
   * Enables or disables zooming in and out.
   * Default value: `true`
   */
  enableZoom: boolean;
  /**
   * Controls whether the simulation remains active during interactive (user-driven) zoom operations.
   * When set to `true`, the simulation continues running while zooming.
   * When set to `false`, the simulation pauses during zoom operations.
   * Programmatic zoom methods (e.g., `zoomToPointByIndex`, `fitView`) default to running the simulation
   * regardless of this setting, but can be controlled via their `enableSimulation` parameter.
   * Default value: `false`
   */
  enableSimulationDuringZoom: boolean;
  /**
   * Enables or disables dragging of points in the graph.
   * Default value: `false`
   */
  enableDrag: boolean;
  /**
   * Whether to center and zoom the view to fit all points in the scene on initialization or not.
   * Ignored if `initialZoomLevel` is set.
   * Default: `true`
   */
  fitViewOnInit: boolean;
  /**
   * Delay in milliseconds before fitting the view when `fitViewOnInit` is enabled.
   * Useful if you want the layout to stabilize a bit before fitting.
   * Default: `250`
   */
  fitViewDelay: number;
  /**
   * Padding to apply when fitting the view to show all points.
   * This value should be between 0 and 1, and is added to the calculated bounding box to provide some extra space around the points.
   * This is used when the `fitViewOnInit` option is enabled.
   * Default: `0.1`
   */
  fitViewPadding: number;
  /**
   * Duration in milliseconds for fitting the view to show all points when fitViewOnInit is enabled.
   * Default: `250`
   */
  fitViewDuration: number;
  /**
   * When `fitViewOnInit` is set to `true`, fits the view to show the points within a rectangle
   * defined by its two corner coordinates `[[left, bottom], [right, top]]` in the scene space.
   * Default: `undefined`
   */
  fitViewByPointsInRect?: [[number, number], [number, number]] | [number, number][];
  /**
   * When `fitViewOnInit` is set to `true`, fits the view to show only the specified points by their indices.
   * Takes precedence over `fitViewByPointsInRect` when both are provided.
   * Default: `undefined`
   */
  fitViewByPointIndices?: number[];
  /**
   * Providing a `randomSeed` value allows you to control
   * the randomness of the layout across different simulation runs.
   * It is useful when you want the graph to always look the same on same datasets.
   * This property will be applied only on component initialization and it
   * can't be changed using the `setConfig` or `setConfigPartial` methods.
   * Default value: undefined
   */
  randomSeed?: number | string;
  /**
   * Point sampling distance in pixels between neighboring points when calling the `getSampledPointPositionsMap` method.
   * This parameter determines how many points will be included in the sample.
   * Default value: `100`
  */
  pointSamplingDistance: number;
  /**
   * Link sampling distance in pixels between neighboring links when calling the `getSampledLinks` method.
   * This parameter determines how many links will be included in the sample (based on link midpoints in screen space).
   * Default value: `100`
   */
  linkSamplingDistance: number;
  /**
   * Controls automatic position adjustment of points in the visible space.
   *
   * When `undefined` (default):
   * - If simulation is disabled (`enableSimulation: false`), points will be automatically
   *   repositioned to fit within the visible space
   * - If simulation is enabled, points will not be rescaled
   *
   * When explicitly set:
   * - `true`: Forces points positions to be rescaled
   * - `false`: Forces points positions to not be rescaled
   *
   * Default value: `undefined`
   */
  rescalePositions?: boolean | undefined;
  /**
   * Controls the text shown in the bottom right corner.
   * - When a non-empty string is provided: Displays the string as HTML
   * - When empty string or not provided: No text is displayed
   *
   * This property is applied only on component initialization and
   * can't be changed using the `setConfig` or `setConfigPartial` methods.
   *
   * Default value: `''`
   */
  attribution: string;
}

/**
 * Requires all keys from T to be present, while preserving
 * the original value types (including `| undefined` for optional properties).
 */
export type Complete<T> = { [K in keyof Required<T>]: T[K] }

/**
 * Configuration options for the Graph constructor and `setConfig()` method.
 * All properties are optional — any omitted properties will use their default values.
 *
 * Note: calling `setConfig()` fully resets the configuration to defaults before
 * applying the provided values. Properties not included in the call will revert
 * to their defaults, not retain their previous values.
 */
export type GraphConfig = Partial<GraphConfigInterface>

/**
 * The subset of the configuration that drives the force simulation — everything
 * `GraphSimulation` consumes. `pointDefaultSize` is included because the
 * collision force derives point radii from sizes when no explicit collision
 * radius is set. Rendering, interaction, and transition options live only on
 * `GraphConfigInterface`.
 */
export type GraphSimulationConfigInterface = Pick<GraphConfigInterface,
  | 'enableSimulation'
  | 'spaceSize'
  | 'pointDefaultSize'
  | 'simulationDecay'
  | 'simulationGravity'
  | 'simulationCenter'
  | 'simulationRepulsion'
  | 'simulationRepulsionSamples'
  | 'simulationRepulsionTheta'
  | 'simulationRepulsionQuality'
  | 'simulationLinkSpring'
  | 'simulationLinkDistance'
  | 'simulationLinkDistRandomVariationRange'
  | 'simulationFriction'
  | 'simulationCluster'
  | 'simulationAttractor'
  | 'simulationCollision'
  | 'simulationCollisionRadius'
  | 'simulationCollisionPadding'
  | 'simulationCollisionIterations'
  | 'simulationCollisionCooling'
  | 'randomSeed'
  | 'rescalePositions'
  | 'onSimulationStart'
  | 'onSimulationTick'
  | 'onSimulationEnd'
  | 'onSimulationPause'
  | 'onSimulationUnpause'
>

/**
 * Configuration options for the `GraphSimulation` constructor and its
 * `setConfig()` method. All properties are optional.
 */
export type GraphSimulationConfig = Partial<GraphSimulationConfigInterface>

/**
 * Returns a fresh copy of `defaultConfigValues` with arrays cloned so each Graph instance
 * gets its own copy rather than sharing array references with it.
 * `defaultConfigValues` is a module-level object — one instance shared across the entire codebase.
 * Called at construction time to initialise `Graph.config`, and via `resetConfigToDefaults` on every `setConfig()` call.
 */
export function createDefaultConfig (): GraphConfigInterface {
  const defaults: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(defaultConfigValues)) {
    defaults[key] = Array.isArray(value) ? [...value] : value
  }
  return defaults as unknown as GraphConfigInterface
}

/**
 * Resets the config object to default values in place, preserving the object reference
 * so that modules (Zoom, Store, etc.) that hold a reference to it stay in sync.
 * Called at the start of `setConfig()` to wipe previous values before applying the new ones.
 */
export function resetConfigToDefaults (target: GraphConfigInterface): void {
  Object.assign(target, createDefaultConfig())
}

/** The strip, arrow placement and label sampling share one whole segment count. */
export function getCurveSegments ({ curvedLinks, curvedLinkSegments }: Pick<GraphConfigInterface, 'curvedLinks' | 'curvedLinkSegments'>): number {
  return curvedLinks && Number.isFinite(curvedLinkSegments) ? Math.max(1, Math.ceil(curvedLinkSegments)) : 1
}

/** Apply the default before a GPU step multiplies velocity by friction. Even a resting point would move to NaN with non-finite friction. */
export function getFriction (friction: number): number {
  return Number.isFinite(friction) ? friction : defaultConfigValues.simulationFriction
}

/**
 * Whether `samples` is a near-field sample count a configuration may fix: an integer from
 * MIN_REPULSION_SAMPLES to MAX_REPULSION_SAMPLES. The many-body force checks it again where
 * it reads the count, since `config` is a public field a host can write past the setters.
 */
export const isRepulsionSampleCount = (samples: unknown): samples is number =>
  typeof samples === 'number' && Number.isSafeInteger(samples) &&
  samples >= MIN_REPULSION_SAMPLES && samples <= MAX_REPULSION_SAMPLES

/**
 * Throws for a value no configuration path may accept: `simulationRepulsionSamples`
 * must be an integer from MIN_REPULSION_SAMPLES to MAX_REPULSION_SAMPLES. `applyConfig`
 * calls it, and so do the setters before they queue their work for the device, so a
 * bad value throws where it is passed rather than later, from the device's ready handler.
 */
export function validateConfig (source: GraphConfig): void {
  const samples = source.simulationRepulsionSamples
  if (samples !== undefined && !isRepulsionSampleCount(samples)) {
    throw new RangeError(`simulationRepulsionSamples must be an integer from ${MIN_REPULSION_SAMPLES} to ${MAX_REPULSION_SAMPLES}`)
  }
}

/** Checks whether the config includes this key, even if its value is `undefined`. */
export function hasConfigKey (config: GraphConfig, key: keyof GraphConfig): boolean {
  return Object.prototype.propertyIsEnumerable.call(config, key)
}

/**
 * Applies `source` values onto `target` in place, leaving absent keys unchanged.
 *
 * Mutates in place rather than returning a new object, because multiple modules
 * (Zoom, Store, etc.) hold a reference to the same config object and need to
 * see updates immediately.
 *
 * Called in three places:
 * - Constructor: applies the optional initial config on top of defaults.
 * - `setConfig()`: applies a full replacement after `resetConfigToDefaults`.
 * - `setConfigPartial()`: with `useDefaultsForUndefined = true`, so explicit
 *   `undefined` values reset that property to its default.
 *
 * Arrays from `source` are stored by reference — callers must not mutate them after passing.
 */
export function applyConfig (
  target: GraphConfigInterface,
  source: GraphConfig,
  useDefaultsForUndefined = false
): void {
  validateConfig(source)
  const overrides: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'webgpu') continue
    if (value !== undefined) { // skip explicit undefined; handled below if useDefaultsForUndefined
      overrides[key] = value
    } else if (useDefaultsForUndefined) { // explicit undefined → reset to default
      const def = (defaultConfigValues as Record<string, unknown>)[key]
      overrides[key] = Array.isArray(def) ? [...def] : def // clone so target doesn't share the array with defaultConfigValues
    }
  }
  Object.assign(target, overrides)
}
