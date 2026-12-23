import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createContractDevice } from '../host-target'

function startupReads (graph: ReturnType<typeof createContractGraph>): Promise<unknown>[] {
  const reads: Promise<unknown>[] = [
    graph.getPointPositionsAsync(),
    graph.getTrackedPointPositionsMapAsync(),
    graph.findPointsInRectAsync([[0, 0], [100, 100]]),
    graph.findPointsInPolygonAsync([[0, 0], [100, 0], [0, 100]]),
    graph.findPointsInPolygonAsync([[0, 0], [100, 0]]),
  ]
  if (graph.backend === 'webgpu') reads.push(graph.getClusterPositionsAsync())
  return reads
}

it('rejects a borrowed device that is already lost', async () => {
  const { device, destroy } = await createContractDevice()
  destroy()
  const graph = createContractGraph(null, undefined, Promise.resolve(device))
  try {
    await expect(graph.ready).rejects.toThrow(/lost (WebGL 2|WebGPU) device/)
    expect(graph.isReady).toBe(false)
    expect(graph.simulation.device).toBeUndefined()
  } finally {
    graph.destroy()
  }
})

it('propagates a rejected device promise without attaching a canvas', async () => {
  const host = document.createElement('div')
  const error = new Error('host device unavailable')
  const graph = createContractGraph(host, undefined, Promise.reject(error))
  try {
    const pending = [graph.ready, ...startupReads(graph)]
    await Promise.all(pending.map(read => expect(read).rejects.toBe(error)))
    expect(graph.isReady).toBe(false)
    expect(host.childElementCount).toBe(0)
  } finally {
    graph.destroy()
  }
})

it('discards queued work when destroyed before the device is ready', async () => {
  const host = document.createElement('div')
  const drawn = vi.fn()
  const graph = createContractGraph(host, { onSimulationStart: drawn })
  try {
    graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048))
    graph.render()
    graph.destroy()
    await graph.ready
    expect(host.childElementCount).toBe(0)
    expect(graph.isReady).toBe(false)
    expect(drawn).not.toHaveBeenCalled()
  } finally {
    graph.destroy()
  }
})

it('settles reads on destruction before a borrowed device arrives', async () => {
  const { device, destroy } = await createContractDevice()
  let release!: (value: typeof device) => void
  const pending = new Promise<typeof device>(resolve => { release = resolve })
  const graph = createContractGraph(null, undefined, pending)
  const read = vi.spyOn(graph.simulation, 'getPointPositionsAsync')
  const submit = vi.spyOn(device, 'submit')
  try {
    graph.setPointPositions(Float32Array.of(1000, 1000))
    graph.render()
    const waiting = startupReads(graph)
    graph.destroy()

    const empty: unknown[] = [new Float32Array(), null, null, null, null]
    if (graph.backend === 'webgpu') empty.push([])
    expect(await Promise.all(waiting)).toEqual(empty)
    expect(await Promise.all(startupReads(graph))).toEqual(empty)

    release(device)
    await graph.ready
    expect(read).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  } finally {
    submit.mockRestore()
    read.mockRestore()
    graph.destroy()
    destroy()
  }
})

