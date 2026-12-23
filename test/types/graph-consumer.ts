import { Graph, LinkArrowPosition, type GraphOptions } from '@cosmos.gl/graph'

// Keep these exports inferred. Emitting a consumer library's declarations must
// be able to name the constructor and both instances without expanding private fields.
declare const useWebGPU: boolean
export const GraphAlias = Graph
export const webgl = new Graph(null)
export const webgpu = new Graph(null, { webgpu: true })
export const selected = new Graph(null, useWebGPU ? { webgpu: true } : {})

export function createGraph<GPU extends boolean> (options: GraphOptions<GPU>): Graph<GPU> {
  return new Graph(null, options)
}

export function selectBackend<GPU extends boolean> (webgpu: GPU): Graph<GPU> {
  return new Graph(null, { webgpu })
}

selected.setLinks(Uint32Array.of(0, 1))
selected.setLinkArrowPositions(Float32Array.of(LinkArrowPosition.Target))
webgl.getPointPositionTexture()
webgpu.getClusterPositionsAsync()
// @ts-expect-error WebGPU requires asynchronous position reads.
webgpu.getPointPositions()
// @ts-expect-error The backend must be known before a synchronous read.
selected.getPointPositions()
if (selected.backend === 'webgl') selected.getPointPositions()
else selected.getClusterPositionsAsync()

class CustomGraph extends Graph {}
new CustomGraph(null, { enableSimulation: false }).getPointPositions()
// @ts-expect-error Only the Graph constructor can opt into WebGPU.
new CustomGraph(null, { webgpu: true }).destroy()
// @ts-expect-error An explicit WebGPU type requires the runtime flag.
new Graph<true>(null, {}).destroy()
