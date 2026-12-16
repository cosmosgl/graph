import type { Device } from '@luma.gl/core'
import { GraphSimulation, type GraphSimulationConfig } from '@cosmos.gl/graph'
import { GraphSimulation as WebGPUGraphSimulation } from '@/graph/webgpu/simulation'
import { graphBackend } from './graph-contract'

export type ContractSimulation = GraphSimulation | WebGPUGraphSimulation

export function createContractSimulation (config?: GraphSimulationConfig, devicePromise?: Promise<Device>): ContractSimulation {
  return graphBackend === 'webgpu' ? new WebGPUGraphSimulation(config, devicePromise) : new GraphSimulation(config, devicePromise)
}
