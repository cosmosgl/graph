**Release target.** Publish Graph and Deck Layers as `3.7.0-luma10.0` under the npm `luma10` tag.
The preview Graph package will load both engines. `new Graph(container)` will default to WebGL2,
and `{ webgpu: true }` will select WebGPU. One `CosmosGraphLayer` will work with either Deck device.
The `latest` tag continues to serve the stable WebGL/luma 9 line.
[npm dist-tag behavior](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/#description)

Continue development and validation on `experiment/cosmos-gpu-lab`. The earlier `preview/luma10`
checkpoint at `a7d89845` used separate Graph implementations. The Lab now uses one public Graph.
See the [production audit](#/production-audit?section=shared-graph-release-status) for current
test coverage and open release checks.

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

## What remains

7. **Finish shared Graph parity in the Lab.** Complete live link highlighting, then bound the wait
   for selection feedback on moving graphs. Resolve the image update failures and verify canvas
   sizing, dense-link occlusion and borrowed-device cleanup. Run the full Graph and Deck suites
   on both backends and clear the runtime dependency audit.
   [Shared Graph architecture](#shared-graph-architecture) · [Preview release gates](#/production-audit?section=preview-release-gates)

8. **Rebuild `preview/luma10` from the then-current `main`.** Preserve the tested checkpoint for
   reproducibility. Bring over the verified production code, docs and tests in three focused commits.
   Keep the experiments and rehearsal history in the Lab.

   - Port WebGL to luma.gl 10, including the texture uploads.
   - Add opt-in WebGPU to `Graph`, including the shared code and Graph regression tests.
   - Support both devices in `CosmosGraphLayer`, with tests for layer-owned and app-owned Graphs.

9. **Qualify the rebuilt release branch.** Run hosted CI and pack Graph and Deck Layers as
   `3.7.0-luma10.0` from the release commit. Rerun the clean-app checks with those exact tarballs
   and the supported TypeScript settings.
   [Installed-package checks](#verify-the-installed-packages)

10. **Publish the verified tarballs.** Publish both with `--tag luma10` and verify `luma10` and
    `latest` for each package. Qualify stable WebGPU support separately.
    [Stable release blockers](#/production-audit?section=stable-release-blockers)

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