it('reads the applied layout into independent outputs after startup', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:100px'
  document.body.append(host)
  const graph = createContractGraph(host, { enableSimulation: false, rescalePositions: false, enableRenderLoop: false })
  const positions = Float32Array.of(1000, 1000, 1050, 1000)
  try {
    graph.setPointPositions(positions)
    graph.setPointClusters([0, 0])
    graph.render()
    const first = new Float32Array(4)
    const second = new Float32Array(5).fill(-1)
    const reads = Promise.all([
      graph.getPointPositionsAsync(first),
      graph.getPointPositionsAsync(second),
      graph.getTrackedPointPositionsMapAsync(),
      graph.getClusterPositionsAsync?.(),
    ])
    graph.trackPointPositionsByIndices([1])
    // A later setter without render() must leave the applied layout intact.
    graph.setPointPositions(Float32Array.of(500, 500))

    const [a, b, tracked, clusters] = await reads
    expect(a).toBe(first)
    expect(b).toBe(second)
    expect(first).toEqual(positions)
    expect(second).toEqual(Float32Array.of(...positions, -1))
    expect(tracked).toEqual(new Map([[1, [1050, 1000]]]))
    if (graph.backend === 'webgpu') expect(clusters).toEqual([1025, 1000])
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('applies queued data before notifying an early ready observer', async () => {
  const graph = createContractGraph(null, { enableSimulation: false, rescalePositions: false })
  const positions = Float32Array.of(1000, 1000, 1050, 1000)
  try {
    const positionsAtReady = graph.ready.then(() => graph.getPointPositionsAsync())
    graph.setPointPositions(positions)
    graph.render(1, 0)

    const early = graph.getPointPositionsAsync()
    await graph.ready
    graph.setPointPositions(Float32Array.of(900, 900, 950, 900))
    graph.render(1, 0)
    expect(await early).toEqual(positions)
    expect(await positionsAtReady).toEqual(positions)
  } finally {
    graph.destroy()
  }
})

it('reports a failed queued operation once and continues startup work', async () => {
  let duringReplay: Promise<Float32Array> | undefined
  const failure = new Error('queued start callback failed')
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const graph = createContractGraph(null, {
    enableSimulation: false,
    rescalePositions: false,
    onSimulationStart: () => {
      duringReplay ??= graph.getPointPositionsAsync()
      throw failure
    },
  })
  try {
    graph.setPointPositions(Float32Array.of(1000, 1000))
    graph.render(1, 0)
    graph.setConfigPartial({ enableSimulation: true })
    const replacement = Float32Array.of(1100, 1000, 1150, 1000)
    graph.setPointPositions(replacement)
    graph.render(1, 0)

    await graph.ready
    expect(graph.isReady).toBe(true)
    expect(await duringReplay).toEqual(replacement)

    graph.stop()
    expect(() => graph.start()).toThrow(failure)
    expect(consoleError.mock.calls.filter(args => args.includes(failure))).toHaveLength(1)
  } finally {
    graph.destroy()
    consoleError.mockRestore()
  }
})

it('cleans up a failed canvas setup and leaves the borrowed device usable', async () => {
  const host = document.createElement('div')
  const canvas = document.createElement('canvas')
  const { device, destroy } = await createContractDevice({ createCanvasContext: { canvas } })
  const failure = new Error('canvas setup failed')
  const setProps = vi.spyOn(device.canvasContext!, 'setProps').mockImplementationOnce(() => { throw failure })
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const graph = createContractGraph(host, undefined, Promise.resolve(device))
  try {
    graph.setConfigPartial({ simulationGravity: 0.987 })
    await expect(graph.getPointPositionsAsync()).rejects.toBe(failure)
    await expect(graph.ready).rejects.toBe(failure)
    expect(graph.isReady).toBe(false)
    expect(graph.simulation.isReady).toBe(false)
    expect(graph.config.simulationGravity).not.toBe(0.987)
    expect(canvas.parentElement).toBeNull()

    const recovery = createContractGraph(null, { enableSimulation: false, rescalePositions: false }, Promise.resolve(device))
    try {
      const positions = Float32Array.of(1000, 1000)
      recovery.setPointPositions(positions)
      recovery.render(1, 0)
      await recovery.ready
      expect(await recovery.getPointPositionsAsync()).toEqual(positions)
    } finally {
      recovery.destroy()
    }
  } finally {
    graph.destroy()
    consoleError.mockRestore()
    setProps.mockRestore()
    destroy()
  }
})

it.each([
  { first: 'start', second: 'stop', running: false },
  { first: 'stop', second: 'start', running: true },
] as const)('replays $first then $second in order before the device is ready', async ({ first, second, running }) => {
  const graph = createContractGraph(null, { rescalePositions: false })
  const positions = Float32Array.of(1000, 1000, 1050, 1000)
  try {
    graph.setPointPositions(positions)
    graph.render(1, 0)
    graph[first]()
    graph[second]()

    await graph.ready
    expect(graph.isSimulationRunning).toBe(running)
    expect(await graph.getPointPositionsAsync()).toEqual(positions)
  } finally {
    graph.destroy()
  }
})
