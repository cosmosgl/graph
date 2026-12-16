# Opt-in WebGPU in the luma 10 preview

The luma 10 preview lets applications try WebGPU while existing `Graph(container)`
calls keep using WebGL 2. Both engines will ship in the same `3.7.0-webgpu` package.
`new Graph(container, { webgpu: true })` selects WebGPU for that instance. Its
`ready` promise reports startup failures, including a borrowed device of the
wrong backend. Construct a new Graph to switch engines.

An app can register a `ready` listener before queuing its initial layout. Both
backends replay those calls in order before notifying the listener. If a queued
call throws, Graph reports the error to the console and continues the remaining
calls while the instance is live. A failure to set up the device or renderer
rejects `ready` and releases Graph-owned resources. This gives apps a way to
distinguish an operation they can retry from a Graph that failed to initialize.

The engines share graph data, config and CPU-side rules. They own their GPU
resources separately. A custom renderer can use `graph.backend` to choose a
WebGL position texture or a WebGPU storage buffer. The async position and
selection methods work on both engines.

`CosmosGraphLayer` creates a headless Graph on Deck's device and uses Deck's
camera, draw pass and picking pass. An app can also supply a headless Graph
that borrows that exact device. The layer destroys the Graph it creates and
the application owns the lifetime of a supplied Graph.

A failed first dataset could leave a layer waiting even though its Graph was
ready. The layer now records device readiness before loading the dataset. Deck
reports a rejected first load through `onError`, and the same layer can accept
corrected data on its existing Graph.

The host can draw the same Graph into viewports with different backing scales.
Both backends apply the host's pixel ratio to each draw and pick pass so points
and links stay aligned with the viewport. A pass-specific ratio leaves the
Graph's canvas configuration and the next pass's default scale intact.

On a mounted Graph, a host camera update sets the starting point for the next
gesture. A wheel event continues from the supplied scale and keeps the same
world point under the cursor. The host update is silent. An animation it
interrupts still emits its matching end callback.

A browser may skip the native context-menu event for a stationary touch or pen
hold. Both engines now use the same fallback so an app can open a point menu
without also activating the point. The fallback and a browser menu event for
the same pointer press share one delivery. The next short tap clicks normally.

The early preview demonstrated the constructor option in a separate WebGPU
Quick Start. The Lab restored the original Quick Start and added one public
example, [WebGL2 vs WebGPU](../../src/stories/performance/backend-comparison.ts).
Browser tests exercise both engines on one page, a WebGL browser without
WebGPU, and both owners of a headless Graph in Deck.

## Lab cutover

The Lab now uses the existing Graph class for both engines. Setting
`webgpu: true` selects the WebGPU simulation inside that class. Retiring the
second Graph gives the ongoing refactor one place to handle data, readiness
and simulation control.

The headless path applies layouts, runs manual simulation steps and reads
positions from the WebGPU buffer. Once a host sets the camera and viewport size
with `setViewTransform()`, the same Graph can run asynchronous rectangle and
lasso selection on WebGPU. Graph checks whether the layout is still current
when the GPU result arrives. WebGL keeps its synchronous selection methods.

The same headless Graph now records WebGPU drawing and picking commands into the
host's pass. The host supplies the view and pixel ratio and submits the pass.
Graph prepares point and link styles inside the layout upload so a rejected
style update leaves the previous layout available.

Changing `spaceSize` or enabling the simulation uses the same WebGPU layout
upload as `render()`. The first host pass after either rebuild draws and picks
with the new positions and styles.

Changing the default point size through config updates drawing, picking, and
area selection on the current layout. Image sizes that inherit the point size
and collision radii follow the applied sizes. Queued point and image sizes are
applied by `render()` or a config rebuild, including when an app edits and
resubmits the same array. Default point color, link color, and link width
changes also refresh the current layout.

Graph accepts a replacement image list after the WebGPU renderer builds the
atlas. A rejected list leaves the previous images and selection footprints
usable for the next render.

A mounted WebGPU Graph can draw a frame through `renderOneFrame()`. Graph
reuses its canvas lifecycle and camera. The renderer applies the pixel ratio
to the backing buffer and submits the frame. The shared resize test checks
point and link pixels at pixel ratios 1 and 2 on both engines.

Mounted WebGPU also uses Graph's automatic render loop. The first paint follows
`render()`, the simulation advances until it cools, and drawing goes idle when
the scene settles. The WebGPU renderer waits for its automatic frame to finish
before Graph submits another one, including a clear for an empty layout. A
hidden canvas keeps the clear pending until it can draw, and a replacement
layout takes precedence over that clear. On an owned device, automatic frames
can measure cell occupancy to tune repulsion sampling asynchronously.

`render(0)` ends a running simulation when the layout becomes empty on either
backend. An empty `render()` with omitted alpha preserves the simulation state
so a later layout can resume it.

The Lab subsequently integrated initial fit, pointer interaction and mounted
selection into the shared Graph.
