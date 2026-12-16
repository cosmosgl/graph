import { expect, it, vi } from 'vitest'
import { Buffer, type Device, luma } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { Graph } from '@cosmos.gl/graph'
import { GraphSimulation } from '@/graph/webgpu'

function limitStorageTo128Bytes (device: Device): void {
  Object.defineProperty(device, 'limits', { value: Object.create(device.limits, { maxStorageBufferBindingSize: { value: 128 } }) })
}

it('preserves the last row through static queries, enabling every force, a pointer kick and a later pause', async () => {
  const count = 97 * 256 + 1
  const pinned = count - 3
  const moving = count - 2
  const absent = count - 1
  const positions = new Float32Array(count * 2).fill(NaN)
  positions.set([110, 100], 0)
  positions.set([120, 100, 122, 100], pinned * 2)

  const run = async (limitRows: boolean): Promise<Float32Array> => {
    const simulation = new GraphSimulation({
      enableSimulation: false,
      rescalePositions: false,
      randomSeed: 'multi-row',
      simulationGravity: 0.3,
      simulationCenter: 0.1,
      simulationRepulsion: 0.1,
      simulationLinkSpring: 0.3,
      simulationAttractor: 0.1,
      simulationCluster: 0.2,
      simulationCollision: 0.3,
      simulationCollisionRadius: 2,
    })
    try {
      await simulation.ready
      if (limitRows) {
        // The GPU is real. Limit the layout to 97 groups on each axis so the
        // last live point exercises a second row of both 64- and 256-lane jobs.
        const device = simulation.device!
        Object.defineProperty(device, 'limits', { value: Object.create(device.limits, { maxComputeWorkgroupsPerDimension: { value: 97 } }) })
      }
      simulation.setPointPositions(positions, true)
      simulation.setLinks(Float32Array.of(0, moving))
      simulation.setPinnedPoint(pinned, true)
      const clusters = new Array<number | undefined>(count).fill(undefined)
      clusters[0] = clusters[moving] = 0
      simulation.setPointClusters(clusters)
      simulation.setClusterPositions([-30, 80])
      const attractors = new Float32Array(count * 2).fill(NaN)
      attractors.set([101, 103], moving * 2)
      simulation.setPointAttractors(attractors)
      simulation.applyData(1)
      const source = simulation.getPointPositionBuffer()!
      expect(source.count).toBe(count)
      expect(source.buffer.byteLength).toBe(count * 16)
      expect(await simulation.getBoundsAsync()).toEqual([110, 100, 122, 100])
      expect(await simulation.getClusterPositionsAsync()).toEqual([116, 100])
      const ids = [0, pinned, moving, absent]
      const staticXY = Float32Array.of(110, 100, 120, 100, 122, 100, NaN, NaN)
      expect(await simulation.getPointPositionsByIndicesAsync(ids)).toEqual(staticXY)
      const repeated = new Array<number>(97 * 64 + 1).fill(absent)
      repeated[repeated.length - 1] = moving
      expect((await simulation.getPointPositionsByIndicesAsync(repeated)).slice(-4)).toEqual(Float32Array.of(NaN, NaN, 122, 100))
      simulation.step()
      expect(await simulation.getPointPositionsByIndicesAsync(ids)).toEqual(staticXY)
      simulation.setConfig({ enableSimulation: true })
      simulation.step()
      simulation.applyMouseRepulsion(110, 90)
      const active = await simulation.getPointPositionsByIndicesAsync(ids)
      expect(active.slice(2, 4)).toEqual(Float32Array.of(120, 100))
      expect(active.slice(4, 6)).not.toEqual(Float32Array.of(122, 100))
      expect(active.slice(6)).toEqual(Float32Array.of(NaN, NaN))
      simulation.setConfig({ enableSimulation: false })
      simulation.step()
      expect(await simulation.getPointPositionsByIndicesAsync(ids)).toEqual(active)
      return active
    } finally { simulation.destroy() }
  }
  expect(await run(true)).toEqual(await run(false))
})

