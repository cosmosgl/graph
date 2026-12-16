# WebGPU runtime freeze and preview migration plan

**Freeze Lab and qualify the existing local port.** No supported runtime blocker emerged in
the review or local checks. The local `preview/luma10` already contains the 15 commits below.
Replaying the Lab history or replacing `src/` would undo deliberate adaptations and pull
experiments into production. Start by running the focused tests against the existing series.
Publication still depends on the exact preview build, hosted checks and installed packages.

## Reference revisions · 16 December 2026

| Role | Commit |
| --- | --- |
| Frozen runtime on `experiment/cosmos-gpu-lab` | `5d585a93f995998a0254dfc621f907e73b5354af` |
| Local `preview/luma10` reviewed, including the test and JSDoc follow-ups | `6fba71260eadaef4604db25592e2f3ee8ea496ba` |
| WebGL-only luma 10 baseline, locally tracked `origin/preview/luma10` | `1ccadce46dc22ef1e5f9d2c0b6d837bfea978da7` |
| Earlier common base, Cosmos 3.6.1 | `8c9d2ca91f77337cc256f56f35e19347389ac67f` |

Both worktrees were clean at inspection. GitHub confirmed the draft PR head was `1ccadce4`.
The 3.6.1 published bundle is the compatibility control. The WebGL-only branch tip is the
diff base for this port. The older `24654137` Lab run and `c0abd696` preview rehearsal used
different sources or dependencies. Their CI results and tarball hashes cannot certify this pair.

### Freeze evidence

The latest Lab commit covers a point whose highlight moves it above a second point just before
a link upload throws. On retry with the same config, the stationary pointer must enter **1 then 0**.
`GraphRenderer.applyConfigChanges` reports live pick changes in `finally`. Graph clears only
successfully uploaded link defaults. This preserves unrelated in-flight hover events. The regression
in `test/webgpu/input.test.ts` also appears in preview `b41993db`. The two input suites differ
only in import paths. Preview execution remains a separate check.

**Confirmed before and after.** An isolated export of parent `923cfadc` with only the frozen
input test substituted failed at line 998 with `[1]`. The same Chromium replay passed on
`5d585a93` with `[1, 0]`. Reproduce on Lab with the focused command below.

```sh
pnpm test --project webgpu test/webgpu/input.test.ts -t 'resamples a stationary pointer after a highlight succeeds'
```

Local checks used a clean checkout, Node 24.6.0 and pnpm 10.15.0. The Graph UMD built from
the frozen source had SHA-256 `c18b29b5257d969e24ebfcdb05e02503a394636dd739a145215c59980c7ae061`.
Both entries in the Lab integration manifest used that exact file. These are correctness runs.
No timing or package-release claim follows from them.

