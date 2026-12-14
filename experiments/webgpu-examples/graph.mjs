import { Graph as CosmosGraph } from '../../src/webgpu'

export * from '../../src/webgpu'

// Forward the original container and borrowed device, including for the Mini graphs example.
export const Graph = new Proxy(CosmosGraph, {
  construct (Target, [container, options, device]) {
    return new Target(container, { webgpu: true, ...options }, device)
  },
})
