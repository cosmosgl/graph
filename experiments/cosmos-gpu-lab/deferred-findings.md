# Deferred findings

## Rejected config rebuilds

**Deferred beyond the luma 10 preview.** The failures below used injected allocation errors or device
limits. Their frequency in ordinary workloads on supported hardware is unknown. Reopen before
release if a routine config update on a supported device leaves the graph inconsistent or unable
to recover. [Production audit](src/docs/production-audit.md)

- **Enabling simulation can leave it stopped after a corrected retry.** Both backends publish
  `enableSimulation: true` before the rebuild succeeds. After rejection, retrying the same config
  skips startup because the flag is already `true`. An injected texture allocation failure reproduced
  this in WebGL `Graph` and `GraphSimulation`. The WebGPU probes used an injected storage-buffer
  limit. [WebGL Graph](https://github.com/cosmosgl/graph/blob/96acb2538968909852a8a89e74407c9e6c9965b6/src/index.ts#L2211-L2225) ·
  [WebGL GraphSimulation](https://github.com/cosmosgl/graph/blob/96acb2538968909852a8a89e74407c9e6c9965b6/src/simulation.ts#L1095-L1106) ·
  [WebGPU GraphSimulation](https://github.com/cosmosgl/graph/blob/96acb2538968909852a8a89e74407c9e6c9965b6/experiments/graph-webgpu/src/simulation.ts#L181-L207)
- **A rejected `spaceSize` change can leave the renderer out of sync.** In the WebGPU `Graph` probe,
  the CPU model and GPU positions advanced before the renderer upload failed. The renderer retained
  its old links. WebGL verification remains open for this case. [WebGPU Graph](https://github.com/cosmosgl/graph/blob/a6980529d61c9aa78792db33cb960082c3ad1281/src/webgpu/graph.ts#L811-L831)

The eventual fix should keep the last working config, simulation, and renderer state on rejection.
Preserve pending inputs so callers can correct the failing data and retry. Publish the new state
and signal success after the required resources are ready. Verify both `Graph` and `GraphSimulation`.

## Shared config validation

**Deferred beyond the luma 10 preview.** Both cases reproduced in headless Chrome with malformed config
on the current WebGL baseline and the WebGPU candidate.

- **A non-finite link distance multiplier can stop a spring.** In a two-point graph,
  `simulationLinkDistRandomVariationRange: [NaN, 1]` left both points stationary. With `[1, 1]`,
  the points moved. `ensureVec2` checks the array length and lets `NaN` reach the force shader.
  Use the declared `[1, 1.2]` range when either value is non-finite.
  Preserve equal finite multipliers such as `[1, 1]`. [Range helper](../../src/modules/Shared/uniform-utils.ts#L8) ·
  [Default range](../../src/variables.ts#L88)
- **An invalid CSS color becomes opaque black.** `backgroundColor: 'not-a-color'` produced a black
  background in both engines. The shared parser returns black when CSS parsing fails. The declared
  background default is `#222222`. Let each option use its own fallback when parsing fails and
  preserve valid explicit black. [Color parser](../../src/helper.ts#L19) ·
  [Default background](../../src/variables.ts#L14)
