import { describe, it, expect, vi } from 'vitest'
import { luma, type Device } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'

import { Graph, type GraphConfig } from '@cosmos.gl/graph'

/**
 * Host-embedding contract tests. Everything runs headless (`new Graph(null, …)`)
 * on a real WebGL 2 context (headless Chromium / SwiftShader): the simulation is
 * driven with `step()`, results are read through the snapshot and texture APIs.
 */

/** Forces tuned so a few steps produce visible, bounded movement. */
const SIMULATION_CONFIG: GraphConfig = {
  spaceSize: 4096,
  simulationGravity: 0.5,
  simulationRepulsion: 0.1,
  simulationLinkSpring: 0,
  simulationFriction: 0.7,
  simulationDecay: 5000,
}

/** Four points around the space center, none at equilibrium. */
const POSITIONS = new Float32Array([1000, 1000, 3000, 1000, 1000, 3000, 3000, 3000])

const createHeadlessGraph = async (
  config: GraphConfig = SIMULATION_CONFIG,
  positions: Float32Array = POSITIONS,
  devicePromise?: Promise<Device>
): Promise<Graph> => {
  const graph = new Graph(null, config, devicePromise)
  graph.setPointPositions(positions)
  graph.render()
  await graph.ready
  return graph
}

const createExternalDevice = async (): Promise<{ device: Device; destroy: () => void }> => {
  const canvas = document.createElement('canvas')
  const device = await luma.createDevice({
    type: 'webgl',
    adapters: [webgl2Adapter],
    createCanvasContext: { canvas },
  })
  return {
    device,
    destroy: (): void => {
      device.canvasContext?.destroy()
      device.destroy()
    },
  }
}

describe('position snapshots', () => {
  it('getPointPositionsArray matches getPointPositions and reuses a provided destination', async () => {
    const graph = await createHeadlessGraph()
    try {
      const asNumbers = graph.getPointPositions()
      const asArray = graph.getPointPositionsArray()
      expect(Array.from(asArray)).toEqual(asNumbers)

      const out = new Float32Array(POSITIONS.length)
      const reused = graph.getPointPositionsArray(out)
      expect(reused).toBe(out)
      expect(Array.from(reused)).toEqual(asNumbers)
    } finally {
      graph.destroy()
    }
  })

  it('getPointPositionsAsync resolves the same values without stalling semantics changes', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.step()
      const sync = graph.getPointPositionsArray()
      const async = await graph.getPointPositionsAsync()
      expect(Array.from(async)).toEqual(Array.from(sync))
    } finally {
      graph.destroy()
    }
  })

  it('getPointPositionsAsync reads only after a GPU fence has signaled', async () => {
    const { device, destroy } = await createExternalDevice()
    const graph = await createHeadlessGraph(SIMULATION_CONFIG, POSITIONS, Promise.resolve(device))
    // Hold the fence: the read must wait for it instead of racing ahead to
    // the blocking getBufferSubData
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const createFence = vi.spyOn(device, 'createFence').mockReturnValue({
      signaled: held,
      destroy: vi.fn(),
      isSignaled: () => false,
    } as unknown as ReturnType<Device['createFence']>)
    try {
      graph.step()
      const expected = Array.from(graph.getPointPositionsArray())
      let settled = false
      const snapshot = graph.getPointPositionsAsync().then((positions) => { settled = true; return positions })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(createFence).toHaveBeenCalledTimes(1)
      expect(settled).toBe(false)

      release()
      expect(Array.from(await snapshot)).toEqual(expected)
    } finally {
      createFence.mockRestore()
      graph.destroy()
      destroy()
    }
  })
})

describe('sparse input diagnostics', () => {
  it('warns about mismatched sparse indices and positions', async () => {
    const graph = await createHeadlessGraph()
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const before = await graph.getPointPositionsAsync()
      graph.setPointPositionsByIndices([0, 1], [1, 2])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(await graph.getPointPositionsAsync()).toEqual(before)
      warn.mockRestore()
    } finally {
      graph.destroy()
    }
  })
})

