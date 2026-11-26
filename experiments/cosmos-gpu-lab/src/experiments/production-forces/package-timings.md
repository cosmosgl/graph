Choose a graph to compare how long the production WebGL Graph and the WebGPU candidate take to draw it, move its points one step, and keep it moving in the browser. All times are in milliseconds. The YouTube sessions time the graph itself. Selection drags and the 1,000 label reads have their own [interaction results](#/production-graph-api?section=doc-youtube-selection).

The drawing comparison holds dense communities and million-point YouTube at tick 16 to time each layer separately. [Points and links at a fixed tick](#/production-forces?section=doc-draw-timings)

```example
packageTimings
```

## What changed on M3

The million-point YouTube graph, with 2,852,734 links, had the longest interval between completed frames on both engines. The two-session average fell from 1,067 ms on WebGL to 283 ms on WebGPU. On the WebGPU graph alone, drawing took 258 ms and a simulation step took 72 ms.

Both engines kept the much smaller lasso scene moving at about 16.7 ms per observed frame, although the WebGPU simulation step was shorter in both orders. On the dense million-point graph, WebGPU took about 2 ms longer for the drawing operation in each order. Its combined step and draw fell from 311 ms on WebGL to 172 ms on WebGPU.

## Reading the measurements

Both packages warmed up for four ticks. Manual operations were sampled at ticks 5–16. The moving loop ran through tick 36. Several GPU completions can become visible to the observer at the same refresh, so the moving frame sample counts can differ.

The three manual operations start with the previous GPU work complete. Their timers run from the public Graph call until the submitted GPU work completes. They include CPU submission and the time to observe completion. Step + draw runs both operations in one frame.

During normal motion, each Graph schedules its own simulation and rendering. The moving-frame measurement is the interval between newly observed GPU completions in the browser's animation loop. Display refresh, queueing and skipped opportunities to draw can all affect this interval. The session table also reports the interval between simulation callbacks.

Two fresh sessions per engine reverse the engine order. Choose the median (p50) for a typical sample within each session or p95 for its slower samples. The two values beside each bar give the observed range between sessions. Each bar uses their arithmetic mean, so both sessions have equal weight. A single value means only one session supplied a measurement. Empty cells are marked “No samples.” With 12 manual samples, p95 is the slowest of the 12. Read each moving p95 alongside its own sample count. These ranges describe the recorded sessions on this adapter.
