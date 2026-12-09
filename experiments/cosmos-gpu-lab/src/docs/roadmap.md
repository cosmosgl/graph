**Release target.** Publish Graph and Deck Layers as `3.7.0-luma10.0` under the npm `luma10` tag.
The preview Graph package will load both engines. `new Graph(container)` will default to WebGL2,
and `{ webgpu: true }` will select WebGPU. One `CosmosGraphLayer` will work with either Deck device.
The `latest` tag continues to serve the stable WebGL/luma 9 line.
[npm dist-tag behavior](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/#description)

**Finish the migration in the Lab before preparing the preview.** Implement and review every open
migration refactor on `experiment/cosmos-gpu-lab`. A maintainer must explicitly approve and record
any change to that scope. Browser and package results qualify the behavior of the revision tested.
Keep [PR #310](https://github.com/cosmosgl/graph/pull/310) at the release rehearsal until all
migration refactors are resolved and the final Lab revision passes qualification.
[Feature audit and work order](#feature-audit-and-work-order)

## Completed checkpoints

1. **Ported WebGL to luma 10 on `experiment/cosmos-gpu-lab`.** The port passed the published
   `3.6.1` comparison and now runs alongside the WebGPU candidate on luma 10 in Lab experiments.
   [Lab port checks](#/production-audit?section=luma-10-webgl-port-checks)

2. **Qualified a WebGL-only build from `main`.** This was the first checkpoint on `preview/luma10`.
   The exact Graph and Deck Layers tarballs passed standalone, headless, custom texture,
   and Deck 10 WebGL2 checks in a clean app with one luma core.
   [Checkpoint evidence](#/production-audit?section=webgl-only-preview-checkpoint)

3. **Qualified the WebGPU source move in the Lab.** The engine and its browser suite moved into
   the production source tree on the temporary `integration/luma10-webgpu` branch. The Lab tested
   those builds and caught a device-loss resize race, which was fixed and covered by a regression
   test. [Rehearsal evidence](#/production-audit?section=lab-integration-rehearsal)

4. **Qualified the combined Graph and Deck checkpoint.** The Lab tested both engines through the
   ordinary package builds. Tarballs packed from the combined checkpoint passed
   the native clean-app checks for both backends and both Deck Graph ownership modes.
   [Combined preview checks](#/production-audit?section=combined-preview-qualification)

5. **Integrated drawing, input and camera controls into the existing Graph.** Both backends support
   mounted frames and host passes. WebGPU handles fitted-canvas clicks, point and link hover,
   press and drag, panning, context menus and right-click repulsion. Startup fitting, explicit
   fits and indexed zoom use the shared camera controls. Rectangle and lasso queries use the
   current view.

6. **Integrated live data and style updates.** Graph drives position and style transitions on both
   backends. WebGPU supports live point highlighting, ring colors and sampled point and link labels.
   Eligible edits update individual GPU channels. WebGPU also reuses verified default point styles
   and skips spring accumulation for pinned and absent points.
   [Performance scope](#performance-scope-for-the-preview)

7. **Qualified the shared Graph in the Lab.** At `7c126c6d`, the full Graph and Deck suites passed
   on both backends in native Chromium and in hosted SwiftShader CI. The hosted runtime
   dependency audit also passed.
   [Lab qualification results](#/production-audit?section=earlier-lab-qualification)

8. **Rehearsed the release on local `preview/luma10` from `main` at `8c9d2ca9`.** It contains the WebGL luma.gl 10
   port and texture uploads, opt-in WebGPU in Graph, and dual-device support in
   `CosmosGraphLayer` (`bb8e1d35`). The earlier WebGL checkpoint is preserved at `a6abc0ca`.
   All 44 shared Deck tests passed on each backend in native Chromium and SwiftShader.
   They cover drawing, picking, bounds after movement, and reuse of Deck's device after a
   layer-owned Graph is destroyed. An app-owned Graph uses Deck's exact device and remains
   usable after detach.

9. **Qualified the behavior of the shared Graph and Deck in the Lab.** Both full suites passed at `24654137`. The scaling and
   label sampler changes were reviewed independently, with `preview/luma10` parked at `bb8e1d35`.
   The rehearsal at `c0abd696` passed 1,126 native tests with one opt-in skip. Both repacked
   archives matched the previously exercised release tarballs. Retain these revisions for comparison.
   [Lab evidence](#/production-audit?section=lab-migration-readiness) · [Package evidence](#/production-audit?section=preview-release-gates)

   1. Initial scaling now uses a shared bounds scan, density threshold and centering calculation.
      Present infinite coordinates bypass scaling and land on their documented edges.
   2. The WebGPU renderer now owns the label sampler. Point and link reads use compatible live
      records, preserve the latest completed sample and reuse link topology without a CPU copy.

## What remains

10. **Finish the feature refactors and qualify one Lab revision.** Complete the
    [ordered audit](#feature-audit-and-work-order). Record reviewed commits, evidence for each
    item and any maintainer-approved scope decisions. On the final Lab SHA run typecheck, lint,
    build, the full native Chromium Graph and Deck suites and hosted SwiftShader CI.
    Compare the published WebGL control when a shared rule or WebGL path changes. Record the
    migration-readiness decision before resuming PR #310.

11. **Qualify the release packages.** Integrate the qualified Lab changes together onto the preview
    branch. Run native Chromium and hosted SwiftShader CI on the release commit. Pack Graph and
    Deck Layers as `3.7.0-luma10.0` from that SHA. Verify clean installation, supported TypeScript
    configurations and device-loss recovery using those exact tarballs. Fix and verify any Graph
    or Deck behavior bug in the Lab first. Packaging-only fixes belong on `preview/luma10`.
    [Installed-package checks](#verify-the-installed-packages)

12. **Publish the verified tarballs.** Publish both with `--tag luma10` and verify `luma10` and
    `latest` for each package. Qualify stable WebGPU support separately.
    [Stable release blockers](#/production-audit?section=stable-release-blockers)

## Feature audit and work order

This is a source audit of the shared Graph at `24654137`. The [feature inventory](#feature-coverage)
lists the individual visual and interaction behaviors. The items below group them by the code that
must change together. The findings concern ownership and duplicated rules. The acceptance checks
describe behavior to preserve during each change. Apply the smallest change at each call site.
Complete each feature in the Lab and cite its review and relevant tests here. Keep public methods,
supported caller responsibilities and the cost of existing hot paths intact.

### 1. Rectangle and lasso selection

**Complete in the Lab.** `d78f9fca` moved WebGPU selection into `GraphRenderer` and placed its WGSL
beside the selection GLSL. `be34c79d` moved WebGL rendering, framebuffer readback and ID decoding
into `Points`. WebGL copies the result before yielding, so overlapping queries can use different
views. Graph owns the public methods, layout validity and feedback scheduling.

`fc0039ad` preserves WebGPU footprints across verified link-only renders. Applied size changes
still rebuild them on demand. `3c87345b` makes WebGL allocate the search framebuffer on the first
valid query and reuse it at matching dimensions. The selection pass fills its attachment on the GPU.

At `3c87345b`, 163 focused tests passed in native Chromium and 47 selected tests passed in the CI
SwiftShader configuration, with zero failures. The suites covered center and touch geometry,
overlapping and invalidated reads, manual frames, feedback scheduling, and resource reuse and
release on borrowed devices. Typecheck, lint and build passed.
[Shared footprint contract](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/selection-footprint.test.ts) · [Feedback regressions](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/graph.test.ts)

### 2. Gravity first, then mouse repulsion

**Complete in the Lab.** The simulation supplies both WebGL passes with the live position texture
and velocity target after the swap. Each pass owns its GPU commands and uniforms. Each WGSL shader
now sits beside its GLSL counterpart, with both shader sources preserved byte for byte.

**Gravity (`b58bed98`).** The simulation keeps the empty-layout initialization guard. The first
step after growth moved the free point from `2008` to `2009` and kept the pinned point at `2008` on
both backends. The force and standalone suites passed 108 native Chromium tests and 11 selected
SwiftShader tests. The gravity-only WebGL layout matched published `3.6.1` exactly at ticks 0, 1, 4,
8, and 20 on Apple M3. [Shared force contracts](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/simulation-forces.test.ts)

**Mouse repulsion (`3a8fa244`).** Graph owns the held pointer, release, cancellation, and camera
conversion. The kick runs before the ordinary simulation gate, including while paused. The shared
suite covered stationary holds, release and cancellation, camera changes, and the first resized
frame. The WebGPU fractional-coordinate case also passed. The runs had 125 native Chromium passes
and 22 selected SwiftShader passes. On Apple M3, one paused WebGL kick from `[2080, 2048]` moved the
same point from `[2088, 2048]` to `[2092, 2048]` in the Lab and published `3.6.1`. The comparison used
a held pointer move to activate repulsion in the published build. Typecheck, lint, and build passed
for both commits. [Shared repulsion contract](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/right-click-repulsion.test.ts)

### 3. Centering, springs, clusters and per-point attractors

| Feature | Refactor | Acceptance |
| --- | --- | --- |
| Center | Put the center-force shaders together. Give the WebGL center pass only the point and reduction resources it reads. Keep the WebGPU centroid reduction and temporary buffers with the compute pass. | Moving the center must preserve fixed-tick positions, pins and absent slots. |
| Link springs | Pair `force-spring.ts` with `force-link.wgsl`. Narrow WebGL inputs to the required positions, sizes, link grouping and seeded randomness. Preserve the backend's topology packing. | Preserve seed order and the successive positions used by the incoming and outgoing passes. On both backends, pinned points stay fixed and act as spring anchors for free neighbors. Absent points remain absent and exert no spring force on their neighbors. On WebGPU, verify that each spring pass writes zero to the force slot of a pinned or absent destination. |
| Clusters and centroid reads | Pair attraction and centroid shaders. Share CPU membership and target rules where they coincide. Keep reductions, readback, and membership-version checks in their owners. | Replacing groups invalidates an old read. Preserve sparse IDs, fixed targets, and each documented read mode. Compare the historical empty-membership finding with the shared Graph before declaring a contract. |
| Per-point attractors | Both packers test the same pair of finite coordinates and default a missing or non-finite strength to one. Define that rule once in the shared feature and use it inside the existing packing loops. Pair the attraction shaders. | Missing targets exert no force. Preserve zero strength, the default strength and changes applied after startup without an extra array or scan. |

Land each force independently. Compare seeded positions at fixed ticks through Graph and exercise
the standalone simulation entry points. [WebGL spring](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/ForceLink/force-spring.ts) · [WebGPU spring](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/ForceLink/index.ts) · [WebGL attractor](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/ForceAttractor/index.ts) · [WebGPU attractor](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/ForceAttractor/index.ts) · [Shared force contracts](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/simulation-forces.test.ts)

### 4. Many-body repulsion, collision and the simulation tick

**Many-body.** The implementations already share sample-count and quality settings. Co-locate the
corresponding direct, near-field, grid and occupancy shader sources by operation. Narrow the WebGL
module's inputs while retaining its texture pyramid and WebGPU's own grid, slots and dispatch.
Compare direct and approximate paths, a dense hub and adaptive occupancy. Preserve when each
backend schedules its measurements. [Shared settings](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/ForceManyBody/settings.ts) · [WebGPU repulsion](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/ForceManyBody/index.ts)

**Collision.** The WebGL collision module declares a 4,096-point cutoff and WebGPU repeats the
literal when choosing its hashed path. Both tick implementations also normalize collision iteration
counts. Give each rule one owner in the collision feature. Pair the contact and spatial-grid
shaders by purpose. Keep WebGL depth peeling and WebGPU grid construction separate. Exercise the
cutoff and the first count above it, rotated slots, large radii, pins, and multiple iterations.
[WebGL cutoff](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/ForceCollision/index.ts#L31) · [WebGPU cutoff](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/ForceCollision/index.ts#L40)

**Integration, cooling and lifecycle.** Both tick implementations update alpha, enforce a mouse-held
floor and calculate progress. Share that CPU calculation, preserve each backend's version update and
callback order, and pair the position-integration shaders. Review start, pause, stop, manual step,
pin changes and pre-ready calls against the same public contract. Retain backend-specific force
execution, ping-pong storage and friction handling for collision. Recheck the eight-force sequence,
standalone cooling and callback counts with a fixed seed.
[WebGL tick](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/simulation.ts#L1048) · [WebGPU tick](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/simulation.ts#L556) · [Compute pass ordering](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/simulation-kernels.ts#L200)

### 5. Point and link drawing, styles and data updates

**Points.** Bring point drawing, shape footprints, rings and highlight shader sources beside their
WebGL counterparts. Narrow the WebGL Points dependencies to the state it consumes. Keep the shared
atlas preparation and applied point order. Keep point sprites and WebGPU quads, compact style
records, coverage and depth optimizations in their respective implementations. Exercise circles
and other shapes, tiny-point antialiasing, images, fill and opacity, stroke defaults, derived ring
colors, greyout, ordering and occlusion. Draw and pick must agree at the same view and pixel ratio.
[WebGL point drawing](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/Points/draw-points.vert) · [WebGPU point drawing](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/Points/draw-points.wgsl) · [Point ordering contract](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/point-render-order.test.ts)

**Links.** Pair the rendering shaders for straight and curved geometry, endpoint gradients, widths,
arrowheads, patterns, opacity, blending, distance visibility and hover/focus. Narrow the WebGL
Lines access to point resources and the channels it reads. Preserve the WebGPU line record and
lane-specific patches. Replay the supported patterns and curves, live highlighting, and dense links
on a manually drawn frame. Keep the documented visual differences tied to their fixtures.
[WebGL Lines](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/Lines/index.ts) · [WebGPU link drawing](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/Lines/draw-links.wgsl) · [Link highlighting contract](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/link-highlighting.test.ts)

**Data, config and upload selection already have a working division.** Graph queues data-channel
edits and applies them on `render()`. GraphData owns applied membership and topology revisions. WebGPU chooses
between a channel patch and a full upload. Preserve in-place resubmission, rollback and retry,
default-only updates, link-only upload sizes and mixed-edit fallback throughout this work. Keep the
shared scaling calculation and use the existing upload counters to detect regressions. A new
library-wide invalidation model or an extra topology copy would change the cost of ordinary edits.
[Upload selector](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/data-updates.ts#L43) · [WebGPU data-update regressions](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/graph.test.ts)

### 6. Position and style transitions

Graph already owns the clock, easing, interruptions, callbacks and frame requests. Position
interpolation already has adjacent GLSL and WGSL. Graph still obtains the live position buffer
to write a transition, marks its version, and coordinates
prepared position cycles and renderer style-source identities across reentrant callbacks.
Give WebGPU the operation that applies the current progress and publishes the position version.
Let Graph ask whether the prepared change is still current. Keep the identity check that prevents
an older render from overriding a change made in `onZoomEnd` or `onTransitionEnd`.
[Graph transition write](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/index.ts#L2498) · [Transition orchestration](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/index.ts#L2617) · [Backend-owned buffers](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/position-transition.ts)

Check a mid-animation replacement, zero-duration snap, exit and re-entry, and simultaneous position,
fill, size, stroke and link edits. Drawing, picking, camera fitting and the link-width getter must
see the expected phase. Preserve independence of the style channels and cleanup after failed
preparation. [Shared transition tests](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/simulation-transitions.test.ts) · [Style replacement tests](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/point-style-transition-scope.test.ts)

### 7. Picking, gestures, camera and mounted frames

**Point and link picking.** The renderer already uses shared pick-window and nearest-point rules.
Group matching picking shaders under the feature. Keep WebGPU candidate compaction, GPU submission
and readback in WebGPU. The delayed-press helper currently attaches D3 listeners and chooses whether
to replay a drag or pan. Put input replay beside the existing Graph interaction handlers and inject
the asynchronous hit operation. Preserve one hover read in flight, ordered clicks, context menus,
touch cancellation, and correct point and link IDs with overlapping points or a partial workgroup.
[Press replay](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/press-picking.ts#L44) · [Picking regressions](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/pointer-candidates.test.ts) · [Mounted interactions](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/input.test.ts)

**Camera.** Keep startup fit, reanchoring, fit cancellation and zoom animation in Graph and Zoom.
WebGPU already delegates bounds and indexed position reads to the simulation. The WebGL indexed
zoom still reads a position framebuffer in Graph. Move that read behind the WebGL Points operation
with its existing timing. Preserve the applied index set and transition targets. Verify hidden
startup, superseding wheel or pan input and the first interaction after resize without a redraw.
[Indexed zoom](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/index.ts#L1332) · [Camera gestures](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/camera-gestures.test.ts)

**Mounted rendering.** Graph currently opens and submits the WebGL frame and the empty-layout clear.
Move the GPU recording behind small WebGL operations at those call sites. Keep Graph responsible
for when to step, draw, gather, deliver callbacks or idle. Preserve the order of drag writes and
tracker reads. Check CSS resize, manual drawing, image updates, clearing the last point and
render-loop-disabled input. Host-provided passes must remain open for the host.
[Empty-layout clear](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/index.ts#L1266) · [Frame submission](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/index.ts#L3653) · [Host draw contract](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/host-draw.test.ts)

### 8. Tracking, labels, startup and Deck ownership

**Tracking and sampled labels.** Both point trackers declare a public tracker interface. Share the
common members and keep the existing TypeScript distinction for `positionsAsync`, optional on the
WebGL tracker and required on WebGPU. Document read freshness for each backend. Keep WebGL framebuffer gathering
and WebGPU indexed copies with their owners. Place the paired tracking and label sampling shaders
with the features that consume them, retaining one shared source for WGSL used by multiple consumers.
Renderer ownership of label sampling is complete. Recheck missing and duplicate indices, cold reads,
membership replacement during a read, failed uploads, borrowed devices and disposal. Preserve live
link-record reuse. [WebGL tracker](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/modules/Points/point-tracker.ts) · [WebGPU tracker](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/modules/Points/point-tracker.ts) · [Label recovery tests](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/label-sampling.test.ts)

**Construction, public API and Deck.** Existing ownership is correct at the inspected call sites.
Both backends share a public Graph and config. The layer chooses the backend from Deck's device,
sets the view, and asks Graph to draw or pick in Deck's pass. Detaching destroys only a layer-owned
Graph. Keep these as acceptance checks for the refactors. Exercise default WebGL with WebGPU
unavailable, explicit WebGPU startup failure, manual and headless use, exact-device validation,
bounds after movement, detach, replacement and device loss. Review the exported declarations for
supported Graph, simulation, tracker and borrowed-resource types before final sign-off.
[Host draw options](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/host-rendering.ts) · [Deck device ownership](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/integrations/deck-layers/src/cosmos-graph-layer.ts#L849) · [Shared Deck contracts](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/deck-layers.test.ts)

**Host uniform lifetime needs an explicit review.** A host may submit a recorded pass later. WebGPU
currently creates a native buffer through `device.handle` and wraps it with luma so previously
recorded commands can still use a full uniform page after its wrapper is released. Check whether the
supported luma API can express that lifetime. Preserve deferred submission and verify page rollover
and teardown on a borrowed device before replacing the code. If the native-handle path is necessary,
record why it belongs here and verify its lifetime while keeping it inside the WebGPU backend.
[Host uniform implementation](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/host-view-uniforms.ts#L37) · [Recorded host-pass tests](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/renderer.test.ts#L86)

**Close the audit.** Review the remaining `CoreModule` subclasses, shader imports and direct GPU
operations in Graph against the ownership rules. Record where each paired shader lives and the
purpose of any backend-only kernel. A single WebGPU feature can use several compute kernels for
one WebGL operation. Preserve that distinction. Recheck older parity findings against the shared
Graph. For each applicable finding, link the passing contract, document the supported device
difference, or add the reproduced regression to the Lab work. Use focused contracts as each item lands,
then complete the full Lab qualification in [What remains](#what-remains).

## Package architecture

The release target supports mounted graphs on both devices through one public constructor.

```ts
import { Graph } from '@cosmos.gl/graph'

const webgl = new Graph(webglContainer)
const webgpu = new Graph(webgpuContainer, { webgpu: true })
```

`webgpu` is a construction option. The default constructor initializes WebGL2 even on browsers
without WebGPU. An explicit WebGPU request rejects `ready` if startup fails or a borrowed device has
the wrong backend. To switch backends, create a fresh Graph from application state on a matching device.

Both engines share config, defaults, `GraphData`, and CPU-side interaction and force rules. Each
engine owns its shaders, draw and compute passes, GPU memory and readback. A custom renderer borrows a
texture from WebGL or a storage buffer from WebGPU. Use async position and selection APIs in code that
supports both. [WebGPU API differences](#/production-audit?section=deliberate-api-and-device-differences)

Pass `null` as the container for a headless Graph and pass a matching device promise when a host owns
the device. `CosmosGraphLayer` from `@cosmos.gl/deck-layers` selects the backend from Deck's device
when it creates a headless Graph. An app-supplied Graph must use that exact device. The layer steps
the simulation on Deck's timeline and draws with Deck's camera into its render pass. Each owner
disposes the graph or device it created. [Host ownership evidence](#/integrated-webgpu?section=doc-host-ownership)

### Shared Graph architecture

Use the existing `Graph` in `src/index.ts` as the skeleton for future refactoring. Keep its public
methods in place and let them manage lifecycle, config, camera, interaction, and when to draw.
Limit changes to existing Cosmos code to what each operation requires. Extract GPU work one
operation at a time at the existing call sites. Each backend handles its own uploads, force passes,
and readback.

Review each integration change for shared state, readiness, and borrowed-device ownership. Use
type checking to catch wiring errors while the work is in progress. Use only the normal public
constructor and its existing options in Graph integration tests. Run shared browser contracts
through both constructor options. Keep checks of GPU resources and readback in backend tests.

- Keep shared feature rules in `src/modules/`. Place a feature's GLSL and WGSL implementations beside
  each other so changes to the feature can be reviewed together.
- Keep device setup, buffer management, and readback utilities in the corresponding backend folders.
- Give each feature only the data and GPU operations it needs. Narrow its use of `CoreModule`,
  which currently carries WebGL's `Points` implementation, as the feature is integrated.

Co-locate paired feature shaders and narrow `CoreModule` dependencies during the
[Lab feature refactors](#feature-audit-and-work-order). Keep backend-specific allocation,
binding, dispatch and readback with their resource owner.

On the Lab branch, `new Graph(null, { webgpu: true })` uses the existing Graph with the WebGPU
simulation. Provide positions and links, call `render()` to apply the layout, call `step()` to
advance it, and read back positions with `getPointPositionsAsync()`. For headless selection, set
the host camera and viewport size in CSS pixels with `setViewTransform(transform, screenSize)`.
Use `findPointsInRectAsync()` or `findPointsInPolygonAsync()` to select points in that view.
The synchronous rectangle and lasso methods remain available on WebGL.

`drawToRenderPass()` uses the same view to record point and link draws or picking IDs on either
backend. An explicit host pixel ratio applies to that pass. The host owns clearing, ending,
and submitting the pass. Shared browser tests cover this through the public Graph.

For mounted graphs, Graph owns pointer listeners, callback order and frame scheduling. WebGPU
returns hits asynchronously. Graph maps input to the fitted canvas bitmap and resolves drag
versus pan using the press result. Keep these interaction rules in the existing Graph handlers.

### Performance scope for the preview

Prioritize WebGPU correctness and parity for `3.7.0-luma10.0`. Use matched Lab fixtures to identify
material costs on common paths and keep performance changes in the WebGPU backend where possible.
Regression tests cover reuse of default point styles and skipping spring work for pinned or
absent points. Consider reducing headless link width copies and collision size uploads separately
if the measured savings justify the change. Both optimizations are optional for the preview.

A link-only render already recreates default point arrays in Cosmos `3.6.1`. Consider reusing the
existing link resolution and grouping operations for eligible WebGPU updates if the extraction is
small. Keep mixed edits on the existing full update path, preserve WebGL behavior, and use the
existing update flags for common combinations such as link color and width changes.

Plan library-wide changes to data invalidation, default attribute storage, and render scheduling
separately after the migration, with benchmarks and compatibility checks for both engines.

## Dependency compatibility

luma.gl 10.0.0 ships both adapters. Keep luma external in module builds so Graph and a host
share one compatible `@luma.gl/core` instance. The WebGL-only preview tarballs resolved one core
in the clean app. [luma.gl upgrade guide](https://github.com/visgl/luma.gl/blob/v10.0.0/docs/upgrade-guide.md#package-imports)

Standalone and headless Graph need no Deck dependency. The Deck preview targets the tested
`10.0.0-alpha.3` host. Deck 9 uses luma 9. Apps on the supported Deck 9.3 stack continue on the
stable Cosmos pair. Pin the matching Cosmos Graph prerelease as the Deck package’s peer and check
the published peer ranges together. [Deck 10 alpha release](https://github.com/visgl/deck.gl/releases/tag/v10.0.0-alpha.3) ·
[Deck 9.4.2 dependency manifest](https://raw.githubusercontent.com/visgl/deck.gl/v9.4.2/modules/core/package.json)

**Moving-click latency.** WebGL timings varied too much to establish which engine responds faster
while the graph is moving. [Performance report](#/performance?section=moving-click-latency)

## Porting guide

### Integrate the public packages in the Lab

Keep the shared config, `GraphData`, and CPU-side camera, drag, and transition helpers. Verify the
host contract for readiness, stepping, view transforms, drawing into a host pass, and teardown.
Each engine owns its shaders, GPU resources, and readback. Carry shared changes with regression
tests so the clean preview exercises the same behavior as the Lab build.

Use the public Graph constructor in the Lab. Run the WebGL and WebGPU browser suites, and compare
the ordinary Graph build through Graph API, Points, Lines, Forces and Collision. Use the recorded
private candidate build for historical comparisons. Test both engines on one page and both Deck
Graph ownership modes using the combined packages. Finish these checks in the Lab before rebuilding
`preview/luma10`.

### Port the public behavior

Use the published WebGL behavior as the reference for the luma 10 port. Preserve point indices,
absent points, pins, force order and calls to setters and `render()` before `ready`. Keep drawing,
picking and updates working through the same public methods. Record deliberate WebGPU differences
beside the feature. [Feature coverage](#feature-coverage)

### Replay the same scene and gesture

Use the published `3.6.1` bundle and the port to measure WebGL changes across luma versions. Use the
ported WebGL engine and the WebGPU candidate on luma 10 to compare backends. Replay both comparisons
with the same inputs, seed, camera, viewport and gesture. Require the expected pick and selection IDs.
At 1× and 2×, allow one device pixel at silhouettes and two channel levels out of 255 in shared
interiors. Compare moving layouts at fixed ticks against their declared tolerances.
[Paired Graph replay](#/production-graph-api) · [Layout criteria](#/production-forces?section=doc-scale-method-layout-checks)

### Verify the installed packages

On the rebuilt `preview/luma10`, run GitHub CI and Pages builds for the combined preview. Install the
exact release tarballs in a clean app with strict peer resolution and one luma.gl 10 core.
Exercise the default constructor with WebGPU unavailable, opt in to WebGPU, and run both engines on
one page with independent teardown. Check the standalone CDN artifact, headless simulation and host
drawing. On both Deck device types, check drawing, picking, resize, teardown and recovery with each
Graph owner. Record the version and SHA-256 of the published WebGL/luma 9 bundle used for comparison.
[Packed Deck checks](#/integrated-webgpu?section=doc-host-ownership)

## Recorded qualification

- **Packages and stories.** The combined checkpoint tarballs installed with strict peers and one
  luma core. The packed app ran both engines on one page and both ownership modes on each Deck device
  type. The built Storybook ran the default Quick Start, the WebGPU Quick Start, and the Deck story.
  [Combined preview checks](#/production-audit?section=combined-preview-qualification)
- **Layout.** The million-point dense and hub layouts passed the 100-tick checks on M3. The
  largest root-mean-square position difference was under 0.256% of the WebGL layout radius,
  with 5% allowed. [Force results](#/production-forces?section=doc-results-all-eight-forces-together)
- **Drawing and interaction.** The packaged checks covered styled links and expected clicks at
  1× and 2×. Fixed-tick lassos returned the expected IDs and tracked positions for each engine's
  own release snapshot. [Drawing results](#/production-lines?section=doc-results) ·
  [Lasso results](#/production-graph-api?section=doc-youtube-selection-a-256-vertex-lasso-on-the-moving-youtube-graph)
- **Deck recovery.** The packed app restored 65,536 points under both ownership modes and
  resumed simulation and picking. [Recovery results](#/integrated-webgpu?section=doc-host-ownership-recovery-after-the-config-callback-and-deck-drag-fixes)

The large-graph runs used Apple M3. SwiftShader supplied software coverage. Results from a second
physical GPU family remain open.

### Full-size website checks

On Apple M3 the packed WebGPU Graph drew the full Roads map with a 128 MiB storage-buffer binding
limit. The ten-million-point scene needed a 160 MB binding (160,000,000 bytes). With only 128 MiB
available, it reported the required size before drawing. With the larger binding, selection and
tracking preserved IDs across the 128 MiB boundary.

## Feature coverage

The inventory below summarizes the packaged fixtures used by each study. For the current
public constructor and its release blockers, see the [shared Graph audit](#/production-audit?section=shared-graph-release-status).

[Browse benchmarks and migration studies](#/?section=migration-studies)

```example
featureCoverage
```

## Parked investigations

- [Ordered prefetch for hubs](#/integrated-webgpu?section=doc-findings-star-bottleneck-and-one-bounded-candidate).
  Reopen if spring time exceeds the budget on graphs with high-degree hubs that can move.
- [Straight-link caps and edges](#/straight-links?section=doc-automated-cases).
  Reopen if thin links disappear, invisible links intercept clicks or outlines shift beyond one device pixel.
- [Dashed and dotted curves](#/curved-links?section=doc-case-evidence-archived-styles).
  Reopen when patterned curves enter scope and need gap picking, color or motion checks.
- [Fractional and polygon point edges](#/point-shapes?section=doc-shapes-evidence-one-device-pixel-boundary-check).
  Reopen if exact edge ties affect a supported shape.
- [Faint-alpha picking](#/point-picking?section=doc-picking-evidence).
  Reopen if picks are wrong or slow, or if images or translucent overlaps enter scope.
- [Compute-generated ribbons](#/ribbon-generation?section=doc-findings).
  Reopen if profiling shows vertex extrusion takes a substantial share of draw time.
- [Direct WebGL reset at 100,000 points](#/weighted-links?section=doc-context-loss).
  Reopen if the direct baseline is needed or the bounded path resets.
- [Collision seed parity](#/collision?section=doc-hashed-findings).
  Reopen when integrating the production random stream to check slot order and long dense runs.
