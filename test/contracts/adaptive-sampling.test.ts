import { Buffer } from '@luma.gl/core'
import { Model } from '@luma.gl/engine'
import { Kernel } from '@luma.gl/graph/api'
import { expect, it, vi } from 'vitest'
import { ALL_PAIRS_MAX_POINTS } from '@/graph/modules/ForceManyBody/settings'
import { createContractGraph, graphBackend } from '../graph-contract'
import { createContractDevice } from '../host-target'

/** Read the uniform buffer bound to the near-field pass. Each check requires a fresh draw or dispatch. */
function observeSampleCount (): () => Promise<number | undefined> {
  if (graphBackend === 'webgpu') {
    const dispatch = vi.spyOn(Kernel.prototype, 'dispatch')
    return async () => {
      const index = dispatch.mock.contexts.findIndex(kernel => kernel instanceof Kernel && kernel.id === 'cosmos-addNearRepulsion')
      const { params } = dispatch.mock.calls[index]?.[1].bindings ?? {}
      dispatch.mockClear()
      if (!(params instanceof Buffer)) return undefined
      // NearParams starts with count, width, slotCount.
      const bytes = await params.readAsync()
      return new Uint32Array(bytes.buffer, bytes.byteOffset)[2]
    }
  }

  const draw = vi.spyOn(Model.prototype, 'draw')
  return async () => {
    const nearField = draw.mock.contexts.find((model): model is Model => model instanceof Model && 'forceNearFieldUniforms' in model.bindings)
    const { forceNearFieldUniforms: params } = nearField?.bindings ?? {}
    draw.mockClear()
    if (!(params instanceof Buffer)) return undefined
    // slotCount is the sixth float in the GLSL forceNearFieldUniforms block.
    const bytes = await params.readAsync()
    return new Float32Array(bytes.buffer, bytes.byteOffset)[5]
  }
}

it.each(['owned', 'borrowed'])('uses the near-field sampling policy on a %s device', async ownership => {
  const borrowed = ownership === 'borrowed'
    ? await createContractDevice({ createCanvasContext: { canvas: document.createElement('canvas') } })
    : undefined
  const host = document.createElement('div')
  host.style.cssText = 'width:120px;height:80px'
  document.body.append(host)
  let ticks = 0
  const graph = createContractGraph(host, {
    enableRenderLoop: false,
    fitViewOnInit: false,
    pixelRatio: 1,
    rescalePositions: false,
    simulationGravity: 0,
    simulationCenter: 0,
    onSimulationTick: () => { ticks++ },
  }, borrowed && Promise.resolve(borrowed.device))
  try {
    await graph.ready
    const pointCount = ALL_PAIRS_MAX_POINTS + 1
    const rowWidth = Math.ceil(Math.sqrt(pointCount))
    const positions = new Float32Array(pointCount * 2)
    for (let index = 0; index < pointCount; index++) {
      positions[index * 2] = (index % rowWidth) * 32
      positions[index * 2 + 1] = Math.floor(index / rowWidth) * 32
    }
    // Pins keep the sparse lattice unchanged while both engines measure its cells.
    graph.setPointPositions(positions)
    graph.setPinnedPoints(Array.from({ length: pointCount }, (_, index) => index))
    graph.render(1, 0)

    const readSampleCount = observeSampleCount()
    graph.step()
    expect(await readSampleCount()).toBe(32)
    graph.renderOneFrame()
    expect(ticks).toBe(2)
    expect(await readSampleCount()).toBe(32)

    graph.setConfigPartial({ enableRenderLoop: true })
    if (borrowed) {
      await expect.poll(() => ticks).toBeGreaterThanOrEqual(6)
      expect(await readSampleCount()).toBe(32)
    } else {
      await expect.poll(readSampleCount).toBe(8)
    }

    graph.setConfigPartial({ simulationRepulsionSamples: 13 })
    await expect.poll(readSampleCount).toBe(13)
  } finally {
    vi.restoreAllMocks()
    graph.destroy()
    borrowed?.destroy()
    host.remove()
  }
})
