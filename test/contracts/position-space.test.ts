import { describe, expect, it, vi } from 'vitest'
import { defaultConfigValues, type Graph, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'

const withCanvasGraph = async (
  config: GraphConfig,
  positions: Float32Array,
  run: (graph: Graph<boolean>, div: HTMLDivElement) => Promise<void>
): Promise<void> => {
  const div = document.createElement('div')
  div.style.width = '400px'
  div.style.height = '300px'
  document.body.appendChild(div)
  const graph = createContractGraph(div, { fitViewOnInit: false, rescalePositions: false, ...config })
  graph.setPointPositions(positions, true)
  graph.render()
  await graph.ready
  try {
    await run(graph, div)
  } finally {
    graph.destroy()
    div.remove()
  }
}

describe('positions are not bounded by the space', () => {
  // Every force off: nothing moves a point but the test
  const STILL: GraphConfig = {
    spaceSize: 4096,
    enableRenderLoop: false,
    simulationGravity: 0,
    simulationCenter: 0,
    simulationRepulsion: 0,
    simulationDecay: 1e12,
    randomSeed: 3,
  }

  it('keeps a point where it was put, outside the space, through the simulation', async () => {
    // The position clamp moved these onto the border at the first step: to
    // (0, 4096) and (4096, 0).
    const positions = new Float32Array([-5000, 9000, 20000, -300, 2048, 2048])
    await withCanvasGraph(STILL, positions, async (graph) => {
      graph.pause()
      for (let step = 0; step < 20; step += 1) graph.step()
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual(Array.from(positions))
      // And a host can move one out there
      graph.setPointPosition(2, -12345.5, 54321.25)
      for (let step = 0; step < 20; step += 1) graph.step()
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual([-5000, 9000, 20000, -300, -12345.5, 54321.25])
    })
  })

  it('takes a spaceSize above the device\'s texture limit as it is: the world origin is spaceSize / 2', async () => {
    // A spaceSize at or above the texture size limit used to be halved — down
    // to half the limit — which moved the world origin and the initial view
    // away from where the config put them.
    const warn = vi.spyOn(console, 'warn')
    try {
      const SPACE = 100000
      await withCanvasGraph({ spaceSize: SPACE, enableSimulation: false }, new Float32Array([0, 0]), async (graph, div) => {
        const limit = graph.simulation.device?.limits.maxTextureDimension2D ?? 0
        expect(limit).toBeGreaterThan(0)
        const centreOfScreen = (spaceSize: number): void => {
          graph.setViewTransform({ k: 1, x: 0, y: 0 })
          const [x, y] = graph.spaceToScreenPosition([spaceSize / 2, spaceSize / 2])
          expect(x).toBeCloseTo(div.clientWidth / 2, 6)
          expect(y).toBeCloseTo(div.clientHeight / 2, 6)
        }
        // Set at creation, and changed on a live graph
        expect(SPACE).toBeGreaterThan(limit)
        centreOfScreen(SPACE)
        graph.setConfigPartial({ spaceSize: 3 * limit })
        centreOfScreen(3 * limit)
      })
      // The deprecation notice is the only word about spaceSize: no halving, no precision warning
      expect(warn.mock.calls.filter(([message]) => String(message).includes('spaceSize') && !String(message).includes('deprecated'))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  it('warns about a spaceSize whose world origin is past float32\'s fine range, and uses it as given', async () => {
    // A layout settles around the world origin, spaceSize / 2. Past 2^21 that origin is past
    // ~1e6, where float32 positions get too coarse for the forces: warned about, not reduced
    const warn = vi.spyOn(console, 'warn')
    try {
      const SPACE = 2 ** 22
      await withCanvasGraph({ spaceSize: SPACE, enableSimulation: false }, new Float32Array([0, 0]), async (graph, div) => {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('spaceSize (4194304)'))
        // The precision warning itself, not only the deprecation notice, which starts the same way
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('too coarse for the simulation'))
        graph.setViewTransform({ k: 1, x: 0, y: 0 })
        const [x, y] = graph.spaceToScreenPosition([SPACE / 2, SPACE / 2])
        expect(x).toBeCloseTo(div.clientWidth / 2, 6)
        expect(y).toBeCloseTo(div.clientHeight / 2, 6)
        // The largest one that does not warn about precision
        warn.mockClear()
        graph.setConfigPartial({ spaceSize: 2 ** 21 })
        // The deprecation notice is the only word about spaceSize: no halving, no precision warning
        expect(warn.mock.calls.filter(([message]) => String(message).includes('spaceSize') && !String(message).includes('deprecated'))).toEqual([])
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('warns that spaceSize is deprecated only when a config sets a non-default value', async () => {
    // The key sets no size any more; it places the world origin. Only configs with a value
    // other than the default have anything to change when it goes, so only they are told.
    const warn = vi.spyOn(console, 'warn')
    const deprecations = (): number =>
      warn.mock.calls.filter(([message]) => String(message).includes('spaceSize') && String(message).includes('deprecated')).length
    try {
      // The default set explicitly, as the stories' helper does: nothing to say
      await withCanvasGraph({ spaceSize: defaultConfigValues.spaceSize, enableSimulation: false }, new Float32Array([0, 0]), async (graph) => {
        expect(deprecations()).toBe(0)
        graph.setConfigPartial({ spaceSize: 2048 })
        expect(deprecations()).toBe(1)
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('spaceSize (2048) is deprecated'))
        // Back to the default: the origin moves, but there is nothing to deprecate
        graph.setConfigPartial({ spaceSize: defaultConfigValues.spaceSize })
        expect(deprecations()).toBe(1)
      })
      await withCanvasGraph({ spaceSize: 1000, enableSimulation: false }, new Float32Array([0, 0]), async () => {
        expect(deprecations()).toBe(2)
      })
      // An unusable value is resolved first, and the notice is about the value the engine
      // runs at: the default has nothing to deprecate, and a value below 2 runs as 2
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await withCanvasGraph({ spaceSize: 0, enableSimulation: false }, new Float32Array([0, 0]), async () => {
          expect(error).toHaveBeenCalledWith(expect.stringContaining('Invalid spaceSize value: 0'))
          expect(deprecations()).toBe(2)
        })
      } finally {
        error.mockRestore()
      }
      await withCanvasGraph({ spaceSize: 1, enableSimulation: false }, new Float32Array([0, 0]), async () => {
        expect(deprecations()).toBe(3)
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('spaceSize (2) is deprecated'))
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('rescales the initial positions by the resolved spaceSize — the default for an unusable value, 2 below it', async () => {
    // The rescale's cutoff and targets are fractions of spaceSize and its centre is the world
    // origin, so both must come from one resolution of the key: the engine's. An unusable
    // value used to skip the rescale while the origin went to the default's centre
    const silence = [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})]
    try {
      // withCanvasGraph uploads with the rescale skipped; this one lets it run
      const rescaled = async (spaceSize: number): Promise<Float32Array> => {
        const div = document.createElement('div')
        document.body.appendChild(div)
        const graph = createContractGraph(div, { fitViewOnInit: false, rescalePositions: true, enableSimulation: false, spaceSize })
        try {
          graph.setPointPositions(new Float32Array([0, 0, 1, 1]))
          graph.render()
          await graph.ready
          return await graph.getPointPositionsAsync()
        } finally {
          graph.destroy()
          div.remove()
        }
      }
      const byDefault = await rescaled(defaultConfigValues.spaceSize)
      // The default's sparse rescale: a tenth of the space, centred on its middle
      expect(byDefault[0]).toBeCloseTo(2048 - 204.8, 3)
      expect(byDefault[2]).toBeCloseTo(2048 + 204.8, 3)
      expect(Array.from(await rescaled(0))).toEqual(Array.from(byDefault))
      // Resolved to 2: two points are more than the dense threshold 2² · 0.001, so the layout
      // is spread to 1.2 × the space, 2.4 units, centred on the origin (1, 1)
      const atMinimum = await rescaled(1)
      expect(atMinimum[0]).toBeCloseTo(-0.2, 5)
      expect(atMinimum[1]).toBeCloseTo(-0.2, 5)
      expect(atMinimum[2]).toBeCloseTo(2.2, 5)
      expect(atMinimum[3]).toBeCloseTo(2.2, 5)
    } finally {
      for (const spy of silence) spy.mockRestore()
    }
  })

  it('lands on the edge from setPointPosition too, and a NaN target is ignored', async () => {
    const config: GraphConfig = { spaceSize: 4096, enableRenderLoop: false, simulationGravity: 0, simulationRepulsion: 0 }
    await withCanvasGraph(config, new Float32Array([100, 200, 300, 400]), async (graph) => {
      graph.pause()
      graph.setPointPosition(0, -Infinity, 1e39) // 1e39 is past float32: Infinity
      graph.setPointPosition(1, NaN, 5)
      expect(Array.from(await graph.getPointPositionsAsync())).toEqual([0, 4096, 300, 400])
    })
  })

  it.each([
    [Infinity, defaultConfigValues.spaceSize],
    [-Infinity, 0],
  ])('places a layout with Y=%s on the matching edge without rescaling it', async (y, edge) => {
    const graph = createContractGraph(null, { rescalePositions: true, enableSimulation: false })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(0, 0, 1, 2))
      graph.render(0, 0)
      expect(graph.getScaleY()).toBeDefined()

      const positions = Float32Array.of(2, y, 4, y, NaN, -y)
      graph.setPointPositions(positions)
      graph.render(0, 0)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2, edge, 4, edge, NaN, NaN))
      expect(graph.getScaleX()).toBeUndefined()
      expect(graph.getScaleY()).toBeUndefined()
      expect(positions).toEqual(Float32Array.of(2, y, 4, y, NaN, -y))
    } finally {
      graph.destroy()
    }
  })

  it('centers coincident points while preserving absent slots', async () => {
    const graph = createContractGraph(null, { rescalePositions: true, enableSimulation: false })
    try {
      await graph.ready
      const center = defaultConfigValues.spaceSize / 2
      graph.setPointPositions(Float32Array.of(12, 34, NaN, Infinity, 12, 34))
      graph.render(0, 0)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(center, center, NaN, NaN, center, center))
      expect(graph.getScaleX()?.(12)).toBe(center)
      expect(graph.getScaleY()?.(34)).toBe(center)
    } finally {
      graph.destroy()
    }
  })
})
