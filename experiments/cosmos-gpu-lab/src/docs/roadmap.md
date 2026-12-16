**Release target.** Publish Graph and Deck Layers together as `3.7.0-webgpu` under the npm `webgpu` tag.
The luma.gl 10.0.6 upgrade is an intermediate step. Publish only after the WebGPU port is included and verified.
The preview Graph package will load both engines. `new Graph(container)` will default to WebGL2,
and `{ webgpu: true }` will select WebGPU. One `CosmosGraphLayer` will work with either Deck device.
The `latest` tag continues to serve the stable WebGL/luma 9 line.
[npm dist-tag behavior](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/#description)

**Current status.** The `preview/luma10` branch for [PR #310](https://github.com/cosmosgl/graph/pull/310)
targets `3.7.0-webgpu` and currently runs WebGL 2 only. The shared Graph and Deck passed earlier
qualification at `24654137`. The Lab has since corrected first-draw styles and cluster reads and made other
fixes and independent optimizations. Those changes have not been selected or qualified as a
release. [Earlier results](#/production-audit?section=preview-release-gates)

## What remains

1. **Select the preview runtime.** Add the Lab's WebGPU port and the fixes approved for the
   [preview scope](#webgl-changes-against-main). The following two behaviors are required.
   The [comparison and regressions](#/production-audit?section=live-style-defaults-and-empty-clusters)
   show what changed in the Lab.
   - On an ordinary config change, the first draw must use the changed `pointDefaultShape`,
     `linkDefaultStyle` or `linkDefaultArrows` and its matching queued overrides. A queued
     square appears at its old position. A dotted link and an explicit `false` arrow also
     take effect. Unrelated edits wait for `render()`. Preserve active transitions and picking.
   - Two applied points with membership `[undefined, undefined]` must return `[NaN, NaN]`.
     With no points, return `[]` whether membership is kept or cleared. Preserve sparse IDs
     and invalidate stale reads.
2. **Qualify that exact runtime in the Lab.** Record the Lab SHA. Include the selected fixes
   and regressions, excluding [Lab-only changes](#leave-out-of-pr-310). Run typecheck, lint,
   build, full native Chromium Graph and Deck suites, hosted SwiftShader CI and the
   [published WebGL comparison](#replay-the-same-scene-and-gesture).
3. **Qualify the final preview.** Record its SHA and compare Graph and Deck runtime sources,
   including shaders, with the qualified Lab revision. Qualify any runtime differences in
   the Lab first. Fix behavior there and handle packaging-only changes on `preview/luma10`.
   Repeat native Chromium and hosted SwiftShader checks, CI and Pages on the final revision.
   [Verify its exact release archives](#verify-the-installed-packages).
4. **Publish the verified archives** with `--tag webgpu` and check both `webgpu` and `latest`
   for each package. [Stable qualification](#stable-release-qualification) is separate.

**Open decisions.** Maintainers still need to select the minimum changes for those requirements
and decide which other Lab fixes, if any, belong in the preview. Review dependencies first.
For example, the Lab renderer owns WebGPU selection and the upload callback carries an extra
footprint-reuse flag. The preview keeps selection in Graph. A later interaction fix can depend
on that changed callback without requiring the ownership change.

Separately, should direct WebGPU `create()` re-upload processed data as the private candidate
did, or keep live positions and request a redraw? The shared implementation currently skips
both upload and redraw. [Observed positions and regression](#/production-audit?section=direct-calls-to-graph-create)

### Storybook backend comparison

**Preserve the original Storybook.** Keep existing examples, configuration and commands aligned
with `main`. Limit edits to public compatibility needs and explicitly requested features.
Experiments adapt to the examples they reuse. Keep the original Quick Start and document
WebGPU opt-in in the API and migration guide. Replace the checkpoint's separate WebGPU Quick
Start with the Lab’s **WebGL2 vs WebGPU** under **Examples → Performance** (`815379b9`).
The built index must retain every original entry and add only `examples-performance--backend-comparison`.

In the built story, check the following against the protocol in **Source Code → Story**.

- Open on WebGL2 with one interactive 50,000-point force graph (seed 42, average degree 10),
  actual counts and native pixel ratio. Zoom, pan and drag. Switch both ways and verify the
  async position snapshot and camera on the first frame. Recover the saved view on WebGL2
  after an unavailable WebGPU adapter.
- From the edited view run **Compare both**. Check WebGL2 → WebGPU → WebGPU → WebGL2, one
  Graph at a time with interaction disabled, identical original positions, camera, viewport,
  pixel ratio, force settings and starting alpha. Verify 72 draws without ticks for each mask
  (full graph, circles only, links only), reversing mask order for the second pair. Check actual
  geometry in the host pass. Then verify 72 full-graph frames with one force tick each.
  Each workload and the force phase have 12 warm-up and 60 measured frames.
- Check median draw times, median step time through GPU completion and paced FPS. Restore
  the selected renderer, edited layout, camera and interaction. Display changes, device loss
  or teardown must interrupt measurement, discard partial results and release pending work.

## Completed checkpoints

The [WebGL port](#/production-audit?section=luma-10-webgl-port-checks) and
[WebGL-only packages](#/production-audit?section=webgl-only-preview-checkpoint) preceded the
[WebGPU source move](#/production-audit?section=lab-integration-rehearsal) and
[combined packages](#/production-audit?section=combined-preview-qualification) with separate
Graph implementations. The [shared Graph](#/production-audit?section=lab-migration-readiness)
at `24654137` and the [preview rehearsal](#/production-audit?section=preview-release-gates)
at `c0abd696` establish the comparison baseline.

Later Lab work covers interrupted styles and live link defaults, preserving selections and
pans on weight edits, discarding stale link actions, cleanup after partial initialization and
position publication after successful submission. Keep these correctness changes distinct
from [independent optimizations](#performance-scope-for-the-preview).

## Compatibility with WebGL

Preserve documented behavior and supported Graph and Deck workflows. Use published WebGL as
a reference when the WebGPU contract is unclear. A difference alone does not establish a WebGPU defect.

Compare the luma 10 WebGL port with published 3.6.1 first. Then compare WebGPU with the port
using the [same scene and gesture](#replay-the-same-scene-and-gesture). Prefer native WebGPU
where the supported workflow allows it. The ordinary first-draw requirement does not extend
to every intermediate frame after direct simulation edits or a change between equivalent
enum representations. For the opt-in preview, keep each renderer’s current
[queued point-fill timing](#/production-audit?section=deliberate-simulation-and-update-differences)
and [hidden-link clicks after hover](#/production-audit?section=other-parity-and-qualification-work).

## Implementation and performance principles

Apply the charter’s [Performance First](https://github.com/cosmosgl/graph/blob/experiment/cosmos-gpu-lab/CHARTER.md#section-0-guiding-principles-optional) principle
across Cosmos, including all backends and integrations. **Keep the common case efficient by making
application responsibilities explicit.**

- Document what callers must provide, how long inputs must stay valid, and when changes take effect.
  Explain which data a result reflects and what invalidates it.
  Where misuse is easy, show the correct sequence and explain what can go wrong in the API reference.
- Cosmos owns correctness for supported calls, including validation the API promises, resource cleanup,
  and the ordering of asynchronous results. Preserve existing guarantees when optimizing.
  Check what each operation promises about recovery, freshness, and invalidation.
- Reproduce backend-specific arithmetic, timing, or intermediate states only when a supported
  application workflow depends on them. Test the behavior that workflow requires.
- Before adding a defensive copy, full scan, GPU readback, or extra state, identify the guarantee it
  protects and who pays for it. Avoid adding work for every graph solely to recover from misuse.
  Apply the same check to allocations, GPU uploads, GPU passes, and synchronization.
  When extra work is necessary, limit it to the operations that need it and explain the tradeoff.
- Prefer the smallest change that preserves supported behavior. Reuse existing calculations,
  resolved data, and update passes where practical. Revisit the requirement if a fix introduces
  substantial complexity.
- Compare performance-sensitive changes with the current implementation using representative
  workloads. Include repeated and combined updates and routine operations with the feature
  off or unchanged.
  Consider cumulative costs and measure CPU work, GPU work, and memory use separately where relevant.

For example, copying one million links just to guard against unexpected edits to a caller’s
`Float32Array` costs 8 MB per copy. Document how to [update data arrays](https://github.com/cosmosgl/graph/blob/experiment/cosmos-gpu-lab/src/stories/api-reference.mdx#data_arrays)
and let applications that need two versions keep a separate array.

Keep independent correctness fixes separate from the change that exposed them so each can
be reviewed and selected for the preview on its own. When simplifying code, review tests for
obsolete assumptions and consolidate overlapping regressions while preserving distinct
behavioral and performance checks.

## WebGL changes against main

**Keep WebGL changes minimal.** For each change against `main`, identify the build failure,
compatibility regression or supported Graph or Deck operation that requires it. Show the call
site and the check that covers it. Keep independent WebGL improvements separate.
[Compare 3.6.1 and the six-commit checkpoint](https://github.com/cosmosgl/graph/compare/8c9d2ca9...c0abd696)

### Keep in the preview

| Change against main | Reason to ship it |
| --- | --- |
| **WebGL on luma 10** (`b39f1556`) | Use matching dependencies, adapter and shader imports, texture allocation and `writeData` uploads, and owned-device cleanup. Both engines and Deck need one core. Preserve WebGL force GLSL, the reference scene and position texture access without WebGPU. |
| **Graph startup and mounted operation** (`07bf21c4`) | Keep backend and device checks, ordered pre-ready calls, shared camera and input, async picks and fits, manual frames and borrowed-device cleanup. Preserve held presses across resize, one menu per long press and camera cancellation. The WebGPU FPS monitor needs no WebGL context. |
| **Queries and host drawing** | WebGL framebuffer copies preserve each async query’s view. Retain applied membership, tracking readback and blocking WebGL APIs. Pass-specific scale keeps points, rings, links and picks aligned without affecting the next draw. |
| **Shared data and transitions** | Applied sizes, image fallbacks, ring colors and topology revisions keep edits and retries coherent. A callback can replace a transition without losing its source, duration or completion. |
| **Layout rules** (`44a69b5a`) | Share sample budgets, seeded sampling, finite-friction fallback and initial scaling. Equal same-sign infinite Y values previously broke the transform. Preserve edge placement and the finite-layout trajectory. |
| **Dual-device Deck** (`bb8e1d35`) | Choose the backend from Deck's device and validate supplied Graphs. Keep bounds after movement, host drawing and picking, pointer-based drag, pin restoration on detach, the Deck 10 picking hook and the custom WebGL layer regression. |

**Where the preview differs from 3.6.1.** The shared changes above include observable fixes. For
example, the published mouse-force comparison used a pointer move to activate the press. The preview
honors a stationary press and stops on release. Likewise, `start()` followed by `stop()` before
`ready` must preserve that order, and an explicit zero-alpha clear must end a running simulation.
Keep those tested outcomes. They explain the edits to shared Graph handlers. They provide no reason
to change the WebGL mouse-force implementation. [Lifecycle](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/lifecycle.test.ts) ·
[Right press](https://github.com/cosmosgl/graph/blob/c0abd696/test/contracts/right-click-repulsion.test.ts)

Keep renderer-owned WebGPU label sampling (`7b335b04`), opt-in documentation, release
history, browser coverage and package checks. DOMPurify 3.5.1 addressed the recorded runtime
audit findings independently. Retain the [measured raster corrections](#/production-audit?section=deliberate-drawing-and-interaction-differences)
for Apple and SwiftShader.

### Leave out of PR #310

| Lab work | Release decision |
| --- | --- |
| WebGL selection ownership (`be34c79d`) and lazy search target (`3c87345b`) | Reverted on the Lab branch in `66f30ff1` and `6f214ae3`, respectively. The Lab now uses the preview’s sync and async selection paths and its search framebuffer allocation policy. The lazy allocation can be proposed independently. |
| Renderer-owned WebGPU selection (`d78f9fca`) and footprint reuse after link-only edits (`fc0039ad`) | Retained on the Lab branch. The renderer owns the selection resources and reuses footprints until an applied change affects them. The preview already implements rectangle and lasso queries. |
| Gravity (`b58bed98`) and mouse repulsion (`3a8fa244`) | Reverted on the Lab branch in `99467af6` and `fb5393d5`, respectively. Both force implementations, their shader imports and the simulation call sites match the preview. The shared pointer handling for a paused right press still applies. |
| Architecture research and Lab tools | Defer shader moves, blanket `CoreModule` narrowing, shared cooling or collision helpers, moving WebGL camera reads and mounted draw calls, and tracker-interface consolidation. Keep Lab demos, tooling and research documentation in the Lab. |

## Feature audit and work order

The [preview work](#what-remains) takes priority. The wider architecture review is separate
from the preview. The interactive [feature inventory](#feature-coverage) links each study to its evidence.
When revisiting a feature, preserve the checks below and recheck historical findings
against the current shared Graph. For each applicable finding, link the passing contract,
document the supported device difference, or add the reproduced regression to the Lab work.

### 1. Rectangle and lasso selection

Overlapping reads must capture their own camera views. Verify target footprints, replacement,
stale reads and borrowed-device cleanup. Keep the [selection experiments](#/production-audit?section=lab-selection-and-force-checks)
separate from preview qualification.

### 2. Gravity first, then mouse repulsion

Check the first step after growth and held presses through resize, camera changes, release
and cancellation. Mouse repulsion can run while paused, before ordinary forces.

### 3. Centering, springs, clusters and per-point attractors

Preserve seed order and successive incoming and outgoing spring passes. Pinned points remain
anchors and absent points exert no spring force. For pinned and absent
destinations, each WebGPU spring pass must write zero force. Check center motion, sparse clusters, fixed targets and centroid invalidation.
Missing attractor targets exert no force. Preserve zero strength and the fallback of one.

### 4. Many-body repulsion, collision and the simulation tick

Compare direct and approximate paths, dense hubs and adaptive occupancy. Check the 4,096-slot
boundary and the first count above it, rotated collision slots, large radii and multiple
iterations. Preserve force order, pins, cooling, the held-mouse alpha floor and callback order.

### 5. Point and link drawing, styles and data updates

Distinguish submitted, applied and displayed data. A setter can queue a new endpoint while
drawing and picking still use the previous link. Check live defaults, in-place resubmission,
failed uploads and retries, including the upload size for link-only edits. Keep mixed edits
on a compatible path. Check shape and image edges, fill, strokes, rings, greyout, draw order
and occlusion. Replay straight and curved links, patterns, arrows, gradients, blending,
distance visibility and highlighting on manual frames.

### 6. Position and style transitions

Lab `736a35f3` moved the position write and version update into WebGPU. If submitting an
interpolation step throws, the live positions and version remain unchanged for retry.
Check replacements from callbacks, final reads in `onTransitionEnd(false)`, failed preparation,
snaps, exit and re-entry and simultaneous style changes. Preserve independent channels and
the values seen by drawing, picking, fitting and width queries across interruptions.

### 7. Picking, gestures, camera and mounted frames

Preserve one hover read in flight, ordered clicks and context menus, drag or pan replay,
touch cancellation and IDs at overlaps and partial workgroups. Check hidden startup, fit
cancellation, indexed zoom, resize before redraw, image updates and clearing the last point.
Keep drag writes and tracker reads in order.

### 8. Tracking, labels, startup and Deck ownership

Check missing and duplicate indices, cold and invalidated reads, compatible link records,
failed uploads and disposal. Preserve WebGL optional and WebGPU required `positionsAsync`
on tracker types.
Review the exported declarations for supported Graph, simulation, tracker and borrowed-resource types.

Before changing host uniform allocation, check whether public luma.gl APIs can keep recorded
draws valid until the host submits them. Verify deferred submission, uniform-page rollover
and teardown on a borrowed device. If native handles are necessary, document why, verify
their lifetime and keep them inside the WebGPU backend.

## Package architecture

Use `new Graph(container)` for WebGL2 or `new Graph(container, { webgpu: true })` for WebGPU.
The backend is fixed at construction. Await `ready` and create a fresh Graph on a matching
device to switch. Use async position and area reads for portable code. Custom renderers
borrow a WebGL texture or a WebGPU storage buffer.

### Shared Graph architecture

Limit changes to existing Cosmos code to what each supported operation requires. Keep public
methods, lifecycle, configuration, camera, input and frame scheduling in Graph. Reuse shared
rules in `src/modules/`. Each backend owns its device setup, GPU resources, shaders, uploads,
bindings, force passes and readback.

Test supported workflows through the public constructor on both backends. Keep resource and
readback checks in backend tests. Keep comparisons that only explain implementation differences in the Lab.
The [architecture audit](https://github.com/cosmosgl/graph/blob/experiment/cosmos-gpu-lab/experiments/graph-webgpu/architecture-audit.md#shared-graph-integration)
describes current ownership and how it differs from the checkpoint.

### Performance scope for the preview

The Lab avoids a CPU copy on headless width updates (`fcac88fc`), skips diameter work while
collision is off (`d0f0b264`) and uses draw order for canvas highlighting (`91f9d368`).
These independent optimizations are outside the preview checkpoint. Keep collision work
after preview. Consider broader changes to invalidation, default storage or scheduling
separately after migration if representative measurements justify them.

## Dependency compatibility

Graph works without Deck. Keep luma external in module builds and use matching luma.gl
`10.0.6` peers with one `@luma.gl/core`. Deck Layers requires the exact Graph prerelease and
`@deck.gl/core@10.0.0-beta.1`. Apps on Deck 9.3 with luma 9 stay on the stable Cosmos pair.

The [Lab README](https://github.com/cosmosgl/graph/blob/experiment/cosmos-gpu-lab/experiments/cosmos-gpu-lab/README.md#typescript-support-for-the-luma-10-preview)
defines the supported TypeScript profiles, declaration dependencies and known limitations.

## Porting guide

### Integrate the public packages in the Lab

Work on `experiment/cosmos-gpu-lab`. See **WebGPU migration work** in
`experiments/cosmos-gpu-lab/AGENTS.md` for approvals and history.
The normal comparison runs both backends from one Graph build. Use the historical replay
for older dependencies. Exercise Graph API, Points, Lines, Forces and Collision, both backends on
one page and both Deck ownership modes.

### Port the public behavior

Preserve point indices, absence, pins, force order and pre-ready call order. Check mounted
frames and headless use. Set the host camera and CSS viewport before headless area selection.
The host clears, ends and submits its pass. Each owner disposes only the resources it creates.

### Replay the same scene and gesture

Use identical inputs, seed, camera, viewport and gesture for both [comparisons](#compatibility-with-webgl).
Require exact expected pick and selection IDs. At 1× and 2× allow one device pixel at silhouettes
and two channel levels out of 255 in shared interiors. Compare moving layouts at fixed ticks
against the fixture’s declared tolerances. For dense and hub layouts the budget is 5% of the
WebGL radius for paired RMS position error and radius change, with at most one percentage
point less retention in each community. [Layout checks](#/production-forces?section=doc-scale-method-layout-checks)

### Verify the installed packages

Pack Graph and Deck Layers as `3.7.0-webgpu` from the final preview SHA. Install those exact
tarballs in a clean app with strict peers, one compatible luma core and the supported
[TypeScript profiles](#dependency-compatibility). Record hashes, browser, adapter, capacity
and the version and SHA-256 of the published WebGL/luma 9 baseline.

- Verify default WebGL2 without WebGPU, explicit WebGPU startup, rejection when unavailable
  and mismatched borrowed devices. Exercise the CDN build, mixed backends with independent
  teardown, headless simulation and host drawing.
- On both Deck device types check drawing, picking, bounds, resize, detach, device loss and
  recovery with both owners. A layer-created Graph follows Deck's device. A supplied Graph
  must use that exact device and remain usable after detach. Check replacement devices and
  recovery around startup, pending selection and resize. [Host checks](#/integrated-webgpu?section=doc-host-ownership)
- Run the [website replay](#full-size-website-checks) with the installed Graph ESM entry on
  both backends. Verify Roads uploads and the first completed draw, stress draw counts and
  early WebGPU refusal when the required binding exceeds the actual device grant.

### Stable release qualification

Before declaring stable support, replay on the declared browser and adapter matrix, including
a second physical GPU family. On physical touch and pen devices, verify native context-menu
delivery, cancellation after pointer drift or interruption, and interaction with dragging
and pinch. Check which callbacks fire, their arguments and whether the camera moves or
stays still as expected. Qualify the stable Deck dependencies separately.

## Recorded qualification

The [audit](#/production-audit?section=qualification-evidence) separates historical packages,
[shared Graph checks](#/production-audit?section=lab-migration-readiness) and
[preview results](#/production-audit?section=preview-release-gates). See the
[layout, drawing and recovery evidence](#/production-audit?section=recorded-webgpu-comparisons)
for the tested workloads and limits.

### Full-size website checks

Keep the public website aligned with `main`. The [Lab website replay](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/experiments/cosmos-gpu-lab/website-qualification.md)
documents the small Roads and one-million-point smoke runs separately from full-size Roads,
the ten-million-point capacity checks and historical results.

## Feature coverage

These fixtures cover several generations of packages. See the
[shared Graph audit](#/production-audit?section=shared-graph-release-status) for the current implementation.

[Browse benchmarks and migration studies](#/?section=migration-studies)

```example
featureCoverage
```

## Parked investigations

- **Config parity.** Before WebGPU becomes the default, decide whether to preserve WebGL2’s
  intermediate point fill and whether hidden links should receive clicks after hover on
  both backends. Compare translucent backgrounds and WebGPU's 64 px link-width cap when
  reviewing drawing parity.
- **Raster corrections.** Before switching the default, compare native WebGPU with the
  [Apple and SwiftShader corrections](#/production-audit?section=deliberate-drawing-and-interaction-differences)
  at 1× and 2×. Check representative draw times, host picks, images, thin and patterned links.
- **Canvas clicks.** When reviewing pointer parity, add a shared contract test for which
  callbacks fire when a point is clicked before any pointer movement.
- **Large-graph responsiveness and stability.** When evaluating larger workloads, set absolute
  limits for first draw, click feedback during motion, long-running memory use and layout
  stability. Repeat [representative runs](#/production-audit?section=other-parity-and-qualification-work)
  on target adapters, including slower devices and those with lower limits.
- **Rejected config rebuilds.** Reopen before release if a routine update on supported hardware
  leaves a graph inconsistent or unable to recover. [Injected failures](#/production-audit?section=deferred-findings)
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
