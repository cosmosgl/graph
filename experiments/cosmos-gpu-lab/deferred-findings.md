# Deferred findings

## Rejected config rebuilds

**Deferred until after stable 4.0.** The failures below used injected allocation errors or device
limits. Their frequency in ordinary workloads on supported hardware is unknown. Reopen before
release if a routine config update on a supported device leaves the graph inconsistent or unable
to recover. [Production audit](src/docs/production-audit.md)

- **Enabling simulation can leave it stopped after a corrected retry.** Both backends publish
  `enableSimulation: true` before the rebuild succeeds. After rejection, retrying the same config
  skips startup because the flag is already `true`. An injected texture allocation failure reproduced
  this in WebGL `Graph` and `GraphSimulation`. The WebGPU probes used an injected storage-buffer
  limit. [WebGL Graph](../../src/index.ts#L2211) · [WebGL GraphSimulation](../../src/simulation.ts#L1095) ·
  [WebGPU GraphSimulation](../graph-webgpu/src/simulation.ts#L181)
- **A rejected `spaceSize` change can leave the renderer out of sync.** In the WebGPU `Graph` probe,
  the CPU model and GPU positions advanced before the renderer upload failed. The renderer retained
  its old links. WebGL verification remains open for this case. [WebGPU Graph](../graph-webgpu/src/graph.ts#L723)

The eventual fix should keep the last working config, simulation, and renderer state on rejection.
Preserve pending inputs so callers can correct the failing data and retry. Publish the new state
and signal success after the required resources are ready. Verify both `Graph` and `GraphSimulation`.
