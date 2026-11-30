# Replaying the public Graph force comparisons

From the repository root, build the WebGL control and WebGPU candidate. Use different artifact run names for native Chrome and SwiftShader. The UI runs at `#/production-forces` in the GPU Lab.

```sh
pnpm run build
pnpm --filter @cosmos.gl/graph-webgpu build
LAB_ARTIFACT_RUN=force-native pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/production-forces/packages.test.ts
LAB_ARTIFACT_RUN=force-swiftshader LAB_SWIFTSHADER=1 pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/production-forces/packages.test.ts
```

The method page gives the thresholds and checkpoints. Each JSON includes the package-reported adapters, per-tick maximum coordinate difference, differing point count, paired RMS distance, radii and motion since the previous recorded tick. Ticks 1 and 32 are one update after their previous checkpoint. Matching floating-point coordinates and matching pixel colors are separate measurements.

## Recorded source and outputs

### Compare drawing and simulation on five graphs

The [M3 frame timings](#/performance?section=frames) use the sealed WebGL reference and the WebGPU Graph standalone distribution from candidate `c418e90a`. Use the Lab checkout containing this runner, native Chrome on M3, and a fresh output directory. The runner serves a frozen site on its own port. Keep other GPU workloads outside the run.

From the Lab directory, put the sealed package directory under `captures/`. It contains `webgl.js`, `webgpu.js` and the `source.json` with their expected SHA-256 digests. The run also needs the workspace distributions. Runs that include a YouTube workload require `captures/fixtures/youtube-million.bin` from the [SNAP fixture recipe](#/million-graph?section=doc-production-envelope). The runner generates the mesh before timing when Lasso is selected.

```sh
pnpm benchmark:graph-frames --bundles captures/signed-graph-deck-c418e90a-7np86iv8 --output captures/graph-frame-replay
node scripts/record-package-timings.mjs captures/graph-frame-replay/result.json
```

The first command records both engine orders for lasso, dense communities, hubs and two sizes of YouTube. Each engine opens a fresh page per mode and starts at the same camera with the same input arrays. The split page steps while paused, waits for completion, then draws and waits again. The combined page advances one tick and draws with a single completion wait. Both discard ticks 1–4 and record ticks 5–16. The automatic page uses the engine’s own render loop and observes completed work on animation frames through tick 36. The raw records include tick gaps if multiple submissions finish between observations. Screenshots and full position reads occur outside the timers.

Use `--workload lasso-22500`, for example, for a focused replay. Add `--resume` to an existing output directory to reuse completed sessions after an interruption. It checks the original protocol, runner, bundles and frozen site. Start a fresh capture if a requested workload needs a fixture missing from the frozen site. Individual attempt JSONs and final canvas PNGs stay in that directory. The second command updates the downloadable report only when all five graphs pass in both engine orders.

The published block is in `captures/graph-frame-paired-m3-20261127/`. It contains 60 canvas captures, 240 timings for each manual operation, 640 simulation callback intervals and 636 intervals between observed GPU completions. The two WebGL runs on the smaller YouTube graph and one WebGL hub run account for the four coalesced intervals. All 20 automatic runs reached tick 36.

### Time a simulation step with different force settings

The [force benchmark](#/performance?section=forces) uses the same sealed packages and million-point hubs and YouTube fixtures as the frame study. Use `--workload hubs-1000000` for a focused run with the locally generated hub fixture. From the Lab directory, run in foreground Chrome on the native M3.

```sh
pnpm benchmark:graph-forces --bundles captures/signed-graph-deck-c418e90a-7np86iv8 --output captures/graph-force-replay
node scripts/record-force-timings.mjs captures/graph-force-replay/result.json
```

Keep the full topology, weights, pins and camera in all four configurations. Compare normal settings, all strengths zero, repulsion alone and springs alone. Each sample starts from the fixture's original coordinates with the simulation reheated to alpha 1. Verify the pre-step coordinates against the frame study, drain queued work, then time one public `graph.step()` through completion. Perform coordinate reads, motion checks and any drawing outside that interval. Reverse the engine order in the second block and retain individual session results, including empty-fence timings.

The zero-strength control measures work the engine still schedules. In WebGL, the presence of links schedules the incoming and outgoing spring passes even with zero spring strength. The many-body pass and position updates also still run. Restoring positions invalidates WebGL's collision resources, so the normal hub step can include rebuilding them. Compare elapsed whole steps across settings. The earlier frame benchmark measures an evolving layout over successive ticks.

The M3 run in `captures/graph-force-m3-20261128/` contains 32 sessions from harness `fb789da2` and the sealed `c418e90a` packages. Each session starts a freshly seeded graph, discards two warm-up steps and records twelve. The packages advance their random sampling within a session. The report downloads include the pre- and post-step hashes, counts of moved points, submit times and completion times for all 384 samples. The chart averages the two session medians or the two session p95s. With twelve samples, each session's nearest-rank p95 is its slowest sample.

### Compare hub steps with collision enabled and disabled

The [collision timings](#/performance?section=collision) use the same sealed packages, hub fixture and initial positions as the force study. Run these commands from the Lab directory in foreground Chrome on the M3 with other GPU work stopped.

```sh
pnpm benchmark:graph-collision --bundles captures/signed-graph-deck-c418e90a-7np86iv8 --output captures/hub-collision-replay
node scripts/record-collision-timings.mjs captures/hub-collision-replay/result.json
```

Keep repulsion at 0.5 and springs at 0.45, with all 999,990 links present. Compare `simulationCollision` at 0 and 1, leaving its iteration count at one and padding at 0.5. For each trajectory restore the original million-point positions and reheat to alpha 1. Time eight successive public steps through GPU completion. Keep both drawing and position reads outside the timed trajectory. Reverse engine and setting order in the second block.

Tick 1 includes any setup the package defers until the first step after restoring positions. Ticks 2–8 continue from the previous step. With collision enabled, springs also check the contact distance between their endpoints. The hub fixture's rest length of 14 already exceeds that distance. The on/off difference measures the effect on the complete step as the two layouts evolve.

The M3 capture in `captures/graph-collision-m3-20261128/` used harness `0a1b9226` and the sealed `c418e90a` packages. Each of eight sessions discarded two warm-up trajectories and timed twelve. Each session supplies twelve tick-1 times and 84 later-step times. The report averages the two session medians or the two session p95s for each setting. It also exposes all 768 individual step times.

Each session ran a separate seeded trajectory for layout checks. At ticks 1 and 8 it checked all positions, all 15,386 pins and the absent slot. It recorded 241 free-point probes and counted overlaps by sampling every 61st later endpoint against all earlier candidates. Reversing engine order gave identical probe positions for each engine and setting. With collision enabled, the tick-8 sample contained fewer overlapping pairs in both engines.

### Profile WebGPU collision stages on the hub graph

Use the [WebGPU collision stages](#/performance?section=webgpu-collision-stages) to locate the GPU work behind the hub collision result. From the Lab directory, run foreground Chrome on a native M3 with the sealed packages from the force study.

```sh
pnpm benchmark:collision-stages --bundles captures/signed-graph-deck-c418e90a-7np86iv8 --output captures/hub-collision-profile-replay
node scripts/record-collision-profile.mjs captures/hub-collision-profile-replay/result.json
```

The normal collision-on and collision-off sessions establish whole-step elapsed time with the original compute pass. Two additional collision-on sessions split the pass at the same stage boundaries. One records GPU timestamps and the other controls for the cost of splitting. Keep the initial coordinates, cooling, full topology, repulsion, springs and eight-step trajectory from the on/off study. Alternate session order and verify that profiling reproduces the control layout before interpreting stage times.

Identify the collision pipelines by their shader source and entry points. Grid construction clears bucket heads and links points into those buckets. Slot selection chooses up to eight candidates per bucket. Contact resolution tests candidates from neighboring cells and computes the correction for each point. The next dispatch applies that correction to positions. Read timestamp results after the eight timed steps.

The M3 capture in `captures/hub-collision-profile-m3-20261128/` used harness `bb4876f9` and the sealed `c418e90a` package. Run the four modes in forward and reverse order. Discard two warm-up trajectories and record twelve in each session. The download contains all 768 elapsed step times, including 192 steps with GPU timestamps. Calculate each step's collision total by adding its four stage durations before computing percentiles. For the contact share, divide contacts by this total within each step, take each session's median, then average the two medians. Full-position hashes at ticks 1 and 8 and the final positions of every recorded trajectory matched the corresponding uninstrumented control.

### Time point and link drawing at a fixed layout

The [fixed-tick drawing comparison](#/performance?section=drawing) uses the dense and YouTube million-point fixtures from the preceding study. From the Lab directory, use the same sealed bundles and prepare the YouTube binary when running the YouTube workload. Use `--workload dense-1000000` for a focused run with the locally generated dense fixture. Run the benchmark in foreground Chrome on the native M3, with other GPU workloads stopped.

```sh
pnpm benchmark:graph-drawing --bundles captures/signed-graph-deck-c418e90a-7np86iv8 --output captures/graph-drawing-replay
node scripts/record-draw-timings.mjs captures/graph-drawing-replay/result.json
```

Generate the frozen layout by stepping the real WebGL graph 16 times with the full topology. Both packages draw from those exact coordinates, including the absent dense slot, with the same fixture styles, links and camera. Both viewports are 961 × 541 CSS pixels at 2×. The saved position hashes can also be checked against the two WebGL controls from the frame study.

The three host-pass modes use `drawToRenderPass` with the public `points` and `links` flags. Each draw starts after the previous work completes. The timer includes opening and clearing the pass, drawing, submitting it and waiting for GPU completion. A separate `renderOneFrame()` control draws both on the paused graph’s own canvas. The results retain the JavaScript submission time and the empty-fence timing. Reversing the engine order and rotating the mode order lets the reader inspect order effects. Canvas captures and full position checks run outside the timed operations.

The recorded block is in `captures/graph-drawing-paired-m3-20261127/`. The `poses/` directory contains both tick-16 Float32 position arrays. The eight sessions produced 384 timed draws, 32 empty-fence waits and 40 PNGs, including eight clear-only controls. In each session the host and ordinary combined images matched byte for byte. To resume an interrupted run, pass `--resume` with its original directory, protocol and runner. Session receipts are retained individually.

### Vary pixel ratio and link width on million-point YouTube

The [link-width comparison](#/performance?section=link-width-and-pixel-ratio) holds the million-point YouTube positions from WebGL tick 16, all 2,852,734 links and the 961 × 541 CSS-pixel camera at zoom 0.25. It varies the backing pixel ratio between 1 and 2 and the public `linkWidthScale` between 0.5, 1 and 2. The default width is 1 CSS pixel. Both real packages use the same links-only host pass as the fixed-layout comparison above.

From the Lab directory, supply the sealed packages and the earlier drawing capture containing the verified pose. Run the geometry estimate outside the timed GPU sessions.

```sh
pnpm benchmark:link-width --bundles captures/signed-graph-deck-c418e90a-7np86iv8 --drawing captures/graph-drawing-paired-m3-20261127 --output captures/link-width-replay
node scripts/estimate-link-ribbon-coverage.mjs captures/graph-drawing-paired-m3-20261127 > captures/link-width-replay/ribbon-coverage.json
node scripts/record-link-raster-timings.mjs captures/link-width-replay/result.json
```

For each link the estimate clips its projected centerline to the canvas and multiplies the on-screen length by the width of the strip the shader draws. At this camera the strip spans `max(linkWidthScale × pixelRatio, 1) + 1` backing pixels including the antialiasing edge. A half-width line at 1× reduces opacity while retaining the same footprint as the default width. Summing the areas counts overlapping links separately. The download includes lower and upper bounds obtained by clipping to an inset and an expanded viewport.

Each fresh package session warms up four draws and times twelve. The second block reverses the engine, pixel-ratio and width order. At the original setting, a separate sequence rotates between the full links-only pass, the same pass restricted to the central 16 × 16 backing pixels, and a clear-only pass. The clear covers the entire canvas before the restriction is applied. The image check requires each of the 256 interior pixels to match the full drawing and every exterior pixel to match the clear. This measures how much elapsed time changes when the GPU has less screen area to process. Separating rasterization, fragment execution, blending and memory traffic would require hardware profiling.

The native run is in `captures/graph-link-width-m3-20261127/`. All 24 sessions drew the same full position array and reported zero simulation steps. The capture contains 288 main draw samples, 144 diagnostic draws, 52 PNGs and the six geometric estimates in `ribbon-coverage.json`. The default-width 2× captures reproduced each engine's earlier links-only image byte for byte.

### Replay Lasso Selection at the same simulation ticks

Start `pnpm run storybook` and `pnpm run storybook:webgpu` in separate terminals. From the repository root run the following command with native Chrome installed.

```sh
node experiments/cosmos-gpu-lab/scripts/lasso-story-replay.mjs
```

The driver opens the real story at each preview URL and supplies the same mesh and simulation seeds in its own browser pages. Normal visits to either Storybook use fresh random inputs. The driver pauses the running Graph at the requested tick, reads every position and checks the mesh digest, cluster assignments, simulation seed, camera and native adapter. It writes a source archive, a per-tick JSON report and side-by-side canvas captures at ticks 1, 60 and 240 to a new `captures/lasso-story-*` directory. Open the resulting `comparison.html` to view the frames. Optional positional arguments override the WebGL and WebGPU preview URLs.

The checks allow one CSS pixel of RMS position difference after the first step, one CSS pixel of difference in the 90% radius at every checkpoint, and 5% difference in internal motion across ticks 240–248. Internal motion removes each cluster's translation separately for every step. See the results for the observed differences.

Chrome 158.0.8127.37 on Apple M3 ran the baseline at `captures/lasso-story-2026-11-24T19-49-32-982Z/` and the corrected force from `d9c902e4` at `captures/lasso-story-2026-11-24T19-58-51-187Z/`. Both used the same 22,500-point mesh, Graph seed, camera and viewport.

## Combined force comparison

Open `#/production-forces?section=try-combined`. Rebuild both packages before starting the force suite. The native and SwiftShader commands above cover the combined case and its two additional checks. `package-forces-combined.json` retains the 0/1/4/8 coordinate arrays, metrics and backend descriptors. `package-forces-combined-reference.json` records the WebGL force-off controls. `package-forces-combined-picks.json` records the initial and final RGBA samples and public click IDs for both reset paths.

The initial independent native WebGL trajectory and its repeat are in `captures/combined-forces-20261124/webgl-reference-first.json`. They also identify the midpoint probes at tick 0 and tick 8. Focused paired runs for the same graph use `captures/combined-forces-20261124/native/` and `swiftshader/`. The source for the controls and public caller is in this directory's `fixture.ts`, `frame.ts` and `packages.test.ts`. Frame coordinates are relative to the individual canvas. To verify them with an actual mouse, center the canvas in view and account for its displayed scale.

The focused run used WebGL bundle `71f4cc54` and WebGPU bundle `44933b5c`. The full bundle and fixture hashes are in `combined-forces-20261124/manifest.json`. The correctness source archive is `captures/package-lines-final-20261124/source.tar.gz` with SHA-256 `293a67d43f565d607817ee0663fb4a30082f5110cf7fe18aa1376f7d923f4821`. The native reference process reported Chrome 158.0.8127.37. Both Vitest runs recorded a Chrome 158 user agent, and checked the adapters at runtime. The real mouse replays are in `captures/motion-mixed-20261124/ui/combined-{1200,1000,390}.json`.

## Dense communities and the movable hub

Run the WebGL reference before examining the candidate whenever you change a scaled fixture. Both built packages use one caller in `fixture.ts`. The public point, link and background probes in `scale-probes.ts` were frozen from two native WebGL replays. The nine checkpoints report all coordinates, per-community quality, pin and topology checks, and the paint and callback at each applicable probe.

```sh
pnpm run build
pnpm --filter @cosmos.gl/graph-webgpu build
VITE_LAB_SCALE_WEBGL_REFERENCE=1 LAB_ARTIFACT_RUN=dense-hub-reference pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/production-forces/scale-packages.test.ts -t 'records two WebGL'
LAB_ARTIFACT_RUN=dense-hub-native pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/production-forces/scale-packages.test.ts
LAB_ARTIFACT_RUN=dense-hub-software LAB_SWIFTSHADER=1 pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/production-forces/scale-packages.test.ts
LAB_ARTIFACT_RUN=dense-hub-timing pnpm --filter @cosmos.gl/gpu-lab benchmark:packaged-forces
```

Choose fresh capture names on each rerun. Keep other GPU jobs and builds outside the timed run. To replay the complete packaged regression, pass these six Vitest files to `test:gpu` on each adapter. The force suite has two files.

```sh
src=src/experiments
pnpm --filter @cosmos.gl/gpu-lab test:gpu \
  "$src/production-lines/packages.test.ts" "$src/production-forces/packages.test.ts" \
  "$src/production-forces/scale-packages.test.ts" "$src/production-points/packages.test.ts" \
  "$src/production-force-collision/packages.test.ts" "$src/production-graph-api/packages.test.ts"
```

The raw runs live in `captures/scale-forces-20261124/`. `native-reference-first/` holds the two controls and three force-off runs per topology. `final-5c378cfe-native/` and `final-5c378cfe-swiftshader/` hold the six test files on each adapter. Each run manifest records the exact Chrome version, package hashes, full commit and command. The timing study retains a source archive and hash, bundle hashes and the individual Chrome session records. Desktop and narrow physical-click and reset replays are in `captures/scaled-forces-20261124/ui/`. [Thresholds and coverage](#/production-forces?section=doc-scale-method) · [Native frame and click results](#/production-forces?section=doc-scale-timing)

## Million-point production packages

Build both packages with the commands at the top of this page. Run the fixed-tick check first and the foreground frame/click timing separately, while the GPU is free.

```sh
pnpm --filter @cosmos.gl/gpu-lab benchmark:packaged-forces --points 1000000 --layout
pnpm --filter @cosmos.gl/gpu-lab benchmark:packaged-forces --points 1000000
```

To reproduce a single topology, add `--fixture dense` or `--fixture hubs`. Add `--smoke` to check initialization and the first tick on both packages in layout mode, or eight steady frames and four clicks per package in timing mode. Every invocation creates a separate capture directory. A failed run retains its stage, diagnostics and completed layout checkpoints. Compare partial measurements only where all required controls and both engine orders completed. [Million-point layout results](#/production-forces?section=doc-results) · [M3 timing and workflow results](#/production-forces?section=doc-scale-timing)

For all eight forces, append `--composed` to the fixed-tick command. A candidate-only rerun can reuse an existing layout capture with `--webgl-controls <run-name>`. The command checks the WebGL bundle digest, complete controls, input and settings hashes, point count and browser version. The new capture keeps the old control directory in its source metadata. Performance runs always record fresh WebGL controls.

For a different physical GPU, supply its vendor to both layout and timing commands, for example `--adapter-vendor nvidia`. The default checks for an M3 CPU and Apple graphics. An explicit vendor checks the graphics devices used by both packages and records the CPU and adapter metadata. Each new machine needs fresh WebGL controls. On the M3, the Apple smoke run completed both lanes. Requesting NVIDIA on that machine failed both lanes with their actual Apple adapter information.
