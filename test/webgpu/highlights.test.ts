import { luma, type Buffer, type CommandBuffer } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph/api'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, it, vi } from 'vitest'
import { Graph, LinkStyle } from '@cosmos.gl/graph'
import { linkStride } from '@/graph/webgpu/modules/Lines'
import { resourceScope } from '@/graph/webgpu/modules/Shared/resource-scope'
import { createHostTarget } from '../host-target'

it('keeps deferred host draws and focus rings consistent with live point priority', async () => {
  const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
  const graph = new Graph(null, {
    webgpu: true,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    pixelRatio: 1,
    pointDefaultSize: 20,
    pointDefaultColor: '#ff0000',
    pointGreyoutColor: '#00ff00',
    focusedPointIndex: 0,
    focusedPointRingColor: '#ffffff',
  }, Promise.resolve(device))
  const width = 192
  const height = 96
  const target = createHostTarget(device, width, height)
  function record (picking = false): CommandBuffer {
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass, picking ? { picking: { alpha: 7 / 255 } } : {}) } finally { pass.end() }
    return encoder.finish()
  }
  async function submit (commands: CommandBuffer): Promise<Uint8Array> {
    device.submit(commands)
    return target.read()
  }
  try {
    await graph.ready
    // Point 3 covers point 0 until the selection moves point 0 to the front.
    graph.setPointPositions(Float32Array.of(1984, 2048, 2048, 2048, 2112, 2048, 1984, 2048))
    graph.render(undefined, 0)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [width, height])
    // The first change moves the greyout boundary. The second changes focus-ring membership at the same count.
    for (const next of [[0, 1], [0]]) {
      graph.setConfigPartial({ highlightedPointIndices: [2] })
      const before = await submit(record())
      expect(target.pixel(before, 32, 48)).toEqual([0, 255, 0, 255])
      expect(target.pixel(before, 44, 48)).toEqual([0, 255, 0, 255])
      expect(target.pixel(await submit(record(true)), 32, 48)).toEqual([4, 0, 0, 7])

      const color = record()
      const pick = record(true)
      graph.setConfigPartial({ highlightedPointIndices: next })
      const held = await submit(color)
      expect(target.pixel(await submit(pick), 32, 48)).toEqual([1, 0, 0, 7])
      const fresh = await submit(record())
      expect([32, 96, 160].map(x => target.pixel(fresh, x, 48)[0])).toEqual([255, next.includes(1) ? 255 : 0, 0])
      expect(target.pixel(fresh, 44, 48)[0]).toBeGreaterThan(0)
      expect(held.findIndex((value, i) => value !== fresh[i])).toBe(-1)
    }
  } finally {
    graph.destroy()
    target.destroy()
    device.destroy()
  }
})

