import { describe, it, expect, vi } from 'vitest'
import { luma, type Device } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'

import { Graph, type GraphConfig } from '@cosmos.gl/graph'
import { testHostDrawPixelRatio } from './host-draw'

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

testHostDrawPixelRatio(createExternalDevice)

describe('headless lifecycle', () => {
  it('simulates without a div and without an internal render loop', async () => {
    const graph = await createHeadlessGraph()
    try {
      const before = graph.getPointPositionsArray()
      expect(before.length).toBe(POSITIONS.length)
      for (let i = 0; i < 20; i += 1) graph.step()
      const after = graph.getPointPositionsArray()
      let moved = 0
      for (let i = 0; i < POSITIONS.length / 2; i += 1) {
        if (Math.hypot((after[i * 2] as number) - (before[i * 2] as number), (after[i * 2 + 1] as number) - (before[i * 2 + 1] as number)) > 1) moved += 1
      }
      expect(moved).toBe(POSITIONS.length / 2)
      for (const value of after) {
        expect(Number.isFinite(value)).toBe(true)
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThanOrEqual(4096)
      }
    } finally {
      graph.destroy()
    }
  })

  it('fires onSimulationEnd from step() — no render loop performs the alpha-floor check', async () => {
    const onSimulationEnd = vi.fn()
    const graph = await createHeadlessGraph({ ...SIMULATION_CONFIG, simulationDecay: 50, onSimulationEnd })
    try {
      let steps = 0
      while (graph.isSimulationRunning && steps < 2000) {
        graph.step()
        steps += 1
      }
      expect(graph.isSimulationRunning).toBe(false)
      expect(onSimulationEnd).toHaveBeenCalledTimes(1)
      expect(graph.progress).toBe(1)
    } finally {
      graph.destroy()
    }
  })
})

