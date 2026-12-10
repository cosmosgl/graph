# Shared WebGPU device and recovery

Can a host draw directly from the layout's current GPU buffer, keep operating
after layout cleanup, and restart from a retained checkpoint after device loss?
The recorded prototype check used a host-created luma WebGPU device and the
combined layout's borrowed-device context. The integrated viewer creates its
own device and render passes.

## Declared check

Use a visible native browser on Apple M3 and luma 10.0.0-alpha.15. The host
owns a 512 × 64 RGBA8 attachment, a fixed marker and a render pass. The layout
uses a 32-point chain with an unpinned point at clip coordinates (−0.625, 0).
The host draws a marker using the layout's current position buffer, then draws
its own fixed marker in the same pass. Check exact RGBA at both markers. Advance
one gravity stage at alpha 1 and require a different current GPU buffer, the
marker at its CPU reference pixel and black at its old pixel. The host uses the
resident buffer for those draws. Afterward the harness reads back a checkpoint.

Destroy the layout and verify both position buffers were released, the layout
buffer ledger is empty, and the host can still draw its own marker. Recreate the
layout on that host device, verify a draw, then deliberately destroy the device
through luma's public API. Require a `destroyed` loss notification, rejection of
further layout work, and successful layout resource cleanup. Create a fresh host
device and canvas, re-upload the checkpoint, require exact restored positions
and verify the next gravity step against the CPU reference again.

This lane tested a planned loss signal and manual restart from saved positions.
The packed Graph and Deck consumer below also exercises a moving session after
Chrome loses its GPU process.

Run the prototype command in the archived source under
`captures/host-ownership-20261119-q8j4bm0p/` with its locked dependencies.

```sh
LAB_NATIVE_VISIBLE=1 VITE_LAB_HOST_OWNERSHIP=1 LAB_ARTIFACT_RUN=host-ownership-20261119-r1 pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/integrated-webgpu/host-ownership.test.ts
```

## M3 result

The 19 November 2026 check passed in visible Chrome 157 on Apple M3. Both
devices reported Apple WebGPU (`metal-3`, `fallback: false`) with luma
10.0.0-alpha.15. The graph marker moved from pixel 96 to 99 on the alternate
GPU buffer. The host marker at pixel 416 stayed visible through layout cleanup
and reconstruction on the same device. Tracked layout buffers fell from 30
(58,032 bytes) to zero while the host device remained usable.

The explicit device destruction delivered `destroyed`. The old layout
rejected further simulation work and released its remaining tracked buffers.
The replacement device restored all 128 position values exactly. The resumed
gravity step moved the graph marker from pixel 99 to 102 as predicted. Neither
device reported additional GPU errors.

The raw capture, declared protocol and frozen source are in
`captures/host-ownership-20261119-q8j4bm0p/`. The source archive SHA-256 is
`eada5cade749372c81eb8d3c9d8c5692319b50d8ec96e554e26c76271e2714b8`.

## Chrome GPU process loss during motion