describe('position texture', () => {
  it('exposes size, count, and a version that advances with the simulation', async () => {
    const graph = await createHeadlessGraph()
    try {
      const info = graph.getPointPositionTexture()
      expect(info).toBeDefined()
      expect(info!.pointCount).toBe(4)
      expect(info!.textureSize).toBe(Math.ceil(Math.sqrt(4)))
      expect(info!.texture.width).toBe(info!.textureSize)

      graph.step()
      const next = graph.getPointPositionTexture()
      expect(next!.version).toBeGreaterThan(info!.version)
    } finally {
      graph.destroy()
    }
  })

  it('is undefined before data is rendered', () => {
    const graph = new Graph(null, SIMULATION_CONFIG)
    try {
      expect(graph.getPointPositionTexture()).toBeUndefined()
    } finally {
      graph.destroy()
    }
  })
})

describe('external device', () => {
  it('survives host GL state: blending and depth left enabled must not corrupt the simulation', async () => {
    const { device, destroy } = await createExternalDevice()
    try {
      const graph = await createHeadlessGraph(SIMULATION_CONFIG, POSITIONS, Promise.resolve(device))
      try {
        // A host (e.g. deck.gl) leaves its draw state behind between frames.
        // Blended writes into the RGBA32F position textures (texels carry
        // alpha 0) would zero the simulation without the state reset.
        const gl = (device as Device & { gl: WebGL2RenderingContext }).gl
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.enable(gl.DEPTH_TEST)

        graph.setPinnedPoint(0, true)
        graph.setPointPosition(0, 3500, 3500)
        for (let i = 0; i < 5; i += 1) graph.step()

        const snapshot = graph.getPointPositionsArray()
        // The regression this guards: the pinned, sparse-moved point snapped
        // back and every position decayed toward zero under host blend state
        expect(snapshot[0]).toBeCloseTo(3500, 3)
        expect(snapshot[1]).toBeCloseTo(3500, 3)
        for (let i = 1; i < 4; i += 1) {
          expect(Number.isFinite(snapshot[i * 2])).toBe(true)
          expect(snapshot[i * 2]).toBeGreaterThan(0)
        }
      } finally {
        graph.destroy()
      }
      // Graph must not have destroyed the externally owned device
      const gl = (device as Device & { gl: WebGL2RenderingContext }).gl
      expect(gl.isContextLost()).toBe(false)
    } finally {
      destroy()
    }
  })
})

describe('external device with host state', () => {
  it('renders a frame and answers point queries without touching the host state, or being touched by it', async () => {
    const { device, destroy } = await createExternalDevice()
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    // One point on the space's bottom edge: a blended "found" flag would be scaled to 0 there
    const positions = new Float32Array([1000, 0, 3000, 1000, 1000, 3000, 3000, 3000])
    const graph = new Graph(div, {
      spaceSize: 4096,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
    }, Promise.resolve(device))
    graph.setPointPositions(positions)
    graph.render()
    await graph.ready
    try {
      // The whole space on a 180 px square inset 10 px into the 200 px screen
      const k = 180 / 4096
      const offset = k * (4096 - 200) / 2 + 10
      graph.setViewTransform({ k, x: offset, y: offset }, [200, 200])
      graph.renderOneFrame()

      // A host such as deck.gl draws with this on, set once, and its layers rely on it
      const gl = (device as Device & { gl: WebGL2RenderingContext }).gl
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.enable(gl.DEPTH_TEST)
      graph.renderOneFrame()
      expect(gl.isEnabled(gl.BLEND)).toBe(true)
      expect(gl.getParameter(gl.BLEND_SRC_RGB)).toBe(gl.SRC_ALPHA)
      expect(gl.isEnabled(gl.DEPTH_TEST)).toBe(true)

      // The query passes write data, not color: the host's blending must not scale it.
      // Each point sits in its own 100 px sampling cell of the 200 px screen.
      expect([...graph.getSampledPoints().indices].sort()).toEqual([0, 1, 2, 3])
      const corners = Array.from({ length: 4 }, (_, i) => graph.spaceToScreenPosition([positions[i * 2] as number, positions[i * 2 + 1] as number]))
      const xs = corners.map(([x]) => x)
      const ys = corners.map(([, y]) => y)
      const rect: [[number, number], [number, number]] = [[Math.min(...xs) - 5, Math.min(...ys) - 5], [Math.max(...xs) + 5, Math.max(...ys) + 5]]
      expect(graph.findPointsInRect(rect)).toEqual([0, 1, 2, 3])
      const [[left, top], [right, bottom]] = rect
      const polygon: [number, number][] = [[left, top], [right, top], [right, bottom], [left, bottom]]
      const [x, y] = corners[1]!
      const one = graph.findPointsInRectAsync([[x + 2, y + 2], [x - 2, y - 2]])
      const all = graph.findPointsInPolygonAsync(polygon)
      expect(await Promise.all([one, all])).toEqual([[1], [0, 1, 2, 3]])
      expect(gl.isEnabled(gl.BLEND)).toBe(true)
      expect(gl.isEnabled(gl.DEPTH_TEST)).toBe(true)

      const replaced = graph.findPointsInPolygonAsync(polygon)
      graph.setPointPositions(positions.slice())
      await expect(replaced).resolves.toBeNull()
      graph.render(undefined, 0)
      const staleTopology = graph.findPointsInRectAsync(rect)
      graph.setLinks(new Float32Array([1, 2]))
      await expect(staleTopology).resolves.toBeNull()
      graph.render(undefined, 0)
      await expect(graph.findPointsInRectAsync(rect)).resolves.toEqual([0, 1, 2, 3])
    } finally {
      graph.destroy()
      div.remove()
      destroy()
    }
  })
})

