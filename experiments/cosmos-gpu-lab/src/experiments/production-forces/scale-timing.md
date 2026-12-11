## First-click feedback on the capacity build

The packaged Graph from `c418e90a` returned visible feedback for the first
trusted click at tick 58 within the predeclared WebGL allowance in both
engine orders on M3. Both fixtures had one million point slots and 999,990
links. Each pair of numbers below gives the WebGL-first trial followed by
the WebGPU-first trial.

| First click to visible feedback | WebGL (ms) | WebGPU (ms) | Relative result |
| --- | ---: | ---: | --- |
| Dense, fixed tick 58 | 15.0 / 13.6 | 16.1 / 14.6 | Within 4.16 ms in both orders |
| Hubs, fixed tick 58 | 15.5 / 14.4 | 14.9 / 15.6 | Within 4.17 ms in both orders |
| Dense, simulation running | 1,084.2 / 1,805.6 | 215.6 / 229.9 | WebGL controls varied beyond the limit |
| Hubs, simulation running | 1,003.4 / 1,822.7 | 201.3 / 184.2 | Paired WebGL results drifted beyond the limit |

With the simulation running, WebGPU delivered the first click callback
at tick 59, and WebGL at ticks 63–64. These measurements include the work
already in the GPU queue when the user clicked. In the four moving WebGPU
trials, 175.9–227.2 ms elapsed before the first click callback and
2.7–15.5 ms from the callback to visible feedback. The fixed-tick run keeps
the simulation stationary through the callback and feedback. The original
timing rules also leave relative frame and click p95 unassessed for both
topologies. All 288 trusted clicks returned the requested ID or background.
Every trial completed the edits and resize, retained the pins and released
all tracked GPU allocations.

The package digests, two WebGL controls per topology and scheduling mode,
individual events, and per-metric verdicts are in
`captures/qualify-capacity-olaz2sw6/timing-summary.json`.
[Method and thresholds](#/production-forces?section=doc-scale-method)

## Original fixed-tick release comparison

The clean tarball from `12c2b599` (`c7c523be`) and the WebGL control (`74a216a7`) ran the original dense and hub fixtures. Both WebGPU first clicks now produced visible feedback within one display interval in each engine order. The hub passed the 4.175 ms relative allowance in both orders. The dense result remains **unassessed** because the paired outcomes disagreed.

| First trusted click at tick 58 | WebGL callback | WebGPU callback | WebGL visible | WebGPU visible | Relative result |
| --- | ---: | ---: | ---: | ---: | --- |
| Dense, WebGL first | 6.5 ms | 9.5 ms | 8.2 ms | 14.2 ms | 6.0 ms over WebGL |
| Dense, WebGPU first | 7.9 ms | 7.8 ms | 15.5 ms | 14.4 ms | Within allowance |
| Hub, WebGL first | 12.5 ms | 9.2 ms | 15.7 ms | 14.8 ms | Within allowance |
| Hub, WebGPU first | 12.3 ms | 8.3 ms | 12.5 ms | 14.3 ms | Within allowance |

In the first dense order, 3.0 ms of the 6.0 ms difference elapsed before the callback and 3.0 ms between callback and visible feedback. The second dense order reversed the end-to-end result. All 144 trusted clicks, ordered endpoints, fixed points, absence and public edits passed. Peak tracked allocation was 418.6 MiB on WebGL and 273.2 MiB on WebGPU, and every device released its tracked allocations. Resize passed on both topologies, as did dense topology updates. The steady frame and click p95 comparisons remained unassessed because paired WebGL results drifted. All predeclared metrics, original inputs, controls, orders and package hashes are in `captures/packaged-force-timing-2026-11-26T13-08-14-368Z/`.

In the corresponding moving runs with the same package pair, all 144 trusted clicks also returned the intended point or background.
