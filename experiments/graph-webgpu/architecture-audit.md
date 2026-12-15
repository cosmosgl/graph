# How closely does WebGPU follow the original Cosmos?

## Shared Graph integration

When an app changes link widths and calls `render()`, the shared [Graph](../../src/index.ts)
decides when to animate and which callbacks to deliver. The backend decides how to upload the
widths and which values to keep for interpolation. This section describes the current Lab.
The [roadmap](../cosmos-gpu-lab/src/docs/roadmap.md#what-remains) covers release selection and
the [production audit](../cosmos-gpu-lab/src/docs/production-audit.md#shared-graph-release-status)
identifies the implementations tested.

### Who owns each operation

- **Graph** coordinates readiness, configuration, data updates, camera, input and frame scheduling.
  It opens mounted WebGL passes and coordinates WebGPU press replay and asynchronous picks.
  Headless graphs skip DOM input and animation, and the host supplies the view and drives drawing.
- **GraphSimulation** owns live positions, force state, stepping, trackers and centroid reads.
  The public standalone [GraphSimulation](../../src/simulation.ts) runs WebGL2. For WebGPU,
  use `graph.simulation` on a Graph created with `{ webgpu: true }`, including a headless Graph.
  The [standalone test fixture](../../test/simulation-contract.ts) imports the internal
  [WebGPU implementation](../../src/webgpu/simulation.ts) directly.
- **WebGL modules** run force passes over textures and framebuffers. The simulation's
  [Points](../../src/modules/Points/index.ts) and Graph's [Lines](../../src/modules/Lines/index.ts)
  manage rendering data, interpolation, drawing, picking and sampling.
- **WebGPU modules** run compute passes on the simulation's buffers. [GraphRenderer](../../src/webgpu/renderer.ts)
  borrows live positions and manages draw order, style records, pipelines, picking and labels with
  [Points](../../src/webgpu/modules/Points/index.ts) and [Lines](../../src/webgpu/modules/Lines/index.ts).
  In the Lab the renderer owns area selection and reuses footprints across eligible link-only edits.
  At the [preview checkpoint](https://github.com/cosmosgl/graph/blob/c0abd696293ce5d711761b66000af0f568d04961/src/index.ts#L2250-L2264)
  Graph owns WebGPU area selection.
- **The host** clears, ends and submits its render pass. [CosmosGraphLayer](../../integrations/deck-layers/src/cosmos-graph-layer.ts)
  steps a headless Graph on Deck's timeline, sets the view, records draws and picks, and reads
  positions asynchronously for bounds. Both ownership modes use Deck's exact device. Detach
  destroys only a layer-created Graph. Cosmos leaves borrowed devices to their owners.

### How updates reach drawing and labels

A setter **submits** an array. [GraphData](../../src/modules/GraphData/index.ts) resolves counts,
defaults and topology as updates are **applied**. The **displayed** value can still be partway
through a transition. These stages can share array references. Resubmit in-place edits and call
`render()`. Restoring references after an upload fails cannot undo edits to a borrowed array.
A CPU query can see the new contents even while GPU records still hold the old values.
Keep a separate copy if the old contents matter.
[Data array contract](../../src/stories/api-reference.mdx#data_arrays)

- **Applying changes.** [WebGPU upload selection](../../src/webgpu/data-updates.ts) chooses between
  channel patches and broader uploads. A live default can refresh a single style on the next draw.
  Changing `spaceSize` or enabling simulation can apply pending data without animation.
  [Config and queued data tests](../../test/contracts/config-change-pending-data.test.ts)
- **Drawing.** Direct `graph.simulation.applyData()` can change endpoints ahead of the displayed
  link records. [Link labels](../../test/webgpu/label-sampling.test.ts) wait until the installed
  endpoint revision and point count match the applied data. Mounted WebGPU point highlighting
  uses draw order. [Deferred host draws](../../test/webgpu/highlights.test.ts) use a membership
  buffer so highlights and rings can follow changes before submission.
- **Transitions.** [Transition](../../src/modules/Transition/index.ts) advances the shared clock and
  calls `onTransition` before applying a frame. A callback can replace the cycle and skip that write.
  [WebGPU position interpolation](../../src/webgpu/position-transition.ts) retains the source and
  destination and writes the live buffer before `onTransitionEnd(false)`. GraphRenderer can freeze
  displayed styles when interrupted. WebGL can promote the previous style target instead.
- **Failures.** [WebGPU force passes](../../src/webgpu/simulation-kernels.ts) advance a working
  buffer index while encoding. If submission throws, readers keep the last published positions,
  including a [separately submitted pointer movement](../../test/webgpu/simulation-capacity.test.ts).
  Uploads can succeed independently. For example, a successful point-shape refresh survives a
  [link refresh failure and retry](../../test/webgpu/graph.test.ts).
- **Reads.** Independent area queries capture their own views and can finish out of order.
  WebGPU [trackers](../../src/webgpu/modules/Points/point-tracker.ts) and
  [sampled labels](../../src/webgpu/label-sampling.ts) cache completed results. A tracker's
  `positionsAsync()` requests a fresh snapshot. Graph checks layout and installed link revisions
  as it delivers [WebGPU clicks and context menus](../../test/webgpu/input.test.ts) in input order.

**Direct `create()` remains unresolved.** The shared method checks for WebGL Points and Lines
before uploading processed data or requesting a frame. WebGPU returns at that guard, even
though its simulation still has an internal `uploadResolvedData()`. The
[Lab regression](../cosmos-gpu-lab/src/experiments/production-graph-api/public-helpers.test.ts)
expects the private candidate's reupload. See the [observed differences](../cosmos-gpu-lab/src/docs/production-audit.md#direct-calls-to-graphcreate).

## Historical candidate comparison

The sections below describe the earlier separate Graph implementations and their packaged
fixtures. Most source links use `70e1e830` for orientation. The linked studies
identify the builds they measured. These results and proposals apply to those revisions.

At `93e23212`, changing one link width repacked every point and link. The [same packing code](https://github.com/cosmosgl/graph/blob/d19e09cc043376712088557ef4e0d84f478a75eb/experiments/graph-webgpu/src/renderer.ts#L161-L162) is preserved at `d19e09cc`. The later private candidate routed width-only edits to Lines and point color and size edits to Points. A link-only topology edit rebuilt adjacency and link records while retaining point paint and draw order. Simultaneous point edits or an active transition could require a full update. [Link-width measurements](../cosmos-gpu-lab/src/experiments/production-lines/results.md#changing-only-link-widths) · [Point-style measurements](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#change-only-point-colors-and-sizes)

### Where to look in each engine

| Area | WebGL reference | WebGPU candidate | Assessment |
| --- | --- | --- | --- |
| Public entry, configuration and data | `src/index.ts` exposes Graph. Graph composes GraphSimulation and uses its GraphData and Store. | `experiments/graph-webgpu/src/index.ts` exports a separate Graph from `graph.ts`. Graph composes GraphSimulation and uses the original config validation, defaults, GraphData and Store. | The constructors were separate despite sharing the model. [WebGL construction](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/index.ts#L180) · [WebGPU construction](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/graph.ts#L69) |
| Forces and their shaders | `ForceCollision`, `ForceManyBody`, `ForceLink`, `Clusters`, `ForceAttractor`, `ForceGravity`, `ForceCenter`, `ForceMouse` | All eight have the same folder and class name. Their WGSL lives beside the force. WebGPU passes the current buffers and compute pass into the force. | One spring class owns both neighbor lists, and the outgoing pass still reads the incoming pass's result. Collision uses the largest resolved diameter for grid sizing so an unused default cannot change the grid. [Spring comparison](../cosmos-gpu-lab/src/experiments/production-forces/results.md#springs-repulsion-and-collision) · [Grid sizing example](../cosmos-gpu-lab/src/experiments/production-force-collision/results.md#collision-grid-sizing) |
| Simulation tick, GPU resources and teardown | `GraphSimulation.runStepPasses()` shows the force order. Modules receive shared graph state through `CoreModule`. | The tick lives in the object returned by `createState()` in `simulation-kernels.ts`, alongside allocation, topology changes, queries and teardown. A compute pass records the ordered substeps. Resource scopes track allocations by lifetime. | Each integration changes the input buffer used by the next force. [WebGL tick](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/simulation.ts#L975) · [WebGPU state](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation-kernels.ts#L68) · [WebGPU tick](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation-kernels.ts#L202) |
| Points, Lines, shaders and host drawing | Points and Lines each own style updates, drawing and picking. | Points patches the color and size fields in its records. Lines patches widths. GraphRenderer owns the shared draw order, transition sources, pipelines and picking target. | Canvas, host drawing, endpoint gradients and picking read the same resident records. A new point transition keeps its displayed source on the GPU. Link styles need a source only when they change or a previous link transition was in progress. [Points](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/index.ts#L118) · [Lines](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Lines/index.ts#L76) · [Renderer](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/renderer.ts#L245-L262) |
| Transitions, camera, input and selection | Graph uses the Transition, Zoom and Drag modules. Points and Lines handle GPU-side picking, interpolation and sampling. | Graph imports the same Transition, Zoom and Drag. WebGPU has separate position and style interpolation, asynchronous press picking, and a point-area selection kernel. | The same clock drove different interpolation and picking paths. [Shared controllers](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/graph.ts#L6-L13) · [Press picking](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/press-picking.ts#L33) · [Area selection](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/area-selection.ts#L36-L49) |
| Tracking, labels and frame scheduling | A simulation owns independent point trackers. Graph delegates to one. Point and link modules sample label positions. | Graph also delegates to a simulation tracker. Each tracker requests an indexed GPU copy and keeps its own completed snapshot. One label sampler handles points and links, with separate caches. | Await `positionsAsync()` for positions from the requested tick. WebGPU's synchronous getters return the latest completed copy so a label reader can keep drawing during readback. [WebGL tracker](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/modules/Points/point-tracker.ts) · [WebGPU tracker](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/point-tracker.ts#L53) · [Label sampling](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/label-sampling.ts#L12) |
| Deck, packages, Storybook and tests | The Deck layer owns a headless Graph or accepts one supplied by the app. Stories import the public package. | The archived Deck packer pairs the layer and its WebGPU host adapter with the private Graph and consumer from `daa210f9`. The adapter selects the device type, position resource and picking blend parameter. Both previews loaded the same Graph stories. | The separate consumer checked package declarations that a working preview alone could miss. [Archived package staging](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/experiments/cosmos-gpu-lab/scripts/pack-archived-webgpu-deck.mjs#L8-L17) · [Storybook configuration](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/.storybook/main.ts#L49-L61) · [Archived packed consumer](https://github.com/cosmosgl/graph/blob/daa210f9210e5a8502e8a2857bf82c8e4b4cd66c/experiments/graph-webgpu/fixtures/deck-consumer/main.ts) |

### Differences an application can observe

The focused comparisons use the real WebGL and WebGPU bundles on Apple M3 in Chrome.

- **Transition getters, fixed after the audit.** Halfway through a 1,000 ms transition from radius 4 and width 2 to 20 and 10, WebGPU previously returned the targets. The corrected packages returned **12 and 6**, which match the measured spans of the point and link in the 1× test. The actual story label's bottom edge moves through y = 122, 114 and 106 CSS pixels at the start, midpoint and end in both engines. [WebGL radius](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/index.ts#L1480) · [Paired label and raster regression](../cosmos-gpu-lab/src/experiments/production-graph-api/style-transitions.test.ts)
- **Non-finite friction, fixed after the audit.** A single gravity step with `NaN` friction previously turned all four coordinates of the two-point WebGPU fixture into `NaN`. Both engines used the shared default of 0.85 at integration. On M3, the rebuilt packages returned identical positions for a gravity step and a paused right-button impulse at 0.85, `NaN`, both infinities, zero and −0.5. With gravity 0.25 the point at the origin stayed still and the second point moved from x = 2008 to x ≈ 2008.85 for all three non-finite inputs. [Shared regression](https://github.com/cosmosgl/graph/blob/533234ed80d79ac24ce3c99cd6bb8076d116c7c6/test/contracts/simulation-forces.test.ts#L269) · [WebGPU regression](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/test/forces.test.ts#L22)

| Case | Finding | Evidence |
| --- | --- | --- |
| A point grows while a label follows it | Both getters follow the displayed size. On retargeting mid-animation, WebGL promotes its old target, while WebGPU starts from the displayed value. Starting at the visible size keeps the label and its point together without a jump. [WebGL buffer swap](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/modules/Shared/buffer.ts#L65) · [Label placement](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/stories/points/labels/labels.ts#L30) | Verified on M3 against the painted point and link and the label's DOM position, including interruption. |
| A click arrives while point sizes are changing | WebGL holds its last hovered item during a size transition. WebGPU keeps the point interactive by using the diameter from the last drawn frame. Retargeting a transition starts at that diameter, so the same pointer still gets the same hit on the restart frame. The standalone pointer keeps its existing pick tolerance. | The M3 package replay checks clicks on both sides of the hit boundary at 1× and 2×. The renderer test also checks which of two overlapping points gets picked. [Paired frame and click checks](../cosmos-gpu-lab/src/experiments/production-graph-api/point-style-updates.test.ts) · [Overlap regression](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/test/renderer.test.ts#L171) |
| A selection crosses a resizing point | In the default `touch` mode both queries intersect the target footprint, including tangencies. In `center` mode both test the center, including the boundary. An interrupted resize can change membership immediately, even when WebGPU draws the same diameter on the restart frame. | At 1× and 2×, both packages returned the same ordered IDs across all eight checkpoints on M3. [Region geometry and results](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#change-only-point-colors-and-sizes) |
| A point is removed by writing `NaN` to its existing slot | Both engines keep its last position for drawing while picking, area selection and simulation use the new absence flag. Upon restoration, area queries use the interpolated center from the first frame, even while the point is invisible. WebGPU reuses the position transition’s GPU buffer to fade point defaults and incident links. Its pointer pass samples the 9×9 window and link texel. [WebGL contract](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/index.ts#L381-L384) · [Position transition](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/position-transition.ts) · [Pointer shader](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/pick-window.wgsl) | On M3 at both ratios, all 28 frame pairs, 122 click IDs and 224 pairs of area results matched. With the 3.6.1 selection rules both destination probes first selected point 1 at 522 ms. [Paired replay and probe geometry](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#remove-and-restore-a-point) |
| Removal or restoration interrupts a fade | Both engines snapshot the current position and use the previous submitted absence flag to start the next fade. Restoring a half-faded point starts it fully transparent. Removing it again halfway back holds its center at the midpoint and starts it at full size. Picking and area queries follow the new absence flag on the edit frame. [WebGL position snapshot](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/modules/Points/index.ts#L608-L614) · [WebGL absence flags](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/modules/Points/index.ts#L1521-L1528) · [WebGPU position snapshot](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/graph.ts#L134-L135) · [WebGPU draw interpolation](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/draw-common.wgsl#L43-L49) | On M3 at 1× and 2×, both engines matched when restoring during removal and when removing during restoration. Returning to the original center during the second fade also matched across 46 frame pairs, 138 site clicks and 368 area results. Each engine reproduced its initial canvas and hit results. [Restore during removal](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#restore-a-point-halfway-through-removal) · [Remove during restoration](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#remove-the-point-again-halfway-through-restoration) · [Return to the original center](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#restore-the-original-position-during-the-second-fade) |
| A point moves under a stationary mouse | Both packages update the hover as points or the camera move. WebGPU keeps the cursor position and allows one pick in flight. Multiple changes during the read share a follow-up pick. The hover and focus rings draw above the point sprites. [Callback contract](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/config.ts#L792-L802) · [Paired replay](../cosmos-gpu-lab/src/experiments/production-graph-api/stationary-hover.test.ts) | On M3, all nine checkpoints at 1× and 2× matched every pixel and all seven hover callbacks. A separate delayed-read regression checks the latest point, a gravity step and leaving the canvas. |
| A headless app tracks two independent groups | Both packages expose `simulation.trackPoints()`. Each tracker owns its indices, cache and pending reads. [WebGL API](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/simulation.ts#L665) · [WebGPU tracker](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/point-tracker.ts#L53) | On M3 all six checkpoints agreed. Changing and destroying the first tracker invalidated only its own pending request. The second still followed the same three points through another gravity step. [Paired replay](../cosmos-gpu-lab/src/experiments/production-graph-api/method.md#two-headless-point-trackers) |
| An app reads all positions or implements a custom renderer | The paired builds exposed async position and area reads. Their shared stories used those calls. The separate Storybook previews used a WebGL texture and a WebGPU storage buffer respectively. The current public custom-layer story uses WebGL2. [Shared position read](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/stories/performance/steady-state-motion.ts#L203) · [Buffer contract](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation.ts#L15-L24) · [Deck texture consumer](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/integrations/deck-layers/src/stories/custom-deck-layers/points-layer-uniforms.ts) · [Deck buffer consumer](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/deck-layers/custom-story/points-layer-uniforms.ts) | The [current migration guide](../../migration-notes.md#switching-a-graph-to-webgpu) covers synchronous reads, area selection and position buffers. |
| A performance story enables `showFPSMonitor` | Both graphs show the same FPS chart and CPU gauge. WebGPU uses gl-bench's CPU-only mode so opening the monitor leaves the graph's WebGPU device alone. Its tooltip identifies the unavailable GPU-time reading. A static graph keeps drawing while the monitor is visible. With the render loop disabled, only host draws advance the meter. [Shared monitor](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/modules/FPSMonitor/index.ts) | On M3, both packages updated two independently controlled graphs, including toggling the option, turning it off with a full config reset and destroying one graph with the other still visible. A headless graph added no widget. The Collision, Point Occlusion Culling and Hyperbolic stories displayed a live counter and chart in both previews. [Package replay](../cosmos-gpu-lab/src/experiments/production-graph-api/fps-monitor.test.ts) · [Storybook check](https://github.com/cosmosgl/graph/blob/0187ffa2d522c3c24893c8f573928481086d2e61/scripts/check-storybook-reads.mjs) |
| A caller passes non-finite `simulationFriction` | Both engines resolve friction immediately before uploading integration uniforms. The same rule applies after a live config edit. [Shared fallback](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/config.ts#L1096-L1098) · [WebGPU writes](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation-kernels.ts#L206-L207) | Verified on M3 for ordinary steps and pointer impulses. The browser regression also covers a resting point, zero friction and negative friction. |

### Large graphs

**Roads uses one point style for the whole map.** Storing a 96-byte record for
each of its 1,890,815 points would take 181,518,240 bytes in one binding. The
WebGPU renderer stores an inherited style once and keys exceptions by point
ID. Drawing, picking and link endpoint gradients resolve the same style.
Highlight membership lives in a separate bitset, so highlighting a point
preserves the shared record. Varied styles can still use direct indexing
when they fit in the device's storage limit. [Point style packing](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/style-table.ts) · [Renderer comparisons](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/test/renderer.test.ts)

**Ten million positions occupy one 160,000,000-byte buffer.** Custom host
renderers can keep reading four floats per point, and the website can still
submit every point in one draw. Graph asks for that binding size when it
creates its device and can use the core limits on a less capable adapter.
A supplied device keeps its existing limits. Compute jobs span multiple rows
of workgroups when necessary. Both simulation and selection recover the
original index from the row and column. [Device creation](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation.ts#L39-L65) · [Compute dispatch](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Shared/compute.ts#L8) · [Capacity tests](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/test/simulation-capacity.test.ts)

### Contributor experience and next changes

The original review proposed sharing more code and clarifying the public API. Both backends now
use one Graph constructor and the same [initial scaling calculation](../../src/modules/Points/position-utils.ts).

- The [original JSDoc count](https://github.com/cosmosgl/graph/blob/a3818389be653ac51f5e2bcfc9953adfc04e94fc/experiments/graph-webgpu/architecture-audit.md#L40)
  covered public instance methods, including those marked internal. Graph had **84/84** in WebGL
  and **4/78** in WebGPU. GraphSimulation had **42/42** and **2/32**.
- The candidate duplicated the collision cutoff and initial scaling logic. It
  [created common kernels](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation.ts#L149-L157)
  even for a static scatterplot. The review suggested measuring startup and first draw
  with simulation disabled and after enabling it.

**WebGPU point quads use the requested diameter.** WebGL reports its device’s point-sprite limit in CSS pixels. WebGPU builds the footprint from triangles, so it has no corresponding point-sprite limit and reports `Infinity` for `Graph.maxPointSize`. The image or shape can determine the diameter. Drawing, point rings and pointer picking use the displayed footprint, and both area queries use the target diameter in `touch` mode or the center in `center` mode. Link width keeps its own limit. [Point drawing](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/draw-points.wgsl#L30-L46) · [Area selection](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/modules/Points/area-selection.ts#L36-L49)

**The private WebGPU candidate’s [`create()`](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/graph.ts#L212-L230) uploaded the processed model and requested a frame.**
It left a new position array pending for `render()` and preserved simulated positions when no
upload was pending. The same sequence on WebGL 3.6.1 could consume the position upload flag
before the first render and leave the texture empty. The [shared Graph](#how-updates-reach-drawing-and-labels)
behaves differently. Both coordinate helpers allocated fresh arrays, and `pair()` dropped a
trailing x without a y. [Private package comparisons](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/cosmos-gpu-lab/src/experiments/production-graph-api/public-helpers.test.ts)

**The private Graph and its standalone simulation exposed the same centroid reads.** On WebGPU, `getClusterPositions()` returns the latest completed sample and starts a new copy if the simulation has moved. Its first result can be empty. Await `getClusterPositionsAsync()` for coordinates from the call’s simulation state. WebGL’s default getter waits for a fresh read, and even `{ nonBlocking: true }` can wait on a cold cache. Regrouping points invalidates an in-flight WebGPU sample from the previous membership. [WebGL centroids](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/src/modules/Clusters/index.ts) · [WebGPU centroids](https://github.com/cosmosgl/graph/blob/70e1e8304fa627651e547b535cf60aa1b7615b9f/experiments/graph-webgpu/src/simulation.ts#L437-L460)

### Verification

The 3.6.1 shared Graph stories produced five errors when typechecked against the WebGPU entry. Three performance stories requested synchronous position arrays and Area Selection called both synchronous area queries. The revised story sources passed against both entries. The private candidate typecheck included the shared Graph stories. A separate packed consumer verified the Deck package. The paired Storybook check dragged a rectangle and lasso at both pixel ratios and switched the rectangle preset between touch and center. The package replay checked both modes for both tools. [Storybook checks](https://github.com/cosmosgl/graph/blob/1e27c435e1ce4751d3f30de2765f926c527be3b5/scripts/check-storybook-reads.mjs) · [Points comparison](../cosmos-gpu-lab/src/experiments/production-points/results.md) · [Force comparison](../cosmos-gpu-lab/src/experiments/production-forces/results.md)

In Chrome on M3, both previews selected Medium and then Large when the selection moved. Far Point reported the newly loaded distance, Space Wall reported tick 200 after a paused burst, and Steady-State Motion drew its trajectory after the layout formed. On SwiftShader the selection and first two readout stories also passed on both engines. The four-pane WebGPU trajectory exceeded the 180-second software verification window.

Both static previews at `24ddda61` listed the same 46 stories and four documentation pages. The links below use the identical Deck checks and fixture at `19874dd1`. On M3, Graph Layer added, removed and recolored clusters with visible hub labels, Big Graph drew and picked from the 99,856-point mesh, and Graph on a Map drew the Natural Earth countries, city labels and travellers after shuffling their trips. Mini Graphs painted all three thumbnails and switched the main view to dataset B. Deck and the graphs in each WebGPU story shared one device and released it on unmount. The paired replay checks composited paint, hover, controls and teardown. [Standard Deck story checks](https://github.com/cosmosgl/graph/blob/19874dd11b8f435dd19d4edeecdc61533335c53d/scripts/check-storybook-deck.mjs)

Deck 10 alpha.1 implements a view's `clear` option by starting a second pass while the first is open. WebGPU requires the thumbnail background to be painted in the existing pass, so the native story draws its charcoal fill as a viewport-sized triangle. Cosmos also reads the host viewport origin when evaluating a sprite fragment. This puts drawing and picking at the same coordinates in an offset thumbnail. The WebGL 9 story retains its original per-view clear. [Thumbnail background](deck-layers/thumbnail-background.ts) · [Offset viewport color and pick checks](../../test/contracts/host-draw.test.ts)

The archived 10,000-point custom Deck story drew and returned hover IDs in both previews on native M3 Chrome. Its mesh generator ran independently in each preview. In the shared deterministic fixture, both packages moved point 1 to (1043.199951171875, 1045) after one gravity tick. Both drew and picked red point 0, green point 1 and blue link 1 at their projected sites. The old position became black and unpickable, and activating Deck's hover highlight turned only the chosen point or link yellow. The WebGPU host released its device on teardown. The native capture is in `captures/custom-deck-position-buffer-20261126-NMf3lt/` under the GPU Lab. [Paired preview check](https://github.com/cosmosgl/graph/blob/19874dd11b8f435dd19d4edeecdc61533335c53d/scripts/check-custom-deck-layers.mjs) · [Deterministic fixture](https://github.com/cosmosgl/graph/blob/19874dd11b8f435dd19d4edeecdc61533335c53d/integrations/deck-layers/src/stories/custom-deck-layers-check.ts)
