## Frames

On million-point YouTube, the median moving frame went from about **1,067 ms on WebGL to 283 ms on WebGPU**. The small lasso graph stayed near 16.7 ms on both, even though WebGPU ran its simulation step faster.

```example
frames
```

## Forces

On million-point YouTube, the median WebGPU step took **50.4 ms with repulsion alone** and **16.1 ms with link springs alone**. All four WebGL settings took about 520 ms. On the hub graph, the full WebGPU step took **115.2 ms**, compared with 22.4 ms for repulsion alone and 6.8 ms for springs alone.

Each bar times the first step after restoring the original positions and reheating. Both engines keep every link. WebGL runs repulsion and both spring directions even at zero strength. The normal hub configuration enables collision, so its first WebGL step can also rebuild collision resources after a reset. Drawing and position reads take place outside the timer.

```example
forces
```

## Collision

On the million-point hub graph, enabling collision raised the median WebGPU step from **28.2 to 114.6 ms** just after reset. Across ticks 2–8 it raised the median from **54.8 to 139.6 ms**. The gap between the medians stayed near 85 ms after the first step.

Both packages keep repulsion and link springs enabled. Only the collision strength changes, between 0 and 1. Each series starts from the same positions at full heat and runs eight consecutive steps. Collision also makes springs check endpoint radii. The configured rest length of 14 already exceeds the contact distance in this graph. Layouts can follow different paths after tick 1.

The first-step bars summarize 12 resets per session. The later-step bars summarize the 84 steps at ticks 2–8 in each session. Choose a single tick to compare its 12 samples per session. Each timing ends when the GPU completes the step.

```example
collision
```

## WebGPU collision stages

On the million-point hub graph, contact resolution took a median **83.2 ms on the first step and 83.8 ms across ticks 2–8**. It used **98% of the GPU time in the four collision stages**. For each free point, this stage checks up to eight candidates in each of nine neighboring cells. Building the grid, selecting those candidates and applying the position corrections each took less than 1 ms.

GPU timestamps measure each stage inside the same step. They advanced in increments of about 0.066 ms in this run. Timing the whole step from CPU submission through GPU completion gave 140.1 ms across ticks 2–8 with the original compute pass, 141.2 ms with the pass split at stage boundaries, and 141.6 ms with the timestamps enabled. The original pass took 54.8 ms with collision off.

```example
collisionStages
```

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

The charts average the selected statistic from two sessions. The paired WebGL and WebGPU runs reverse engine order. The WebGPU stage profile reverses the order of its four measurement modes. Each force configuration has 12 timed steps per session, so its 95th percentile is the slowest step in that session. Moving frames measure the interval between observed GPU completions. The drawing tests hold every point at its WebGL tick-16 position and time the draw through GPU completion. The JSON files include every sample and both package hashes.

```example
downloads
```