it('updates highlight colors and pick order on resident point and link buffers', async () => {
  const errors: string[] = []
  const device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    waitForPageLoad: false,
    onError: error => { errors.push(error.message); return true },
  })
  const width = 128
  const height = 64
  const target = createHostTarget(device, width, height)
  const allocations = vi.spyOn(device, 'createBuffer')
  // Points 0 and 31 overlap. Sparse IDs span multiple CPU mask words, with only point 96 in the last word.
  const pointCount = 97
  const positions = new Float32Array(pointCount * 2).fill(-256)
  const colors = new Float32Array(pointCount * 4).fill(1)
  positions.set([24, 64], 0)
  positions.set([24, 64], 31 * 2)
  positions.set([104, 64], 64 * 2)
  positions.set([68, 44], 96 * 2)
  colors.set([1, 0, 0, 1], 0)
  colors.set([0, 1, 0, 1], 31 * 4)
  colors.set([0.1, 0.25, 1, 1], 64 * 4)
  colors.set([1, 0.8, 0.1, 1], 96 * 4)
  const imageIndices = new Float32Array(pointCount).fill(-1)
  imageIndices[96] = 0
  const imageSizes = new Float32Array(pointCount)
  imageSizes[96] = NaN // The icon inherits point 96's diameter.
  function scene (): Graph<true> {
    const graph = new Graph(null, {
      webgpu: true,
      enableSimulation: false,
      rescalePositions: false,
      spaceSize: 128,
      pixelRatio: 1,
      pointDefaultSize: 16,
      pointDefaultStrokeWidth: 1.25,
      linkDefaultWidth: 5,
      linkVisibilityMinTransparency: 1,
      linkColorInterpolateFromEndpoints: true,
      backgroundColor: '#e0e8fc',
    }, Promise.resolve(device))
    graph.setPointPositions(positions)
    graph.setPointColors(colors)
    graph.setPointRenderOrder([0])
    graph.setImageData([new ImageData(Uint8ClampedArray.of(15, 127, 155, 200), 1, 1)])
    graph.setPointImageIndices(imageIndices)
    graph.setPointImageSizes(imageSizes)
    graph.setLinks(new Float32Array([0, 64, 31, 96]))
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [width, height])
    graph.render()
    return graph
  }
  async function capture (graph: Graph<true>, picking = false): Promise<Uint8Array> {
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass, picking ? { picking: { alpha: 1, linkIndexOffset: pointCount } } : {}) } finally { pass.end() }
    return target.read()
  }
  function styleBuffersSince (first = 0): Buffer[] {
    return allocations.mock.results.slice(first).flatMap(result => {
      if (result.type === 'return' && ['cosmos-point-style', 'cosmos-link-style'].includes(result.value.id)) return [result.value]
      return []
    })
  }
  const graphs = resourceScope()
  try {
    const graph = graphs.own(scene())
    await graph.ready
    const stableBuffers = styleBuffersSince()
    expect(stableBuffers).toHaveLength(2)
    const writes = stableBuffers.map(buffer => vi.spyOn(buffer, 'write'))
    const reference = graphs.own(scene())
    await reference.ready
    const initial = await capture(graph)
    const overlap = (frame: Uint8Array): number[] => target.pixel(frame, 24, 32)
    expect(overlap(initial)).toEqual([255, 0, 0, 255])

    // A failed clear must keep both the greyout boundary and picking order until retry.
    graph.setConfigPartial({ highlightedPointIndices: [31] })
    const highlighted = await capture(graph)
    const order = allocations.mock.results.find(result => result.type === 'return' && result.value.id === 'cosmos-point-order')!.value
    const clear = (): void => graph.setConfigPartial({ highlightedPointIndices: undefined })
    const write = vi.spyOn(order, 'write').mockImplementationOnce(() => { throw new Error('Order upload failed') })
    try { expect(clear).toThrow('Order upload failed') } finally { write.mockRestore() }
    expect((await capture(graph)).findIndex((value, i) => value !== highlighted[i])).toBe(-1)
    expect(overlap(await capture(graph, true))[0]).toBe(32)
    clear()
    expect((await capture(graph)).findIndex((value, i) => value !== initial[i])).toBe(-1)
    expect(overlap(await capture(graph, true))[0]).toBe(1)

    const compareFrame = async (picking = false): Promise<Uint8Array> => {
      const live = await capture(graph, picking)
      const full = await capture(reference, picking)
      expect(live.findIndex((value, i) => value !== full[i])).toBe(-1)
      return live
    }
    const select = async (ids: number[] | undefined, front: number): Promise<Uint8Array> => {
      const firstAllocation = allocations.mock.results.length
      graph.setConfigPartial({ highlightedPointIndices: ids })
      expect(styleBuffersSince(firstAllocation)).toHaveLength(0)
      writes.forEach(write => expect(write).not.toHaveBeenCalled())
      expect(stableBuffers.every(buffer => !buffer.destroyed)).toBe(true)

      reference.setConfigPartial({ highlightedPointIndices: ids?.slice() })
      reference.setPointRenderOrder([0]) // Rebuild the reference with the same custom order.
      reference.render(undefined, 0)
      expect(overlap(await compareFrame(true))[0]).toBe(front + 1)
      return compareFrame()
    }

    const ids = [31, 64, 64, pointCount, -1, 0.5]
    const partial = await select(ids, 31)
    expect(overlap(partial)).toEqual([0, 255, 0, 255])
    expect(target.pixel(partial, 104, 32)).toEqual(target.pixel(initial, 104, 32))
    ids.splice(0, ids.length, 64, 0, 31)
    expect(overlap(await select(ids, 0))).toEqual([255, 0, 0, 255])
    const empty = await select([], 0)
    expect(overlap(empty)).not.toEqual(overlap(initial))
    expect(target.pixel(empty, 68, 52)).not.toEqual(target.pixel(initial, 68, 52))
    const cleared = await select(undefined, 0)
    expect(cleared.findIndex((value, i) => value !== initial[i])).toBe(-1)

    for (const current of [graph, reference]) current.setConfigPartial({ pointGreyoutColor: '#336699a0', pointGreyoutOpacity: 0.625 })
    const explicit = await select([96], 0)
    // Sample point 64 away from its link. The greyout alpha is 160 × 0.625, with premultiplied RGB.
    expect(target.pixel(explicit, 104, 28)).toEqual([20, 40, 60, 100])
    expect(target.pixel(explicit, 68, 52)).toEqual(target.pixel(initial, 68, 52))

    // Recolor a greyed point and resize the icon through the narrow path. Revealing it must use the new paint.
    const paint = colors.slice()
    paint.set([0.25, NaN, 0.5, 1], 0)
    const sizes = new Float32Array(pointCount).fill(16)
    sizes[64] = NaN
    sizes[96] = 26
    for (const current of [graph, reference]) {
      current.setConfigPartial({ highlightedPointIndices: [31] })
      current.setPointColors(paint)
      current.setPointSizes(sizes)
      if (current === reference) current.setPointRenderOrder([0]) // Force a full upload with the same order.
      current.render(undefined, 0)
    }
    await compareFrame()
    await compareFrame(true)
    for (const current of [graph, reference]) current.setConfigPartial({ highlightedPointIndices: [0] })
    const beforeDefaults = await compareFrame()
    await compareFrame(true)
    for (const current of [graph, reference]) current.setConfigPartial({ pointDefaultColor: '#00ff00', pointDefaultSize: 28 })
    reference.render(undefined, 0)
    const afterDefaults = await compareFrame()
    expect(afterDefaults.findIndex((v, i) => v !== beforeDefaults[i])).toBeGreaterThanOrEqual(0)
    await compareFrame(true)

    // Changing highlight membership must use the displayed style and order until render commits pending data.
    graph.setPointColors(new Float32Array(pointCount * 4).fill(1))
    graph.setPointRenderOrder([31])
    graph.setConfigPartial({ highlightedPointIndices: [0, 31] })
    reference.setConfigPartial({ highlightedPointIndices: [0, 31] })
    reference.render(undefined, 0)
    await compareFrame()
    graph.render(undefined, 0)
    expect(overlap(await capture(graph, true))[0]).toBe(32)
    expect(overlap(await capture(graph))).toEqual([255, 255, 255, 255])
    expect(errors).toEqual([])
  } finally {
    graphs.destroy()
    allocations.mockRestore()
    target.destroy()
    device.destroy()
  }
})

