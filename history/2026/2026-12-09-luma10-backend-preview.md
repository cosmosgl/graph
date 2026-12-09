# Opt-in WebGPU in the luma.gl 10 preview

Existing apps can upgrade to luma.gl 10 and keep using `new Graph(container)`
with WebGL 2, including in browsers without WebGPU. Apps can then opt individual
graphs into WebGPU while keeping the same data and interaction APIs. Pass
`{ webgpu: true }` when creating a mounted or headless Graph, and await
`graph.ready` to handle device setup failures.

Graph shares data, camera, interaction and scheduling rules across both
backends. Each backend owns its GPU resources. Use async position and
area-selection reads in code that supports both. Custom renderers can branch
on `graph.backend` to borrow a WebGL position texture or a WebGPU storage
buffer. A device supplied by the application must match the selected backend.

`CosmosGraphLayer` uses the same API on both Deck devices. Deck supplies the
camera, render pass, and picking pass. Graph records the draw commands, and its
positions are measured asynchronously for bounds. The layer chooses the backend
when it creates a headless Graph and destroys that Graph on detach. An
app-provided Graph must use Deck’s exact device and remains usable after the
layer is removed.

## Example

Storybook's **Quick Start with WebGPU** runs the same layout as Quick Start and
shows where to set the option. [Story source](../../src/stories/get-started/quick-start.ts)

[PR #310](https://github.com/cosmosgl/graph/pull/310)