it('retries an unsupported owned binding limit on a fresh core device', async () => {
  type Descriptor = { requiredLimits?: { maxStorageBufferBindingSize?: number } }
  type Adapter = { requestDevice(descriptor?: Descriptor): Promise<unknown> }
  const { gpu } = navigator as Navigator & { gpu: { requestAdapter(): Promise<Adapter> } }
  const prototype = Object.getPrototypeOf(await gpu.requestAdapter()) as Adapter
  const request = prototype.requestDevice
  const requested: Array<number | undefined> = []
  const baseline = 128 * 1024 * 1024
  const spy = vi.spyOn(prototype, 'requestDevice').mockImplementation(function (this: Adapter, descriptor) {
    const bytes = descriptor?.requiredLimits?.maxStorageBufferBindingSize
    requested.push(bytes)
    if (bytes && bytes > baseline) return Promise.reject(new DOMException('Unsupported maxStorageBufferBindingSize limit', 'OperationError'))
    return request.call(this, descriptor)
  })
  const simulation = new GraphSimulation({ enableSimulation: false, rescalePositions: false })
  try {
    await simulation.ready
    expect(requested).toEqual([160_000_000, undefined])
    expect(simulation.device!.limits.maxStorageBufferBindingSize).toBe(baseline)
    simulation.setPointPositions(Float32Array.of(100, 100, 120, 100), true)
    simulation.applyData()
    expect(await simulation.getBoundsAsync()).toEqual([100, 100, 120, 100])
  } finally { simulation.destroy(); spy.mockRestore() }
})

it('reports the granted binding size on a borrowed device and accepts a smaller replacement after rejection', async () => {
  const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
  const simulation = new GraphSimulation({ enableSimulation: false, rescalePositions: false }, Promise.resolve(device))
  try {
    await simulation.ready
    expect(simulation.device).toBe(device)
    expect(simulation.ownsDevice).toBe(false)
    limitStorageTo128Bytes(device)
    const initial = Float32Array.of(1, 2, 3, 4)
    simulation.setPointPositions(initial, true)
    simulation.applyData()
    const source = simulation.getPointPositionBuffer()!
    simulation.setPointPositions(new Float32Array(18), true)
    expect(() => simulation.applyData()).toThrow(/Point position buffer requires 144 bytes of storage .*128/)
    expect(simulation.data.pointPositions).toBe(initial)
    expect(simulation.getPointPositionBuffer()!.buffer).toBe(source.buffer)
    expect(await simulation.getPointPositionsAsync()).toEqual(initial)
    await expect(simulation.getPointPositionsByIndicesAsync(Array<number>(9).fill(0))).rejects.toThrow(/Gathered position buffer requires 144 bytes/)
    simulation.setPointPositions(Float32Array.of(5, 6, 7, 8), true)
    simulation.applyData()
    expect(await simulation.getBoundsAsync()).toEqual([5, 6, 7, 8])
  } finally { simulation.destroy(); device.destroy() }
})

it('keeps an empty simulation empty after its first spring upload is rejected', async () => {
  const simulation = new GraphSimulation()
  try {
    await simulation.ready
    limitStorageTo128Bytes(simulation.device!)
    const positions = Float32Array.of(1, 2, 3, 4)
    const tracker = simulation.trackPoints([0, 1])
    simulation.setPointPositions(positions, true)
    simulation.setLinks(Float32Array.from({ length: 18 }, (_, i) => i % 2))
    expect(() => simulation.applyData()).toThrow(/144 bytes.*128/)
    expect(simulation.data.pointsNumber).toBeUndefined()
    expect(simulation.data.linksNumber).toBeUndefined()
    expect(simulation.data.targetPointsNumber).toBe(0)
    expect(simulation.getPointPositionBuffer()).toBeUndefined()
    expect(await simulation.getPointPositionsAsync()).toHaveLength(0)
    expect(await tracker.positionsAsync()).toEqual(new Map())

    simulation.setLinks(Float32Array.of(0, 1))
    simulation.applyData()
    expect(simulation.data.linksNumber).toBe(1)
    expect(await simulation.getPointPositionsAsync()).toEqual(positions)
    expect(await tracker.positionsAsync()).toEqual(new Map([[0, [1, 2]], [1, [3, 4]]]))
  } finally { simulation.destroy() }
})