describe('position snapshots', () => {
  it('samples points after a headless host sets its viewport', async () => {
    const graph = await createHeadlessGraph(
      { spaceSize: 4096, enableSimulation: false, rescalePositions: false },
      new Float32Array([2048, 2048])
    )
    try {
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
      const options = { nonBlocking: true }
      expect(graph.getSampledPoints(options).indices).toEqual([])
      await vi.waitFor(() => expect(graph.getSampledPoints(options)).toEqual({ indices: [0], positions: [2048, 2048] }))
    } finally {
      graph.destroy()
    }
  })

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

  it('getPointPositionsAsync returns empty when the point count changed mid-flight, texture size or not', async () => {
    // Four points: a 2×2 texture
    const graph = await createHeadlessGraph()
    try {
      graph.step()
      const snapshot = graph.getPointPositionsAsync()
      // Three points still fit the 2×2 texture: only the count tells the datasets apart
      graph.setPointPositions(new Float32Array([1000, 1000, 3000, 1000, 1000, 3000]))
      graph.render()
      expect((await snapshot).length).toBe(0)
      // The next read describes the new dataset
      expect((await graph.getPointPositionsAsync()).length).toBe(6)
    } finally {
      graph.destroy()
    }
  })

  it('an absent (NaN) point reads back as NaN, not as a frozen coordinate', async () => {
    const positions = new Float32Array([1000, 1000, NaN, NaN, 3000, 3000])
    const graph = await createHeadlessGraph(SIMULATION_CONFIG, positions)
    try {
      graph.step()
      const snapshot = graph.getPointPositionsArray()
      expect(Number.isNaN(snapshot[2])).toBe(true)
      expect(Number.isNaN(snapshot[3])).toBe(true)
      expect(Number.isFinite(snapshot[0])).toBe(true)
      expect(Number.isFinite(snapshot[4])).toBe(true)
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

describe('sparse updates and pinning', () => {
  it('setPointPosition moves a point immediately and skips absent points', async () => {
    const positions = new Float32Array([1000, 1000, NaN, NaN, 3000, 3000])
    const graph = await createHeadlessGraph(SIMULATION_CONFIG, positions)
    try {
      graph.setPointPosition(0, 2000, 2100)
      const snapshot = graph.getPointPositionsArray()
      expect(snapshot[0]).toBe(2000)
      expect(snapshot[1]).toBe(2100)

      // An absent point is not a valid target: it must stay absent
      graph.setPointPosition(1, 500, 500)
      const after = graph.getPointPositionsArray()
      expect(Number.isNaN(after[2])).toBe(true)
      expect(Number.isNaN(after[3])).toBe(true)
    } finally {
      graph.destroy()
    }
  })

  it('rejects a mismatched indices/positions pair without touching anything', async () => {
    const graph = await createHeadlessGraph()
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const before = graph.getPointPositions()
      graph.setPointPositionsByIndices([0, 1], [1, 2])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(graph.getPointPositions()).toEqual(before)
      warn.mockRestore()
    } finally {
      graph.destroy()
    }
  })

  it('a pinned point holds its position through simulation steps; unpinning releases it', async () => {
    const graph = await createHeadlessGraph()
    try {
      graph.setPinnedPoint(0, true)
      expect(graph.isPointPinned(0)).toBe(true)
      graph.setPointPosition(0, 3500, 3500)
      for (let i = 0; i < 30; i += 1) graph.step()
      const pinned = graph.getPointPositionsArray()
      expect(pinned[0]).toBeCloseTo(3500, 3)
      expect(pinned[1]).toBeCloseTo(3500, 3)

      graph.setPinnedPoint(0, false)
      expect(graph.isPointPinned(0)).toBe(false)
      for (let i = 0; i < 30; i += 1) graph.step()
      const released = graph.getPointPositionsArray()
      const distance = Math.hypot((released[0] as number) - 3500, (released[1] as number) - 3500)
      expect(distance).toBeGreaterThan(1)
    } finally {
      graph.destroy()
    }
  })
})

describe('host view injection', () => {
  it('setViewTransform drives spaceToScreenPosition by the documented formula', async () => {
    const graph = await createHeadlessGraph()
    try {
      const k = 2
      const x = 10
      const y = 20
      const w = 800
      const h = 600
      // The world origin: the centre of the default 4096 space
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k, x, y }, [w, h])

      const [screenX, screenY] = graph.spaceToScreenPosition([100, 100])
      expect(screenX).toBeCloseTo(k * (100 - ox + w / 2) + x, 3)
      expect(screenY).toBeCloseTo(k * (oy - 100 + h / 2) + y, 3)
      expect(graph.getZoomLevel()).toBe(k)
    } finally {
      graph.destroy()
    }
  })

  it('space → screen is an exact translation by the live world origin, through a spaceSize change', async () => {
    const graph = await createHeadlessGraph()
    try {
      const k = 1.5
      const x = 10
      const y = 20
      const w = 800
      const h = 600
      graph.setViewTransform({ k, x, y }, [w, h])
      // Whole space units land on exact screen values: the map is a plain translation with
      // nothing to round (an interpolating screen-wide scale would round 1393 in both axes)
      expect(graph.spaceToScreenPosition([1393, 1393])).toEqual([k * (1393 - 2048 + w / 2) + x, k * (2048 - 1393 + h / 2) + y])

      // A headless graph has no canvas to re-measure, and the host keeps its view — but the
      // new origin must reach space → screen as it reaches screen → space and the shaders
      // (spaceSize is used as given: origin 3000)
      graph.setConfigPartial({ spaceSize: 6000 })
      expect(graph.spaceToScreenPosition([3500, 2000])).toEqual([k * (3500 - 3000 + w / 2) + x, k * (3000 - 2000 + h / 2) + y])
      const [backX, backY] = graph.spaceToScreenPosition(graph.screenToSpacePosition([0, 0]))
      expect(backX).toBeCloseTo(0, 6)
      expect(backY).toBeCloseTo(0, 6)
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

      const destroyed = graph.findPointsInRectAsync(rect)
      graph.destroy()
      await expect(destroyed).resolves.toBeNull()
    } finally {
      graph.destroy()
      div.remove()
      destroy()
    }
  })
})

describe('host picking', () => {
  it('draws picking colors for a host pick pass: index + 1 as RGB bytes, the host alpha, hard edges', async () => {
    const { device, destroy } = await createExternalDevice()
    // Two points 50 units apart, one link between them; the view puts (1000, 1000) at the
    // centre of a 200 × 200 target, one pixel per space unit, at pixel ratio 1
    const graph = new Graph(null, {
      spaceSize: 4096,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
      linkDefaultWidth: 6,
      linkVisibilityMinTransparency: 1,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
    graph.setLinks(new Float32Array([0, 1]))
    graph.render()
    await graph.ready
    const target = device.createTexture({ format: 'rgba8unorm', width: 200, height: 200 })
    const framebuffer = device.createFramebuffer({ width: 200, height: 200, colorAttachments: [target] })
    try {
      // setViewTransform's formula, inverted for k = 1 and (1000, 1000) → (100, 100), with
      // the world origin at the centre of the default 4096 space
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k: 1, x: 100 - (1000 - ox + 200 / 2), y: 100 - (oy - 1000 + 200 / 2) }, [200, 200])
      expect(graph.spaceToScreenPosition([1000, 1000])).toEqual([100, 100])

      const renderPass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
      graph.drawToRenderPass(renderPass, { picking: { alpha: 7 / 255, linkIndexOffset: 2 } })
      renderPass.end()
      device.submit()
      const pixels = device.readPixelsToArrayWebGL(framebuffer) as Uint8Array
      // GL reads rows bottom-up
      const at = (x: number, y: number): number[] => Array.from(pixels.subarray(((199 - y) * 200 + x) * 4, ((199 - y) * 200 + x) * 4 + 4))

      // Point 0 at the centre, point 1 fifty pixels right: index + 1 in R, the host's alpha
      expect(at(100, 100)).toEqual([1, 0, 0, 7])
      expect(at(150, 100)).toEqual([2, 0, 0, 7])
      // The link between them: linkIndexOffset + 0 + 1
      expect(at(125, 100)).toEqual([3, 0, 0, 7])
      // Hard edges: just outside the 20 px point, and off the link, nothing
      expect(at(100, 113)).toEqual([0, 0, 0, 0])
      expect(at(125, 112)).toEqual([0, 0, 0, 0])
      expect(at(20, 20)).toEqual([0, 0, 0, 0])
    } finally {
      graph.destroy()
      framebuffer.destroy()
      target.destroy()
      destroy()
    }
  })
})

describe('host hover', () => {
  it('draws the hover ring and hovered-link width a host sets, whatever renderHoveredPointRing says, and leaves focus alone', async () => {
    const { device, destroy } = await createExternalDevice()
    // The host-picking test's scene: two points, one link, one pixel per space unit.
    // renderHoveredPointRing is off: it gates only cosmos.gl's own pointer hover
    const graph = new Graph(null, {
      spaceSize: 4096,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
      linkDefaultWidth: 2,
      linkVisibilityMinTransparency: 1,
      renderHoveredPointRing: false,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array([1000, 1000, 1050, 1000]))
    graph.setLinks(new Float32Array([0, 1]))
    graph.render()
    await graph.ready
    const target = device.createTexture({ format: 'rgba8unorm', width: 200, height: 200 })
    const framebuffer = device.createFramebuffer({ width: 200, height: 200, colorAttachments: [target] })
    const draw = (): Uint8Array => {
      const renderPass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
      graph.drawToRenderPass(renderPass)
      renderPass.end()
      device.submit()
      return (device.readPixelsToArrayWebGL(framebuffer) as Uint8Array).slice()
    }
    const changed = (a: Uint8Array, b: Uint8Array): number => {
      let count = 0
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) count += 1
      }
      return count
    }
    const covered = (pixels: Uint8Array): number => {
      let count = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! > 0) count += 1
      return count
    }
    try {
      // (1000, 1000) on screen at (100, 100), with the world origin at the centre of the default 4096 space
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k: 1, x: 100 - (1000 - ox + 200 / 2), y: 100 - (oy - 1000 + 200 / 2) }, [200, 200])
      const plain = draw()

      graph.setHostHoveredPoint(0)
      const ringed = draw()
      expect(changed(plain, ringed)).toBeGreaterThan(0)
      // Hover is not focus: the config and the focus ring stay as they were
      expect(graph.config.focusedPointIndex).toBeUndefined()

      // A config update keeps the host's hover
      graph.setConfigPartial({ hoveredPointRingColor: 'white' })
      expect(changed(ringed, draw())).toBe(0)

      graph.setHostHoveredPoint(undefined)
      expect(changed(plain, draw())).toBe(0)

      // The hovered link draws wider, by hoveredLinkWidthIncrease
      graph.setHostHoveredLink(0)
      expect(covered(draw())).toBeGreaterThan(covered(plain))
      expect(graph.config.focusedLinkIndex).toBeUndefined()
      graph.setHostHoveredLink(undefined)
      expect(changed(plain, draw())).toBe(0)
    } finally {
      graph.destroy()
      framebuffer.destroy()
      target.destroy()
      destroy()
    }
  })

  it('draws no ring for a host-hovered point the data no longer has', async () => {
    const { device, destroy } = await createExternalDevice()
    const graph = new Graph(null, {
      spaceSize: 4096,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 20,
    }, Promise.resolve(device))
    graph.setPointPositions(new Float32Array([60, 60, 110, 60]))
    graph.render()
    await graph.ready
    const target = device.createTexture({ format: 'rgba8unorm', width: 200, height: 200 })
    const framebuffer = device.createFramebuffer({ width: 200, height: 200, colorAttachments: [target] })
    const draw = (): Uint8Array => {
      const renderPass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
      graph.drawToRenderPass(renderPass)
      renderPass.end()
      device.submit()
      return (device.readPixelsToArrayWebGL(framebuffer) as Uint8Array).slice()
    }
    try {
      // One pixel per space unit, with the space origin on screen at (40, 160): a ring
      // read from outside the data would land there
      const ox = 4096 / 2
      const oy = 4096 / 2
      graph.setViewTransform({ k: 1, x: 40 - (200 / 2 - ox), y: 160 - (oy + 200 / 2) }, [200, 200])
      graph.setHostHoveredPoint(1)

      // The data shrinks to one point; the host has not hovered again yet
      graph.setPointPositions(new Float32Array([60, 60]))
      graph.render()
      const hovered = draw()
      graph.setHostHoveredPoint(undefined)
      expect(Array.from(hovered)).toEqual(Array.from(draw()))
    } finally {
      graph.destroy()
      framebuffer.destroy()
      target.destroy()
      destroy()
    }
  })
})