it('patches only changed link highlight words and preserves resident link records', async () => {
  const errors: string[] = []
  const device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    waitForPageLoad: false,
    onError: error => { errors.push(error.message); return true },
  })
  const allocations = vi.spyOn(device, 'createBuffer')
  const dispatch = vi.spyOn(Kernel.prototype, 'dispatch')
  const destroyKernel = vi.spyOn(Kernel.prototype, 'destroy')
  const graph = new Graph(null, { webgpu: true, enableRenderLoop: false, rescalePositions: false }, Promise.resolve(device))
  const linkCount = 67
  const pattern = [LinkStyle.Solid, LinkStyle.Dashed, LinkStyle.Dotted] as const
  const patterns = Float32Array.from({ length: linkCount }, (_, index) => pattern[index % pattern.length]!)
  const arrows = Array.from({ length: linkCount }, (_, index) => index % 2 === 0)
  const buffers = (): Buffer[] => allocations.mock.results.flatMap(result => result.type === 'return' ? [result.value] : [])
  try {
    graph.setPointPositions(Float32Array.of(24, 64, 104, 64, 68, 44))
    graph.setLinks(Float32Array.from({ length: linkCount * 2 }, (_, index) => index % 3))
    graph.setLinkWidths(Float32Array.from({ length: linkCount }, (_, index) => 1 + index % 5))
    graph.setLinkColors(Float32Array.from({ length: linkCount * 4 }, (_, index) => (index % 4 + 1) / 4))
    graph.setLinkStyles(patterns)
    graph.setLinkArrows(arrows)
    graph.render(undefined, 0)
    await graph.ready

    const pointStyle = buffers().find(buffer => buffer.id === 'cosmos-point-style')!
    const linkStyle = buffers().find(buffer => buffer.id === 'cosmos-link-style')!
    const pointWrites = vi.spyOn(pointStyle, 'write')
    const linkWrites = vi.spyOn(linkStyle, 'write')
    try {
      const position = graph.getPointPositionBuffer()!
      const topology = graph.simulation.data.linkTopologyRevision
      async function readRecords (): Promise<Float32Array> {
        const bytes = await linkStyle.readAsync()
        return new Float32Array(bytes.buffer, bytes.byteOffset, linkCount * linkStride)
      }
      const original = await readRecords()
      for (let index = 0; index < linkCount; index++) {
        expect(original[index * linkStride + 3]).toBe(patterns[index]! + (arrows[index] ? 4 : 0))
      }
      async function refresh (ids: number[] | undefined, words: number): Promise<void> {
        allocations.mockClear()
        dispatch.mockClear()
        graph.setConfigPartial({ highlightedLinkIndices: ids })
        expect(pointWrites).not.toHaveBeenCalled()
        expect(linkWrites).not.toHaveBeenCalled()
        expect(graph.getPointPositionBuffer()?.buffer).toBe(position.buffer)
        expect(graph.getPointPositionBuffer()?.version).toBe(position.version)
        expect(graph.simulation.data.linkTopologyRevision).toBe(topology)
        expect(dispatch).toHaveBeenCalledTimes(words ? 1 : 0)
        const transfers = buffers()
        expect(transfers.map(buffer => buffer.byteLength)).toEqual(words ? [words * 3 * Uint32Array.BYTES_PER_ELEMENT] : [])
        expect(transfers.every(buffer => buffer.destroyed)).toBe(true)
        expect(linkStyle.destroyed).toBe(false)

        const expected = original.slice()
        if (ids) {
          for (let index = 0; index < linkCount; index++) {
            if (!ids.includes(index)) expected[index * linkStride + 3]! += 8
          }
        }
        expect(await readRecords()).toEqual(expected)
      }

      const selection = [31, 32, 63, 64, 64, linkCount, -1, 0.5]
      await refresh(selection, 3)
      const highlightKernel = dispatch.mock.contexts[0]
      // Reusing a caller-owned array changes only words 0 and 2, across 32-bit boundaries.
      selection.splice(0, selection.length, 30, 32, 63, 65)
      await refresh(selection, 2)
      expect(dispatch.mock.contexts[0]).toBe(highlightKernel)
      selection.splice(0, selection.length, 65, 63, 32, 30, 63, -1)
      await refresh(selection, 0)

      const highlighted = await readRecords()
      allocations.mockImplementationOnce(() => { throw new Error('Highlight buffer allocation failed') })
      expect(() => graph.setConfigPartial({ highlightedLinkIndices: undefined })).toThrow('Highlight buffer allocation failed')
      expect(await readRecords()).toEqual(highlighted)
      await refresh(undefined, 3)

      graph.destroy()
      expect(destroyKernel.mock.contexts).toContain(highlightKernel)
      expect(linkStyle.destroyed).toBe(true)
      expect(errors).toEqual([])
    } finally { pointWrites.mockRestore(); linkWrites.mockRestore() }
  } finally {
    graph.destroy()
    allocations.mockRestore()
    dispatch.mockRestore()
    destroyKernel.mockRestore()
    device.destroy()
  }
})
