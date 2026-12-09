import { expect, it, vi } from 'vitest'
import { Buffer, type Texture } from '@luma.gl/core'
import { Graph, PointShape } from '@cosmos.gl/graph'
import { createContractDevice } from '../host-target'

it('applies the WebGL point sprite size cap to synchronous area selection', async () => {
  const div = document.createElement('div')
  div.style.cssText = 'width:200px;height:200px'
  document.body.appendChild(div)
  const graph = new Graph(div, {
    pixelRatio: 2,
    scalePointsOnZoom: true,
    spaceSize: 4096,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
  })
  graph.setPointPositions(new Float32Array([2048, 2048, 2048, 2048, 2048, 2048]))
  graph.render()
  try {
    await graph.ready
    // Expectations come from the reported hardware limit, independently of
    // the CPU radius helper and the shader's size calculation.
    graph.setPointShapes(new Float32Array([PointShape.Circle, PointShape.Circle, PointShape.Circle]))
    graph.setPointSizes(new Float32Array([graph.maxPointSize * 2, graph.maxPointSize * 2, 0]))
    graph.render(undefined, 0)
    graph.setViewTransform({ k: 2, x: -100, y: -100 }, [200, 200])
    graph.renderOneFrame()
    const [x, y] = graph.spaceToScreenPosition([2048, 2048])
    const cappedRadius = graph.maxPointSize / 2
    expect(graph.spaceToScreenRadius(graph.maxPointSize)).toBeCloseTo(cappedRadius)
    for (const [distance, expected] of [[0.9, [0, 1]], [1.1, []]] as const) {
      const left = x + cappedRadius * distance
      const right = left + 1
      const top = y - 1
      const bottom = y + 1
      expect(graph.findPointsInRect([[left, top], [right, bottom]])).toEqual(expected)
      expect(graph.findPointsInPolygon([[left, top], [right, top], [right, bottom], [left, bottom]])).toEqual(expected)
    }
  } finally {
    graph.destroy()
    div.remove()
  }
})

it('allocates and reuses the WebGL area selection target only when needed', async () => {
  const div = document.createElement('div')
  div.style.cssText = 'width:200px;height:200px'
  document.body.appendChild(div)
  const { device, destroy } = await createContractDevice()
  const probe = device.createTexture({ width: 1, height: 1 })
  const texturePrototype: Texture = Object.getPrototypeOf(probe)
  probe.destroy()
  const textureWrites = vi.spyOn(texturePrototype, 'writeData')
  const textureCreation = vi.spyOn(device, 'createTexture')
  const graph = new Graph(div, {
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    pointSelectionMode: 'center',
    rescalePositions: false,
  }, Promise.resolve(device))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const selectionAllocations = (): number => textureCreation.mock.calls.filter(([props]) =>
    props.id === 'cosmos-webgl-selection-color-attachment-0').length
  try {
    await graph.ready
    const points = graph.simulation.points!
    const fullCanvas: [[number, number], [number, number]] = [[0, 0], [200, 200]]
    expect(await graph.findPointsInRectAsync(fullCanvas)).toBeNull()
    expect(points.searchFbo).toBeUndefined()

    graph.setPointPositions(Float32Array.of(2016, 2048))
    graph.render(undefined, 0)
    expect(points.searchFbo).toBeUndefined()
    graph.setPointPositions(Float32Array.of(2048, 2048))
    graph.render(undefined, 0)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
    graph.renderOneFrame()
    const [x, y] = graph.spaceToScreenPosition([2048, 2048])
    const rect: [[number, number], [number, number]] = [[x - 2, y - 2], [x + 2, y + 2]]
    const polygon: [number, number][] = [rect[0], [x + 2, y - 2], rect[1], [x - 2, y + 2]]
    expect(graph.findPointsInPolygon(polygon.slice(0, 2))).toEqual([])
    expect(await graph.findPointsInPolygonAsync(polygon.slice(0, 2))).toEqual([])
    expect(points.searchFbo).toBeUndefined()
    expect(selectionAllocations()).toBe(0)

    expect(graph.findPointsInRect(rect)).toEqual([0])
    const firstTarget = points.searchFbo!
    const firstTexture = firstTarget.colorAttachments[0]!.texture
    expect([firstTarget.width, firstTarget.height]).toEqual([1, 1])
    expect(selectionAllocations()).toBe(1)
    expect(await graph.findPointsInPolygonAsync(polygon)).toEqual([0])
    expect(points.searchFbo).toBe(firstTarget)

    graph.setPointPositions(Float32Array.of(2080, 2048))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    expect(points.searchFbo).toBe(firstTarget)
    expect(await graph.findPointsInPolygonAsync(polygon)).toEqual([])
    expect(selectionAllocations()).toBe(1)

    graph.setPointPositions(Float32Array.of(2048, 2048, 2016, 2048, 2080, 2048, 2048, 2016, 2048, 2080))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    expect(firstTarget.destroyed).toBe(true)
    expect(firstTexture.destroyed).toBe(true)
    expect(points.searchFbo).toBeUndefined()
    expect(selectionAllocations()).toBe(1)
    expect(await graph.findPointsInRectAsync(fullCanvas)).toEqual([0, 1, 2, 3, 4])
    const resizedTarget = points.searchFbo!
    const resizedTexture = resizedTarget.colorAttachments[0]!.texture
    expect([resizedTarget.width, resizedTarget.height]).toEqual([3, 3])
    expect(selectionAllocations()).toBe(2)
    expect(textureWrites.mock.contexts).not.toContain(firstTexture)
    expect(textureWrites.mock.contexts).not.toContain(resizedTexture)

    graph.setPointPositions(new Float32Array())
    graph.render(undefined, 0)
    expect(await graph.findPointsInRectAsync(fullCanvas)).toEqual([])
    expect(selectionAllocations()).toBe(2)

    graph.destroy()
    expect(resizedTarget.destroyed).toBe(true)
    expect(resizedTexture.destroyed).toBe(true)
    const buffer = device.createBuffer({ byteLength: 4, usage: Buffer.COPY_DST | Buffer.MAP_READ })
    try {
      buffer.write(Uint8Array.of(1, 2, 3, 4))
      expect(await buffer.readAsync()).toEqual(Uint8Array.of(1, 2, 3, 4))
    } finally { buffer.destroy() }
  } finally {
    graph.destroy()
    warn.mockRestore()
    textureCreation.mockRestore()
    textureWrites.mockRestore()
    destroy()
    div.remove()
  }
})
