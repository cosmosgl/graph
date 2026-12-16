# WebGPU production audit

With `{ webgpu: true }`, Graph runs the force simulation, draws points and links, handles pointer
input, fits the camera, animates data updates and samples labels. WebGL2 remains the default.

## Shared Graph release status

See the [roadmap](#/roadmap?section=what-remains) for preview scope and release decisions.
The shared Graph passed the [Lab checks](#lab-migration-readiness) at `24654137`.
The [preview rehearsal](#preview-release-gates) covers `c0abd696` and its recorded archives.
Later Lab changes have their own regression coverage. The earlier
[combined package](#combined-preview-qualification) still had two Graph implementations.

### What works in the shared Graph

- **Drawing and simulation.** WebGPU runs GPU forces and draws into a mounted canvas or a host
  render pass. Deck can draw and pick with a layer-owned or app-owned Graph. Pinned and absent
  points skip spring accumulation. Free points still use pinned neighbors as anchors.
- **Input and camera.** Clicks and hover use the fitted canvas bitmap. A point click returns the ID
  and world position from one sample. Tests cover delayed presses, drag versus pan, context menus,
  right-click repulsion and hover during camera movement. Startup fitting, explicit fits and
  indexed zoom respect newer camera commands.
- **Appearance and updates.** Graph drives position, point fill, size and stroke transitions and
  link color and width transitions. Point and link highlighting and point ring colors update live. Eligible
  edits upload only the changed channels, including point strokes and link colors. Default link
  color and width changes leave link records intact. Default-only point layouts reuse one verified style.
- **Selection and labels.** Rectangle and lasso queries return point IDs. Tracking follows explicit
  indices. All four sampled point and link getters return the latest completed sample, which can
  be empty on the first call. Link sampling waits for records matching the applied topology.
  WebGPU bounds frame deferral when selection and tracking reads overlap.
- **Canvas and device lifecycle.** Tests cover manual drawing after resize, image refresh and atlas
  replacement, and resource cleanup when a mounted Graph rejects a borrowed device without a canvas.

### Lab migration readiness

The shared Graph and Deck behavior passed review at `246541373ce72030868c962566d73abe1cec162f`. The Lab Deck tests
verify the exact device, live bounds after movement, and drawing and picking with a replacement
layer after detach. Initial position scaling and WebGPU label sampler ownership were reviewed
independently. The saved WebGL comparison matched published 3.6.1 pixels and seeded positions
on Apple Metal and SwiftShader.

The full native Chromium `151.0.7922.34` run on Apple M3 (Metal 3) and the hosted SwiftShader run
each had **1,125 passes, zero failures, and one skip**. Both passed 44 shared Deck cases on each
backend. The skipped test was `restores the native production Graph and Deck host after GPU
process loss`, which requires `VITE_LAB_NATIVE_PRODUCTION_HOST=1`.

Hosted `verify` used PR merge checkout `91d41409`, whose Git tree matches the Lab SHA exactly.
The package and Pages builds passed, and the hosted runtime audit and full local production audit
reported zero advisories. [Hosted CI job](https://github.com/cosmosgl/graph/actions/runs/48271698165/job/148190916375)

Comparing `24654137` with `c0abd696`, the Graph runtime sources (including shaders,
excluding stories) and production Deck layer matched apart from a constructor comment.
`463d5e70` corrected the Lab comment to describe both mounted and headless WebGPU.

### Lab selection and force checks

At `66f30ff1`, the Lab used the preview’s WebGL rectangle and lasso framebuffer path, gravity
and mouse repulsion. The WebGPU renderer owned selection resources (`d78f9fca`) and
retained its footprint buffer across link-only renders (`fc0039ad`). The shared Graph
handled held right presses and discarded stale selections after layout replacement.
[Lab scope decisions](#/roadmap?section=webgl-changes-against-main)

The focused suites passed **216 checks in native Chromium and 216 in the local CI SwiftShader
configuration**, with zero failures. Each run covered 100 WebGL and 116 WebGPU checks. Overlapping
selection queries returned the points visible to each camera. On the first gravity step after
layout growth, the free point moved from `2008` to `2009` and the pinned point stayed at `2008`.
A stationary right press kept repelling through automatic frames and stopped on release. The
WebGPU resource test also verified footprint reuse and cleanup on a borrowed device.

Earlier experiments changed WebGL code that was later reverted. Their results apply to
those experiments. The lazy search target (`3c87345b`) had 163 native and 47 selected
SwiftShader passes. On Apple M3, gravity (`b58bed98`) matched published 3.6.1 at ticks
0, 1, 4, 8 and 20. A paused mouse kick (`3a8fa244`) moved x from 2088 to 2092 in both
builds. The published control needed a pointer move to activate the press.

### Live style defaults and empty clusters

In local Chromium, a mounted 320 × 200 Graph with the render loop and simulation disabled drew
two points on a black canvas. The link probes drew one link between the points. Each probe drew
a baseline frame, changed one default through `setConfigPartial()`, then drew with
`renderOneFrame()`. A final `render(undefined, 0)` and manual frame showed when the data upload
reached the screen. Each count compares that draw with the immediately preceding one.

| Config edit | Published 3.6.1 WebGL, first draw | Preview WebGL, first draw | Preview WebGPU, first draw | Preview WebGPU, after data render |
| --- | ---: | ---: | ---: | ---: |
| Default point shape, circle to none | 248 pixels | 248 pixels | 0 pixels | 248 pixels |
| Default link style, solid to dashed | 256 pixels | 256 pixels | 0 pixels | 256 pixels |
| Default link arrows, off to on | 170 pixels | 170 pixels | 0 pixels | 170 pixels |

**First draw.** The packed `c0abd696` Graph and Lab `8309c847` showed the same delay.
In a separate published WebGL control, a queued square, dotted pattern or explicit `false`
arrow override appeared on the first draw after the corresponding default changed.

The Lab fixed the ordinary case in `359d0968`. The [shared canvas tests](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/test/contracts/canvas-graph-rendering.test.ts)
check the square at its old position before a queued move, dotted overrides, explicit `false`,
default resets and an arrow change during a width transition. The shared comparison uses
stored defaults. A change from `0` to `"0"` can trigger a refresh. Use `render()` to apply
queued data explicitly.

**When simulation and drawing differ.** After `simulation.applyData()` replaces endpoints,
the Lab refreshes pattern and arrow flags on overlapping displayed slots. With two links
becoming one, the unmatched link keeps its flags. Link labels wait for compatible endpoints
and point count. The [one-to-one and two-to-one regressions](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/test/webgpu/label-sampling.test.ts)
cover `52ca3d7b` and `d4bdcf8e`. After point growth, `0e0f93a0` also preserves live link
defaults and tests interrupted compact point styles. WebGPU can still draw the previous
shapes until `graph.render()` publishes matching records. In that interval, area selection
can use updated simulation footprints while host picking follows displayed shapes.

**WebGL2 follow-up outside the WebGPU preview.** Growing from two points to three through
`graph.simulation.setPointPositions()` and `applyData()` can leave vertex buffers too small
for the point draw. On ANGLE Metal, the draw still fails after `graph.render()` in both
the Lab and published Cosmos 3.6.1.

**Empty clusters.** The fresh-read comparison used published WebGL 3.6.1, preview
`c0abd696` and the subsequent Lab fixes. The explicit membership probe enabled simulation
and stepped once. A missing cluster ID differs from an unconfigured channel.

| Applied data | Observed centroid behavior |
| --- | --- |
| Fresh empty graph, or points without membership | `[]`. |
| Two points assigned `[undefined, undefined]` | Published and preview WebGL returned `[NaN, NaN]`. Preview WebGPU returned `[]`. Lab WebGPU now matches WebGL without a GPU reduction (`1ca0d657`). |
| Clear all points, keep membership | Both Lab backends return `[]` and reuse the membership when matching points return. |
| Clear points and membership together | Published and preview WebGL Graph could retain stale centroids. Earlier standalone WebGL could throw on a zero-width texture upload. Lab `cb287301` clears resolved cluster data. Both backends return `[]`. |
| IDs 0 and 2 | The missing ID 1 has a `[NaN, NaN]` slot. Replacing membership invalidates an in-flight WebGPU centroid read, which returns `[]`. |

The [cluster contracts](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/test/contracts/cluster-positions.test.ts)
exercise Graph and standalone simulations, including cached reads and replacement data.
The standalone WebGPU constructor is internal. Applications use `graph.simulation` on a WebGPU Graph.

**Zero-width stroke recheck.** Updating stroke colors and setting both widths to zero with a
500 ms transition produced zero `onTransitionStart` calls in published WebGL and both packed
preview backends. The historical callback discrepancy did not reproduce in this case.

### Earlier Lab qualification

At `7c126c6d`, the full Graph and Deck suites ran on both backends in native Chromium
`151.0.7922.34` with hardware WebGPU on Apple M3 (Metal 3). **1,118 tests passed, zero failed,
and one was skipped.** The skipped WebGL test, `restores the native production Graph and Deck
host after GPU process loss`, requires `VITE_LAB_NATIVE_PRODUCTION_HOST=1`.

Hosted `verify` passed the SwiftShader suite (1,118 passed, one skipped), the production build,
the Pages build, and the runtime dependency audit. The hosted PR merge checkout `5a905982` had
the same Git tree as `7c126c6d`. With DOMPurify `3.5.1`, the hosted
`pnpm audit --prod --audit-level=high` and both local production audits reported zero advisories.
[Hosted CI job](https://github.com/cosmosgl/graph/actions/runs/48258833919/job/148147216939)

### Earlier verification

At `d7d0f6f0`, the full native Chromium run had 1,114 passes, one failure, and one skip.
At `b917bd9c`, both corrected occlusion tests passed in native Chromium and SwiftShader.

The focused Chromium run for default point styles (`6ebaf8fb`) passed **244 checks**, including
all 88 Deck checks. Six cases in `test/webgpu/graph.test.ts` failed, covering selection timing and
destruction, canvas sizing, two image updates and borrowed-device initialization. Five selected
SwiftShader checks passed.

For the spring change (`16e3cb42`), all **64** focused Chromium force checks and **7** selected
SwiftShader checks passed.
[Earlier shared Graph checks](#earlier-shared-graph-checks) · [Feature coverage](#/roadmap?section=feature-coverage)

## Scope of historical comparisons

The original audit compared WebGL 3.6.1 with the private WebGPU candidate at `70e1e830`
(luma.gl 10.0.0, Deck 10.0.0-alpha.3). Its [package and browser checks](#checks-run-for-this-audit)
are distinct from earlier experiments, the [combined preview](#combined-preview-qualification)
and the later shared Graph. Each study identifies its own builds. The normal Lab comparison
now loads one Graph build and selects the backend separately for each instance.

## Deliberate API and device differences

- **Position and area reads.** WebGL 3.6.1 already had `getPointPositionsAsync()`.
  The preview adds `findPointsInRectAsync()` and `findPointsInPolygonAsync()` on both
  backends. Blocking alternatives remain WebGL-only. Independent selections capture their
  own views and can finish out of order. For a moving gesture the app can display just the
  newest request. An empty selection is `[]`. A stale or unavailable query can return `null`,
  and a read error can reject the promise. [Selection replay](#/production-graph-api?section=doc-youtube-selection)
- **WebGPU tracking, sampled labels and centroids.** Synchronous getters return the latest
  completed sample, possibly empty even with `{ nonBlocking: false }`. For a fresh read,
  await `tracker.positionsAsync()`, `graph.getTrackedPointPositionsMapAsync()` or
  `graph.getClusterPositionsAsync()`. Retargeting a tracker can invalidate its pending read
  (`null`). Replacing cluster membership can invalidate a centroid read (`[]`).
  [Headless tracker replay](#/production-graph-api?section=try-headless-trackers)
- **Custom renderers borrow a storage buffer.** WebGL exposes a `PositionTextureSource` and a position
  texture. WebGPU exposes `getPointPositionBuffer()` with four float32 fields per point, `[worldX,
  worldY, pinned, absent]`. This keeps the live simulation GPU-resident and gives WGSL direct index
  access. Get the buffer on each draw because a step or edit can swap it. An absent slot can still hold
  finite coordinates for its exit animation. Hosts using `drawToRenderPass()` let Cosmos bind the
  resource. [Packaged host ownership](#/integrated-webgpu?section=doc-host-ownership)
- **WebGL helpers.** `readPixels(device, framebuffer, …)` uses WebGL framebuffer readback.
  A WebGPU host reads its own target via an asynchronous buffer copy. Use `graph.maxPointSize`
  for the renderer's limit. The WebGL helper `getMaxPointSize()` queries the sprite limit on
  WebGL and returns a fallback on WebGPU. [Preview migration guide](https://github.com/cosmosgl/graph/blob/c0abd696293ce5d711761b66000af0f568d04961/migration-notes.md#switching-a-graph-to-webgpu)
- **Device choice.** A Graph constructed with `{ webgpu: true }` needs a WebGPU device.
  Startup errors reject `ready`. A headless WebGPU instance can use a device without a canvas.
  Graph and Deck must share one compatible luma.gl 10 core to share device objects.
  [Packaged host ownership](#/integrated-webgpu?section=doc-host-ownership)
- **Capacity is limited by WebGPU storage bindings.** Cosmos keeps one position binding so the same
  record and indexing contract works for simulation, selection and custom hosts. Graph requests a
  160,000,000-byte binding on owned devices, then retries with core limits when the larger binding is
  unavailable. Host-supplied devices keep the limits with which they were created. Ten million points
  fit the larger binding, while a 128 MiB device reports a capacity error for that scene. Compute
  dispatches span multiple workgroup rows where needed to preserve IDs. Style, link and force bindings
  have independent capacity limits. [Full-size website
  checks](#/roadmap?section=full-size-website-checks)
- **Device loss ends the affected WebGPU instance.** Graph rejects initialization on a lost
  device and disposes its own resources and pending reads when an active device is lost. The application
  or host creates a new device and reapplies saved state. This avoids using handles from the lost device
  and keeps reconstruction with the application that owns the graph and its state. Graph only destroys a
  device it owns. [Device recovery evidence](#/integrated-webgpu?section=doc-host-ownership)

## Deliberate drawing and interaction differences

The following drawing, gesture and camera results describe the packaged candidates in the linked
studies. For the current constructor, use the [shared Graph release status](#/production-audit?section=shared-graph-release-status).

- **Interrupted point and link style transitions restart from the displayed values.** WebGL promotes the
  previous target. WebGPU preserves the displayed point colors and sizes and link colors and widths when
  a new style transition interrupts the old one. The graph and its labels continue from the same visible
  values, avoiding a jump to a style that never finished animating. Endpoint gradients follow point
  colors through these edits. [Interrupted style
  replay](#/production-graph-api?section=try-point-style-updates)
- **Wrong-length link visibility ranges use the declared default on WebGPU.** WebGL substitutes
  `[0, 0]` when `linkVisibilityDistanceRange` has the wrong length. WebGPU writes the declared
  `[50, 150]` CSS pixel pair into the two uniform fields, so links fade over the same distance as
  when the option is omitted.
- **Both backends pause fresh hover sampling during point-size transitions.** WebGPU still uses
  the displayed point sizes to pick targets for clicks and context menus.
  Area `touch` selection still uses the target size, which
  preserves the submitted geometry contract. `center` mode still checks the point center. [Size
  transition and selection probes](#/production-graph-api?section=try-point-style-updates)
- **Points and images can exceed WebGL's sprite diameter cap.** WebGPU builds the footprint from
  instanced triangles and reports `Infinity` from `graph.maxPointSize`. This removes the
  backend-specific sprite cap and allows the requested shape or image size to determine the footprint.
  Drawing, rings and pointer picking follow that footprint. Device texture and buffer limits still
  apply. [Packaged point rendering](#/production-points?section=doc-results) · [Image edge
  replay](#/production-graph-api?section=try-curved-link-image-crossing)
- **Keep WebGPU’s 64 CSS pixel link-width cap for the opt-in preview.** At 1× and 2× DPR, a
  plain link requested at 96 CSS pixels drew at 64. Removing the cap from drawing and picking
  restored the full width. In local Chromium builds on Apple M3 at 2× DPR, ordinary draw times
  were comparable. With `scaleLinksOnZoom: true` at 1,024× zoom, median draw time through GPU
  completion rose from 5.97 to 30.65 ms on a 50,000-point, 200,000-link graph centered on a hub.
  A 96 px curve between endpoints 64 px apart also overlapped itself on uncapped WebGPU and
  WebGL2, producing fully opaque streaks at 50% opacity. Revisit the width policy
  [after preview](#/roadmap?section=parked-investigations) if an application needs wider links.
- **Hover, clicks and press arbitration complete after GPU readback.** WebGPU coalesces hover requests
  while a pick is in flight and rechecks the latest scene, including a stationary cursor over moving
  points. A background-only repaint preserves a submitted pick. A canceled pick skips callbacks,
  while a genuine miss dispatches to background. Shared Graph delivers WebGPU click and
  context-menu callbacks in input order even when reads finish out of order. Standalone link picking uses the same four callback
  options as WebGL. An asynchronous press can accumulate motion before a result arrives, so the
  candidate remembers the press coordinates and replays eligible drag motion. Callback timing can
  differ when applications depend on immediate delivery. [Stationary hover
  replay](#/production-graph-api?section=try-stationary-hover) · [Click latency
  study](#/performance?section=moving-click-latency)
- **Fit and zoom by point can complete asynchronously.** When the target depends on GPU positions, the
  candidate reads the required bounds or points and ignores a superseded camera request. This uses the
  current GPU layout without blocking the UI. Fit during a position transition freezes the applied,
  scaled destinations. Mutating or queuing a reused input array can no longer move the camera toward
  positions the graph has yet to apply. The two-stage flight to a distant point is preserved. A call
  using caller-supplied coordinates needs no GPU read. [Zoom, pan, fit and resize
  coverage](#/roadmap?section=feature-zoom-pan-fit-to-view-and-resize)
- **Automatic frames are paced against GPU completion.** The canvas keeps at most one autonomous frame
  in flight. It yields at most one eligible refresh for area selection and its companion tracking read,
  and skips a duplicate idle frame after `render()` has drawn. This reduces the amount of queued work in
  front of input readbacks and avoids painting an idle update twice. Manual and host rendering keep
  their own scheduling. [Moving YouTube area
  selection](#/production-graph-api?section=doc-youtube-selection) · [Paired frame and click
  measurements](#/performance?section=frames)
- **Picking uses a small GPU target and can compact likely hits.** Standalone WebGPU evaluates a 9×9
  point window and one link texel. On qualifying large scenes it selects possible hits on the GPU in
  draw order, with a full-draw path for other cases. This keeps pick transfers small and avoids
  processing every vertex on suitable large graphs, while preserving hover tolerance and draw-order
  priority. [Pick and lasso coverage](#/roadmap?section=feature-point-and-link-picking)
- **Raster parity has an explicit tolerance.** The port uses triangles and WGSL to reproduce the WebGL
  sprite and strip coverage, with adapter-specific rounding where measured. Exact cap and silhouette
  pixels can differ as geometry moves across pixel boundaries. The accepted budget is one device pixel
  at silhouettes and two of 255 channel levels in common interiors, with expected pick IDs exact. This
  preserves visible geometry without binding the engine to one WebGL driver's pixel arithmetic. [Point
  edge results](#/production-points?section=doc-results) · [Moving link cap
  sweep](#/production-lines?section=doc-results)
- **Device-specific rasterization.** The opt-in preview retains the Apple and SwiftShader
  corrections for the boundary cases below. [Recheck them before changing the default](#/roadmap?section=parked-investigations).
  Standalone Graph uses a separate shader to pick points under the pointer.
  The following observations come from local builds with rasterization corrections disabled.
  - **Apple.** On Apple GPUs, WebGPU applies a point-coordinate correction based on Apple M3
    measurements. On M3, ordinary interpolation changed host point picks and image samples at
    some boundaries, even with snapped sprite bounds. Draw times varied with point size and
    occlusion settings, with no consistent speedup. Keep the regression test for
    [tile-aligned circles](#/production-points?section=doc-results).
  - **SwiftShader.** The ordinary WebGPU suite passed without the corrections. In boundary tests,
    removing point rounding changed host point picks. Removing the [vertical link cap
    correction](#/production-lines?section=doc-results-endpoint-rounding-beyond-the-four-link-fixture)
    changed hover and click targets. Without the patterned-link derivative correction, some short
    links and individual dots disappeared while others became visible.
- **Hidden point fragments can be skipped on the owned canvas.** Dense opaque points can establish depth
  before color and edge work, and suitably covered solid link fragments can be skipped. This saves
  fragment shading while preserving alpha and paint order. The optimization uses the canvas's own depth
  attachment so host passes keep their depth contract. [Point occlusion
  comparison](#/production-points?section=doc-results-point-only-occlusion) · [Drawing
  measurements](#/performance?section=drawing)
- **The WebGPU FPS monitor shows frame rate and CPU load.** It uses the existing monitor in CPU-only
  mode. The tooltip marks GPU timing unavailable because the WebGL timer would require a WebGL context
  on the canvas. [FPS monitor evidence](#/production-graph-api?section=doc-method)
- **Canvas and Deck view state are supplied explicitly.** Standalone WebGPU uses the canvas’s CSS size
  for projection and picking, matching WebGL. It applies the configured pixel ratio to the drawing
  buffer before a first or manual draw. In the padded-host replay, both engines report the point at
  the visible center and return its ID on click. Embedded drawing uses the host viewport and pixel
  ratio, keeps separate uniform data for each draw until submission, and uses the Deck layer identifier
  in the pick blend constant. These choices make multiple views and delayed host submission use the
  intended camera and pick encoding. [Resize, shared timeline and ownership
  checks](#/integrated-webgpu?section=doc-host-ownership)

## Deliberate simulation and update differences

- **Center and cluster sums use compute reductions.** WebGL accumulates into textures with additive
  blending. WebGPU sums groups of points in parallel. The changed accumulation order can move a position
  by a float32 step, while respecting absent slots and the force equations. The packaged center
  comparison observed a maximum difference of 0.000244140625 graph units in its small fixture. [Packaged
  force results](#/production-forces?section=doc-results)
- **Large repulsion layouts are compared by trajectory and shape.** The current WebGPU implementation
  reproduces the WebGL near and far grid policy and sample stream using WGSL and GPU buffers. WebGL
  blends absolute float positions at each grid level. WebGPU uses integer atomics to bin quantized
  in-cell offsets and reduces child cells to their parents. The in-cell representation lets WGSL keep
  the aggregation on the GPU, bounds integer overflow and preserves exact singleton positions. The
  tolerances bound the resulting spread, motion and RMS displacement. An earlier tree approximation was
  replaced after it moved the asymmetric cloud farther from its WebGL counterpart. [Repulsion comparison
  and million-point layouts](#/production-forces?section=doc-results)
- **Adaptive sample measurements arrive without holding an automatic frame for readback.** WebGPU maps
  the small occupancy result asynchronously and adopts it when available. WebGL can hold its owned
  automatic frame while reading occupancy within its budget. The shared adaptation rules can take effect
  on different ticks, while explicit sampling and manual-step policies keep their intended controls.
  This avoids blocking an ordinary WebGPU animation on an optional tuning measurement. [Repulsion
  coverage](#/roadmap?section=feature-many-body-repulsion)
- **WebGPU preserves the caller’s array during layout rescaling.** When `render()` rescales positions,
  WebGL2 writes the transformed coordinates into the submitted array. In the paired probe the WebGL2
  input [8, 4, 136, 68] changed to [1152, 1216, 1408, 1344] and the WebGPU input stayed at its submitted
  values. On WebGPU, `src/webgpu/simulation.ts` applies the scale into a separate buffer and
  `src/webgpu/simulation-data.ts` packs the values.
- **A zero repulsion or spring strength skips its GPU passes.** WebGPU avoids math and buffer traffic
  for forces with zero contribution. Large repulsion steps still advance the seeded sampler so
  subsequent collision samples stay aligned. Active forces keep their relative order. [Individual
  simulation settings](#/performance?section=forces)
- **Wrong-length spring distance ranges use the declared default on WebGPU.** WebGL substitutes
  `[0, 0]` when `simulationLinkDistRandomVariationRange` has the wrong length. Before writing the
  spring uniforms, WebGPU substitutes `[1, 1.2]` so springs behave as they do when the option is
  omitted. Two-entry ranges, including an explicit `[0, 0]`, go straight into the uniforms.
- **Sampled collision ignores an unused point-size default when choosing cell size.** At 4,097 slots,
  changing only `pointDefaultSize` when every size is explicit changed 3,701 point positions in the
  packaged WebGL fixture and zero in WebGPU. The candidate sizes cells from the largest resolved
  diameter so a setting unused by the actual points cannot change which contacts compete for bounded
  sample slots. WebGPU also uses compute slot selection in place of WebGL depth peeling to implement the
  same bounded neighbor selection. [Collision grid
  comparison](#/production-force-collision?section=doc-results-collision-grid-sizing) · [Hashed
  collision evidence](#/collision?section=doc-hashed-findings)
- **WebGL2 can show a queued point fill before `render()`.** Start with an explicitly red point and
  disable transitions. Use new arrays to queue blue with `setPointColors()` and a move with
  `setPointPositions()`, then set `pointDefaultColor` to green with `setConfigPartial()`.
  `renderOneFrame()` draws blue at the old position on WebGL2 (`8c9d2ca9` and Lab source matching
  `3de0a3a3`). Lab WebGPU draws red there. After `render()`, both draw blue at the new position.
  Clear the override with an empty color array in the same sequence. WebGL2 shows green on
  the intermediate frame. WebGPU keeps red until `render()`, then both draw green at the new position.
  [WebGPU override-clear test](https://github.com/cosmosgl/graph/blob/c0abd696293ce5d711761b66000af0f568d04961/test/webgpu/graph.test.ts#L679-L686)
  WebGPU publishes the queued fill and move together. To get that result on either backend,
  call `render()` before drawing the next frame.
  [Preview decision](#/roadmap?section=compatibility-with-webgl)
- **Upload failures have different boundaries.** The staged WebGPU capacity checks can
  reject an oversized replacement before changing live positions. A successful point-shape
  refresh can survive a failed link write, with just the link refresh pending on retry.
  Graph cannot undo caller mutations to borrowed arrays. A CPU query can see an in-place edit
  even when the GPU still displays old records. These cases do not establish general rollback
  or recovery from asynchronous GPU errors. [Deferred config rebuilds](#deferred-findings)
- **Mixed WebGPU uploads can partially apply.** On `4bc90ec0`, replacing link `[0, 1]` with
  `[1, 2]` and changing point sizes in one `render()` exposed a mismatch after an injected
  point-style write failure. The new link drew and received clicks while
  `getConnectedPointIndices(0)` returned `[0, 1]`. Retrying `render()` restored agreement.
  Defer atomic replacement for preview. Reversing the writes shifts the risk to points,
  and staging a second link buffer would cost 32 MB per million links.
- **Style and topology edits can keep existing GPU records.** WebGPU patches supported point channels
  and link widths or rebuilds link records and adjacency on eligible topology changes. It avoids
  reuploading point paint and copying live positions, which makes repeated edits less expensive. The
  benefit depends on edit type and adapter. The point style table can also store an inherited style once
  and key overrides by ID, which lets the full Roads map fit a 128 MiB binding. [Point-style
  replay](#/production-graph-api?section=try-point-style-updates) · [Link-width upload
  comparison](#/production-lines?section=doc-results-changing-only-link-widths) · [Full-size website
  checks](#/roadmap?section=full-size-website-checks)

### Direct calls to Graph.create()

The Chromium 151.0.7922.34 replay of the [Lab position sequence](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/experiments/cosmos-gpu-lab/src/experiments/production-graph-api/public-helpers.test.ts#L20-L62)
used a headless Graph on each backend with `enableSimulation: false`, `rescalePositions: false`
and `transitionDuration: 0`. Start before `ready` and resubmit the initial layout after startup.

```js
const read = () =>
  graph.getPointPositionsAsync()
const base = Float32Array.of(1000, 1000)
graph.setPointPositions(base)
graph.create()
await graph.ready
graph.render(0, 0)
// [] on WebGL2, [1000, 1000] on WebGPU
await read()

graph.setPointPositions(base)
graph.render(0, 0)
graph.setPointPosition(0, 1020, 1030)
graph.create()
await read() // [1020, 1030] on both

const next = Float32Array.of(1100, 1200)
graph.setPointPositions(next)
graph.create()
const afterCreate = await read()
graph.render(0, 0)
const afterRender = await read()
```

| Implementation | After `create()` | After `render(0, 0)` |
| --- | --- | --- |
| Published WebGL 3.6.1, preview and Lab WebGL2 | `[1000, 1000]` | `[1000, 1000]` |
| Private WebGPU (`70e1e830`) | `[1000, 1000]` | `[1100, 1200]` |
| Shared WebGPU (preview `c0abd696` and Lab `909f7639`) | `[1020, 1030]` | `[1100, 1200]` |

WebGL2 can consume the position upload flag before processing the queued array. The
[private candidate](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/graph.ts#L213)
re-uploaded processed positions and kept the setter pending. The Lab checks that shared
WebGPU preserves the live position through `create()` and applies the queued array at `render()`.

Other channels can behave differently. On a rendered one-point Lab Graph,
`setPointRingColors(Float32Array.of(1, 0, 0, 1))` followed by `create()` applied the
[new ring colors](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/src/modules/GraphData/index.ts#L343-L351)
on WebGL2. WebGPU applied them at `render()`.

**Mounted redraw.** In a separate idle-canvas check, `create()` requested one frame on
WebGL2 and the private candidate. Shared WebGPU requested none. The
[style test](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/experiments/cosmos-gpu-lab/src/experiments/production-graph-api/style-transitions.test.ts#L103-L109)
checks an unchanged midpoint, which alone cannot show whether a frame was requested.

The [preview JSDoc](https://github.com/cosmosgl/graph/blob/c0abd696293ce5d711761b66000af0f568d04961/src/index.ts#L2178-L2194)
promised an upload and redraw, but the guard requires WebGL Points and Lines. The revised
reference describes this limitation and recommends `render()` for queued edits.
The [preview contract](#/roadmap?section=what-remains) preserves this behavior. Preview
`c569882b` tests both headless positions and the idle mounted canvas.

## Production blockers and open qualification

### Preview release gates

At the earlier dual-device Deck checkpoint (`bb8e1d35`), all 44 shared Deck tests passed
on each backend in native Chromium and SwiftShader. They covered drawing, picking, bounds
after movement and reuse of Deck's device and an app-owned Graph after detach.

**Earlier Lab packages.** At `0d88fe70` the [compiler checks](https://github.com/cosmosgl/graph/blob/experiment/cosmos-gpu-lab/experiments/cosmos-gpu-lab/README.md#typescript-support-for-the-luma-10-preview)
and [installed WebGPU recovery study](#/integrated-webgpu?section=doc-host-ownership-recovery-with-the-combined-luma-10-preview)
used the same Lab tarballs. The supported profiles passed. Full Deck declaration checking
reported `TS2307` for the unexported contact-shadow shader even in a WebGL-only app.
Both ownership modes recovered on Apple Metal and SwiftShader.

**Preview rehearsal.** The [recorded run](https://github.com/cosmosgl/graph/commit/d2683f0ce058d8ecca4d46132ba976d77ccf991a)
at `7b335b04` passed **1,126 native Chromium tests**, with zero failures and the opt-in
GPU process-loss test skipped. Fresh Graph and Deck Layers
`3.7.0-luma10.0` tarballs from that commit installed with strict peers and one
`@luma.gl/core@10.0.0`. The clean apps passed default startup without WebGPU, mixed
backends, mismatched-device rejection, and picking and recovery for both Deck owners.
WebGL context-loss recovery passed on Apple Metal. WebGPU device-loss recovery passed
on Metal and SwiftShader, restoring all 65,536 positions along with the camera, pin,
and picks. The installed Graph UMD matched the published 3.6.1 pixels and seeded layout.
The supported TypeScript checks passed. The history-only follow-up `c0abd696` repeated the
native result. Its [Graph and Deck tarball digests matched the rehearsal](https://github.com/cosmosgl/graph/commit/514f41e81d11aa4a7993090c5c611e533faaf58f).
Those checks predate the [first-draw and cluster findings](#live-style-defaults-and-empty-clusters).
The [release checks](#/roadmap?section=verify-the-installed-packages) apply to the final archives.

- **Hosted CI.** PR #310’s `verify` job passed on merge checkout `be79e7f8` for head
  `c0abd696` and base `8c9d2ca9`. Both the checkout and release head have Git tree
  `cc946bc786972183f9eb6e71ba3807baa8faae81`. The runtime audit reported zero known
  vulnerabilities. [Hosted verify](https://github.com/cosmosgl/graph/actions/runs/48280259485/job/148220627899)

### Stable release blockers

The recorded M3 and SwiftShader runs do not establish behavior on a second physical GPU family.
Synthetic touch and pen events isolate handlers but cannot establish how a physical device
delivers native menus or cancels gestures. Earlier Firefox and Safari recovery runs used
different dependencies. See [stable qualification](#/roadmap?section=stable-release-qualification).

### Other parity and qualification work

The separate candidate exposed the following differences. Where shared Graph evidence is
available it is identified below. The other observations are historical.

- **Canvas click without prior hover.** In Lab `359d0968`, a standalone `click` event on a point
  fired the background callback on WebGL2 and the point callback on WebGPU. WebGL2 uses the
  cached target. In a `pointerdown` → `pointerup` → `click` sequence, WebGL2 normally refreshes
  that target synchronously on primary `pointerdown`. WebGPU picks at the click coordinates.
  The shared contract covers a pointer move followed by a click.
- **Hidden links and canvas picking.** In the shared Graph probe at `359d0968`,
  `renderLinks: false` hid the link on both backends. On a mounted canvas with a link-click
  handler, move to the hidden midpoint and click after hover resolves. WebGL2 fires
  `onLinkClick` and WebGPU fires `onBackgroundClick`. With the link visible, both fire
  `onLinkClick`. The option describes drawing and leaves picking unspecified.
  [Preview decision](#/roadmap?section=compatibility-with-webgl)
- **Point ring updates.** The private candidate could expose queued ring colors during a
  stroke change, retain a mismatched array after point growth or dim rings incorrectly.
  The [shared ring tests](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/test/contracts/point-ring-colors.test.ts)
  check that an outline and stroke update leaves a resubmitted color pending until `render()`,
  that changing the point count rejects incompatible colors and that explicit rings dim even
  with a transparent body. They also check automatic shades from the fill and shading during
  interpolation. The exact comparison of an automatic ring with an equivalent explicit ring
  after greyout, and the isolated stroke-only rebuild, have [WebGL-specific coverage](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/test/webgl/point-ring-colors.test.ts).
- **Host drawing without a depth attachment.** A WebGL host pass can paint overlapping opaque points
  in reverse order when `pointOcclusionCulling` is enabled. WebGPU uses its depth optimization
  in passes it owns. The shared host test checks paint and pick order with culling disabled.
- **Fitting a position transition.** Both engines fit the active destinations and use live positions
  after completion. When an app reuses a position array for another staged render, the active WebGPU
  fit retains its captured destinations. WebGL can reflect the changed array immediately. A newly
  present slot also appears in readback earlier in the WebGPU transition tested in the Lab.
- **Drag cursor feedback.** Pressing a draggable point set `grabbing` in the paired WebGL test and left
  the candidate at `auto`. WebGL also changes the cursor for a draggable hover and for Space-to-pan.
  The paired result predates shared Graph input handling.
- **Large-graph responsiveness and longevity.** Moving click comparisons do not establish a repeatable
  WebGPU speedup because the WebGL controls varied. Million-point layouts passed through tick 100 on M3.
  The longer cooling replay used 8,192 points. It leaves long-running performance, memory use
  and layout stability at larger sizes open. [Performance report](#/performance?section=moving-click-latency) ·
  [Cooling replay](#/integrated-webgpu?section=doc-composed-interaction)
- **Attribution and headless views.** In the earlier dark-background comparison, white WebGL
  attribution text became black on the candidate. Some candidate view helpers changed a
  headless camera where WebGL returned early. These observations predate shared Graph.
- **Public declarations.** The separate WebGPU Graph had JSDoc on 11 of 89 explicitly public
  named members, including fields and getters. The WebGL comparison had it on 92 of 92.
  Those counts describe the retired split implementation.

## Deferred findings

Injected resource failures exposed a config rebuild retry issue on both engines. On `7b55969c`, the WebGPU control started normally.
After an injected buffer allocation error, retrying `enableSimulation: true` left the flag enabled
and the simulation stopped. A separate WebGPU probe reproduced a partially applied `spaceSize` change.
These injections do not establish a failure in routine use.
The reproductions and follow-up criteria are in `experiments/cosmos-gpu-lab/deferred-findings.md`.

## Qualification evidence

### Earlier shared Graph checks

**Full Chromium run at `7b55969c`.** WebGPU passed **324 of 393 tests**, with **69 failures in 16 files**.
WebGL passed **400**, with the opt-in native device-loss case skipped. Both backends passed the 44 Deck
contracts, 11 host-drawing contracts, 24 shared simulation-force cases, 15 selection-footprint cases
and five area-selection Storybook cases. The earlier WebGPU run had 304 passes and 78 failures from
382 tests. Cases were added and reorganized between runs, so the change in totals is not a count of fixes.

**Fitted-bitmap checks.** At `7b55969c`, a 200 × 120 bitmap in a 400 × 180 canvas styled with
`object-fit: none` and `object-position: left top` reported background at the visible point and
point 0 in the empty margin. Its default stretch case passed. A separately frozen working-tree fix
passed all 16 selected WebGPU click and edge cases, including centering, a 2× bitmap, padding,
cropping and delivery of a margin click after an outstanding point read. The click fix landed in
`a5ee3c74` and CSS zoom normalization landed in `343d509d`. Those targeted checks were separate from
the full run at `7b55969c`.

**Mounted hover.** Point and link hover landed in `c1460fd3`. The fixes through `d4442cd1` cover
leaving the fitted bitmap and returning to the same pixel, runtime hover colors, and preserving
pending point hits across link-only changes. Focused browser cases exercise delayed reads,
stationary pointers and fitted margins with automatic rendering disabled.

Two failures at `7b55969c` stopped before the behavior under test. The dense-link occlusion case
received a 300 × 150 drawing buffer where it expected 64 × 48. The borrowed-device cleanup case
stopped on an error-message mismatch. The results leave occlusion and cleanup unverified in that run.

**Package checks at `7b55969c`.** The Lab commit passed typecheck, lint (four warnings), version lockstep,
production builds, Pages and both Storybook builds. Its Graph and Deck tarballs installed in
a fresh strict-peer consumer with one luma core. The installed default Graph drew a red point
with WebGPU unavailable, and explicit WebGPU rejected startup. On SwiftShader, Deck picked both
points, the link and the background with either a layer-owned or app-owned Graph. Layer removal
preserved the app-owned Graph and released the layer-owned Graph.

The runtime audit at that checkpoint reported one high and one moderate advisory for DOMPurify
3.4.17. The [high advisory](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j) listed 3.5.0 as a fix.
The installed TypeScript 5.9.3 consumer passed with `skipLibCheck: true`. Full declaration checking
reported errors in D3, float16 and luma shader declarations. See the later
[preview compiler results](#preview-release-gates).

### luma 10 WebGL port checks

In the initial Lab port the workspace WebGL Graph used luma 10.0.0.
The main browser suite passed 299 Graph and Deck tests and skipped one opt-in GPU-process-loss
case. The package builds, lint, typecheck and both Storybooks passed.
In Chrome 158 on Apple M3 and SwiftShader, the same dashed-link scene matched the published
`3.6.1` bundle byte for byte before and after moving an endpoint at 1× and 2×. Both builds
reported the expected point, link, background and lasso selections. The seeded headless
layout matched exactly at ticks 1, 8, 20 and 32 and preserved pinned and absent slots.
The published bundle uses luma 9.3.6 and has SHA-256
`3035af9f54edf96332346b3a7d6fbe557d57de8f7d5339a21b365329056574ea`.

The Lab's paired Graph, drawing, selection and force tests passed 111 cases on Apple M3, with
eight opt-in cases skipped. The built Lab loaded both standalone bundles on luma 10.0.0
and stepped the same manual simulation in both viewer frames.

The Lab branch's WebGL-only tarballs installed outside the workspace with strict peers and one
luma core. Both Deck Graph ownership modes passed drawing, picking, resize and teardown at 1×
and 2×. Native Chrome restored both modes after injected WebGL context loss. Strict application
typechecking passed with `skipLibCheck: true`. Full declaration checking still reported the
contact-shadow import error.

In an isolated copy of the Lab's WebGL source, WebGL typechecked and built as both ES modules and the
standalone script after replacing `@luma.gl/webgl` with `@luma.gl/core/webgl` and
`@luma.gl/shadertools` with `@luma.gl/shaders`.

- **Graph.** All 258 non-Deck browser tests passed in Chromium, including headless simulation,
  drawing into a borrowed host pass, layout, picking and GPU readback.
- **Deck.** With Deck 10.0.0-alpha.3 on WebGL2, 41 existing tests passed and the opt-in native GPU
  process-loss case was skipped. Two focused 2× checks also passed for point and link colors, picking,
  resize, device identity and teardown with both Graph owners. A point edge check exposed a sizing
  difference when Deck's pass used 2× and the app-owned Graph used 1×. That WebGL build used
  Graph's configured ratio. The mismatch also reproduced on Deck 9 with luma 9. The later
  shared Graph supports a pass-specific ratio.

A separate disposable port from `main` passed all 284 Chromium tests, typechecking, the package
builds, Pages and Storybook. One standalone scene matched the published `3.6.1` pixels byte for byte.
The headless layout matched after 20 ticks. The WebGL-only rehearsal tarballs installed with strict
peers and one luma core. Deck 10 drawing, picking, resize and teardown passed at 1× and 2× for both
Graph owners. Chrome on Apple M3 rebuilt both setups after injected WebGL context loss.

### WebGL-only preview checkpoint

The earlier WebGL-only rehearsal started from `main` at `8c9d2ca9`. The WebGL port (`3e4740ea`) and
texture upload migration (`7740e0ed`) passed lint, typecheck, all 284 Chromium tests, the package and
Pages builds, and the runtime dependency audit.

The exact WebGL-only `3.7.0-luma10.0` tarballs installed with strict peers and one luma.gl `10.0.0`
core shared with Deck `10.0.0-alpha.3`. With WebGPU unavailable, the clean app passed standalone
rendering, headless simulation and custom position texture access. Both Deck ownership modes
passed drawing, picking, resize and teardown at 1× and 2×, and both recovered after injected WebGL
context loss in native Chrome on Apple M3.

The installed standalone bundle matched published `3.6.1` byte for byte on the sampled frame and
exactly on seeded headless positions at tick 20. Strict app typechecking passed with
`skipLibCheck: true`. Full declaration checking reproduced the luma contact-shadow import error.

### Shared source checks

An isolated copy built both engines from the same `src` tree. The relocated WebGPU source typechecked
with ES2022 library declarations and the existing ES2019 target. In Chromium, both engines accepted
positions before `ready` and returned them on the same page. The WebGL graph accepted a further update
after the WebGPU graph was destroyed. That check instantiated each concrete Graph. The
[combined preview](#combined-preview-qualification) later exercised the installed packages.

Shared browser tests exercise startup zoom through the public constructor on both backends. Before
`ready` resolves, a mounted Graph emits `onZoomStart`, `onZoom`, and `onZoomEnd` in order with
`userDriven: false`, whether it starts at the default zoom of `1` or an explicit `initialZoomLevel`.
A headless Graph stays at zoom `1` and emits no startup zoom callbacks. The tests also cover silent
host camera updates and wheel gestures that continue from the host view.

Both backends call `onMouseMove` once per primary mouse, pen, or touch move with the original
`PointerEvent`. Shared browser tests also verify that compatibility mouse events and secondary
touch movement produce no additional callbacks.

The touch and pen contract requires a single point context-menu callback with or without a native
`contextmenu` event. It also checks that the hold suppresses its own click, the next tap and
right-click work, and a second touch cancels the pending hold. The mounted shared WebGPU Graph
failed the long-press cases at `7b55969c`. Subsequent browser checks cover long presses on
both backends. Physical touch and pen replay remains part of [stable qualification](#stable-release-blockers).

### Lab integration rehearsal

The Lab tested the WebGL package build and the internal WebGPU build from `integration/luma10-webgpu`
at `b0cfb750`. The manifest records both bundle hashes. At that stage `preview/luma10` fast-forwarded to that
commit. Both engines use the shared config, data and CPU helpers, and run the same public geometry
tests through their own constructors.

The branch passed 293 WebGL and Deck browser tests and 125 WebGPU tests on each of native Chrome
and SwiftShader. All 113 enabled Lab package checks passed, with 10 opt-in cases skipped. The
original and moved WebGPU builds returned identical seeded positions at ticks 0, 1, 8, 20 and 32.
The updated WebGL tarballs passed the strict install, shared-core and browser checks in a clean app.

SwiftShader exposed a resize callback after luma had cleared the canvas context. The tested fix
guards that interval and verifies that the graph can render again on a fresh device.

### Combined preview qualification

Before Graph was unified, the Lab aligned its candidate with `src/webgpu` in `d6adad20`. It added Graph's backend option
in `fec996fb` and the device-aware Deck layer in `8b28f111`. The corresponding focused commits on
`preview/luma10` are `95befcf5` and `a7d89845`. The preview includes the Deck 10 drag and pin
restoration regressions and uses the Lab's async position snapshot in the Deck story.

- **Browser suites.** The clean preview passed 302 WebGL tests and 130 WebGPU tests on SwiftShader.
  The Lab passed all 130 WebGPU tests in native Chrome and 205 default Lab tests, with 13 opt-in
  cases skipped. The 113 packaged comparisons also passed against the exact preview UMD, with
  10 opt-in cases skipped. Both sides of that replay loaded the same bundle hash.
- **Installed packages.** `pnpm pack` produced `3.7.0-luma10.0` archives for Graph and Deck Layers.
  A clean app installed the pair with strict peers on Deck `10.0.0-alpha.3` and one luma core at
  `10.0.0`. Native Chrome verified WebGL with WebGPU unavailable, both engines on a page, headless
  Graph, the CDN script, and drawing, picking and teardown for both Graph owners on either device.
  The packed app also verified WebGL context loss and rebuild for both owners. Strict app
  typechecking passed with `skipLibCheck: true`.
- **Builds and stories.** Lint, typecheck, Graph and Deck builds, Pages and Storybook passed.
  The built examples opened the default WebGL Quick Start, the WebGPU Quick Start and the Deck
  story. The Lab's WebGPU Storybook ran the same Deck story with a WebGPU device.

The ignored Lab capture `captures/dual-package-preview.xu8x6g/` records the exact bundle and
revision in `manifest.json` and the tarball hashes in `installed-receipt.json`.

### Recorded WebGPU comparisons

Deck recovery saved live positions, selection, camera, pins and cooling state and restored 65,536 points
under both ownership modes. Firefox and Safari recovery used earlier luma.gl and Deck pins. Those checks cover their recorded versions. [Device recovery across browsers](#/integrated-webgpu?section=doc-host-ownership)

The main packaged comparisons used Apple M3 and software SwiftShader. The packaged million-point
eight-force replay stayed below 0.256% paired RMS displacement as a fraction of the WebGL radius on its
M3 fixtures. The two graph sizes, exact package digests and measurement methods remain in the
corresponding studies. The same M3 series still had 39 first-step mouse-repulsion outliers beyond one
backing pixel per million-point fixture, with a 2.83 pixel maximum. Moving tiny points, cap edges,
translucent overlap and other GPU families have narrower evidence. [Million-point layout
evidence](#/production-forces?section=doc-results-all-eight-forces-together) · [Drawing
evidence](#/production-lines?section=doc-results) · [Feature
coverage](#/roadmap?section=feature-coverage)

The fixed-tick lasso replay checked IDs and tracking against each engine's own snapshot.
The installed website comparison on Apple M3 drew Roads with a 128 MiB WebGPU binding limit.
Ten million points needed a 160,000,000-byte binding. At 128 MiB the check stopped before
generating positions. The larger grant preserved selection and tracking IDs across the boundary.
[Lasso evidence](#/production-graph-api?section=doc-youtube-selection-a-256-vertex-lasso-on-the-moving-youtube-graph) ·
[Website packages and hardware](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/experiments/cosmos-gpu-lab/website-qualification.md#historical-results)

### Checks run for this audit

These results describe the private candidate at `70e1e830`.

- Candidate lint and typecheck passed, with four existing lint warnings. Lab lint and typecheck passed,
  with 40 existing lint warnings. The WebGL and WebGPU builds passed.
- The candidate passed all 125 tests in headless Chrome and again on Chromium SwiftShader. The Lab
  browser suite passed 204 checks and skipped 13 gated cases. The bundled probes reproduced the input
  and resize differences and the WebGPU config rebuild failures. The touch and pen probes dispatched
  primary DOM `PointerEvent` objects to isolate graph handlers, so physical-device gestures still need replay.
- A fresh strict install of the two rebuilt rehearsal archives resolved one luma core. The runtime
  dependency audit reported zero advisories. The browser-tested app matched the fresh app’s built files
  byte for byte. Native Chrome on Apple M3 passed standalone drawing and picking, both Deck ownership
  modes at 1× and 2×, and both 65,536-point GPU-process-loss recoveries. Chromium SwiftShader passed the
  focused ownership, drawing, drag and bounds smoke. The full Deck declaration check failed as described
  above. The archives are private rehearsals under the public package names.
- The full WebGL control run passed 298 tests, skipped one and failed one asynchronous tracker snapshot.
  Running the tracking file in isolation passed all 36 cases. The failure is consistent with the
  control’s one-second read deadline. Its cause was not instrumented.

Audit capture `production-readiness-audit-20261130-70e1e830` in the Lab’s ignored `captures/` directory
contains the paired reports, rehearsal build digests and focused probes. The release runs linked above
retain their own provenance.