function rejectAllocation (
  device: Device, apply: () => void, matches: (props: Parameters<Device['createBuffer']>[0]) => boolean, occurrence = 1
): void {
  const allocate = device.createBuffer.bind(device)
  let matchingAllocations = 0
  const allocations = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
    if (matches(props) && ++matchingAllocations === occurrence) throw new Error('injected allocation failure')
    return allocate(props)
  })
  try {
    expect(apply).toThrow('injected allocation failure')
    for (const allocation of allocations.mock.results) {
      if (allocation.type === 'return') expect(allocation.value.destroyed).toBe(true)
    }
  } finally { allocations.mockRestore() }
}

it.each([
  { layout: 'the replacement layout', pointer: undefined },
  { layout: 'the submitted pointer movement', pointer: [90, 101] as const },
])('preserves $layout when gravity submission fails and retries from it', async ({ pointer }) => {
  const tick = vi.fn()
  const simulation = new GraphSimulation({
    enableSimulation: true,
    rescalePositions: false,
    randomSeed: 42,
    simulationGravity: 0.5,
    simulationFriction: 0.7,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationLinkSpring: 0,
    simulationCollision: 0,
    simulationCluster: 0,
    simulationAttractor: 0,
    onSimulationTick: tick,
  })
  const apply = (positions: Float32Array): void => {
    simulation.setPointPositions(positions)
    simulation.applyData(1)
  }
  try {
    await simulation.ready
    apply(Float32Array.of(10, 11, 20, 21))
    const replacement = Float32Array.of(100, 101, 200, 201)
    apply(replacement)
    const { device, buffer, version } = simulation.getPointPositionBuffer()!
    const { alpha } = simulation.store
    const { progress } = simulation
    expect(await simulation.getPointPositionsAsync()).toEqual(replacement)

    const failure = new Error('injected gravity submission failure')
    const forward = device.submit.bind(device)
    const submit = vi.spyOn(device, 'submit')
    if (pointer) submit.mockImplementationOnce(forward)
    submit.mockImplementationOnce(command => {
      command?.destroy()
      throw failure
    })
    let thrown: unknown
    try {
      if (pointer) simulation.runSimulationStep(true, pointer)
      else simulation.step()
    } catch (error) { thrown = error } finally { submit.mockRestore() }
    expect(thrown).toBe(failure)
    expect(simulation.store.alpha).toBe(alpha)
    expect(simulation.progress).toBe(progress)
    expect(tick).not.toHaveBeenCalled()
    const retained = simulation.getPointPositionBuffer()!
    const positions = await simulation.getPointPositionsAsync()
    expect(retained.version).toBe(version + (pointer ? 1 : 0))
    if (pointer) expect(positions[0]).toBeGreaterThan(replacement[0]!)
    else {
      expect(positions).toEqual(replacement)
      expect(retained.buffer).toBe(buffer)
    }

    simulation.step()
    expect(simulation.getPointPositionBuffer()!.version).toBe(retained.version + 1)
    expect(tick).toHaveBeenCalledTimes(1)
    const retry = await simulation.getPointPositionsAsync()
    expect(retry[0]).toBeGreaterThan(positions[0]!)

    // Compare with an uninterrupted run on the same device.
    apply(replacement)
    if (pointer) {
      simulation.applyMouseRepulsion(...pointer)
      expect(await simulation.getPointPositionsAsync()).toEqual(positions)
    }
    simulation.step()
    expect(await simulation.getPointPositionsAsync()).toEqual(retry)
  } finally { simulation.destroy() }
})

