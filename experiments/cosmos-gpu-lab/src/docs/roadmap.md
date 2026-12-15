**Release target.** Publish Graph and Deck Layers as `3.7.0-luma10.0` under the npm `luma10` tag.
The preview Graph package will load both engines. `new Graph(container)` will default to WebGL2,
and `{ webgpu: true }` will select WebGPU. One `CosmosGraphLayer` will work with either Deck device.
The `latest` tag continues to serve the stable WebGL/luma 9 line.
[npm dist-tag behavior](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/#description)

**Ship opt-in WebGPU with the fewest changes to existing WebGL code.** For each WebGL edit,
identify the build failure, WebGL compatibility regression or supported Graph or Deck operation
that requires it. Show the affected call site and the check that covers it. Keep independent
WebGL improvements separate. Shader placement and narrower `CoreModule` dependencies alone are
reasons for follow-up work. Fix release defects in the Lab first and qualify the selected runtime
before resuming [PR #310](https://github.com/cosmosgl/graph/pull/310).
[WebGL changes against main](#webgl-changes-against-main)

**Preserve the original Storybook.** Keep existing examples, configuration, and commands aligned
with `main`. Limit changes to public compatibility requirements and explicitly requested features.
Experiments must adapt to the examples they reuse. Keep independent improvements separate from
the migration.

**Use the existing branches.** Do Lab work on `experiment/cosmos-gpu-lab`. Get explicit
maintainer approval before creating a local or remote branch or opening a pull request,
including a draft used only for CI. These actions require separate approval from implementing,
committing, or qualifying a fix. If hosted CI needs a new branch or PR, ask first and continue
with the local checks.

## Compatibility with WebGL

Preserve documented behavior and supported Graph and Deck workflows. Use published WebGL as
the baseline for the luma 10 WebGL port and as a reference when the WebGPU contract is unclear.
A difference alone does not establish a WebGPU defect.

Prefer native WebGPU implementations. Reproduce driver arithmetic, upload timing or an
intermediate frame only when a supported workflow depends on it. Explain what would go wrong
for the caller and which graphs would pay the extra cost. Apply the
[visual and layout tolerances](#replay-the-same-scene-and-gesture) and require the expected
pick and selection IDs.

Choose regression tests by the distinct failures they catch. When simplifying an implementation,
review its tests for obsolete assumptions and overlapping coverage. Preserve distinct behavioral
and performance guarantees. Keep comparisons that only explain implementation differences in
the Lab. Record deliberate differences beside the feature comparison.

## Implementation and performance principles

Prefer the smallest change that preserves supported behavior. If a fix adds state, synchronization
or processing across several systems, revisit the requirement and look for a simpler approach.

Keep independent correctness fixes separate from the change that exposed them. When simplifying
code, keep the regression tests that protect supported workflows.

Reuse existing calculations, resolved data and update passes where practical. Before adding
per-element work, allocations, GPU passes or retained state, identify which operations need
them and which graphs pay the cost.

Compare performance-sensitive changes with the current implementation using representative data
and combinations of updates. Include routine operations with the feature off or unchanged.
Measure CPU work, GPU work and memory use separately where relevant.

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

The packed `c0abd696` Graph has two reproducible WebGPU differences from published WebGL 3.6.1.
Keep PR #310 at that checkpoint while the Lab resolves them in this order.
[Chromium comparisons](#/production-audit?section=live-style-defaults-and-empty-clusters)

- **First, apply live style defaults on the next draw.** If an app queues an explicit square and
  then changes `pointDefaultShape` to `None`, the first manual draw shows the square. Changing
  `pointDefaultShape`, `linkDefaultStyle` or `linkDefaultArrows` resolves the matching channel
  against the applied count, including a queued explicit override. Unrelated edits stay queued for
  `render()`. Cover that first draw, active transitions and existing picking rules in shared tests.
  Apply the [compatibility principle](#compatibility-with-webgl) before extending this requirement
  to equivalent defaults such as `0` and `"0"`, or to frames where `simulation.applyData()` has
  changed the point count ahead of `graph.render()`.
- **Second, verify empty cluster reads.** With two points assigned `[undefined, undefined]`,
  a fresh WebGPU read returned `[]` in the packed `c0abd696` preview. The Lab now returns
  `[NaN, NaN]`, matching published WebGL. Keep coverage for sparse IDs and stale reads.
  Clearing all points now gives `[]` on both backends, whether cluster membership is kept or
  cleared. Previously, WebGL Graph could return stale centroids and standalone `applyData()`
  could throw while uploading a zero-width cluster texture.

10. **Sign off the exact Graph and Deck runtime intended to ship.** Once the Lab fixes pass review,
    prepare a Lab qualification revision with the `c0abd696` runtime, the approved fixes and their
    regressions. Keep the [Lab-only selection changes](#leave-out-of-pr-310) out of that revision.
    Record its SHA and run typecheck, lint, build, the full native Chromium Graph and Deck suites,
    hosted SwiftShader CI and the published WebGL comparison against it.

11. **Qualify the release packages.** Record the final preview SHA alongside the checkpoint 10
    SHA and compare the shipped Graph and Deck runtime sources, including shaders. If the runtime
    differs, qualify the changed runtime in the Lab first. Check native Chromium and hosted
    SwiftShader CI on the final preview commit. Pack Graph and
    Deck Layers as `3.7.0-luma10.0` from that SHA. Verify clean installation, supported TypeScript
    configurations and device-loss recovery using those exact tarballs. Fix and verify any Graph
    or Deck behavior bug in the Lab first. Packaging-only fixes belong on `preview/luma10`.
    [Installed-package checks](#verify-the-installed-packages)

12. **Publish the verified tarballs.** Publish both with `--tag luma10` and verify `luma10` and
    `latest` for each package. Qualify stable WebGPU support separately.
    [Stable release blockers](#/production-audit?section=stable-release-blockers)

### Storybook backend comparison

Add one **WebGL2 vs WebGPU** story under **Examples → Performance**. Open on WebGL2 with a
running, interactive 50,000-point force layout. Generate it with average degree 10 and seed 42,
show the actual point and link counts, and use the device's native pixel ratio. On a renderer
switch, read the live positions through Graph's async API and restore them and the camera before
the new Graph resumes drawing and simulation.

**Compare both** saves the reader's view and runs WebGL2, WebGPU, WebGPU, then WebGL2. Each pass
uses the original seeded positions and the same camera, viewport, pixel ratio, force settings,
and starting alpha. Disable interaction during the passes. Draw the fixed layout as a full graph,
circles only, and links only through the same host render-pass API. Reverse the workload order
for both renderers in the second pair. Then draw the full graph with one force tick per frame.
Each workload and the force phase have 12 warm-up and 60 measured frames. Show median draw time
for each mask, median step time through GPU completion, and paced FPS for the force phase.
Document the protocol in the story's JSDoc, available in Storybook's **Source Code** tab.
Restore the reader's saved renderer, positions, camera, and interaction afterward.

In the built story, zoom, pan, and drag a point, then verify both switches preserve the edited
layout and camera on the first frame. From that view, verify the four passes each start with the
original positions, draw 72 frames per workload with zero ticks, and then run 72 full-graph force
ticks with one Graph active. Check that each mask draws only the requested geometry and that the
edited view and interaction return. Verify that WebGL2 recovers the saved view after an unavailable
WebGPU adapter and that display changes, device loss, or story teardown interrupt the comparison,
discard partial results, and release pending work. Compare the built public index against `main`
and check that the comparison is its only added story ID.

## WebGL changes against main

**Decision for PR #310.** Keep the six-commit preview at `c0abd696` as the comparison build.
Resume release preparation after the [Lab behavior fixes](#what-remains) and qualification.
The audit compared GitHub `main` (`8c9d2ca9`, released as 3.6.1) with that preview, then
compared the preview with Lab `72037deb`. After the four reverts, the affected WebGL modules and
simulation call sites at `66f30ff1` match the preview. The qualified Lab checkpoint is `24654137`. Its
Graph runtime under `src/` (excluding stories) and its production `CosmosGraphLayer` match
the preview implementation apart from a constructor documentation correction. The package files,
examples and suites have their own release checks. No later Lab WebGL edit supplies a missing
runtime operation in this comparison. [Preview diff](https://github.com/cosmosgl/graph/compare/8c9d2ca9...c0abd696) ·
[Lab qualification](#/production-audit?section=lab-migration-readiness) ·
[Release qualification](#/production-audit?section=preview-release-gates)

### Keep in the preview

| Change against main | Reason to ship it |
| --- | --- |
| **WebGL on luma 10** (`b39f1556`). Graph, Deck, workspace dependencies, WebGL adapter and shader-module imports, texture creation and uploads, owned-device cleanup. | Both backends and Deck must share a compatible luma core. Points, lines, trackers, clusters, center, attractors, collision, springs and many-body upload through luma 10’s `writeData` API. Some textures require allocation followed by upload. The default Graph must still start without WebGPU, draw the 3.6.1 reference scene and expose its position texture. The existing WebGL force GLSL sources are unchanged. [Port diff](https://github.com/cosmosgl/graph/commit/b39f1556) |
| **Graph startup and mounted operation** (`07bf21c4`). Keep the backend choice, device checks, ordered pre-ready operations and shared frame, camera and input handling. | A default constructor must still give a WebGL Graph with its synchronous methods. Explicit WebGPU needs async picks and fits, the existing drag and pan handlers, manual frames and cleanup on a borrowed device. Preserve the shared fixes for held right presses across resize, one menu per long press, and camera changes superseding a pending fit. WebGPU’s FPS monitor can use frame timing without acquiring a WebGL context. [Construction](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/graph-construction.test.ts) · [Repulsion](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/right-click-repulsion.test.ts) |
| **Queries and host drawing.** Keep the WebGL framebuffer copy for async queries, applied point membership, tracking readback, and pass-specific scale in Points and Lines. | Apps can await rectangle, lasso and tracking results on either backend. Each query captures its view and rejects stale results. Deck can request a different pixel ratio for a pass. Its visible points, rings, links and picking must agree without changing the next draw. Retain the original blocking WebGL APIs. [Overlapping reads](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/host-embedding.test.ts) · [Host draw](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/host-draw.test.ts) |
| **Shared data and transitions.** Keep the applied sizes, image fallbacks, ring colors, topology revision, and Graph’s transition ordering. | Unrelated setters stay queued when a style default changes. For point shape, link pattern and link arrows, the first draw uses the newly resolved channel, including a queued explicit override. Retrying a failed endpoint upload must never sample old link records as new. A replacement tween started in a callback must keep its own source, duration and completion. [First-draw comparison](#/production-audit?section=live-style-defaults-and-empty-clusters) · [Size and image cases](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/host-draw.test.ts) · [Transition cases](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/simulation-transitions.test.ts) |
| **Layout rules used by both simulations.** Keep the shared many-body settings, finite-friction fallback, seeded sampling and initial position scaling (`44a69b5a`). | WebGPU uses the same sample budgets, seeded stream and friction fallback. Sharing those rules avoids importing the WebGL force class into the compute backend. Equal, same-sign infinite Y coordinates used to produce a NaN transform on WebGL. The scaling fix preserves their documented edge placement and the published finite-layout trajectory. [Scaling fix](https://github.com/cosmosgl/graph/commit/44a69b5a) · [Force contracts](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/simulation-forces.test.ts) |
| **Dual-device Deck** (`bb8e1d35`). Choose the backend from Deck’s device, validate an app-owned Graph, use the active position resource for bounds, and draw and pick in Deck’s pass. | Both ownership modes must work on the exact device. Dragging uses the current pointer; detaching restores the grabbed point and leaves an app-owned Graph usable. Keep the Deck 10 picking hook and its WebGL custom-layer regression so the existing texture-based example still picks the right IDs. [Layer diff](https://github.com/cosmosgl/graph/commit/bb8e1d35) · [Deck contracts](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/deck-layers.test.ts) |

**Where the preview differs from 3.6.1.** The shared changes above include observable fixes. For
example, the published mouse-force comparison used a pointer move to activate the press. The preview
honors a stationary press and stops on release. Likewise, `start()` followed by `stop()` before
`ready` must preserve that order, and an explicit zero-alpha clear must end a running simulation.
Keep those tested outcomes. They explain the edits to shared Graph handlers. They provide no reason
to change the WebGL mouse-force implementation. [Lifecycle](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/lifecycle.test.ts) ·
[Right press](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/right-click-repulsion.test.ts)

**Release support already in the PR.** Keep the renderer-owned WebGPU label sampler (`7b335b04`),
the opt-in example, API and migration notes, release history, browser coverage and package checks.
DOMPurify 3.5.1 clears the recorded production audit findings and is an independent dependency fix.
These changes support the existing candidate without requiring a further WebGL refactor.

### Leave out of PR #310

| Lab work | Release decision |
| --- | --- |
| WebGL selection ownership (`be34c79d`) and lazy search target (`3c87345b`) | Reverted on the Lab branch in `66f30ff1` and `6f214ae3`, respectively. The Lab now uses the preview’s sync and async selection paths and its search framebuffer allocation policy. The lazy allocation can be proposed independently. |
| Renderer-owned WebGPU selection (`d78f9fca`) and footprint reuse after link-only edits (`fc0039ad`) | Retained on the Lab branch. The renderer owns the selection resources and reuses footprints until an applied change affects them. The preview already implements rectangle and lasso queries. |
| Gravity (`b58bed98`) and mouse repulsion (`3a8fa244`) | Reverted on the Lab branch in `99467af6` and `fb5393d5`, respectively. Both force implementations, their shader imports and the simulation call sites match the preview. The shared pointer handling for a paused right press still applies. |
| Remaining architecture inventory below | Defer shader moves, blanket `CoreModule` narrowing, shared cooling/collision helpers, relocating WebGL camera reads or mounted draw calls, and tracker-interface consolidation. Preserve the existing tests as parity evidence. Lab-only demos, benchmark tooling and documentation commits stay on the Lab branch. |

**Release handoff.** The native suite at `c0abd696` recorded 1,126 passes and one opt-in skip.
Hosted `verify` passed on merge checkout `be79e7f8`, whose tree equals the candidate tree
(`cc946bc7`). Both candidate tarballs have the same SHA-256 digests as the packages exercised in
the clean-app and recovery checks. These results apply to the tested revision. After the Lab
fixes, qualify the selected runtime, then repeat the release checks on the new preview SHA and
its exact archives before publishing under `luma10`. [Hosted verify](https://github.com/cosmosgl/graph/actions/runs/48280259485/job/148220627899) ·
[Package evidence](#/production-audit?section=preview-release-gates)

## Feature audit and work order

This Lab architecture inventory started at `24654137`. Sections 1 and 2 record completed Lab
experiments. The two reproduced behaviors in [What remains](#what-remains) take release priority.
Sections 3–8 also list independent refactors and the behaviors they must preserve. The [WebGL scope audit](#webgl-changes-against-main)
records the maintainer’s release decision and supersedes the earlier requirement to finish all eight
sections before preview. The [feature inventory](#feature-coverage) lists the individual behaviors.

### 1. Rectangle and lasso selection

**Active Lab implementation.** `d78f9fca` puts the WebGPU query and its resources in
`GraphRenderer`. `fc0039ad` preserves its footprint buffer across verified link-only renders.
An applied point-size change invalidates it. The next query builds the replacement, and teardown
releases it on a borrowed device.

WebGL creates or resizes the search target during position updates. Graph asks Points to render the
query and copy the framebuffer before yielding, so overlapping reads capture their own camera views.
The shared regression for that behavior remains in the Lab. The earlier 163 native and 47 selected
SwiftShader passes at `3c87345b` included the since-reverted WebGL lazy allocation experiment.
[Post-revert selection and force checks](#/production-audit?section=lab-selection-and-force-checks) ·
[Shared footprint contract](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/selection-footprint.test.ts) · [Feedback regressions](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/graph.test.ts)

### 2. Gravity first, then mouse repulsion

**Active Lab implementation.** WebGL uses the preview’s existing `CoreModule` force passes.
Each reads the live position texture and velocity framebuffer after the simulation swaps them.
The WebGPU gravity and mouse passes import their WGSL from their backend directories. The results
below describe the two earlier Lab experiments.

**Gravity experiment (`b58bed98`).** The simulation kept the empty-layout initialization guard. The first
step after growth moved the free point from `2008` to `2009` and kept the pinned point at `2008` on
both backends. The force and standalone suites passed 108 native Chromium tests and 11 selected
SwiftShader tests. The gravity-only WebGL layout matched published `3.6.1` exactly at ticks 0, 1, 4,
8, and 20 on Apple M3. [Shared force contracts](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/simulation-forces.test.ts)

**Mouse repulsion experiment (`3a8fa244`).** Graph owns the held pointer, release, cancellation, and camera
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
| Clusters and centroid reads | Keep reductions, readback and membership-version checks in their owners. Handle the confirmed empty-membership result at the query boundary. Shader placement is separate follow-up work. | Replacing groups invalidates an old read. Preserve sparse IDs, fixed targets and each documented read mode. Verify the [explicitly empty case](#/production-audit?section=live-style-defaults-and-empty-clusters) without allocating a dummy cluster. |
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

**Data, config and upload selection.** Distinguish submitted, applied and displayed data. Use the
state each operation promises to observe. Follow the [first-draw requirements](#what-remains) for
point shapes, link patterns and arrows. Keep unrelated edits queued for `render()` and preserve
displayed values across interruptions, retries and replacements.
GraphData owns applied membership and topology revisions. WebGPU chooses between a channel patch
and a full upload. Preserve in-place resubmission, rollback, default-only updates, link-only
upload sizes and mixed-edit fallback. Keep the shared scaling calculation and use the existing
upload counters to detect regressions. A new library-wide invalidation model or an extra topology
copy would change the cost of ordinary edits.
[Upload selector](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/data-updates.ts#L43) · [WebGPU data-update regressions](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/graph.test.ts)

### 6. Position and style transitions

**Completed in the Lab (`736a35f3`).** Graph controls frame scheduling, timing, easing,
interruptions and callbacks. WebGPU applies progress to the live position buffer and advances
its version once per successful submission. If submitting an interpolation step throws, the
live positions and version remain unchanged for retry. Cycle and style-source checks prevent
an older frame from overwriting a replacement started in a callback. `onTransitionEnd(false)`
can read the final positions.
[Replacement guards](https://github.com/cosmosgl/graph/blob/736a35f3f11c1ab7b000a4d734fa72f66284bfc0/src/index.ts#L2639-L2649) · [Transition orchestration](https://github.com/cosmosgl/graph/blob/736a35f3f11c1ab7b000a4d734fa72f66284bfc0/src/index.ts#L3561-L3571) · [WebGPU position write](https://github.com/cosmosgl/graph/blob/736a35f3f11c1ab7b000a4d734fa72f66284bfc0/src/webgpu/position-transition.ts#L134-L158)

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
supported Graph, simulation, tracker and borrowed-resource types. Align the Lab constructor
comment with the preview, which already documents mounted and headless WebGPU.
[Host draw options](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/host-rendering.ts) · [Deck device ownership](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/integrations/deck-layers/src/cosmos-graph-layer.ts#L849) · [Shared Deck contracts](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/contracts/deck-layers.test.ts)

**Host uniform lifetime needs an explicit review.** A host may submit a recorded pass later. WebGPU
currently creates a native buffer through `device.handle` and wraps it with luma so previously
recorded commands can still use a full uniform page after its wrapper is released. Check whether the
supported luma API can express that lifetime. Preserve deferred submission and verify page rollover
and teardown on a borrowed device before replacing the code. If the native-handle path is necessary,
record why it belongs here and verify its lifetime while keeping it inside the WebGPU backend.
[Host uniform implementation](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/src/webgpu/host-view-uniforms.ts#L37) · [Recorded host-pass tests](https://github.com/cosmosgl/graph/blob/246541373ce72030868c962566d73abe1cec162f/test/webgpu/renderer.test.ts#L86)

**When continuing the Lab architecture backlog**, review the remaining `CoreModule` subclasses, shader imports and direct GPU
operations in Graph against the ownership rules. Record where each paired shader lives and the
purpose of any backend-only kernel. A single WebGPU feature can use several compute kernels for
one WebGL operation. Preserve that distinction. Recheck older parity findings against the shared
Graph. For each applicable finding, link the passing contract, document the supported device
difference, or add the reproduced regression to the Lab work. Use focused contracts as each item lands.
Release qualification follows [What remains](#what-remains).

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
Limit changes to existing Cosmos code to what each supported operation requires. Each backend
handles its own uploads, force passes and readback.

Review each integration change for shared state, readiness, and borrowed-device ownership. Use
type checking to catch wiring errors while the work is in progress. Use only the normal public
constructor and its existing options in Graph integration tests. Run shared browser contracts
through both constructor options. Keep checks of GPU resources and readback in backend tests.

- Reuse existing rules in `src/modules/` when WebGPU needs the same result.
- Keep device setup, buffer management, and readback utilities in the corresponding backend folders.
- Keep backend-specific allocation, binding, dispatch and readback with their resource owner.
  Review shader placement and `CoreModule` dependencies in the [Lab backlog](#feature-audit-and-work-order)
  when that feature is being changed for an independent reason.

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

Prioritize supported Graph and Deck behavior for `3.7.0-luma10.0`. Use matched Lab fixtures to identify
material costs on common paths and keep performance changes in the WebGPU backend where possible.
Regression tests cover reuse of default point styles and skipping spring work for pinned or
absent points.

**Completed in `fcac88fc`.** Headless WebGPU width-only updates upload the validated
`Float32Array` view directly, including views created in an iframe. This saves the extra CPU
scan and copy. The GPU still receives the widths, and mounted graphs retain the width history
needed for transitions.

**Completed in the Lab (`d0f0b264`).** With collision off, the WebGPU simulation skips per-point
diameter resolution and full diameter uploads while link springs continue to run. Enabling
collision uses the latest applied sizes and current default. Queued size edits still wait
for `render()` or `applyData()`.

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

Follow the [compatibility principle](#compatibility-with-webgl). Preserve point indices, absent
points, pins, force order and calls to setters and `render()` before `ready`. Keep drawing, picking
and updates working through the same public methods. [Feature coverage](#feature-coverage)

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

In the recorded Apple M3 run, the packed WebGPU Graph drew the full Roads map with a 128 MiB
storage-buffer binding limit. The ten-million-point scene needed a 160 MB binding (160,000,000 bytes).
With a 128 MiB device grant, it reported the required size before generating the points. With
the larger binding, selection and tracking preserved IDs across the 128 MiB boundary.

Keep the website on the `main` source. Verify installed packages with the Lab replay, which
checks the Roads upload and first completed draw, the stress draw counts, and the early capacity
error against the actual device grant. The replay commands and historical package hashes,
hardware, and full-size results are in the Lab's `website-qualification.md`.

## Feature coverage

The inventory below summarizes the packaged fixtures used by each study. For the current
public constructor and its release blockers, see the [shared Graph audit](#/production-audit?section=shared-graph-release-status).

[Browse benchmarks and migration studies](#/?section=migration-studies)

```example
featureCoverage
```

## Parked investigations

- **Config parity.** Revisit when a queued point color takes effect after a `pointDefaultColor` change
  and whether hidden links should receive clicks. Also compare translucent backgrounds and WebGPU’s 64 px link-width cap.
- Document whether `rescalePositions` modifies the caller’s position array on each backend.
- Add a shared test for which callback fires when a point is clicked before the mouse moves.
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