| Verification | Result |
| --- | --- |
| `pnpm test --reporter=dot` · Chromium 151.0.7922.34, default WebGL2 and native WebGPU configuration | 114 files passed, 1,215 tests passed, 2 skipped. The visible GPU process-loss exercise is opt-in. One WebGL-only callback case skips the WebGPU project. |
| Focused Chromium replay of `test/webgpu/input.test.ts` | All 7 selected cases passed, including failed upload, priority change, hover preservation and retry. |
| `pnpm run lint`, `pnpm run typecheck`, `node scripts/check-lockstep.mjs` | Passed. Two existing line-length warnings in story data. Graph and Deck Layers both at `3.7.0-webgpu`. |
| `pnpm run build`, `pnpm run build:storybook` and `pnpm run build:pages` | Graph ESM and UMD, Deck, website and Storybook passed. No TypeScript diagnostics. Both Storybook indexes have the same 51 IDs, including Quick Start and backend comparison. Bundle size and Storybook dependency warnings remain. |
| `pnpm --filter @cosmos.gl/gpu-lab` · lint, typecheck and `test:gpu` | Zero lint errors, 40 warnings. Luma boundary and types passed. 205 tests passed, 13 skipped across 50 files. Skips cover opt-in scale, reference, motion-style and extended sparse studies. Chrome 159.0.8154.60. Captures report WebGL ANGLE Metal on Apple M3 and WebGPU Apple `metal-3`, fallback false. Local capture `freeze-5d585a93-WQo03A`. |
| `node --test experiments/cosmos-gpu-lab/scripts/migration-results.test.mjs` | 3 passed. |
| `pnpm --filter @cosmos.gl/gpu-lab build` | Passed with the roadmap and audit edits. |
| [Hosted Lab verification](https://github.com/cosmosgl/graph/actions/runs/49822740247/job/153509315608) | Passed. SwiftShader had 1,215 passes and 2 skips across 114 files. Frozen install, lint, types, build, Pages and runtime audit passed. The audit reported no known vulnerabilities. GitHub checkout `eededcce0a12d259eb42bc5961083a2b0edb81ba` and the frozen commit share tree `2fc0fd48ddd3b9446800df40df8a59908a5074f5`. |

**Freeze rule.** No further Lab runtime work unless a supported workflow demonstrably breaks,
a resource leaks, or a reproducible performance regression crosses a measured control margin. Reduce it
to a failing check first. Correct the behavior in Lab, repeat affected checks and the full suite,
record a new SHA and adapt only that fix to preview. Tests, documentation and packaging can
advance independently. No release tag is implied by this record.

### Known limits

- [Mixed uploads](src/docs/production-audit.md#deliberate-simulation-and-update-differences)
  can display new links while CPU adjacency still describes the old ones after an injected
  point write failure. Retrying `render()` restored agreement. Staging a second link buffer
  would add 32 MB per million links. Keep this separate from the fixed stale hover.
- [Rejected config rebuilds](deferred-findings.md) can leave simulation enablement or deprecated
  `spaceSize` partially applied. Reopen on a routine supported update that cannot recover.
  Shared malformed-input fallbacks and the pre-existing WebGL direct simulation-growth issue
  stay separate from this preview.
- Keep the documented intermediate queued-fill timing, hidden-link click behavior after hover,
  WebGPU 64 px link width limit and current raster corrections. WebGPU `create()` preserves live
  positions and schedules no upload or draw. Use `render(undefined, 0)` to apply and snap data.
  Preview already documents and tests that choice. A second physical GPU family and physical
  touch/pen delivery belong to stable qualification.

## 1. Audit the existing series before editing

Resolve all three tips again. If preview has advanced, review the extra commits first. If a
checkout shows only the WebGL base, locate the existing local series before recreating any work.
Keep the WebGL baseline's luma 10.0.6, DOMPurify 3.5.1, package versions and website.

```sh
lab=5d585a93f995998a0254dfc621f907e73b5354af
base=1ccadce46dc22ef1e5f9d2c0b6d837bfea978da7
candidate=$(git rev-parse preview/luma10)
git log --reverse --oneline "$base..$candidate"
git diff --check "$base" "$candidate"
git diff "$lab" "$candidate" -- src integrations/deck-layers/src ':!src/stories' ':!integrations/deck-layers/src/stories'
git diff "$base" "$candidate" -- '*.vert' '*.frag' '*.glsl' website .storybook
```

At the reviewed tips the runtime diff spans 41 files, all in Graph. The production Deck sources
and shared Deck contracts match. The last command is empty. After stripping comments, TypeScript
also matches between Lab and preview in GraphData, WebGL Points, Transition, Zoom and
`src/simulation.ts`. Compare all shader changes explicitly.

Keep shared changes against the WebGL base tied to a supported call. Check startup command
ordering, same-sign infinite Y scaling, seeded sampling, readback snapshots, pass-specific scale,
held presses across resize, cancellation and empty-layout clearing. Preserve blocking WebGL
methods and texture access. On WebGPU, check fresh async reads, the borrowed position buffer
and its version, and no silent backend fallback. Retain the existing label sampler and raster
corrections. See the [ownership audit](../graph-webgpu/architecture-audit.md).

Use the following as the commit review order. These changes already exist locally. For exact file
lists use `git show --stat <sha>`. The large Graph import in step 2 can be reviewed by subsystem
without rewriting it.

| Existing commit | Depends on | Scope, reason and passing check |
| --- | --- | --- |
| 1 · `6164359c` | WebGL base | `package.json`, workspace catalog, lockfile, `tsconfig.json`. Add the matching `@luma.gl/graph` peer for kernels and ES2022 DOM libs. Keep ES2019 emit. Frozen install and lockstep must pass. |
| 2 · `6469442a` | 1 | `src/index.ts`, `config.ts`, `simulation.ts`, shared modules, `src/webgl/`, `src/webgpu/`, `vitest.config.ts`, SwiftShader flags and CI. Review startup and device validation, solver, draw/readback, then mounted input. WebGL2 starts without WebGPU. Opt-in uses one Graph, ordered pre-ready calls, async queries and the original WebGL force shaders. Run both Graph projects. |
| 3 · `c4465475` | 2 | Deck `src/cosmos-graph-layer.ts`, exports, stories and Deck tests. The layer follows the host device. Verify both owners, pass scale, bounds, point/link IDs, one step per frame, detach and reuse. |
| 4 · `6b1ccc57` | 2 | `src/modules/GraphData/index.ts` and `test/contracts/cluster-positions.test.ts`. Two unassigned points yield `[NaN, NaN]`, empty layouts yield `[]`. Check sparse IDs and stale reads after replacement. |
| 5 · `ac156386` | 2 | Graph, `webgpu/position-transition.ts` and `simulation-kernels.ts`. Reject submission during a step and interpolation. The prior buffer and version stay readable until successful retry. |
| 6 · `601cfb37` | 2 | `webgpu/label-sampling.ts` and `pointer-candidates.ts`. Inject construction failure. Each allocation is released once and the next request works. |
| 7 · `c112d6eb` | 2, 5 | Graph, `style-default-changes.ts`, `webgpu/data-updates.ts` and `renderer.ts`. First manual draw shows a queued square at its old position, dotted overrides and explicit false arrows on matching default changes. Verify unrelated edits wait, picks and labels match displayed data, transitions survive and failed channels retry. |
| 8 · `1126635e` | 5, 7 | Graph and both simulation files. Run shared simulation and pending-data contracts. A callback's explicit start with alpha 0.25, pause or disable survives the outer update. |
| 9 · `ae8e9730` | 5–8 | Graph, WebGPU renderer and simulation. Unchanged redraws still honor alpha, preserve the original hover event and avoid data uploads. Weight edits preserve selection and pan. Replaced endpoints invalidate stale actions. Check size-upload retry. |
| 10 · `c569882b` | 2, 9 | Graph, config, WebGPU simulation and public constructor tests. Backend is construction-only. Check declarations hide upload internals, borrowed mismatches reject and mounted/headless `create()` leaves queued edits for `render()`. |
| 11 · `5f2d0469` | 3, 10 | READMEs, migration guide, API and config MDX, labels, lasso, comparison story and Deck examples. Verify fallback, fresh reads, array lifetime, stable IDs across async replacements and teardown in the built stories. |
| 12 · `b41993db` | 7, 9 | Graph, renderer and `test/webgpu/input.test.ts`. Check the failure and retry sequence above alongside unchanged and superseded hover reads. |
| 13 · `6d8b3a5a` | 11, 12 | `history/2026/2026-12-16-webgpu-preview.md` explains opt-in, readback and host ownership. Keep this single production entry. Check the story link. |
| 14 · `bd8ed352` | 2, 7, 9, 12 | `test/contracts/host-embedding.test.ts` shifts the camera 64 px between polygon and rectangle reads. Expect `[[0, 1], [0]]` on both backends. `test/webgpu/highlights.test.ts` resubmits the reference order to force a full upload. Match pixels and picks against the live update. |
| 15 · `6fba7126` | 10, 11 | JSDoc in `src/index.ts` and `src/simulation.ts`. A missing tracked ID or empty centroid sample may still be pending on WebGPU. Verify the fresh async alternatives, array placeholders and WebGL scope of `nonBlocking` in emitted types. |

## 2. Keep the production differences small

The [original scope decisions](src/docs/roadmap.md#webgl-changes-against-main) predate the local series.
Use the frozen Lab as the behavioral reference and run the exact selected preview bundle in the
Lab harness. A green run on the broader Lab runtime alone leaves these differences untested.

| Decision | Dependency or risk to check |
| --- | --- |
| Keep selection in Graph. Leave `d78f9fca` and `fc0039ad` in Lab. | Preview invalidates footprints after applied data, shapes, size and atlas changes. Keep the three-argument data callback and `onPointShapeApplied`. The area shader moved byte-for-byte. Test camera snapshots, stale results and borrowed-device cleanup. Measure rebuilds after link-only edits. |
| Keep the preview collision implementation. Exclude `d0f0b264`. | Lab's retry in `4bc90ec0` uses lazy `refreshCollisionSizes`. Preview's eager `updateSizes` sets `DataUpload.Sizes` on failure. Check inherited sizes after retry, pins, spring distances with collision off/on and the 4,096/4,097 boundary. |
| Keep preview highlight masks. Exclude `91f9d368`. | `draw-common.wgsl`, `style-records.wgsl`, point draw and highlight shaders, style tables and host bindings must stay together. A failed order write can leave the old top point dimmed until retry. Require correct recovered paint and ID. Do not transplant Lab assertions about zero mask writes. |
| Keep preview's headless width copy and current update dispatch. | Defer `fcac88fc`, import rewrites, pointer queue extraction and transition flag cleanup. Preview's three Graph pick paths explicitly request snapshots. Retain ordered delivery and stale-link checks. The unused `tiled` entry in `force-direct.wgsl` is never dispatched. Verify seeded jitter consumption for non-square layouts. |
| Exclude experiments and unrelated refactors. | No Lab workspaces, captured results, private Graph, archived packers, Lab Vitest imports, gallery, site adapter, shader moves, WebGL selection or force rewrites. Preserve the production SwiftShader flags, comparison story, host checks and current dependency lock. |

**One exclusion deserves measurement.** `04e5b625` narrows explicit `setPointShapes()` edits.
Preview `src/webgpu/data-updates.ts` takes the full path through `renderer.ts` and `Lines.update`.
At 200,000 links, eight floats per link means **6.4 MB** of unchanged link records per edit,
before order and point data. This estimate follows from the buffer layout. It does not affect
unchanged redraws or the first-draw default fix. Check compact and dense styles under repeated edits
before deciding. Leave it out if the measured cost is acceptable.

## 3. Verify the last two commits before proposing more

Commits 14 and 15 landed independently during this review. They close both gaps in the test
design and the inaccurate getter documentation found at `6d8b3a5a`. Their diff touches only
tests and comments. **No further production commit is recommended by default.**

From a clean preview checkout, install the frozen dependencies and run the checks below.
The first command after install exercises both camera snapshots. The third test command
checks the independent highlight reference together with the hover retry. Also compare the
built declarations against `src/stories/api-reference.mdx` for cached and fresh reads.

```sh
pnpm install --frozen-lockfile
pnpm test test/contracts/host-embedding.test.ts test/contracts/selection-footprint.test.ts
pnpm test test/contracts/canvas-graph-rendering.test.ts test/contracts/cluster-positions.test.ts test/contracts/simulation-transitions.test.ts
pnpm test test/webgpu/input.test.ts test/webgpu/graph.test.ts test/webgpu/highlights.test.ts test/webgpu/label-sampling.test.ts
pnpm test test/contracts/deck-layers.test.ts test/webgl/deck-host-state.test.ts test/webgpu/deck-storage-limit.test.ts
```

## 4. Qualify the selected runtime

**Build the candidate in the preview checkout when authorized.** Record clean status, SHA, Git tree,
Node, pnpm, browser, adapter, pixel ratios and device limits. Keep outputs outside tracked source.
Compare the runtime diff against section 2 again whenever the candidate changes.

```sh
node scripts/check-lockstep.mjs
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm run build:pages
```

Require zero failures or unhandled errors. Check build logs for TypeScript diagnostics even on
exit 0. Record skipped tests with reasons. Exercise the opt-in GPU process-loss test separately
in an isolated visible Chrome session with `COSMOS_TEST_NATIVE_DECK_GPU_LOSS=1 pnpm test --project webgl test/webgl/deck-host-state.test.ts`.

**Test the exact candidate in Lab.** Follow the [integration recipe](src/experiments/production-graph-api/agent-recipe.md#integration-build-comparisons).
Set the manifest revision and `LAB_SOURCE_REVISION` to the full candidate SHA. Point both
`bundles.webgl` and `bundles.webgpu` at the same candidate `dist/index.min.js` and SHA-256.
Use a new `LAB_ARTIFACT_RUN`. Run the five package groups for Graph API, points, lines,
forces and collision with `LAB_INTEGRATION_BUNDLES` set to that manifest. Check both logged
hashes. This leaves the Lab sources frozen. Check the installed UMD hash again after packing.

**Run the comparisons in this order.**

1. Published 3.6.1 WebGL versus candidate WebGL2, then candidate WebGL2 versus WebGPU.
   Load the [published luma 9 control](src/docs/production-audit.md#luma-10-webgl-port-checks)
   separately. Verify UMD SHA-256 `3035af9f54edf96332346b3a7d6fbe557d57de8f7d5339a21b365329056574ea`.
   Replay the same seed, camera, viewport, dashed link before and after moving an endpoint,
   point/link/background clicks, rectangle and lasso at 1× and 2×. Require exact IDs, at most
   one device pixel at silhouettes and two channel levels out of 255 inside. Check pins, absent
   slots and seeded positions at ticks 1, 8, 20 and 32. Investigate any WebGL drift first.
2. On native hardware, compare candidate WebGL2 against `1ccadce4` and candidate WebGPU against
   frozen Lab on the same inputs. Keep builds and other test runs outside timing windows.
   Repeat controls and alternate order. Record frame and click p95, startup, update/resize,
   readback latency, CPU work, GPU completion, uploaded bytes, allocation counts and peak tracked
   memory. Use the [existing comparator](scripts/migration-results.mjs) for paired backend results.
   For same-backend regressions compare matching lanes across builds against repeat-control variation.
   A noisy control or missing measurement is inconclusive. Repeat it. Investigate a repeatable
   slowdown beyond that variation before accepting it. An opt-in backend need not win every scene.
3. For each build supporting both backends, put identical UMD copies in
   `captures/<bundle-set>/{webgl,webgpu}.js`. Run
   `pnpm --filter @cosmos.gl/gpu-lab benchmark:packaged-forces --matched-ticks --bundles <bundle-set> --points 65536`
   for dense and hub fixtures. Supply `--adapter-vendor` for other supported hardware. Inspect
   the result files, including all 12 click targets. Run `--layout` separately in place of
   `--matched-ticks`. Allow paired RMS error and radius change up to 5% of WebGL radius and
   at most one percentage point less retention per community.
4. With simulation and transitions off, repeat ten unchanged headless WebGPU renders with 50,000
   points and 200,000 links after highlight and arrow changes. Expect zero new data-buffer
   allocations or writes and a stable position version. Separately, verify the mounted case
   preserves the original pending hover event without a duplicate pick. Probe shapes, link widths,
   topology, highlights, collision off/on and combined updates separately. Distinguish selection
   rebuilds, CPU copies and GPU transfers.
   Check interrupted transitions, deferred host submission, teardown and resource reuse.

**Only if the shape-edit comparison shows a material regression**, adapt `04e5b625` as
`perf(webgpu): keep link records resident during point shape edits`. This depends on commits
7 and 9. Reuse the existing shape lane in `src/webgpu/modules/Points/index.ts`, pass shapes
through `data-updates.ts` and `simulation.ts`, and have `src/index.ts` invalidate Graph's selection
footprints after successful size or shape updates. Keep mixed edits on the full path. Adapt
the compact/dense tests in `test/webgpu/graph.test.ts` for draw, selection, pick, retry and
unchanged link bytes. Allow necessary order writes on a table-format change. Repeat the
measurements and full verification on the new SHA.

**Storybook.** Compare the built `website/dist/storybook/index.json` IDs against the WebGL baseline.
Preserve Quick Start and every original entry. Add only `examples-performance--backend-comparison`.
Exercise labels, lasso, updates and Deck examples. In the [comparison story](src/docs/roadmap.md#storybook-backend-comparison)
use seed 42, 50,000 points and average degree 10. Pan, zoom, drag, switch both ways and simulate
unavailable WebGPU. Verify first-frame camera/layout, WebGL2 → WebGPU → WebGPU → WebGL2 runs,
12 warm-up and 60 measured frames per mask and force phase, restoration and cancellation on
resize, loss or teardown.

## 5. Qualify the first preview release

**Resolve the documentation links before packing.** Both READMEs and Deck's
`src/stories/deck-layers.mdx` point to Git tag `v3.7.0-webgpu`. That ref was absent on GitHub
at review. Confirm whether maintainers will create it for the exact verified SHA. Otherwise,
use a reachable immutable revision containing the same guide in a small docs-only commit.
An npm dist-tag does not create a Git ref. Check the migration and Deck anchors.

**Verify the archives locally.** From the clean, built preview revision use an empty directory.

```sh
out=$(mktemp -d)
pnpm pack --out "$out/graph.tgz"
pnpm --dir integrations/deck-layers pack --out "$out/deck-layers.tgz"
shasum -a 256 "$out/graph.tgz" "$out/deck-layers.tgz"
tar -xOf "$out/graph.tgz" package/package.json
tar -xOf "$out/deck-layers.tgz" package/package.json
```

1. Inspect tar contents, Graph ESM/UMD and both declaration sets. Require version
   `3.7.0-webgpu` for both packages and that exact Graph peer after `workspace:*` expansion.
   Check for leaked workspace paths, Lab code, internal simulation methods and broken imports.
2. In two empty npm apps outside the workspace run `npm init -y`, then install Graph alone
   with `npm install --strict-peer-deps "$out/graph.tgz"` or both with
   `npm install --strict-peer-deps "$out/graph.tgz" "$out/deck-layers.tgz" @deck.gl/core@10.0.0-beta.1`.
   Verify one core using `npm ls @luma.gl/core` and matching core, engine, graph and shaders at
   10.0.6. Use the [consumer fixture](../graph-webgpu/fixtures/deck-consumer/) with these archives
   and the [current TypeScript profiles](README.md#typescript-support-for-the-luma-10-preview).
   Require strict app checks on 5.9.3 and 6.0.3, explicit full declaration checks on 6.0.3 and
   rejection of invalid configs. The archived private-package script pins the wrong dependencies.
3. Check Graph ESM and standalone script with WebGPU unavailable, explicit rejection and
   application-controlled fallback, mixed instances, independent teardown, mismatched devices,
   mounted and headless operation. On both Deck device types test layer-created and app-supplied
   graphs, exact device identity, pass scale at 1×/2×, picking, bounds, resize, detach, pending
   reads, device loss and reconstruction. An app-owned Graph survives ordinary detach.
4. Follow [website qualification](website-qualification.md) on the installed ESM entry.
   Run small Roads and 1M smoke, full Roads and 10M stress. Verify first completed draw and
   geometry counts, then early rejection with `--expect-limit` on a real 128 MiB grant.
   Keep the replay adapter out of the website.

**Hosted checks need a separate authorized push.** The [draft preview PR](https://github.com/cosmosgl/graph/pull/310)
still pointed to the WebGL baseline at inspection. After local acceptance, update the existing PR
only with permission. `.github/workflows/ci.yml` runs on PRs and pushes to main. Require a green
`verify` for the final SHA or a merge checkout with the same Git tree. Check Node 22, frozen
install, lockstep, lint, types, full Graph and Deck SwiftShader tests, diagnostic-free build,
`build:pages` and `pnpm audit --prod --audit-level=high`. A Pages build is sufficient here.
The separate `github_pages` deployment workflow is outside this plan. If the merge tree differs,
review and qualify the actual release tree before relying on its results.

## Decision checklist

- **Lab frozen** when local Graph, Deck, Lab and build checks pass and the hover retry is
  confirmed. Keep hosted status with that SHA. Reopen only for a demonstrated blocker.
- **Port complete** when the selected preview passes the focused and full native tests, Lab
  package checks, WebGL control, Storybook and performance comparisons. Account for every
  source difference, unexplained skip and reproducible regression. Obtain maintainer agreement
  on any measured tradeoff. No extra architecture or broad cleanup is needed.
- **Ready to publish** when the same final tree passes hosted verification, clean consumers,
  documentation links, website and recovery checks. Record both archive hashes, UMD and
  baseline hashes, dependency tree, browser/adapter, limits, measurements and CI URL together.
  If any artifact changes, recheck the affected evidence before using it.
- **Later, with explicit release approval**, verify version availability and record current
  dist-tags. Publish the verified Graph archive first, then Deck Layers, both with
  `--tag webgpu`. Stop if Graph fails. Check both `webgpu` tags, confirm `latest` stayed on
  stable WebGL and repeat a clean install from the tags. No push, deployment or publication
  is part of the freeze.