it('publishes a spring step without allocating a size binding when collision is off', async () => {
  const initial = Float32Array.of(1750, 2048, 1950, 2048)
  const simulation = new GraphSimulation({
    enableSimulation: true,
    rescalePositions: false,
    randomSeed: 42,
    simulationCollision: 0,
    simulationGravity: 0.5,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationLinkSpring: 0,
    simulationLinkDistance: 10,
    simulationLinkDistRandomVariationRange: [1, 1],
    simulationFriction: 0.7,
  })
  try {
    await simulation.ready
    simulation.setPointPositions(initial)
    simulation.setLinks(Float32Array.of(0, 1))
    simulation.applyData(1)
    simulation.step()
    const before = await simulation.getPointPositionsAsync()
    const { version } = simulation.getPointPositionBuffer()!
    expect(before).not.toEqual(initial)

    simulation.setConfig({ simulationLinkSpring: 1 })
    const device = simulation.device!
    const allocate = device.createBuffer.bind(device)
    const allocations = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
      if ('usage' in props && props.usage === Buffer.STORAGE && props.byteLength === 4) {
        throw new Error('injected spring size binding allocation failure')
      }
      return allocate(props)
    })
    try {
      simulation.step()
    } finally { allocations.mockRestore() }
    expect(simulation.getPointPositionBuffer()!.version).toBe(version + 1)
    const after = await simulation.getPointPositionsAsync()
    const beforeGap = Math.abs(before[2]! - before[0]!)
    const afterGap = Math.abs(after[2]! - after[0]!)
    expect(afterGap).toBeLessThan(beforeGap / 2)
  } finally { simulation.destroy() }
})

