import { expect, it, vi } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createContractDevice } from '../host-target'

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
    await expect(graph.ready).rejects.toBe(error)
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