describe('reusable highlight status', () => {
  it('reuses status arrays and bounds membership through replacement and cleanup', async () => {
    const graph = await createHeadlessGraph({
      enableSimulation: false,
      highlightedPointIndices: [0, 0, -1, 2.5, NaN, Infinity, 4],
      outlinedPointIndices: [1],
      highlightedLinkIndices: [0],
    })
    try {
      graph.setLinks(new Float32Array([0, 1, 1, 2, 2, 3]))
      graph.render()
      const points = graph.simulation.points!
      const lines = Reflect.get(graph, 'lines')
      const pointState = Reflect.get(points, 'pointStatusState') as Float32Array
      const linkState = Reflect.get(lines, 'linkStatusState') as Float32Array
      expect(Array.from(pointState.slice(0, 8))).toEqual([0, 0, 0, 0, 1, 1, 0, 0])
      expect(Array.from(linkState.slice(0, 12))).toEqual([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])
      expect(points.isPointHighlighted(0)).toBe(true)
      expect(points.isPointOutlined(1)).toBe(true)
      for (const index of [-1, 2.5, NaN, Infinity, 4]) {
        expect(points.isPointHighlighted(index)).toBe(false)
        expect(points.isPointOutlined(index)).toBe(false)
      }

      graph.setConfigPartial({ highlightedPointIndices: [2], outlinedPointIndices: [], highlightedLinkIndices: [2] })
      expect(Reflect.get(points, 'pointStatusState')).toBe(pointState)
      expect(Reflect.get(lines, 'linkStatusState')).toBe(linkState)
      expect(points.isPointHighlighted(0)).toBe(false)
      expect(points.isPointHighlighted(2)).toBe(true)
      expect(points.isPointOutlined(1)).toBe(false)
      expect(pointState[5]).toBe(0)
      expect(linkState[0]).toBe(1)
      expect(linkState[8]).toBe(0)

      graph.setConfigPartial({ highlightedPointIndices: [3], outlinedPointIndices: [3] })
      graph.setPointPositions(new Float32Array([1000, 1000, 2000, 2000, 3000, 3000]))
      graph.render()
      expect(points.isPointHighlighted(3)).toBe(false)
      expect(points.isPointOutlined(3)).toBe(false)
      expect(Reflect.get(points, 'pointStatusState')).toBe(pointState)
      graph.setPointPositions(POSITIONS)
      graph.render()
      expect(points.isPointHighlighted(3)).toBe(true)
      expect(points.isPointOutlined(3)).toBe(true)

      graph.setConfigPartial({ highlightedPointIndices: undefined, outlinedPointIndices: undefined, highlightedLinkIndices: undefined })
      expect(points.isPointHighlighted(0)).toBe(false)
      expect(points.isPointOutlined(0)).toBe(false)
      expect(pointState.every(value => value === 0)).toBe(true)
      expect(Reflect.get(points, 'pointStatusState')).toBeUndefined()
      expect(Reflect.get(lines, 'linkStatusState')).toBeUndefined()
      graph.setConfigPartial({ highlightedLinkIndices: [] })
      const restoredLinkState = Reflect.get(lines, 'linkStatusState') as Float32Array
      expect(restoredLinkState).not.toBe(linkState)
      expect(restoredLinkState[8]).toBe(1)
      graph.destroy()
      expect(points.isPointHighlighted(0)).toBe(false)
      expect(points.isPointOutlined(0)).toBe(false)
      expect(Reflect.get(points, 'pointStatusState')).toBeUndefined()
      expect(Reflect.get(lines, 'linkStatusState')).toBeUndefined()
    } finally {
      graph.destroy()
    }
  })

  it('releases inactive and empty-graph caches and rebuilds configured flags on restore', async () => {
    const graph = await createHeadlessGraph({ enableSimulation: false })
    try {
      graph.setLinks(new Float32Array([0, 1, 1, 2, 2, 3]))
      graph.render()
      const points = graph.simulation.points!
      const lines = Reflect.get(graph, 'lines')
      expect(Reflect.get(points, 'pointStatusState')).toBeUndefined()
      expect(Reflect.get(lines, 'linkStatusState')).toBeUndefined()
      graph.setConfigPartial({ highlightedPointIndices: [0], outlinedPointIndices: [1], highlightedLinkIndices: [0] })
      const pointState = Reflect.get(points, 'pointStatusState')
      const linkState = Reflect.get(lines, 'linkStatusState')
      graph.setConfigPartial({ highlightedPointIndices: undefined })
      expect(Reflect.get(points, 'pointStatusState')).toBe(pointState)
      expect(points.isPointHighlighted(0)).toBe(false)
      expect(points.isPointOutlined(1)).toBe(true)
      graph.setConfigPartial({ outlinedPointIndices: undefined })
      expect(Reflect.get(points, 'pointStatusState')).toBeUndefined()
      graph.setConfigPartial({ highlightedPointIndices: [] })
      expect(Reflect.get(points, 'pointStatusState')).toBeInstanceOf(Float32Array)
      expect(points.isPointHighlighted(0)).toBe(false)
      graph.setConfigPartial({ highlightedPointIndices: [0], outlinedPointIndices: [1] })
      graph.setPointPositions(new Float32Array())
      graph.render()
      expect(Reflect.get(points, 'pointStatusState')).toBeUndefined()
      expect(Reflect.get(lines, 'linkStatusState')).toBeUndefined()
      graph.setPointPositions(POSITIONS)
      graph.render()
      expect(points.isPointHighlighted(0)).toBe(true)
      expect(points.isPointOutlined(1)).toBe(true)
      expect(Reflect.get(lines, 'linkStatusState')).toBeInstanceOf(Float32Array)
      graph.setLinks(new Float32Array())
      graph.render()
      expect(Reflect.get(lines, 'linkStatusState')).toBeUndefined()
      graph.setPointPositions(new Float32Array())
      graph.render()
      expect(Reflect.get(points, 'pointStatusState')).toBeUndefined()
      expect(Reflect.get(lines, 'linkStatusState')).toBeUndefined()
      expect(points.isPointHighlighted(0)).toBe(false)
      expect(points.isPointOutlined(1)).toBe(false)
      graph.setPointPositions(POSITIONS)
      graph.setLinks(new Float32Array([0, 1, 1, 2, 2, 3]))
      graph.render()
      expect(Reflect.get(points, 'pointStatusState')).not.toBe(pointState)
      expect(Reflect.get(lines, 'linkStatusState')).not.toBe(linkState)
      expect(points.isPointHighlighted(0)).toBe(true)
      expect(points.isPointOutlined(1)).toBe(true)
      expect((Reflect.get(lines, 'linkStatusState') as Float32Array)[0]).toBe(0)
    } finally {
      graph.destroy()
    }
  })
})
