import { describe, it, expect } from 'vitest'
import { luma, type Buffer, type Device } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'

import { Graph } from '@cosmos.gl/graph'

const STROKE_BUFFERS = ['sourceStrokeColorBuffer', 'targetStrokeColorBuffer', 'sourceStrokeWidthBuffer', 'targetStrokeWidthBuffer'] as const

type StrokeResources = Record<typeof STROKE_BUFFERS[number], Buffer | undefined> & {
  previousStrokeColorData: Float32Array | undefined;
  previousStrokeWidthData: Float32Array | undefined;
  drawCommand: { bufferLayout: { name: string }[] } | undefined;
}

const createScene = async (): Promise<{
  graph: Graph;
  device: Device;
  draw: () => void;
  destroy: () => void;
}> => {
  const device = await luma.createDevice({
    type: 'webgl',
    adapters: [webgl2Adapter],
    createCanvasContext: { canvas: document.createElement('canvas') },
  })
  const graph = new Graph(null, {
    spaceSize: 2048,
    pixelRatio: 1,
    enableSimulation: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    pointDefaultSize: 24,
    pointDefaultColor: '#ff0000',
  }, Promise.resolve(device))
  graph.setPointPositions(new Float32Array([1000, 1000]))
  graph.render()
  await graph.ready
  const texture = device.createTexture({ format: 'rgba8unorm', width: 200, height: 200 })
  const framebuffer = device.createFramebuffer({ width: 200, height: 200, colorAttachments: [texture] })
  // The model reconciles vertex attributes when a draw needs them.
  const draw = (): void => {
    const pass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass) } finally { pass.end() }
    device.submit()
  }
  const destroy = (): void => {
    graph.destroy()
    framebuffer.destroy()
    texture.destroy()
    device.canvasContext?.destroy()
    device.destroy()
  }
  return { graph, device, draw, destroy }
}

describe('point stroke resources', () => {
  it('releases stroke buffers and CPU snapshots without destroying the host device', async () => {
    const { graph, device, destroy } = await createScene()
    try {
      // The buffers exist only once some point can have a stroke
      graph.setPointStrokeWidths(new Float32Array([1]))
      graph.render()
      const resources = graph.simulation.points as unknown as StrokeResources
      const buffers = STROKE_BUFFERS.map(key => resources[key])
      expect(buffers.every(buffer => buffer && !buffer.destroyed)).toBe(true)
      graph.destroy()
      expect(buffers.every(buffer => buffer?.destroyed)).toBe(true)
      for (const key of STROKE_BUFFERS) expect(resources[key]).toBeUndefined()
      expect(resources.previousStrokeColorData).toBeUndefined()
      expect(resources.previousStrokeWidthData).toBeUndefined()
      const hostBuffer = device.createBuffer({ data: new Float32Array([1]) })
      hostBuffer.destroy()
    } finally {
      destroy()
    }
  })
})

describe('stroke shader variant', () => {
  it('compiles the stroke in only once a width asks for it, and out again when none is left', async () => {
    const { graph, draw, destroy } = await createScene()
    try {
      const points = graph.simulation.points as unknown as StrokeResources
      const hasStrokeAttributes = (): boolean => points.drawCommand!.bufferLayout.some(l => l.name === 'sourceStrokeColor')
      // Width 0 everywhere leaves the stroke attributes and buffers unallocated.
      draw()
      expect(hasStrokeAttributes()).toBe(false)
      expect(points.targetStrokeColorBuffer).toBeUndefined()
      // A color array alone does not switch the stroke on
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      graph.render()
      draw()
      expect(hasStrokeAttributes()).toBe(false)
      // A default width does: the rebuilt models carry the attributes and the pending color
      graph.setConfigPartial({ pointDefaultStrokeWidth: 4 })
      graph.render()
      draw()
      expect(hasStrokeAttributes()).toBe(true)
      // Returning to width 0 drops the stroke variant and releases its buffers.
      graph.setConfigPartial({ pointDefaultStrokeWidth: 0 })
      graph.render()
      draw()
      expect(hasStrokeAttributes()).toBe(false)
      expect(points.targetStrokeColorBuffer).toBeUndefined()
    } finally {
      destroy()
    }
  })
})

