import { expect, it } from 'vitest'
import type { Graph } from '@cosmos.gl/graph'
import { ALL_PAIRS_MAX_POINTS } from '@/graph/modules/ForceManyBody/settings'
import { createContractGraph } from '../graph-contract'
import { createContractDevice } from '../host-target'

type SampleCounts = { count?: number; wanted?: number }

/** Read the count used by the last force pass and the profiler's current target. */
function readSampleCounts (graph: Graph<boolean>): SampleCounts {
  const simulation = graph.simulation as unknown as {
    forceManyBody?: { nearField?: { count: number }; autoSlotCount?: number };
    state?: { repulsionSampling: SampleCounts };
  }
  const force = simulation.forceManyBody
  return simulation.state?.repulsionSampling ?? { count: force?.nearField?.count, wanted: force?.autoSlotCount }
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

    graph.step()
    expect(readSampleCounts(graph)).toEqual({ count: 32, wanted: undefined })
    graph.renderOneFrame()
    expect(ticks).toBe(2)
    expect(readSampleCounts(graph)).toEqual({ count: 32, wanted: undefined })

    graph.setConfigPartial({ enableRenderLoop: true })
    if (borrowed) {
      await expect.poll(() => ticks).toBeGreaterThanOrEqual(6)
      expect(readSampleCounts(graph)).toEqual({ count: 32, wanted: undefined })
    } else {
      await expect.poll(() => readSampleCounts(graph)).toEqual({ count: 8, wanted: 8 })
    }

    graph.setConfigPartial({ simulationRepulsionSamples: 13 })
    await expect.poll(() => readSampleCounts(graph).count).toBe(13)
  } finally {
    graph.destroy()
    borrowed?.destroy()
    host.remove()
  }
})