it.each([
  { entry: 'applyData', points: 2, links: 9, bytes: 144 },
  { entry: 'applyData', points: 3, links: 9, bytes: 144 },
  { entry: 'applyData', points: 2, links: 7, bytes: 112, injectFailure: true },
  { entry: 'render', points: 3, links: 5, bytes: 160 },
  { entry: 'render', points: 3, links: 3, bytes: 96, injectFailure: true },
])('preserves the applied graph when $entry rejects $links links with $points proposed points', async ({ entry, points, links, bytes, injectFailure }) => {
  const initial = Float32Array.of(1, 2, 3, 4)
  const initialLinks = Float32Array.of(0, 1)
  const replacement = Float32Array.of(11, 12, 13, 14, 15, 16).subarray(0, 2 * points)
  const validLinks = Float32Array.of(1, 0, 0, points - 1)
  const config = {
    rescalePositions: false,
    enableRenderLoop: false,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationRepulsion: 0,
    // Keep the endpoints farther apart than the sampled rest length. The
    // spring's short-distance clamp would otherwise hide a changed seed.
    simulationLinkDistance: 1,
  }
  const run = async (rejectFirst: boolean, randomSeed = 'rejected-update'): Promise<Float32Array> => {
    const settings = { ...config, randomSeed }
    const graph = entry === 'render' ? new Graph(null, { ...settings, webgpu: true }) : undefined
    const simulation = graph?.simulation ?? new GraphSimulation(settings)
    const api = graph ?? simulation
    const apply = (): void => {
      if (graph) graph.render(1, 0)
      else simulation.applyData(1)
    }
    try {
      await api.ready
      const device = simulation.device!
      limitStorageTo128Bytes(device)
      const initialAllocations = injectFailure && rejectFirst ? vi.spyOn(device, 'createBuffer') : undefined
      api.setPointPositions(initial, true)
      api.setLinks(initialLinks)
      apply()
      const live = initialAllocations?.mock.results.flatMap(result =>
        result.type === 'return' && !result.value.destroyed ? [result.value] : [])
      initialAllocations?.mockRestore()
      const source = api.getPointPositionBuffer()!
      const indices = [0, 1, 2]
      graph?.trackPointPositionsByIndices(indices)
      const tracker = graph
        ? {
          positions: () => graph.getTrackedPointPositionsMap(),
          positionsAsync: () => graph.getTrackedPointPositionsMapAsync(),
        }
        : simulation.trackPoints(indices)
      const tracked = new Map([[0, [1, 2]], [1, [3, 4]]])
      expect(await tracker.positionsAsync()).toEqual(tracked)

      api.setPointPositions(replacement, true)
      if (rejectFirst) {
        // Nine springs need 144 bytes per direction. Five fit, but their drawing records need 160 bytes.
        api.setLinks(Float32Array.from({ length: 2 * links }, (_, i) => i % 2))
        const pending = tracker.positionsAsync()
        if (injectFailure && graph) rejectAllocation(device, apply, props => 'id' in props && props.id === 'cosmos-link-style')
        else if (injectFailure) rejectAllocation(device, apply, props => props.byteLength === bytes, 2)
        else expect(apply).toThrow(new RegExp(`${bytes} bytes.*128`))
        for (const buffer of live ?? []) expect(buffer.destroyed).toBe(false)
        expect(simulation.data.pointsNumber).toBe(2)
        expect(simulation.data.linksNumber).toBe(1)
        expect(simulation.data.pointPositions).toEqual(initial)
        expect(simulation.data.links).toEqual(initialLinks)
        const retained = api.getPointPositionBuffer()!
        expect(retained.buffer).toBe(source.buffer)
        expect(retained.buffer.destroyed).toBe(false)
        expect(retained.count).toBe(source.count)
        expect(retained.version).toBe(source.version)
        expect(tracker.positions()).toEqual(tracked)
        expect(await pending).toEqual(tracked)
        expect(await tracker.positionsAsync()).toEqual(tracked)
        expect(await api.getPointPositionsAsync()).toEqual(initial)
      }

      // Correct only the links: the uncommitted positions must still be available for retry.
      api.setLinks(validLinks)
      apply()
      expect(simulation.data.pointsNumber).toBe(points)
      expect(simulation.data.linksNumber).toBe(2)
      expect(simulation.data.links).toEqual(validLinks)
      const next = api.getPointPositionBuffer()!
      expect(next.count).toBe(points)
      expect(next.version).toBe(source.version + 1)
      expect(await api.getPointPositionsAsync()).toEqual(replacement)
      const restored = new Map([[0, [11, 12]], [1, [13, 14]]])
      if (points === 3) restored.set(2, [15, 16])
      expect(await tracker.positionsAsync()).toEqual(restored)

      api.step()
      return await api.getPointPositionsAsync()
    } finally { api.destroy() }
  }
  // Rejection must not consume the seeded draws that set spring rest lengths.
  const clean = await run(false)
  expect(await run(true)).toEqual(clean)
  if (entry === 'applyData' && points === 2 && !injectFailure) expect(await run(false, 'different-seed')).not.toEqual(clean)
})

it('retargets the displayed position on a later dispatch row during a transition', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:160px;height:100px'
  document.body.append(host)
  const graph = new Graph(host, { webgpu: true, enableSimulation: false, enableRenderLoop: false, rescalePositions: false, fitViewOnInit: false })
  const tail = 190
  const update = (x: number, duration: number): void => {
    const xy = new Float32Array(2 * (tail + 1)).fill(NaN)
    xy.set([x, 2048], 2 * tail)
    graph.setPointPositions(xy, true)
    graph.render(undefined, duration)
  }
  const read = async (): Promise<number> => (await graph.simulation.getPointPositionsByIndicesAsync([tail]))[0]!
  try {
    await graph.ready
    update(2048, 0)
    const device = graph.simulation.device!
    const limits = Object.create(device.limits, { maxComputeWorkgroupsPerDimension: { value: 2 } })
    Object.defineProperty(device, 'limits', { value: limits })
    let clock = performance.now()
    const time = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      update(2068, 100)
      clock += 50
      graph.renderOneFrame()
      expect(await read()).toBe(2058)
      update(2038, 100)
      clock += 50
      graph.renderOneFrame()
      expect(await read()).toBe(2048)
      clock += 50
      graph.renderOneFrame()
      expect(await read()).toBe(2038)
    } finally { time.mockRestore() }
  } finally { graph.destroy(); host.remove() }
})