describe('stroke transitions', () => {
  it('keeps the default values in the first stroke transition source buffers', async () => {
    const { graph, destroy } = await createScene()
    try {
      const points = graph.simulation.points as unknown as StrokeResources
      // Rendered at width 0, so no stroke is compiled in; now a width and a color arrive together
      graph.setPointStrokeWidths(new Float32Array([4]))
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      graph.render()
      // The queued transition mixes source → target: the source must still be the default
      // the point was drawn with (NaN), or the stroke snaps in at full width and color
      const floats = (bytes: Uint8Array): Float32Array => new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
      const sourceWidth = floats(await points.sourceStrokeWidthBuffer!.readAsync())
      const sourceColor = floats(await points.sourceStrokeColorBuffer!.readAsync())
      expect(Number.isNaN(sourceWidth[0])).toBe(true)
      expect(Array.from(sourceColor).every(Number.isNaN)).toBe(true)
    } finally {
      destroy()
    }
  })
})

describe('stroke wanted only while a width can be positive', () => {
  it('an all-NaN or all-zero widths array leaves the stroke compiled out, and queues no transition', async () => {
    const { graph, draw, destroy } = await createScene()
    try {
      const points = graph.simulation.points as unknown as StrokeResources
      const transition = (graph as unknown as { transition: { isActive: boolean } }).transition
      const hasStrokeAttributes = (): boolean => points.drawCommand!.bufferLayout.some(l => l.name === 'sourceStrokeColor')
      // The story's "overrides off" shape: every width NaN (use the default), the default 0
      graph.setPointStrokeWidths(new Float32Array([NaN]))
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1]))
      graph.render()
      draw()
      expect(transition.isActive).toBe(false)
      expect(hasStrokeAttributes()).toBe(false)
      expect(points.targetStrokeWidthBuffer).toBeUndefined()
      // An explicit 0 is no stroke either
      graph.setPointStrokeWidths(new Float32Array([0]))
      graph.render()
      draw()
      expect(transition.isActive).toBe(false)
      expect(hasStrokeAttributes()).toBe(false)
      // A positive width switches it on and starts the transition
      graph.setPointStrokeWidths(new Float32Array([4]))
      graph.render()
      draw()
      expect(hasStrokeAttributes()).toBe(true)
    } finally {
      destroy()
    }
  })
})

describe('stroke wanted from the effective widths', () => {
  it('a positive widths array that does not match the point count asks for no stroke, until it matches', async () => {
    const { graph, draw, destroy } = await createScene()
    try {
      const points = graph.simulation.points as unknown as StrokeResources
      const hasStrokeAttributes = (): boolean => points.drawCommand!.bufferLayout.some(l => l.name === 'sourceStrokeColor')
      graph.setPointStrokeColors(new Float32Array([0, 0, 1, 1, 0, 0, 1, 1]))
      // Two widths for one point: dropped at resolve time, so no point can draw a stroke
      graph.setPointStrokeWidths(new Float32Array([4, 4]))
      graph.render()
      draw()
      expect(hasStrokeAttributes()).toBe(false)
      expect(points.targetStrokeWidthBuffer).toBeUndefined()
      // A second point arrives and the same array now matches: the stroke compiles in
      graph.setPointPositions(new Float32Array([1000, 1000, 1500, 1500]))
      graph.render()
      draw()
      expect(hasStrokeAttributes()).toBe(true)
    } finally {
      destroy()
    }
  })
})

describe('stroke variant release after an exit transition', () => {
  it('compiles the stroke out on the transition\'s final frame, with no frame to follow', async () => {
    const div = document.createElement('div')
    div.style.width = '200px'
    div.style.height = '200px'
    document.body.appendChild(div)
    let endings = 0
    const ended = (): boolean => endings >= 1
    const graph = new Graph(div, {
      spaceSize: 4096,
      enableSimulation: false,
      fitViewOnInit: false,
      rescalePositions: false,
      onTransitionEnd: (): void => { endings += 1 },
    })
    const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
    try {
      graph.setPointPositions(new Float32Array([2000, 2000]))
      graph.setPointStrokeWidths(new Float32Array([4]))
      graph.render(undefined, 0)
      await graph.ready
      await wait(100)
      const points = graph.simulation.points as unknown as StrokeResources
      expect(points.targetStrokeWidthBuffer).toBeDefined()
      // The stroke animates out over 200 ms; the loop then goes idle
      graph.setPointStrokeWidths(new Float32Array([0]))
      graph.render(undefined, 200)
      for (let i = 0; i < 100 && !ended(); i += 1) await wait(30)
      expect(ended()).toBe(true)
      await wait(100)
      // Nothing may linger once the transition has played: no buffers, no stroke attributes
      expect(points.targetStrokeWidthBuffer).toBeUndefined()
      expect(points.drawCommand!.bufferLayout.some(l => l.name === 'sourceStrokeColor')).toBe(false)
    } finally {
      graph.destroy()
      div.remove()
    }
  })
})
