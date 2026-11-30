# Moving graph interaction on M3

These earlier WebGPU studies explain the demo's drawing, scheduling and
repulsion settings. They compared dense communities and a high-degree hub
at one million points, with a 33 ms reference for steady frame intervals
and 50 ms for clicks. They used native Apple WebGPU in visible Chrome 157.
For migration timings, see the
[packaged moving-click comparison](#/production-forces?section=doc-scale-timing)
and the [Performance report](#/performance).

## Native M3 findings

### Requesting the next frame early

Four million-point lanes completed on native Apple Metal 3 WebGPU in visible
Chrome 157 with luma 10.0.0-alpha.15. Both paths used Reduced drawing, with one
tick in flight. Each pick returned the expected ID and visible highlight.

| Workload | Frame p95, after fence → early request | Intervals ≤33 ms | Worst pick |
| --- | ---: | ---: | ---: |
| Dense | 50.1 → 34.2 ms | 18/48 → 11/48 | 44.7 → 44.3 ms |
| Hub | 50.0 → 50.0 ms | 9/48 → 10/48 | 40.3 → 39.8 ms |

The early request missed the frame gate on both graphs. It skipped 48 dense
and 51 hub callbacks during the steady samples while earlier work was still
in flight. Interaction interval p95 was 67.3–83.4 ms across the four lanes.
The first synchronized frame took 305–452 ms from Run, including static data
generation. An in-capacity replacement from 999,990 to 999,989 links took
235–255 ms to reach the next animation opportunity with the update. Peak
sampled luma allocation was 189.5 MiB. The startup and update timings cover
this Lab viewer and its basic styles.

| Workload | Simulation GPU median, after fence → early | Drawing GPU median | GPU total median | Idle after fence, p95 |
| --- | ---: | ---: | ---: | ---: |
| Dense | 12.33 → 12.56 ms | 13.65 → 13.62 ms | 25.86 → 26.18 ms | 9.7 → 6.1 ms |
| Hub | 15.55 → 15.68 ms | 13.60 → 13.43 ms | 29.13 → 29.12 ms | 17.4 → 17.0 ms |

These split-pass diagnostics include the GPU stages and the complete draw.
The hub springs took about 5.92 ms versus 2.42–2.46 ms for dense. Drawing
was the largest single stage. The early request can reduce wake-up gaps but
still leaves more GPU work than fits in a single refresh interval. Keep the
existing scheduling in the demo for now.

Captures are in `captures/resident-pacing-m3-20261120-035249/` and
`captures/resident-pacing-profile-m3-20261120-035334/`. Both refer to the first
directory's exact source archive with SHA-256
`199432406a8c93cabcecb9861f713b52f2f905a78dcfbad59e498847b3ce5408`.
The smaller viewer's [68.2 and 100.4 ms pick stalls](#/pilot-viewer?section=doc-findings)
remain recorded for that workload.

### Depth-tested links

On the same M3, depth tested links matched every pixel in the frozen
comparisons at DPR 1 and 2, at Fit and 3×. The moving run kept exact pick IDs
and all 32 picks met 50 ms. Median profiled drawing went from 13.51 to 12.61 ms
in the dense graph and from 13.45 to 12.47 ms in the hub graph. Peak sampled
GPU allocation went from 189.5 to 191.5 MiB. In the uninstrumented run, just
21 of 48 dense and 11 of 48 hub candidate intervals met 33 ms. Both p95s
remained around 50 ms. The demo keeps its current draw path.

The pixel checks are in `captures/resident-depth-frozen-m3-20261120-035717/`.
The moving and profile runs are in `captures/resident-depth-moving-m3-0-20261120-035817/`
and `captures/resident-depth-moving-m3-1-20261120-035833/`. The source archive
in the first folder has SHA-256
`b540b882478b4b9d8ee852e0f5d2913f23a1ae139c40bd2fd54cfdf190341ccb`.

### Sharing distant pushes at six levels

Adding the 128 × 128 and 256 × 256 fields cut median GPU repulsion from
6.58 to 4.70 ms for dense and 6.49 to 4.70 ms for hubs. Building the
additional fields added under 0.1 ms. Draw remained the largest GPU stage
at about 13–14 ms. Peak sampled allocation increased from 189.5 to 192.0 MiB.

| Workload | Frame p95, four → six levels | Intervals ≤33 ms | Worst pick |
| --- | ---: | ---: | ---: |
| Dense | 50.9 → 50.0 ms | 19/48 → 21/48 | 45.8 → 48.2 ms |
| Hub | 50.0 → 50.0 ms | 8/48 → 14/48 | 40.9 → 42.8 ms |

All 32 picks returned exact IDs and met 50 ms. Both workloads missed the
frame gate. In the separate 200-tick layout replay, the maximum one-tick
sampled displacement between variants projected to 0.32 backing pixels in
both layouts. At tick 200 the sampled p95 drift was 1.85 pixels for dense
and 1.52 for hubs. The density histograms differed by under 0.2%.
Both variants kept valid positions, fixed points and presence flags.
The projection uses the Fit scale and the target canvas height. It describes
world positions at checkpoints. Moving visibility at higher zoom remains open.
The demo keeps four shared levels.

The layout capture and exact source are in
`captures/resident-deep-field-m3-20261120-050554/`, with SHA-256
`bf9a8153535e3dee0a79ff529af8a7be4540106de8f9c71b107d22c70ca9e069`.
The same run name with suffix `-timing-0` contains the visible-browser frame
and click lanes. The `-timing-1` run contains the split GPU timings. All used
native Apple Metal 3, visible Chrome 157 and luma 10.0.0-alpha.15.

### Reduced drawing replay

```result-chart
{
  "title": "Reduced drawing brought the slowest pick below the target",
  "context": "Slowest of eight picks per mode · Million-point hub graph on Apple M3",
  "unit": "ms",
  "bars": [["Standard drawing",80.5],["Reduced drawing",43.4]],
  "reference": {"value":50,"label":"50 ms target","upperLimit":true}
}
```

The matched one-million-point replay compared Standard and Reduced drawing
on the full 961 × 541 CSS canvas at DPR 2. Both used Four corners, the
fixed camera at startup, and the same trusted pan, wheel and click sequence.

| Workload | Median frame interval | Picks within 50 ms | Slowest pick |
| --- | ---: | ---: | ---: |
| Dense | 50.0 → 33.3 ms | 1/8 → 8/8 | 62.9 → 44.5 ms |
| Hub | 50.0 → 33.3 ms | 0/8 → 8/8 | 80.5 → 43.4 ms |

All picked IDs matched the expected results. Each candidate pick used the
cached scene to paint its highlight. Only 18/48 dense and 10/48 hub steady
intervals met 33 ms, with p95 near 50 ms. Peak sampled luma allocation rose
from 154.3 to 189.5 MiB. This is one session with opaque points and basic links.
The results and exact source are in `captures/resident-coverage-m3-cf134e46/`.
[Drawing and pixel checks](#/million-graph?section=doc-draw-cost)
