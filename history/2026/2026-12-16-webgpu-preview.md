# The WebGPU preview for Cosmos

[PR #310](https://github.com/cosmosgl/graph/pull/310)

Cosmos already used WebGL 2 to simulate and draw graphs on the GPU. At each
step, the simulation wrote new point positions into textures. With WebGPU,
compute shaders update positions in buffers that the renderer reads directly.

The goal was to make WebGPU fast enough and its behavior close enough to WebGL 2 for existing Cosmos applications to adopt it with minimal changes.

## One Graph, two backends

We moved Graph and Deck Layers to luma.gl 10 first. That let us check the
upgrade against the previous WebGL 2 release before introducing WebGPU.

We kept one `Graph` class so applications could reuse their data, camera
controls and event handlers. WebGL 2 remains the default so applications
can upgrade and keep running on machines without WebGPU.

Applications opt in with `{ webgpu: true }` when creating a Graph. If setup
fails, the application decides whether to fall back to WebGL 2. In deck.gl,
`CosmosGraphLayer` follows Deck's choice so all layers draw on one device.

A graph can also exceed a device limit after setup succeeds. [PR #317](https://github.com/cosmosgl/graph/pull/317)
introduced `WebGPUCapacityError` so applications can distinguish those
failures from invalid input without matching error messages. A host can
retry with less data on the same device.

## What needs to match

We used WebGL 2 as the reference for how a graph should behave. Small
rounding differences can change where points settle. A link must still
connect the intended points, and clicking a point must return its index.
We run the same interaction and selection tests on both backends.

When right-click repulsion is enabled, it still moves points while the
layout is paused. WebGPU applies that force before checking for a pause.
The tests run the same simulation step as `Graph` so they catch changes
to that order.

WebGPU reads data back from the GPU asynchronously. Both backends let
applications await fresh positions and selection results so they can use
one set of interaction handlers.

## Example

[Performance → WebGL2 vs WebGPU](../../src/stories/performance/backend-comparison.ts)
compares simulation and drawing times on a 50,000-point graph. Each run
starts from the same layout and camera so the results are comparable.
