On million-point YouTube, drawing the links alone took 327 ms on WebGL and 224 ms on WebGPU. The points alone took about 8 and 9 ms. On dense communities, WebGPU drew the links faster and the points slower than WebGL in both engine orders. Drawing them together took about 40 ms on either engine.

```example
drawTimings
```

## What shows through the points

On dense communities, the links alone painted about 131,100 pixels. With the points on top, only 13 pixels differed from the points-only image in every session. Those links still took 20–22 ms to draw alone on WebGPU and 25–27 ms on WebGL.

On YouTube the links alone colored all 2,079,604 canvas pixels. Adding links behind the points changed about 753,380 pixels in the final image. Drawing both layers in the host pass took 333 ms on WebGL and 231 ms on WebGPU. The ordinary paused frame took 333 ms and 214 ms, respectively, and produced the same pixels as the host pass within each engine. These times are the means of the two session medians.

## What each draw measures

For each graph, WebGL advances the layout to tick 16. Both packages receive that complete position array and draw while paused. For the three charts, the caller clears the canvas and passes the requested layers to `drawToRenderPass`. Timing covers opening the pass, drawing, submitting and waiting for GPU completion. Position reads and image checks happen outside the timer.

The “Ordinary paused frame” row times `renderOneFrame()` on the same canvas. In this path WebGPU owns the depth buffer and can mark pixels covered by opaque points to skip shading solid links behind them. The empty GPU completion wait shows the observation cost on each engine.

Both engine orders are shown. Each mode has four warm-up draws and 12 timed draws per session. Bar length is the mean of the two session medians (p50) or the two session p95s, with the range printed beside it. With 12 samples, a session’s p95 is its slowest draw. Each mode includes its own render pass and completion wait, so adding the isolated durations can give a different time from drawing both together.

For the cost of simulation and the interval between completed moving frames, see the [packaged frame timings](#/production-forces?section=doc-package-timings).
