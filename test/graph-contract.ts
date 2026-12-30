import type { Device } from '@luma.gl/core'
import { expect, inject } from 'vitest'
import { Graph, type GraphConfig } from '@cosmos.gl/graph'

declare module 'vitest' {
  interface ProvidedContext {
    graphBackend: 'webgl' | 'webgpu';
  }
}

export const graphBackend = inject('graphBackend')

export function createContractGraph (
  container: HTMLDivElement | null | undefined, config?: GraphConfig, devicePromise?: Promise<Device>
): Graph<boolean> {
  const graph = graphBackend === 'webgpu'
    ? new Graph(container, { ...config, webgpu: true }, devicePromise)
    : new Graph(container, config, devicePromise)
  expect(graph.backend).toBe(graphBackend)
  return graph
}
