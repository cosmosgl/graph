import { Buffer, Texture, luma } from '@luma.gl/core'
import { Kernel } from '@luma.gl/graph/api'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, it, vi } from 'vitest'
import { Graph, LinkStyle } from '@cosmos.gl/graph'
import { linkStride } from '@/graph/webgpu/modules/Lines'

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
  const target = device.createTexture({ width, height, format: 'rgba8unorm', usage: Texture.RENDER | Texture.COPY_SRC })
  const framebuffer = device.createFramebuffer({ width, height, colorAttachments: [target] })
  const pixels = device.createBuffer({ byteLength: width * height * 4, usage: Buffer.COPY_SRC | Buffer.COPY_DST })
  const allocations = vi.spyOn(device, 'createBuffer')
  // Keep the scene small on screen while exercising separate 32-point change masks and a partial last word.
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
    const pass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass, picking ? { picking: { alpha: 1, linkIndexOffset: pointCount } } : {}) } finally { pass.end() }
    device.commandEncoder.copyTextureToBuffer({ sourceTexture: target, destinationBuffer: pixels, width, height, bytesPerRow: width * 4 })
    device.submit()
    return (await pixels.readAsync()).slice()
  }
  const graph = scene()
  let reference: Graph<true> | undefined
  function styleBuffersSince (first = 0): Buffer[] {
    return allocations.mock.results.slice(first).flatMap(result => {
      if (result.type === 'return' && ['cosmos-point-style', 'cosmos-link-style'].includes(result.value.id)) return [result.value]
      return []
    })
  }
  try {
    await graph.ready
    const stableBuffers = styleBuffersSince()
    expect(stableBuffers).toHaveLength(2)
    const writes = stableBuffers.map(buffer => vi.spyOn(buffer, 'write'))
    reference = scene()
    await reference.ready
    const initial = await capture(graph)
    const overlap = (32 * width + 24) * 4
    expect(Array.from(initial.slice(overlap, overlap + 4))).toEqual([255, 0, 0, 255])

    const states: Array<{ ids: number[] | undefined; front: number }> = [
      { ids: [31, 64, 64, pointCount, -1, 0.5], front: 31 },
      { ids: [64, 0, 31], front: 0 },
      { ids: [], front: 0 },
      { ids: undefined, front: 0 },
    ]
    const reusedIds: number[] = []
    for (const grey of [undefined, '#8342bda0']) {
      for (const current of [graph, reference]) current.setConfigPartial({ pointGreyoutColor: grey, pointGreyoutOpacity: grey ? 0.625 : undefined })
      for (const { ids, front } of states) {
        if (ids) reusedIds.splice(0, reusedIds.length, ...ids)
        writes.forEach(write => write.mockClear())
        const firstAllocation = allocations.mock.results.length
        graph.setConfigPartial({ highlightedPointIndices: ids && reusedIds })
        expect(styleBuffersSince(firstAllocation)).toHaveLength(0)
        writes.forEach(write => expect(write).not.toHaveBeenCalled())
        expect(stableBuffers.every(buffer => !buffer.destroyed)).toBe(true)

        reference.setConfigPartial({ highlightedPointIndices: ids })
        reference.setPointRenderOrder([0]) // Force a full upload with the same order.
        reference.render(undefined, 0)
        const color = await capture(graph)
        const full = await capture(reference)
        expect(color.findIndex((value, i) => value !== full[i])).toBe(-1)
        if (ids?.length === 0) expect(color[overlap]).not.toBe(initial[overlap])
        const pick = await capture(graph, true)
        const fullPick = await capture(reference, true)
        expect(pick.findIndex((value, i) => value !== fullPick[i])).toBe(-1)
        expect(pick[overlap]).toBe(front + 1)
      }
    }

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
    for (const ids of [[31], [0]]) {
      for (const current of [graph, reference]) current.setConfigPartial({ highlightedPointIndices: ids })
      reference.render(undefined, 0)
      for (const picking of [false, true]) {
        const full = await capture(reference, picking)
        expect((await capture(graph, picking)).findIndex((v, i) => v !== full[i])).toBe(-1)
      }
    }

    const beforeDefaults = await capture(graph)
    for (const current of [graph, reference]) current.setConfigPartial({ pointDefaultColor: '#00ff00', pointDefaultSize: 28 })
    reference.render(undefined, 0)
    const afterDefaults = await capture(graph)
    const fullDefaults = await capture(reference)
    expect(afterDefaults.findIndex((v, i) => v !== beforeDefaults[i])).toBeGreaterThanOrEqual(0)
    expect(afterDefaults.findIndex((v, i) => v !== fullDefaults[i])).toBe(-1)
    const defaultPicks = await capture(reference, true)
    expect((await capture(graph, true)).findIndex((v, i) => v !== defaultPicks[i])).toBe(-1)

    // Changing highlight membership must use the displayed style and order until render commits pending data.
    graph.setPointColors(new Float32Array(pointCount * 4).fill(1))
    graph.setPointRenderOrder([31])
    graph.setConfigPartial({ highlightedPointIndices: [0, 31] })
    reference.setConfigPartial({ highlightedPointIndices: [0, 31] })
    reference.render(undefined, 0)
    const old = await capture(reference)
    expect((await capture(graph)).findIndex((value, i) => value !== old[i])).toBe(-1)
    graph.render(undefined, 0)
    expect((await capture(graph, true))[overlap]).toBe(32)
    expect((await capture(graph)).slice(overlap, overlap + 4)).toEqual(Uint8Array.of(255, 255, 255, 255))
    expect(errors).toEqual([])
  } finally {
    graph.destroy()
    reference?.destroy()
    allocations.mockRestore()
    framebuffer.destroy()
    target.destroy()
    pixels.destroy()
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
    const links = Uint32Array.from({ length: linkCount * 2 }, (_, index) => index % 3)
    // Check the uploaded record directly without allocating 16 million points.
    links[1] = 2 ** 24 + 1
    graph.setLinks(links)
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
      async function readRecords (): Promise<Uint32Array> {
        const bytes = await linkStyle.readAsync()
        return new Uint32Array(bytes.buffer, bytes.byteOffset, linkCount * linkStride)
      }
      const original = await readRecords()
      expect(original[1]).toBe(links[1])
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
