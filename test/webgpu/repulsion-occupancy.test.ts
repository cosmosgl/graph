import { luma } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, it, vi } from 'vitest'
import { Graph } from '@cosmos.gl/graph'
import { ALL_PAIRS_MAX_POINTS, OCCUPANCY_INTERVAL } from '@/graph/modules/ForceManyBody/settings'
import { createOccupancyMeasurement } from '../../src/webgpu/modules/ForceManyBody/occupancy'
import { upload } from '../../src/webgpu/modules/Shared/compute'
import { resourceScope } from '../../src/webgpu/modules/Shared/resource-scope'

it.each([false, true])('creates the occupancy shader only for automatic frames on an owned device (borrowed: %s)', async borrow => {
  const borrowedDevice = borrow
    ? await luma.createDevice({
      type: 'webgpu',
      adapters: [webgpuAdapter],
      createCanvasContext: { canvas: document.createElement('canvas') },
      waitForPageLoad: false,
    })
    : undefined
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  const tick = vi.fn()
  const graph = new Graph(host, {
    webgpu: true,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    onSimulationTick: tick,
  }, borrowedDevice && Promise.resolve(borrowedDevice))
  try {
    await graph.ready
    const createShader = vi.spyOn(graph.simulation.device!, 'createShader')
    const occupancy = expect.objectContaining({ id: expect.stringContaining('cosmos-countOccupancy-compute') })
    try {
      const pointCount = ALL_PAIRS_MAX_POINTS + 1
      const rowWidth = Math.ceil(Math.sqrt(pointCount))
      const positions = new Float32Array(pointCount * 2)
      for (let i = 0; i < pointCount; i++) {
        positions[i * 2] = (i % rowWidth) * 32
        positions[i * 2 + 1] = Math.floor(i / rowWidth) * 32
      }
      graph.setPointPositions(positions)
      graph.render(1, 0)
      graph.step()
      graph.renderOneFrame()
      expect(tick).toHaveBeenCalledTimes(2)
      expect(createShader).not.toHaveBeenCalledWith(occupancy)

      graph.setConfigPartial({ enableRenderLoop: true })
      await expect.poll(() => tick.mock.calls.length).toBeGreaterThan(2)
      graph.pause()
      if (borrow) {
        expect(createShader).not.toHaveBeenCalledWith(occupancy)
      } else {
        expect(createShader).toHaveBeenCalledWith(occupancy)
      }
    } finally { createShader.mockRestore() }
  } finally {
    graph.destroy()
    borrowedDevice?.destroy()
    host.remove()
  }
})

it('adapts to dense finest cells and requires two consecutive readings before changing the slot budget', async () => {
  const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
  const scope = resourceScope()
  try {
    const width = 32
    const measure = scope.own(createOccupancyMeasurement(device, width))
    // The coarser levels share the same buffer. Their counts must be excluded.
    const values = new Float32Array((width * width + 1) * 4)
    values[width * width * 4 + 2] = 1000
    values[2] = 8
    const cells = scope.own(upload(device, values))
    async function sample (ticks: number): Promise<void> {
      const pass = device.beginComputePass()
      for (let i = 0; i < ticks; i++) measure.encode(pass, cells)
      pass.end()
      device.submit()
      await measure.collect()
    }

    await sample(1)
    expect(measure.wanted).toBe(8)
    values[2] = 33
    cells.write(values)
    await sample(OCCUPANCY_INTERVAL)
    expect(measure.wanted).toBe(8)
    await sample(OCCUPANCY_INTERVAL)
    expect(measure.wanted).toBe(64)
    measure.reset()
    expect(measure.wanted).toBeUndefined()
    values[2] = 16
    cells.write(values)
    await sample(1)
    expect(measure.wanted).toBe(16)
  } finally { scope.destroy(); device.destroy() }
})
