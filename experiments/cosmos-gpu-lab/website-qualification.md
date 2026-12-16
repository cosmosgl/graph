# Packed Graph website qualification

The Lab checks whether an installed Graph package draws the Roads dataset and
the 10 Million Points benchmark on the requested renderer. The public website
matches `main`. The replay builds a scratch copy and applies the Lab adapter there.

## Replay against the restored website

Use the repository's installed dependencies and a Playwright-supported Chrome
with WebGL2 and WebGPU. Set `WEBGL_GRAPH` and `WEBGPU_GRAPH` to the directories
of the installed `@cosmos.gl/graph` packages to exercise. Both may point to the
same installed package when it supports both backends. The builder imports the
installed ESM entry and records its path, version, and hash in
`replay-package.json`. The browser check verifies the actual rendering backend.
[Replay builder](scripts/build-website-replay.mjs) · [Browser check](scripts/check-website-replay.mjs)

From the repository root, build into a fresh directory and run the small Roads
fixture and the one-million-point preset on both renderers.

```sh
lab=experiments/cosmos-gpu-lab
work=$(mktemp -d)
node "$lab/scripts/build-website-replay.mjs" website "$WEBGL_GRAPH" webgl "$work/webgl" --smoke
node "$lab/scripts/build-website-replay.mjs" website "$WEBGPU_GRAPH" webgpu "$work/webgpu" --smoke
for renderer in webgl webgpu; do
  node "$lab/scripts/check-website-replay.mjs" "$work/$renderer" roads "$work/$renderer-roads"
  node "$lab/scripts/check-website-replay.mjs" "$work/$renderer" stress "$work/$renderer-stress"
done
```

Roads checks the first completed draw and the uploaded point and link counts.
The stress check waits for GPU completion and verifies one WebGL2 point vertex
per point or one four-vertex WebGPU instance per point. For the full replay, omit
`--smoke` and pass `--roads "$ROADS_DATASET"` to the Roads check. The original
compressed Roads fixture has SHA-256
`c6039f43346347f44b50b18440372facec8a56603ddb403808ac9e07cecb585c`.
Stress uses the ten-million-point preset in that build. On the WebGPU stress
check, add `--expect-limit` to test the early capacity error using an actual
128 MiB device grant. The check verifies that the worker and drawing stay idle
when the required position buffer exceeds the grant. Add `--limit` to a WebGPU
Roads check to verify the draw with the same 128 MiB grant.

## Historical results

The results below were recorded before the public website was restored. They
describe the archived builds and hardware. The small-fixture and one-million-point
commands above can be run independently against another installed package.

Earlier Apple M3 checks drew all 1,000,000 points with each installed package.
WebGL drew one vertex per point in one draw. WebGPU drew 1,000,000 instances of
four vertices in one draw. The FPS counter used completed frames. The WebGPU
page showed **Unavailable** for GPU draw time. A seven-point, four-link
dataset also passed its first-draw and canvas-cleanup checks.

Both packages rendered the home galaxy (48,000 points), Worm (10,000),
Lorenz (38,000), Point Collisions (50,000), and Knowledge Network (5,570
from the bundled arXiv dataset). All four example pages accepted zoom and fit.

### Full-size Roads and 10 Million Points

The website at `c418e90a5c16d22a3faee408cf266cc7f6a4571b` ran on Apple M3
in Chrome 158.0.8127.37. Chrome reported the Apple M3 ANGLE Metal renderer
for WebGL2 and a non-fallback Apple adapter for WebGPU. The package pair was
versioned 3.6.1 in this cutover rehearsal. SHA-256 identifiers recorded by the run
are below.

| Artifact | SHA-256 |
| --- | --- |
| Graph archive | `47f664b3f83de2d132b538e7d0f9e28aabced90a1329f256778aa2390c7a6dd2` |
| Deck Layers archive | `d2d9b4406b75ee761a23ab56aa1bfe66942e7e219ce59daa3ca05f2c49a5b184` |
| WebGL control ESM | `c20499a723b709d9583d089c6fe94b6245a3a0bbecf84608adb5f528c7a2fcde` |
| WebGL control standalone | `74a216a70550c0a990b2e113e7638086ec4099ef172e0704dc5b3d7692c8813e` |
| Packed Graph ESM | `f451a9749fbe78527c3862632f0032fc1eea4e5e6d5e508584695153c9b6d57c` |
| Packed Graph standalone | `2bb220463b12f7a8b495df33cb169946fef131ffb0f5a1d744055be9c20e1969` |

| Example | WebGL2 | WebGPU, 160,000,000-byte Graph-owned grant | WebGPU, 128 MiB device grant |
| --- | --- | --- | --- |
| California–Nevada Roads | Completed draw of 1,890,815 points and 2,315,222 links | Completed draw of the same counts | Completed draw of the same counts |
| 10 Million Points | 10,000,000 point vertices in one draw | 10,000,000 four-vertex instances in one draw | Reported the 160,000,000-byte requirement before generating points |

The earlier WebGPU build (`754a02b6`) needed 181,518,240 bytes to repeat the
same Roads point style. Storing the common style once let Roads draw within
128 MiB. The initial Roads canvas reproduced every pixel from the earlier
256 MiB diagnostic. Against WebGL, 583,186 of 585,000 raw canvas pixels
matched exactly. All 190 pixels differing by more than two channel levels fell
in neighborhoods that varied by at least 13 levels in both engines. At a
foreground threshold of more than two levels from the background, six pixels
changed foreground membership. Each was within one device pixel of
foreground in the other engine. At a threshold of 64, the maximum distance
was two pixels.

Both Roads grants passed zoom, fit, and trusted clicks. Clicking the midpoint
of link 38,695 returned that link. Setting point 31,459 to an opaque red 48 px
circle changed a nearby click from point 31,462 to 31,459. Clearing the
override restored the original ID and every pixel of the unedited view.

In the ten-million-point scene, 989,575 of 990,000 raw canvas pixels matched
WebGL exactly, with a maximum channel difference of four. Both packages zoomed,
fit, and released the data. Rectangle and lasso queries returned the expected
IDs across the first native compute row (3,333,376) and the 128 MiB record
boundary (8,388,608). Five tracked IDs, including 9,999,999, matched the
generated positions exactly.

The 128 MiB lane used the same M3. The harness made an above-limit device
request fail and verified the actual fallback `GPUDevice.limits`. The
million-point and larger workloads on a second physical GPU remain open.

### Local captures

Under the Lab's ignored `captures/` directory, the six reports, raw and
composited images, histograms, and edge coordinates are in
`full-site-capacity-20261126/signed-c418e90a/`. Use the parent
`full-site-capacity-20261126/README.md` and the recorded revision or archived
source for the original interaction, selection, tracking, and pixel checks.
The package hashes and clean consumer are in
`signed-graph-deck-c418e90a-7np86iv8/`. The earlier million-point and
small-dataset capture is in `website-packed-12c2b599/`.
