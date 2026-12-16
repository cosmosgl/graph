import { Buffer, type ComputePass, type Device } from '@luma.gl/core'
import type { Kernel } from '@luma.gl/graph/api'
import type { GraphConfigInterface } from '@/graph/config'
import type { GraphData, LinksByPoint } from '@/graph/modules/GraphData'
import { ensureVec2 } from '@/graph/modules/Shared/uniform-utils'
import type { Store } from '@/graph/modules/Store'
import { defaultConfigValues } from '@/graph/variables'
import { resourceScope } from '@/graph/webgpu/modules/Shared/resource-scope'
import { assertStorageSize, kernel, upload, workgroupGrid, type WorkgroupGrid } from '@/graph/webgpu/modules/Shared/compute'
import type { SimulationUpload } from '@/graph/webgpu/simulation-upload'
import source from './force-link.wgsl?raw'

type Scope = ReturnType<typeof resourceScope>
type Direction = {offsets: Buffer; edges: Buffer}
const springStride = 4

export function createSpringKernel (device: Device, scope: Scope): Kernel {
  const read = 'read-only-storage'
  return kernel(device, scope, source, 'main',
    [['positions', read], ['offsets', read], ['edges', read], ['sizes', read], ['params', 'uniform'], ['forces', 'storage']])
}

/** CSR order, degrees, per-link weights and defaults come from the public graph data model. */
function packSpringEdges (edges: Uint32Array, group: LinksByPoint, data: GraphData, sampleDistance: () => number): void {
  const props = new Float32Array(edges.buffer)
  const degrees = data.degree!
  for (let i = 0; i < group.offsets.length - 1; i++) {
    for (let j = group.offsets[i]!; j < group.offsets[i + 1]!; j++) {
      const other = group.neighbors[j]!
      const degree = degrees[i]!; const otherDegree = degrees[other]!
      let strength = data.linkStrength?.[group.linkIndices[j]!]
      if (strength === undefined || !Number.isFinite(strength) || strength < 0) {
        strength = 1 / Math.max(1, Math.min(degree, otherDegree))
      }
      const at = springStride * j
      edges[at] = other
      props[at + 1] = otherDegree / (degree + otherDegree)
      props[at + 2] = Math.sqrt(strength)
      props[at + 3] = sampleDistance()
    }
  }
}

export class ForceLink {
  private readonly groups: WorkgroupGrid
  private readonly params: Buffer
  private topology = resourceScope()
  private directions: Direction[] = []

  public constructor (
    private readonly device: Device,
    scope: Scope,
    private readonly count: number,
    private readonly store: Store,
    private readonly program: Kernel
  ) {
    this.groups = workgroupGrid(Math.ceil(count / 64), device.limits.maxComputeWorkgroupsPerDimension)
    this.params = scope.own(upload(device, new Float32Array(12), Buffer.UNIFORM))
  }

  public static checkCapacity (device: Device, data: GraphData): void {
    // Both directions contain exactly the links whose two endpoints exist.
    const group = data.linksBySource
    if (!group?.neighbors.length) return
    assertStorageSize(device, group.offsets.byteLength, 'Spring offset buffer')
    assertStorageSize(device, group.neighbors.length * springStride * Uint32Array.BYTES_PER_ELEMENT, 'Spring edge buffer')
  }

  public stageTopology (data: GraphData, batch: SimulationUpload): void {
    const next = resourceScope()
    const directions: Direction[] = []
    batch.replace(this.topology, next, topology => { this.topology = topology; this.directions = directions })
    const linkCount = data.linksBySource?.neighbors.length ?? 0
    if (!linkCount) return
    // writeBuffer copies its input, so both directions can use the same scratch array.
    const records = new Uint32Array(linkCount * springStride)
    // Both directions consume one seeded sequence in CSR order. Resolve the
    // sampler for this update so a later seed change applies to the next batch.
    const sampleDistance = this.store.getRandomFloatGenerator(0, 1)
    for (const group of [data.linksBySource, data.linksByTarget]) {
      if (!group?.neighbors.length) continue
      const offsets = next.own(upload(this.device, group.offsets))
      const edges = next.own(this.device.createBuffer({
        byteLength: records.byteLength,
        usage: Buffer.STORAGE | Buffer.COPY_DST,
      }))
      directions.push({ offsets, edges })
      batch.fillAfterAllocation(() => {
        packSpringEdges(records, group, data, sampleDistance)
        edges.write(records)
      })
    }
  }

  public prepare (config: GraphConfigInterface): void {
    if (!this.directions.length) return
    const [minLinkDistanceMultiplier, maxLinkDistanceMultiplier] = ensureVec2(
      config.simulationLinkDistRandomVariationRange,
      defaultConfigValues.simulationLinkDistRandomVariationRange as [number, number]
    )
    this.params.write(new Float32Array([
      config.simulationLinkSpring, config.simulationLinkDistance, minLinkDistanceMultiplier, maxLinkDistanceMultiplier,
      this.store.alpha, config.simulationCollision ? 1 : 0, config.simulationCollisionRadius ?? 0, config.simulationCollisionPadding,
      this.count,
    ]))
  }

  public encode (pass: ComputePass, current: () => Buffer, sizes: Buffer | undefined, forces: Buffer, integrate: (pass: ComputePass) => void): void {
    for (const direction of this.directions) {
      // With collision off the shader never reads sizes, so the read-only offsets also satisfy that binding.
      const bindings = { positions: current(), ...direction, sizes: sizes ?? direction.offsets, params: this.params, forces }
      this.program.dispatch(pass, { ...this.groups, bindings })
      integrate(pass)
    }
  }

  public releaseTopology (): void {
    this.topology.destroy()
    this.topology = resourceScope()
    this.directions = []
  }
}