describe('external frame scheduling', () => {
  it('enableRenderLoop: false + renderOneFrame drives a canvas-owning graph to completion', async () => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const onSimulationEnd = vi.fn()
    const graph = new Graph(div, {
      ...SIMULATION_CONFIG,
      simulationDecay: 50,
      enableRenderLoop: false,
      fitViewOnInit: false,
      onSimulationEnd,
    })
    graph.setPointPositions(POSITIONS)
    graph.render()
    await graph.ready
    try {
      let frames = 0
      while (graph.isSimulationRunning && frames < 2000) {
        graph.renderOneFrame()
        frames += 1
      }
      expect(graph.isSimulationRunning).toBe(false)
      expect(onSimulationEnd).toHaveBeenCalledTimes(1)
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})

/**
 * A position transition redraws the live texture from its source and target
 * every frame, so a sparse write has to reach those two as well. These run on
 * a graph that owns a canvas: a headless one snaps and has no transition.
 */
describe('sparse writes during a position transition', () => {
  const MOVED = new Float32Array([1500, 1000, 3500, 1000, 1500, 3000, 3500, 3000])
  const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

  const withAnimatedGraph = async (
    config: GraphConfig,
    run: (graph: Graph, transitionEnded: (count?: number) => Promise<boolean | undefined>) => Promise<void>
  ): Promise<void> => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const endings: boolean[] = []
    const graph = new Graph(div, {
      spaceSize: 4096,
      enableSimulation: false,
      fitViewOnInit: false,
      rescalePositions: false,
      ...config,
      onTransitionEnd: (interrupted: boolean): void => {
        endings.push(interrupted)
        config.onTransitionEnd?.(interrupted)
      },
    })
    graph.setPointPositions(POSITIONS)
    graph.render()
    await graph.ready
    await wait(100)
    try {
      // Resolves with the `count`-th ending: `false` for a completion, `true` for an interruption
      await run(graph, async (count = 1) => {
        for (let i = 0; i < 100 && endings.length < count; i += 1) await wait(30)
        return endings[count - 1]
      })
    } finally {
      graph.destroy()
      div.remove()
    }
  }
  const pointAt = (graph: Graph, index: number): [number, number] => {
    const positions = graph.getPointPositions()
    return [positions[index * 2] as number, positions[index * 2 + 1] as number]
  }

  it('a point moved mid-transition stays where it was put, and the others finish', async () => {
    await withAnimatedGraph({}, async (graph, transitionEnded) => {
      graph.setPointPositions(MOVED)
      graph.render(undefined, 400)
      await wait(120)
      graph.setPointPosition(0, 2222, 3333)
      expect(pointAt(graph, 0)).toEqual([2222, 3333])
      // The next frames blend source and target again: the write must be in both
      await wait(80)
      expect(pointAt(graph, 0)).toEqual([2222, 3333])

      expect(await transitionEnded()).toBe(false)
      expect(pointAt(graph, 0)).toEqual([2222, 3333])
      expect(pointAt(graph, 1)).toEqual([3500, 1000])
      expect(pointAt(graph, 3)).toEqual([3500, 3000])
    })
  })

  it('a point moved from the onTransition callback stays too', async () => {
    let graphInCallback: Graph | undefined
    let hasMoved = false
    await withAnimatedGraph({
      onTransition: (): void => {
        if (hasMoved || !graphInCallback) return
        hasMoved = true
        // This frame has already decided to blend: the blend must reproduce the write
        graphInCallback.setPointPosition(1, 2500, 2600)
      },
    }, async (graph, transitionEnded) => {
      graphInCallback = graph
      graph.setPointPositions(MOVED)
      graph.render(undefined, 400)
      expect(await transitionEnded()).toBe(false)
      expect(hasMoved).toBe(true)
      expect(pointAt(graph, 1)).toEqual([2500, 2600])
      expect(pointAt(graph, 0)).toEqual([1500, 1000])
    })
  })

  it('a point moved from onSimulationPause, which render() fires before the transition starts, stays', async () => {
    let graphInCallback: Graph | undefined
    let pauses = 0
    await withAnimatedGraph({
      ...SIMULATION_CONFIG,
      enableSimulation: true,
      onSimulationPause: (): void => {
        pauses += 1
        // The textures of the coming transition are built, the cycle is not active yet
        graphInCallback?.setPointPosition(0, 2222, 3333)
      },
    }, async (graph, transitionEnded) => {
      graphInCallback = graph
      expect(graph.isSimulationRunning).toBe(true)
      graph.setPointPositions(MOVED)
      graph.render(undefined, 400)
      // A position transition pauses a running simulation: the callback has run
      expect(pauses).toBe(1)
      expect(await transitionEnded()).toBe(false)
      expect(pointAt(graph, 0)).toEqual([2222, 3333])
      expect(pointAt(graph, 1)).toEqual([3500, 1000])
    })
  })

  it('a point moved from onTransitionEnd(true), when a new cycle interrupts the old one, stays', async () => {
    const LATER = new Float32Array([1500, 1400, 3500, 1400, 1500, 3400, 3500, 3400])
    let graphInCallback: Graph | undefined
    let interruptions = 0
    await withAnimatedGraph({
      onTransitionEnd: (interrupted: boolean): void => {
        if (!interrupted) return
        interruptions += 1
        // The old cycle is cleared, the new one is queued with its textures in place
        graphInCallback?.setPointPosition(0, 2222, 3333)
      },
    }, async (graph, transitionEnded) => {
      graphInCallback = graph
      graph.setPointPositions(MOVED)
      graph.render(undefined, 600)
      await wait(120)
      graph.setPointPositions(LATER)
      graph.render(undefined, 300)
      // The first ending is the interruption; the second is the new cycle completing
      expect(await transitionEnded(1)).toBe(true)
      expect(interruptions).toBe(1)
      expect(await transitionEnded(2)).toBe(false)
      expect(pointAt(graph, 0)).toEqual([2222, 3333])
      expect(pointAt(graph, 1)).toEqual([3500, 1400])
    })
  })

  it('a point that is fading out is not brought back by a write', async () => {
    await withAnimatedGraph({}, async (graph, transitionEnded) => {
      graph.setPointPositions(new Float32Array([1500, 1000, 3500, 1000, NaN, NaN, 3500, 3000]))
      graph.render(undefined, 400)
      await wait(120)
      graph.setPointPosition(2, 2222, 3333)
      expect(await transitionEnded()).toBe(false)
      expect(Number.isNaN(pointAt(graph, 2)[0])).toBe(true)
      expect(pointAt(graph, 1)).toEqual([3500, 1000])
    })
  })

  it('a point moved between setPointPositions and render ends on the new data', async () => {
    await withAnimatedGraph({}, async (graph, transitionEnded) => {
      graph.setPointPositions(MOVED)
      // The data update is applied by render(), after this write: it wins
      graph.setPointPosition(0, 2222, 3333)
      graph.render(undefined, 400)
      expect(await transitionEnded()).toBe(false)
      expect(pointAt(graph, 0)).toEqual([1500, 1000])
    })
  })
})

/**
 * A point removed with an animated same-count setPointPositions keeps its last
 * finite position on the GPU after the fade (the transition freezes an exiting
 * point at its source), while the exit texture marks it absent at once. Every
 * pass that reads another point's data must skip it through exit.G, never
 * through a NaN position — the collision force included.
 */
describe('collision skips removed points', () => {
  const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

  it('a removed point does not push the live points that overlap where it was', async () => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    const endings: boolean[] = []
    const graph = new Graph(div, {
      spaceSize: 4096,
      fitViewOnInit: false,
      rescalePositions: false,
      // Collision is the only force: nothing else can move point 0.
      simulationGravity: 0,
      simulationCenter: 0,
      simulationRepulsion: 0,
      simulationLinkSpring: 0,
      simulationCollision: 1,
      simulationCollisionPadding: 1,
      simulationDecay: 100000,
      onTransitionEnd: (interrupted: boolean): void => { endings.push(interrupted) },
    })
    try {
      // Point 1 starts clear of point 0 (contact distance 22).
      graph.setPointPositions(new Float32Array([2000, 2000, 2030, 2000, 3000, 3000]))
      graph.setPointSizes(new Float32Array([20, 20, 20]))
      graph.render()
      await graph.ready
      await wait(100)
      graph.pause()
      // Overlap point 1 with point 0 while paused, then remove it with a fade.
      graph.setPointPosition(1, 2010, 2000)
      graph.setPointPositions(new Float32Array([2000, 2000, NaN, NaN, 3000, 3000]))
      // Wait for this fade to complete; earlier transitions may end (interrupted) first.
      const from = endings.length
      graph.render(undefined, 200)
      for (let i = 0; i < 100 && !endings.slice(from).includes(false); i += 1) await wait(30)
      expect(endings.slice(from)).toContain(false)

      const before = graph.getPointPositions()
      for (let i = 0; i < 20; i += 1) graph.step()
      const after = graph.getPointPositions()
      const moved = Math.hypot((after[0] as number) - (before[0] as number), (after[1] as number) - (before[1] as number))
      expect(moved).toBeLessThan(0.01)
    } finally {
      graph.destroy()
      div.remove()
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

  it('reports hover flags from uploaded status while preserving disabled and empty selections', async () => {
    const onPointMouseOver = vi.fn()
    const graph = await createHeadlessGraph({ enableSimulation: false, onPointMouseOver })
    try {
      const hover = (): void => {
        const processHoverResult = Reflect.get(graph, 'processHoverResult')
        processHoverResult.call(graph, null, null)
        processHoverResult.call(graph, { index: 0, position: [1000, 1000] }, null)
      }
      hover()
      expect(onPointMouseOver).toHaveBeenLastCalledWith(0, [1000, 1000], undefined, false, false)
      graph.setConfigPartial({ highlightedPointIndices: [], outlinedPointIndices: [] })
      hover()
      expect(onPointMouseOver).toHaveBeenLastCalledWith(0, [1000, 1000], undefined, false, false)
      graph.setConfigPartial({ highlightedPointIndices: [0], outlinedPointIndices: [0] })
      hover()
      expect(onPointMouseOver).toHaveBeenLastCalledWith(0, [1000, 1000], undefined, true, true)
      graph.setConfigPartial({ highlightedPointIndices: undefined, outlinedPointIndices: undefined })
      hover()
      expect(onPointMouseOver).toHaveBeenLastCalledWith(0, [1000, 1000], undefined, false, false)
    } finally {
      graph.destroy()
    }
  })
})
