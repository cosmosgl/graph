# Trying WebGPU with an existing graph

WebGL 2 stays the default so an application can upgrade to luma.gl 10 and keep running on machines without WebGPU. Pass `{ webgpu: true }` when creating a Graph to try the same data on WebGPU. If `ready` rejects, the application decides whether to create a WebGL graph.

A read just after `render()` used to miss the first layout because the upload was still queued. Async Graph reads on both backends now wait for queued calls to finish. Once the graph is ready, the copy starts immediately so a `step()` on the next line cannot change the snapshot.

Early reads share the wait and keep their own results. A setup error rejects them. Destroying the graph releases them even if the host never supplies its device. In Deck, the host chooses the device and the application keeps ownership of any Graph it supplies.

Switching backends should keep each link attached to the same point. WebGPU stores the two endpoints as integers in the existing link record so a `Uint32Array` index above 2²⁴ stays exact. Device memory and buffer limits still determine how many points fit.

The ten-million-point example needed 160,000,000 bytes for positions. Requesting exactly that size also limited every link drawing buffer to five million 32-byte records. A graph with 6.9 million links failed even though the adapter could bind all 220,800,000 bytes. Graph now requests the adapter's two buffer limits and keeps other capabilities at core defaults. Supplied devices keep their original limits.

Target arrows use the displayed size and shape for drawing and picking. The extra calculation runs only for enabled target arrows. As on WebGL 2, a ring can cover the tip and a tight curve can leave a small gap near a corner.

## Examples

[Links → Arrow Position](../../src/stories/links/arrow-position/index.ts) shows midpoint and target arrows together, including a diamond with a stroke and an outline.

[Performance → WebGL2 vs WebGPU](../../src/stories/performance/backend-comparison.ts) compares the same 50,000 points and restores the edited layout and camera after the comparison.

[PR #310](https://github.com/cosmosgl/graph/pull/310)