Repeat the host swap, cleanup and checkpoint checks, then keep submitting
simulation and host draw work. Trigger Chrome's documented GPU process-loss
command against the test runner's isolated browser. Require a device loss
notification with reason `unknown`, rejection of further work on the old
device, release of the old buffers, and exact restoration and movement on
a new native device. The original explicit destruction lane stays separate.
[Chrome DevTools command](https://chromedevtools.github.io/devtools-protocol/tot/Browser/#method-crashGpuProcess)

Run this historical command in the archived source under
`captures/host-gpu-loss-m3-20261120-041300/` with its locked dependencies.

```sh
LAB_NATIVE_VISIBLE=1 VITE_LAB_HOST_OWNERSHIP=1 VITE_LAB_GPU_PROCESS_LOSS=1 \
  pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/integrated-webgpu/host-ownership.test.ts
```

Use a fresh source snapshot and artifact run. The replay is enabled only
in the test runner's own visible Chrome instance.

On M3, Chrome 157 delivered `unknown` after one moving frame was submitted
in the recovery lane. The old device rejected simulation work and its layout
buffers were released. Both devices reported native Apple Metal 3 WebGPU.
The new host restored all 128 position values exactly and moved the graph
marker from pixel 99 to 102 on the next gravity step. This is a manual host
restart from a checkpoint on luma 10.0.0-alpha.15.

The result is in `captures/host-gpu-loss-m3-20261120-041300/` with source
archive SHA-256
`ca5fde10b329fd92711ee2d8b6a8213eddc15c6fd7141580f199feef2ad690da`.

## Production dependency

The Lab and the workspace Graph and Deck Layers builds use luma.gl 10.0.0.
The workspace Deck integration uses `@deck.gl/core` 10.0.0-alpha.3. When
Graph and Deck share a device, both resolve the same luma core installation.
The recorded runs below identify the dependency versions they exercised.

### Recovery with the combined luma 10 preview

A clean app installed the Graph and Deck Layers `3.7.0-luma10.0` tarballs from
Lab commit `0d88fe70` with strict peers, Deck `10.0.0-alpha.3`, and one luma.gl
`10.0.0` core. The app moved two points and pinned one before reading a
65,536-point checkpoint. It called `device.destroy()` on its host-created
WebGPU device and received a `destroyed` loss notification. The old Graph
released its position buffer, and the host built a new Deck and Graph on a
distinct device for each ownership mode.

Both the layer-owned and app-owned Graph restored all position values bit for
bit, reused the saved camera, and restored the pin. Deck picked points `0` and
`1` and link `0` at the same pixels as before loss. Both ownership modes passed
in headless Chromium 151.0.7922.34 on the Apple `metal-3` adapter with
`fallback: false` and on SwiftShader. The browser and Deck reported no errors
during the four runs.

The fixture, replay commands, tarball digests, and browser receipts are in
`captures/packed-webgpu-recovery-0d88fe70.IUPYJ8/`. See `REPLAY.md` and the
mode-specific result files in that capture.

### Chrome default WebGPU availability

Repeat the two moving [viewer checks](#/viewer-comparison?section=doc-agent-recipe-fractional-styles-on-moving-geometry)
on M3 without the runner's `--enable-unsafe-webgpu` argument. Require the
non-fallback adapter, visible style comparisons and actual object picks.
Use the built production WebGL Graph as the paint control. This checks the
initialized backend and actual interaction on the stated Chrome build.

The replay passed in visible Chrome 157 on the native M3 Metal 3 adapter.
All eight style frames matched interior colors and point IDs. The test
kept the 993 boundary color differences and passed all eight pointer
checks on the crossing fixture. The historical production Deck check below
also exercised WebGL with `navigator.gpu` unavailable.
This initial browser scope covers Chrome on M3.

The native-flag replay is in `captures/default-chrome-m3-20261120-052344/`
with source archive SHA-256
`1c786d611d72fad0c8e76ab7274c9581fdbe756fe06a058b73431020a98e68be`
and production UMD SHA-256
`71f4cc54f0cf4912afead56d0ea865e85cb45078b44b378ae8cdae1360ef1f8d`.

To rerun against the workspace WebGL build, set `LAB_SOURCE_REVISION`,
`LAB_SOURCE_SNAPSHOT`, a fresh `LAB_ARTIFACT_RUN`, and `VITE_LAB_PRODUCTION_SHA256`
for that build before running the command.

```sh
LAB_NATIVE_VISIBLE=1 LAB_DEFAULT_GPU_FLAGS=1 VITE_LAB_MOTION_STYLES=1 \
  pnpm --filter @cosmos.gl/gpu-lab test:gpu src/experiments/viewer-comparison/motion-styles.test.ts
```

## Deck host on one luma family

The recorded isolated host test used Deck core `10.0.0-alpha.1` and pinned
luma core, graph, engine and shaders to `10.0.0-alpha.14`. A separate
resolution check confirmed that Deck and the Lab shared one installation.
[Deck prerelease](https://github.com/visgl/deck.gl/releases/tag/v10.0.0-alpha.1)

On the native M3 adapter in visible Chrome 157, a Deck layer drew a marker
from the Lab layout's current GPU buffer in Deck's render pass. Deck, the
layout and the layer used the same device object. The 512 × 256 offscreen
view used an orthographic camera. The GPU gravity step swapped the resident
buffer, and the projected pixels and asynchronous Deck pick still returned
point ID 0 after a camera change. The fixture has 32 slots, with one present
point and a separate green host marker.

Removing the layout layer let Deck continue drawing the host marker. The
old point disappeared from pixels and picks. Layout cleanup released all
tracked buffers, and finalizing Deck left the borrowed device usable. The
first attempt destroyed the layout before Deck applied the new layer list,
which left two draws referencing destroyed resources. The passing replay
waits for the layer finalization before destroying the layout.

The passing capture and dependency resolution are in
`captures/deck-host-m3-a2646e35/`, with source SHA-256
`4be39476cd0b4862dbc5c568532cc42cf36c5de7e521865645f481273527746d`.
The rejected removal order is in `captures/deck-host-m3-70318046/`, with
source SHA-256 `e604067f8f484864f3d32d1e6386e2acff4489ddc4b437fab4bb878ee7d4b44f`.

Replay this host proof with the archived alpha.14 pair. The packed consumer
checks below cover the full layer with straight links.

## Full production Graph and Deck control

The recorded pre-port control ran the shipped `Graph` and `CosmosGraphLayer`
together on a shared luma 9.3 device. It checked drawing, picking, ownership,
and teardown with WebGPU unavailable. After Chrome lost its GPU process, the
test restored the checkpoint in a new Deck instance and checked the same
picks.

Run the same recovery check against the current workspace packages from the
repository root.

```sh
LAB_NATIVE_VISIBLE=1 VITE_LAB_GPU_PROCESS_LOSS=1 VITE_LAB_NATIVE_PRODUCTION_HOST=1 \
  pnpm test test/webgl/deck-host-state.test.ts -t 'restores the native production Graph'
```

The M3 replay passed on visible Chrome 157, luma 9.3.6 and deck.gl 9.3.10.
The original and replacement hosts reported native Apple M3 ANGLE Metal
WebGL 2. A trusted `webglcontextlost` event accompanied the luma loss
notification. That luma version labels the WebGL notification `destroyed`.
The team-owned test browser's GPU process triggered the event while the
graph was stepping. Finalizing Deck released the original Graph. The new
Deck restored all coordinates and picked point 0 and link 0 on the same
borrowed-device contract. This path starts and recovers with the WebGPU
API hidden.

The result is in `captures/production-deck-loss-m3-20261120-045119/` with
source archive SHA-256
`5d2f9e3642e8f7d2ac5500472e4754c34c0f3687a4fb7e57ae74f09f9570df44`.
An earlier run in `captures/production-deck-loss-m3-20261120-044550/` checked
the event before its listener ran. The passing replay waits for both the
browser event and the luma loss promise.

### Replay the isolated Deck test

The archived source includes the exact manifests and lockfile. Extract it
into a temporary directory, install that workspace with
`pnpm --filter @cosmos.gl/gpu-lab... install --frozen-lockfile --ignore-scripts`,
and set a new `LAB_ARTIFACT_RUN`, the base commit in `LAB_SOURCE_REVISION`
and the absolute archive path in `LAB_SOURCE_SNAPSHOT`.

```sh
LAB_DECK_HOST=1 LAB_NATIVE_VISIBLE=1 pnpm --filter @cosmos.gl/gpu-lab test:gpu
```

## Packed WebGPU Graph and CosmosGraphLayer

The recorded app installed local tarballs of `@cosmos.gl/graph` and
`@cosmos.gl/deck-layers`, both version 3.6.0. Deck core 10.0.0-alpha.1
shared luma core 10.0.0-alpha.14 with both candidates. The app built with
strict TypeScript 5.9.3 and Vite 6.4.3, with `skipLibCheck` enabled for the
upstream declaration files.

On 24 November 2026, visible Chrome 158.0.8127.37 on Apple M3 reported
Apple WebGPU, `metal-3`, with `fallback: false`. Both ownership modes drew
the expected red and green point interiors, blue link midpoint and black
background at 320 × 192 and 512 × 320 CSS pixels at pixel ratio 1.
Deck's `pickObjectAsync` returned point indices 0 and 1, link index 0,
and a background miss. After resize the first point's old location was black
and returned no pick.

| Ownership | Pick payload | After removing the layer |
| --- | --- | --- |
| Layer creates Graph and loads object arrays | Original point and link records | Graph became unready and released its position buffer. |
| Application supplies Graph with typed arrays | Element type and index | Graph remained ready. Moving point 1 to (1090, 1040) returned those coordinates on readback. |

After removal the canvas cleared and Deck returned no hits in either mode.
After Graph and Deck teardown, a buffer on the borrowed device returned all
four bytes the app wrote. The first run drew correctly but picked nothing.
Deck 10 supplied the layer ID in `blendConstant[3]`. Forwarding that value
to the Graph pick shader restored the point and link hits.

On 25 November the app-supplied graph showed only the link on a Retina
display. Deck drew into a canvas with one backing pixel per CSS pixel, while
the Graph used the display ratio of two to shade each point. Deck now passes
its actual pixel ratio to the Graph on every draw and pick. A repeat on M3
checked both ownership modes at display ratios 1 and 2 with the canvas ratio
fixed at 1. Both point centers and the link matched their exact colors on
first paint and after resize. All picks and teardown checks passed in all
four cases. The capture is in `captures/packed-deck-retina-m3-20261125/`.

To replay the archived WebGPU-only candidate, build both tarballs and the app
from the repository root.

```sh
sh scripts/prepare-packed-webgpu-deck.sh
```

The script prints the clean app directory, the native Chrome verification
command and the command to open the app. The browser check emits JSON with the
adapter, Chrome version, tarball hashes, pixel samples, picks and teardown
results. The M3 replay is in `captures/packed-deck-m3-20261124/results.json`.
The fixture at `d0ff27ed` covers one orthographic view and a paused two-point graph.

### Recovering a moving Deck session

On M3, the packed app restored a moving two-point graph from its last completed
checkpoint. The host had moved one endpoint, pinned and selected the other,
changed the spring strength, and panned, zoomed and resized the view. The
verifier then stopped the GPU process in its own Chrome instance. The host
received a device-loss notification with reason `unknown` and rebuilt Deck and
the graph on a fresh native device in the same page.

Both layer-owned and app-supplied graphs restored the exact saved coordinates,
camera, viewport, pin and highlighted point. On the first restored draw, the
selected pin was red, the other point yellow and the link blue. Deck picked
both points and the link and returned no hit on the background. On the first
resumed tick the simulation reported exactly the same cooling value as the
uninterrupted session at that tick. The free point moved while the pin stayed
fixed. Paint and picking passed again after resize, and the replacement device
remained usable after teardown.

The application retains the graph records and reads the checkpoint before loss.
Motion resumes at that snapshot, so the interval between checkpoints determines
how much recent motion can be lost. The original Chrome GPU-process loss test used two points and one link.

The same packed-app verifier runs the four normal ownership and display-ratio
cases and both recovery cases. The M3 run is in
`captures/packed-deck-recovery-m3-N6YbONc6/results.json`.


### Checkpointing 65,536 points

The recorded app installed local Graph and Deck Layers 3.6.1 tarballs
with Deck 10.0.0-alpha.1 and luma 10.0.0-alpha.14. The larger fixture contains
65,536 points and 32,768 springs. The CPU checkpoint stores 524,288
bytes of Float32 XY coordinates as a JavaScript array. It also saves the camera, viewport, pins, selected IDs,
spring strength, cooling and running state. Both ownership modes reproduced
every coordinate and the first resumed cooling value. Deck returned the
original picks before and after resize and the supplied device remained usable
after teardown. The first 65,536-point capture recorded these checkpoint and
remount times for one run of each owner.

| Browser on the M3 host | Loss exercised | Checkpoint, layer / app (ms) | Remount through restored state, layer / app (ms) |
| --- | --- | ---: | ---: |
| Chrome 158, Apple Metal | Test browser's GPU process crash | 8.8 / 9.1 | 211 / 224 |
| Firefox 153, non-fallback, adapter name unavailable | Explicit destruction of the test device | 34 / 47 | 198 / 187 |
| Safari 26.5.2, Apple | Explicit destruction of the test device | 9 / 10 | 85 / 93 |
| WebKit 26.5, Apple | Explicit destruction of the test device | 11 / 11 | 124 / 107 |
| Chrome 158, SwiftShader | Test browser's GPU process crash | 3,359 / 2,731 | 5,442 / 4,532 |

The verifier checked the camera and first rendered pixels separately. Firefox
and WebKit both delivered the device-loss notification and restored the
session on a new device. Installed Safari ran the same packed app in a
localhost page. It sampled
the canvas and picked the scene at the initial, resized, restored, resumed
and removed stages. All 40 colors and 40 picks matched across the two
ownership modes. Its display was 2× and its canvas used one backing pixel
per CSS pixel. Additional physical GPU families need their own runs.

Replay the same checks against the archived candidate from the repository root.
The preparation script prints the temporary application directory to use for
each command.

```sh
sh scripts/prepare-packed-webgpu-deck.sh
node scripts/check-packed-webgpu-deck.mjs "$app_dir" --points 65536
node scripts/check-packed-webgpu-deck.mjs "$app_dir" --browser firefox --points 65536
node scripts/check-packed-webgpu-deck.mjs "$app_dir" --browser webkit --points 65536
node scripts/check-packed-webgpu-deck.mjs "$app_dir" --swiftshader --points 65536
```

On a second physical machine, add `--adapter-vendor nvidia` (or its actual
vendor) to the native Chrome command. The script checks the standalone Graph
and each device before and after recovery. A browser that withholds the GPU
vendor can still exercise ownership and recovery. Use a browser that reports
the vendor for the hardware qualification.

The local capture `captures/packed-deck-milestone-20261126/` retains the
application, both tarballs, browser reports and the original Firefox compile
error. Browser and adapter details and the SHA-256 of each tarball are in
each report.

### Rechecking the packages after the engine changes

At `7f807e49`, a clean TypeScript application installed both packages from
local tarballs, with one copy of luma core. All 72 shared Graph Storybook
TypeScript files compiled against the installed WebGPU declaration and the
WebGL distribution declaration. The app also passed its own typecheck and
production build.

On the M3 host, Chrome 158, Firefox 153, Playwright WebKit 26.5 and
Chrome 158 on SwiftShader passed drawing, point and link picking,
background misses, resize and teardown for both owners at display ratios
1 and 2. Installed Safari 26.5.2 passed the same ownership checks at its
native 2× display ratio. Both owners recovered on every browser and adapter.
All 65,536 point positions, the camera, pin and selected ID matched the
checkpoint. The first resumed cooling value matched the uninterrupted
session at the same tick. Chrome exercised a GPU-process
crash in each fresh test process. Firefox, WebKit and Safari exercised
explicit destruction of the test device.

The local capture `captures/packed-deck-final-20261126-FcFbxf/` contains
the tarballs, consumer, declaration check and per-browser reports. Its
Graph SHA-256 is `071a239639cc9804c39a096a070105ce9ae73424e385e1966bec28464b3b8932`.
Its Deck Layers SHA-256 is `b4ea371f4f3074da8a4fe0bf0c20396dd8b994c4ba7f1adc33dc5d7f855c341b`.

### Standalone and Deck archives at the subviewport fix

A clean TypeScript app installed the Graph and Deck archives built from signed
revision `e8fa6c3b` with Deck 10.0.0-alpha.1 and one luma core 10.0.0-alpha.14.
All 72 shared Graph story TypeScript files compiled against both the installed
WebGPU declaration and the WebGL distribution declaration. The page loading
only `dist/index.min.js` painted red point 0, green point 1 and blue link 0.
Clicks returned all three IDs plus a background miss, and teardown removed
the canvas.

Chrome 158, Firefox 153, Playwright WebKit 26.5, installed Safari 26.5.2 and
Chrome on SwiftShader passed the standalone check and both Deck ownership
cases. On each, both 65,536-point sessions recovered every coordinate, the
camera, selection, pin and next cooling value. Resize moved drawing and
picking to the new sites. Removing a layer released its owned graph, while
the app-supplied graph still accepted edits. The shared device remained
usable. Chrome and WebKit identified Apple hardware, as did retail Safari,
which ran at its native 2× display ratio. Firefox withheld the vendor.

The GPU Lab capture `captures/signed-graph-deck-release-xr98e9r4/` preserves
the clean build, tarballs and individual reports. The Graph archive SHA-256
is `10aea9a7edefc19a21cfe4c5c43023c4b3f55bf9d1da5c9645ee0098ec962217`.
The Deck archive SHA-256 is
`88701ff882f934d0a37d5b772cc0eef7e17639eaaec7c22c5950b376878eaca7`.

### Recovery with the signed picking and camera changes

At `12c2b599`, all ten 65,536-point sessions restored their saved positions,
camera, selection and pin. With either owner, the first resumed tick produced
the uninterrupted cooling value of 0.44752006671965644. The packed app drew
and picked the resized graph, released the layer-owned graph and could still
edit the app-supplied graph after layer removal. The standalone script also
passed all four paint and pick probes and removed its canvas on teardown.

Chrome 158 on Apple Metal and SwiftShader exercised GPU-process loss. Firefox
153, WebKit 26.5 and installed Safari 26.5.2 exercised device destruction.
The four automated lanes checked 1× and 2× display ratios. Installed Safari
ran at its native 2×. Firefox withheld its adapter vendor. These checks ran
on the M3 host.

The clean app used Deck 10.0.0-alpha.1 and one luma core 10.0.0-alpha.14.
Every file in either tarball matched its installed copy. All 72 shared Graph
story sources compiled against the installed declaration and the WebGL
reference declaration. The source revision, tarballs and browser reports
are in `captures/signed-graph-deck-12c2b599-odsn6xvz/`. The Graph archive
SHA-256 is `2b79f877177f70369f88cc6cc528bb0811fd3c120bfa652fc7210c476781a3c2`.
The Deck archive has the same SHA-256 as the subviewport build above.

### Recovery after the selection scheduling change

At `951ec4d7`, the clean consumer installed Graph archive
`098f54c99f31b3b54421a2e9eb7d26f437e7b37e44fe38f3cf0e68519472aeb2`.
The installed standalone script matched the new build
(`6a6f1cebf0803009994fedbf52b2d2d7640ac1dfac545c4af104ff41adb2888a`).
The Deck archive was byte-identical to the previous qualified pair.
All 72 shared Graph story TypeScript files compiled against each engine's
declarations.

All ten 65,536-point sessions restored every coordinate, selection, pin,
camera and the next cooling value. Chrome 158 on Apple Metal 3 and SwiftShader
recovered from a GPU-process crash. Firefox 153, WebKit 26.5 and installed
Safari 26.5.2 recovered from device destruction. WebKit and Safari reported
Apple adapters. Firefox withheld the vendor. All five drew, picked and
resized both graphs. Removing the layer released its own graph and left
the app-supplied graph usable. The standalone script picked both points,
the link and background. The four automated lanes
checked 1× and 2×, and installed Safari matched all 40 color and 40 pick
probes at its native 2× display ratio.

### Recovery after the config callback and Deck drag fixes

At `78f957f7`, each browser and adapter configuration recovered a layer-owned and an app-supplied graph. All ten sessions restored the 65,536-point checkpoint and resumed at the expected cooling value. Chrome 158 on M3 and SwiftShader recovered from GPU-process loss. Firefox 153, WebKit 26.5 and installed Safari 26.5.2 recovered after device destruction. The four automated lanes drew, picked, resized and removed both owners at 1× and 2×. Installed Safari matched all 40 color and 40 pick probes at 2×.

The clean app installed Graph archive `4074f410` and Deck archive `d2d9b440`. All 72 shared story sources compiled against the installed WebGPU Graph and frozen WebGL Graph declarations. The standalone script (`754a02b6`) picked both points, the link and the background on each lane. A second install from the copied archives and lockfile built offline. The complete archive digests, browser reports and verified summary are in `captures/signed-graph-deck-78f957f7-jo49x0fh/`.

### Replay the same archives on a second physical GPU

The portable archive `captures/second-gpu-handoff-c418e90a/cosmos-webgpu-c418e90a-v2.tar.gz` includes the source commit, the Graph and Deck packages, both engines, and the Roads and YouTube fixtures. Check its adjacent SHA-256 file and follow the enclosed README. Run `rectangles-correctness` for the release snapshots, `rectangles` for timing and `rectangles-webgl-blocking` for the separate synchronous control. The showcase report identifies the WebGL renderer from the context that drew the graph and records the WebGPU device’s storage limit.

For a replay from an existing checkout, use a fresh checkout of `c418e90a` with its locked workspace dependencies and native Chrome installed. Copy the complete `signed-graph-deck-c418e90a-7np86iv8` directory into the Lab's `captures/`. Copy the prepared `youtube-million.bin` into `captures/fixtures/`. The capture includes the consumer source, lockfile, both public tarballs, both standalone scripts and the four SHA-256 digests in `source.json`. Run from the repository root and set `vendor` to the vendor observed on the second machine.

```sh
set -eu
lab=experiments/cosmos-gpu-lab
run=signed-graph-deck-c418e90a-7np86iv8
pair="$PWD/$lab/captures/$run"
vendor=nvidia
app=$(mktemp -d)

(cd "$pair" && node -e 'const fs = require("node:fs"), { createHash } = require("node:crypto");
  for (const [file, digest] of Object.entries(require("./source.json").sha256))
    require("node:assert/strict").equal(createHash("sha256").update(fs.readFileSync(file)).digest("hex"), digest, file)' &&
  cp graph.tgz deck-layers.tgz package-lock.json package.json main.ts contracts.ts index.html tsconfig.json "$app/")
npm --prefix "$app" ci --ignore-scripts --no-audit --no-fund
cmp "$pair/webgpu.js" "$app/node_modules/@cosmos.gl/graph/dist/index.min.js"
mkdir -p "$app/public/standalone" dist experiments/graph-webgpu/dist
cp "$pair/dist/standalone/index.html" "$app/public/standalone/index.html"
cp "$pair/webgpu.js" "$app/public/standalone/index.min.js"
cp "$pair/webgl.js" dist/index.min.js
cp "$pair/webgpu.js" experiments/graph-webgpu/dist/index.min.js
npm --prefix "$app" run build

status=0
node scripts/check-packed-webgpu-deck.mjs "$app" --points 65536 --adapter-vendor "$vendor" > "$app/recovery.json" || status=1
force() { node "$lab/scripts/packaged-force-benchmark.mjs" --points 1000000 --bundles "$run" --adapter-vendor "$vendor" "$@"; }
force --layout --composed || status=1
force --matched-ticks || status=1
force || status=1
youtube() { node "$lab/scripts/public-graph-youtube.mjs" --webgl-bundle "$pair/webgl.js" --webgpu-bundle "$pair/webgpu.js" --adapter-vendor "$vendor" "$@"; }
youtube --lasso --mode correctness --release-ticks 10,26,40,54 || status=1
youtube --mode correctness || status=1
youtube --mode timing || status=1
youtube 1000000 --engine webgl --mode blocking || status=1
test "$status" -eq 0
```

Run the browser commands one at a time in the foreground. The force trials collect fresh WebGL controls on this machine. Inspect each topology’s `calibration.json` and `comparison.json` for the relative timing verdicts. A timing command can finish successfully with a metric outside its allowance or controls too variable to assess it. [Force checks](#/production-forces?section=doc-scale-method)

The lasso and rectangle correctness runs check all selected IDs and all 1,000 label positions against a snapshot at release on both graph sizes. The timing run measures the ordinary rectangle workflow without copying the full layout. The final million-point WebGL run uses synchronous reads to diagnose any asynchronous timeout. Each run saves its own report and the final shell status retains command failures. Keep the new `recovery.json` and generated Lab captures alongside the machine’s browser and adapter details. [YouTube checks](#/production-graph-api?section=doc-youtube-selection)
