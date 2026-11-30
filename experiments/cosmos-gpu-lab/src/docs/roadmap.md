**Current status.** Cosmos 3.x ships WebGL. The WebGPU 4.0 candidate runs the Roads map
and the ten-million-point example on Apple M3. [Full-size website checks](#full-size-website-checks)

## What remains

1. **Prepare the 4.0 prerelease.** Preserve point clicks when the background color changes during GPU
   readback. Verify the Graph and Deck Layers release tarballs in a clean app before publishing both
   under `next`.
   [Production audit](#/production-audit)
2. **Publish stable 4.0** after resolving the remaining blockers and replaying the final packages
   against the final published WebGL 3.x build.
   [Stable release blockers](#/production-audit?section=stable-release-blockers)

**Moving-click latency.** WebGL timings varied too much to establish which engine responds faster
while the graph is moving. [Performance report](#/performance?section=moving-click-latency)

## Porting guide

### Port the public behavior

Use the WebGL behavior as the reference. Preserve the `new Graph(container, config)` entry
point, point indices, absent points, pins and force order. Keep public drawing, picking and updates
working through the same application paths. Record deliberate differences beside the feature and
document any required application changes in the migration notes. [Feature coverage](#feature-coverage)

### Replay the same scene and gesture

Use the same inputs, seed, camera, viewport and gesture in both builds. Require the expected pick
and selection IDs. At 1× and 2×, allow one device pixel at silhouettes and two channel levels out
of 255 in shared interiors. Compare moving layouts at fixed ticks against their declared tolerances.
[Paired Graph replay](#/production-graph-api) · [Layout criteria](#/production-forces?section=doc-scale-method-layout-checks)

### Verify the installed packages

Run normal CI and Pages builds and verify sign-offs in a separate production PR based on `main`.
Keep the Lab on its research branch. Install the exact Graph and Deck Layers tarballs in a clean
app and typecheck it with the supported Deck version and one luma.gl 10 core. Check standalone
drawing, stepping and picking, headless simulation, and drawing, picking, resize, teardown and
device recovery under both Deck ownership modes. Record the version and SHA-256 of the final
published WebGL 3.x bundle used for the comparisons.
[Packed Deck checks](#/integrated-webgpu?section=doc-host-ownership)

## Recorded qualification

- **Packages and stories.** A clean app installed the rehearsed tarballs with strict peer checks.
  Quick Start, the Deck story and the Pages homepage ran on WebGPU.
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

[Read the production audit and the rationale for deliberate behavior differences](#/production-audit).

[Browse benchmarks and migration studies](#/?section=migration-studies)

```example
featureCoverage
```

## Parked investigations

- [Ordered prefetch for hubs](#/integrated-webgpu?section=doc-findings-star-bottleneck-and-one-bounded-candidate).
  Reopen if spring time exceeds the budget on hub-heavy graphs.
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
