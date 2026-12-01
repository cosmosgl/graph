import { Graph as PublicGraph } from '@/graph'
import type { Graph as GraphInstance, GraphOptions } from '@/graph'
import type { Device } from '@luma.gl/core'

type StoryGraphArgs = [HTMLDivElement | null | undefined, (GraphOptions | GraphOptions<boolean>)?, Promise<Device>?]

// Older Lab stories share the same source with the default WebGL Storybook.
// Route those constructors through the public opt-in in the WebGPU Storybook.
export const Graph = new Proxy(PublicGraph, {
  construct (_, [div, config, device]: StoryGraphArgs): GraphInstance<boolean> {
    return new PublicGraph(div, { ...config, webgpu: config?.webgpu ?? true }, device)
  },
})

export * from '@/graph'
export { GraphSimulation } from '@/graph/webgpu/simulation'
