## At a glance

These benchmarks were recorded before the WebGL port to luma 10. The measurement
downloads identify the luma versions and checksums for the bundles used. Each
pair compares median times on its own scale. Choose a benchmark to jump to its
full results. [Measurements and downloads](#/performance?section=measurements)

```example
overview
```

## Frames

On Lasso, the median simulation step took **9.4 ms on WebGL and 2.5 ms on WebGPU**. The moving-frame interval rounded to 16.7 ms on both. On million-point YouTube, the median moving frame went from about 1,067 ms to 283 ms.

Each workload has one zero-based scale for all four measurements. Compare bar lengths within a workload and use the millisecond values across workloads. Bars show median times. P95 is the 95th percentile.

```example
frames
```

**Step and draw** measures a simulation step followed by a draw, with one wait for GPU completion. The separate step and draw measurements each have their own wait.

### Moving-click latency

On Apple M3, with the million-point simulations running, first-click feedback on WebGPU took **216–230 ms** on dense communities and **184–201 ms** on hubs across the two engine orders. WebGL timings varied beyond the comparison limit, so relative latency remains unassessed. The separate fixed-tick replay met the timing allowance on both graphs in both engine orders. [First-click timings and controls](#/production-forces?section=doc-scale-timing-first-click-feedback-on-the-capacity-build)

## Forces

On million-point YouTube, the median WebGPU step took **50.4 ms with repulsion alone** and **16.1 ms with link springs alone**. All four WebGL settings took about 520 ms. On the hub graph, the full WebGPU step took **115.2 ms**, compared with 22.4 ms for repulsion alone and 6.8 ms for springs alone.

```example
forces
```

Each bar times the first step after restoring the original positions and reheating. Both engines keep every link. WebGL runs repulsion and both spring directions even at zero strength. The normal hub configuration enables collision, so its first WebGL step can also rebuild collision resources after a reset. Drawing and position reads take place outside the timer.

## Collision

One simulation step advances the million-point hub graph once. Turning collision on makes the engine check nearby points for overlap and work out how to push them apart. On WebGPU, a typical step after the first took **55 ms with collision off and 140 ms with it on**, about 85 ms longer.

```example
collision
```

Each session starts 12 times from the same positions at full heat and measures eight successive steps through GPU completion. Each individual step has 12 samples per session. The pooled result combines the 84 samples from steps 2–8. The first step can include setup after reset, and the layouts can follow different paths in later steps.

Both packages keep repulsion and link springs enabled. Only the collision strength changes, between 0 and 1. Collision also makes springs check endpoint radii. The configured rest length of 14 already exceeds the contact distance in this graph.

## WebGPU collision stages

A separate WebGPU run measured where the time went with collision enabled. Contact resolution checks nearby points and calculates how to separate them. On the million-point hub graph it took a median **83.2 ms on the first step and 83.8 ms across steps 2–8**, accounting for 98% of GPU time in the four collision stages.

```example
collisionStages
```

For each free point, contact resolution checks up to eight candidates in each of nine neighboring cells. Building the grid, selecting candidates and applying position corrections each took less than 1 ms at the median. GPU timestamps advanced in increments of about 0.066 ms. The whole step across steps 2–8 took 140.1 ms with the original compute pass, 141.2 ms with the pass split at stage boundaries and 141.6 ms with timestamps enabled. The original pass took 54.8 ms with collision off.

## Drawing

On YouTube, the median draw time for links alone was **327 ms on WebGL and 224 ms on WebGPU**. The points took about 8 and 9 ms. In dense communities, WebGPU drew links faster and points slower. Drawing both took about 40 ms on either engine, even though the links changed just 13 pixels under the points.

```example
drawing
```

## Link width and pixel ratio

At normal width (one CSS pixel), dropping the pixel ratio from 2× to 1× cut the median WebGPU draw from **224.5 ms to 95 ms**. Halving link width at 2× saved only 5 ms. The normal-width strips cover each canvas pixel an estimated 995 times on average at 2×. Keeping all 2.85 million links but restricting painting to a 16 × 16 square cut a repeat draw from **223 ms to 15 ms**.

```example
links
```

## Measurements

Each median and P95 averages the corresponding statistic from two sessions. The paired WebGL and WebGPU runs reverse engine order. The WebGPU stage profile reverses the order of its four measurement modes.

Each manual frame operation, force setting, drawing mode and link-width case has 12 timed samples per session. With 12 samples, the reported P95 averages the slowest observation from each session. Moving-frame intervals measure the time between observed GPU completions. The drawing tests hold every point at its WebGL tick-16 position and time the draw through GPU completion. The JSON files include every sample and both package hashes.

```example
downloads
```
