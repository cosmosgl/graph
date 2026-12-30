import { Buffer, ShaderFactory, type Device } from '@luma.gl/core'
import { WebGPUDevice } from '@luma.gl/core/webgpu'
import { Kernel } from '@luma.gl/graph/api'
import { expect, it, vi } from 'vitest'
import { Graph, LinkStyle, type GraphConfig } from '@cosmos.gl/graph'
import { createContractDevice, createHostTarget } from '../host-target'

const viewport: [number, number] = [256, 256]
const emptyPoints = { indices: [], positions: [] }
const emptyLinks = { indices: [], positions: [], angles: [] }

async function createScene (config?: GraphConfig): Promise<{ device: Device; graph: Graph<true>; links: Float32Array; destroy(): void }> {
  const { device, destroy: destroyDevice } = await createContractDevice()
  const graph = new Graph(null, {
    webgpu: true,
    enableRenderLoop: false,
    enableSimulation: false,
    fitViewOnInit: false,
    rescalePositions: false,
    spaceSize: 256,
    pointSamplingDistance: 64,
    linkSamplingDistance: 64,
    pointDefaultSize: 12,
    pointDefaultColor: '#ff0000',
    curvedLinks: false,
    ...config,
  }, Promise.resolve(device))
  const links = Float32Array.of(0, 1)
  const destroy = (): void => {
    graph.destroy()
    destroyDevice()
  }
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(40, 128, 200, 128, 136, 192))
    graph.setLinks(links)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, viewport)
    graph.render(undefined, 0)
    return { device, graph, links, destroy }
  } catch (error) {
    destroy()
    throw error
  }
}

interface HeldRead {
  sampled: Promise<Buffer>;
  release(error?: Error): void;
}

function observeReads (graph: Graph<true>): { reads: Buffer[]; holdNext(): HeldRead; restore(): void } {
  const prototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
  const readAsync = prototype.readAsync
  const reads: Buffer[] = []
  const holds: Array<{ sampled: (buffer: Buffer) => void; gate: Promise<Error | undefined> }> = []
  const releases: Array<() => void> = []
  const read = vi.spyOn(prototype, 'readAsync').mockImplementation(async function (this: Buffer, ...args) {
    if (this.id !== 'cosmos-label-results') return readAsync.apply(this, args)
    reads.push(this)
    const hold = holds.shift()
    const snapshot = await readAsync.apply(this, args)
    if (hold) {
      hold.sampled(this)
      const error = await hold.gate
      if (error) throw error
    }
    return snapshot
  })
  return {
    reads,
    holdNext (): HeldRead {
      let markSampled!: (value: Buffer) => void
      let release!: (error?: Error) => void
      const sampled = new Promise<Buffer>(resolve => { markSampled = resolve })
      const gate = new Promise<Error | undefined>(resolve => { release = resolve })
      holds.push({ sampled: markSampled, gate })
      releases.push(release)
      return { sampled, release }
    },
    restore (): void {
      releases.forEach(release => release())
      read.mockRestore()
    },
  }
}

it('allocates label shaders on the first sample and reuses them for both kinds of labels', async () => {
  const createShader = vi.spyOn(WebGPUDevice.prototype, 'createShader')
  const labelShaders = (): number => createShader.mock.calls.filter(([props]) => props.source.includes('fn selectCells(')).length
  let scene: Awaited<ReturnType<typeof createScene>> | undefined
  try {
    scene = await createScene()
    const { graph } = scene
    expect(labelShaders()).toBe(0)
    await expect.poll(() => graph.getSampledPoints().indices.sort((a, b) => a - b)).toEqual([0, 1, 2])
    const allocated = labelShaders()
    expect(allocated).toBeGreaterThan(0)
    await expect.poll(() => graph.getSampledLinks().indices).toEqual([0])
    expect(labelShaders()).toBe(allocated)
  } finally {
    createShader.mockRestore()
    scene?.destroy()
  }
})

it('cleans up partial label sampling construction and retries on the same device', async () => {
  const { device, graph, destroy } = await createScene()
  const failure = new Error('Label gather kernel allocation failed')
  const factory = ShaderFactory.getDefaultShaderFactory(device)
  const createShader = factory.createShader.bind(factory)
  let labelRequests = 0
  const allocations = vi.spyOn(factory, 'createShader').mockImplementation(props => {
    // Both kernels request the same shader. Fail before gatherCells acquires it.
    if (props.source.includes('fn selectCells(') && ++labelRequests === 2) throw failure
    return createShader(props)
  })
  const destroyKernel = vi.spyOn(Kernel.prototype, 'destroy')
  const labelDestroys = (): Kernel[] => destroyKernel.mock.contexts.filter(
    (kernel): kernel is Kernel => kernel instanceof Kernel && kernel.source.includes('fn selectCells(')
  )
  try {
    const sample = vi.fn(() => graph.getSampledPoints())
    expect(sample).toThrow()
    expect(sample.mock.results[0]?.value).toBe(failure)
    expect(labelDestroys()).toHaveLength(1)
    const firstSelect = labelDestroys()[0]!

    await expect.poll(() => graph.getSampledPoints().indices.sort((a, b) => a - b)).toEqual([0, 1, 2])

    graph.destroy()
    const destroyed = labelDestroys()
    expect(destroyed.filter(kernel => kernel === firstSelect)).toHaveLength(1)
    expect(destroyed).toHaveLength(3)
    expect(new Set(destroyed).size).toBe(3)
  } finally {
    destroyKernel.mockRestore()
    allocations.mockRestore()
    destroy()
  }
})

it('borrows submitted link endpoints, including the backing buffer of a truncated input', async () => {
  const { graph, links, destroy } = await createScene()
  const { simulation } = graph
  try {
    expect(simulation.data.links).toBe(links)
    const revision = simulation.data.linkTopologyRevision
    graph.setLinkColors(Float32Array.of(0, 1, 0, 1))
    graph.setLinkWidths(Float32Array.of(6))
    graph.render(undefined, 0)
    expect(simulation.data.linkTopologyRevision).toBe(revision)

    const odd = Float32Array.of(0, 1, 2, 0).subarray(1)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      simulation.setLinks(odd)
      expect(simulation.data.linkTopologyRevision).toBe(revision)
      simulation.applyData(0)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Invalid links length: 3'))
    } finally { warn.mockRestore() }

    const appliedRevision = simulation.data.linkTopologyRevision
    expect(appliedRevision).toBeGreaterThan(revision)
    expect(simulation.data.links).toEqual(Float32Array.of(1, 2))
    expect(simulation.data.links?.buffer).toBe(odd.buffer)
    expect(simulation.data.links?.byteOffset).toBe(odd.byteOffset)

    graph.setLinks(new Float32Array())
    graph.render(undefined, 0)
    expect(simulation.data.linkTopologyRevision).toBeGreaterThan(appliedRevision)
  } finally { destroy() }
})

it('shares one sample between formats and keeps it through highlight and ring edits', async () => {
  const { graph, links, destroy } = await createScene({ pointSamplingDistance: 256 })
  const { reads, holdNext, restore } = observeReads(graph)
  try {
    graph.setPointRenderOrder([1])
    graph.render(undefined, 0)
    const pointRead = holdNext()
    expect(graph.getSampledPoints()).toEqual(emptyPoints)
    expect(graph.getSampledPointPositionsMap().size).toBe(0)
    await pointRead.sampled
    expect(reads).toHaveLength(1)
    pointRead.release()
    await expect.poll(() => graph.getSampledPoints()).toEqual({ indices: [1], positions: [200, 128] })

    const linkRead = holdNext()
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(graph.getSampledLinkPositionsMap().size).toBe(0)
    await linkRead.sampled
    expect(reads).toHaveLength(2)
    linkRead.release()
    await expect.poll(() => graph.getSampledLinks()).toMatchObject({ indices: [0], positions: [120, 128] })

    graph.setConfigPartial({ highlightedPointIndices: [0], outlinedPointIndices: [0] })
    graph.setPointRingColors(Float32Array.of(0, 1, 0, 1, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN))
    graph.render(undefined, 0)
    expect([...graph.getSampledPointPositionsMap()]).toEqual([[1, [200, 128]]])
    expect(graph.getSampledLinkPositionsMap().get(0)?.slice(0, 2)).toEqual([120, 128])
    links.set([1, 2])
    graph.setLinks(links)
    expect(graph.getSampledLinks().positions).toEqual([120, 128])
    expect(reads).toHaveLength(2)
  } finally { restore(); destroy() }
})

it('drops an in-flight point sample when a same-size replacement is applied', async () => {
  const { graph, destroy } = await createScene()
  const { reads, holdNext, restore } = observeReads(graph)
  try {
    await expect.poll(() => graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    graph.setPointPosition(0, 48, 128)
    const previous = holdNext()
    expect(graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    const previousBuffer = await previous.sampled

    graph.setPointPositions(Float32Array.of(80, 128, 200, 128, 136, 192))
    expect(graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    const replacement = holdNext()
    graph.render(undefined, 0)
    expect(graph.getSampledPoints()).toEqual(emptyPoints)
    previous.release()
    await expect.poll(() => {
      expect(graph.getSampledPointPositionsMap().size).toBe(0)
      return reads.length
    }).toBe(3)
    await replacement.sampled
    expect(previousBuffer.destroyed).toBe(true)
    expect(graph.getSampledPoints()).toEqual(emptyPoints)

    replacement.release()
    await expect.poll(() => graph.getSampledPointPositionsMap().get(0)).toEqual([80, 128])
  } finally { restore(); destroy() }
})

it('drops a superseded link read and preserves the point cache when topology changes', async () => {
  const { device, graph, links, destroy } = await createScene()
  const { reads, holdNext, restore } = observeReads(graph)
  const allocations = vi.spyOn(device, 'createBuffer')
  try {
    graph.setPointRenderOrder([1])
    graph.render(undefined, 0)
    await expect.poll(() => graph.getSampledPoints().indices.length).toBe(3)
    const points = graph.getSampledPoints()
    const order = allocations.mock.results.find(result => result.type === 'return' && result.value.id === 'cosmos-label-point-order')?.value
    expect(order?.destroyed).toBe(false)
    const previous = holdNext()
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    await previous.sampled

    links.set([1, 2])
    graph.setLinks(links)
    const replacement = holdNext()
    graph.render(undefined, 0)
    expect(graph.getSampledPoints()).toEqual(points)
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    previous.release()
    await expect.poll(() => {
      expect(graph.getSampledLinkPositionsMap().size).toBe(0)
      return reads.length
    }).toBe(3)
    await replacement.sampled
    expect(graph.getSampledLinks()).toEqual(emptyLinks)

    replacement.release()
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([168, 160])
    expect(graph.getSampledPoints()).toEqual(points)
    expect(reads).toHaveLength(3)
    expect(order?.destroyed).toBe(false)
  } finally { allocations.mockRestore(); restore(); destroy() }
})

it('clears the completed point cache when the grid changes during a read', async () => {
  const { graph, destroy } = await createScene({ pointSamplingDistance: 256 })
  const { reads, holdNext, restore } = observeReads(graph)
  try {
    await expect.poll(() => graph.getSampledPoints().indices).toEqual([2])
    const previous = holdNext()
    graph.setViewTransform({ k: 1, x: 8, y: 0 })
    expect(graph.getSampledPoints().indices).toEqual([2])
    await previous.sampled

    const replacement = holdNext()
    graph.setConfigPartial({ pointSamplingDistance: 64 })
    expect(graph.getSampledPoints()).toEqual(emptyPoints)
    previous.release()
    await expect.poll(() => {
      expect(graph.getSampledPoints()).toEqual(emptyPoints)
      return reads.length
    }).toBe(3)
    await replacement.sampled
    expect(graph.getSampledPoints()).toEqual(emptyPoints)

    replacement.release()
    await expect.poll(() => graph.getSampledPoints().indices.sort((a, b) => a - b)).toEqual([0, 1, 2])
  } finally { restore(); destroy() }
})

it('samples visible points and links near the viewport edge at high zoom', async () => {
  const origin = 1048576
  const zoom = 1024
  const { graph, destroy } = await createScene({ spaceSize: 2 * origin })
  const lower: [number, number] = [origin, origin - 0.125]
  const upper: [number, number] = [origin, origin]
  try {
    graph.setPointPositions(Float32Array.of(...lower, ...upper), true)
    graph.setViewTransform({ k: zoom, x: 300 - 160 * zoom, y: 32 - 100 * zoom }, [320, 200])
    graph.render(undefined, 0)
    expect(graph.spaceToScreenPosition(lower)).toEqual([300, 160])
    expect(graph.spaceToScreenPosition(upper)).toEqual([300, 32])

    await expect.poll(() => graph.getSampledPointPositionsMap()).toEqual(new Map([[0, lower], [1, upper]]))
    await expect.poll(() => graph.getSampledLinks()).toMatchObject({ indices: [0], positions: [origin, origin - 0.0625] })
  } finally { destroy() }
})

it('keeps the displayed point order for labels during a direct simulation update', async () => {
  const { device, graph, destroy } = await createScene({ pointSamplingDistance: 256 })
  const target = createHostTarget(device, ...viewport)
  const drawWinner = async (): Promise<number> => {
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass, { links: false, pixelRatio: 1, picking: { alpha: 1 } }) } finally { pass.end() }
    return target.pixel(await target.read(), 128, 128)[0]! - 1
  }
  try {
    graph.setPointPositions(new Float32Array(8).fill(128))
    graph.render(undefined, 0)
    expect(await drawWinner()).toBe(3)
    await expect.poll(() => graph.getSampledPoints()).toEqual({ indices: [3], positions: [128, 128] })

    graph.setPointRenderOrder([0])
    graph.simulation.setLinks(Float32Array.of(2, 3))
    graph.simulation.applyData(0)
    // Refresh the compact point styles while the new draw order is still queued.
    graph.setConfigPartial({ outlinedPointIndices: [0, 1, 2, 3] })
    // The position edit requires a new sample even if the old winner is cached.
    graph.simulation.setPointPosition(3, 129, 128)
    expect(await drawWinner()).toBe(3)
    await expect.poll(() => graph.getSampledPoints()).toEqual({ indices: [3], positions: [129, 128] })

    graph.render(undefined, 0)
    expect(await drawWinner()).toBe(0)
    await expect.poll(() => graph.getSampledPoints()).toEqual({ indices: [0], positions: [128, 128] })
  } finally { target.destroy(); destroy() }
})

it.each([1, 2])('follows directly applied positions and waits for link records when %i displayed links become one', async displayedLinks => {
  const { device, graph, links, destroy } = await createScene({
    linkBlending: false,
    linkDefaultArrows: false,
    linkArrowsSizeScale: 3,
    linkDashLength: 4,
    linkDashGap: 8,
    linkDefaultColor: '#00ff00',
    linkDefaultWidth: 4,
    linkOpacity: 1,
    linkVisibilityMinTransparency: 1,
  })
  const target = createHostTarget(device, ...viewport)
  const { reads, restore } = observeReads(graph)
  const green = [0, 255, 0, 255]
  const black = [0, 0, 0, 255]
  const extraPositions = displayedLinks === 2 ? [80, 40, 200, 40] : []
  const extraPixels = displayedLinks === 2 ? [green, green] : [black, black]
  const sampleLinkZero = (): number[] | undefined => graph.getSampledLinkPositionsMap().get(0)?.slice(0, 2)
  const readLinks = async (): Promise<number[][]> => {
    const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 1] })
    try { graph.drawToRenderPass(pass, { points: false, pixelRatio: 1 }) } finally { pass.end() }
    const pixels = await target.read()
    const sample = (position: [number, number], yOffset = 0): number[] => {
      const [x, y] = graph.spaceToScreenPosition(position)
      return target.pixel(pixels, x, y + yOffset)
    }
    // Six pixels off each centerline clears the 4 px shaft and falls inside its arrowhead.
    return [
      sample([140, 128]), sample([168, 160]), sample([130, 128], 6), sample([100, 128]),
      sample([130, 40], 6), sample([100, 40]),
    ]
  }
  try {
    if (displayedLinks === 2) {
      graph.setPointPositions(Float32Array.of(40, 128, 200, 128, 136, 192, ...extraPositions))
      graph.setLinks(Float32Array.of(0, 1, 3, 4))
      // The unmatched slot starts solid with an arrow. Neither feature should be overwritten.
      graph.setLinkArrows([false, true])
      graph.render(undefined, 0)
    }
    await expect.poll(() => graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    await expect.poll(sampleLinkZero).toEqual([120, 128])

    graph.simulation.setPointPositions(Float32Array.of(80, 128, 200, 128, 136, 192, ...extraPositions), true)
    expect(graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    graph.simulation.applyData(0)
    expect(graph.getSampledPoints()).toEqual(emptyPoints)
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    await expect.poll(() => graph.getSampledPointPositionsMap().get(0)).toEqual([80, 128])
    await expect.poll(sampleLinkZero).toEqual([140, 128])

    links.set([1, 2])
    graph.simulation.setLinks(links)
    expect(sampleLinkZero()).toEqual([140, 128])
    graph.simulation.applyData(0)
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(graph.getSampledPointPositionsMap().get(0)).toEqual([80, 128])
    expect(await readLinks()).toEqual([green, black, black, green, ...extraPixels])

    const readCount = reads.length
    graph.setConfigPartial({ linkDefaultArrows: true })
    expect(await readLinks()).toEqual([green, black, green, green, ...extraPixels])
    graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Dashed })
    expect(await readLinks()).toEqual([green, black, green, black, ...extraPixels])
    graph.setConfigPartial({ linkDefaultArrows: false })
    expect((await readLinks()).slice(2)).toEqual([black, black, ...extraPixels])
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(reads).toHaveLength(readCount)

    graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Solid, linkDefaultArrows: true })
    graph.setLinkWidths(Float32Array.of(8))
    graph.render(undefined, 0)
    expect(await readLinks()).toEqual([black, green, black, black, black, black])
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([168, 160])
  } finally { target.destroy(); restore(); destroy() }
})

it('waits for link records packed for the current point count after direct simulation growth', async () => {
  const { graph, destroy } = await createScene()
  const { reads, restore } = observeReads(graph)
  const valid = { indices: [0], positions: [120, 128] }
  try {
    graph.setPointPositions(Float32Array.of(40, 128, 200, 128))
    // Truncating or wrapping invalid indices to u32 would replace link 0 in its cell.
    graph.setLinks(Float32Array.of(0, 1, -1, 0, 2 ** 32, 1, 0.5, 1))
    graph.render(undefined, 0)
    await expect.poll(() => graph.getSampledLinks()).toMatchObject(valid)
    expect(reads).toHaveLength(1)

    graph.simulation.setPointPositions(Float32Array.of(40, 128, 200, 128, 40, 192), true)
    graph.simulation.applyData(0)
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(reads).toHaveLength(1)

    graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Dashed, linkDefaultArrows: true })
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(reads).toHaveLength(1)

    graph.render(undefined, 0)
    await expect.poll(() => graph.getSampledLinks()).toMatchObject(valid)
    expect(reads).toHaveLength(2)
  } finally { restore(); destroy() }
})

it('retains both completed samples when a replacement layout is rejected', async () => {
  const { device, graph, destroy } = await createScene()
  const { reads, restore } = observeReads(graph)
  try {
    await expect.poll(() => graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([120, 128])
    const revision = graph.simulation.data.linkTopologyRevision

    graph.setPointPositions(Float32Array.of(80, 128, 200, 128, 136, 192))
    graph.setLinks(Float32Array.of(0, 1, 1, 2))
    const createBuffer = device.createBuffer.bind(device)
    const failAllocation = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
      if ('id' in props && props.id === 'cosmos-link-style') throw new Error('Label layout allocation failed')
      return createBuffer(props)
    })
    try { expect(() => graph.render(undefined, 0)).toThrow('Label layout allocation failed') } finally { failAllocation.mockRestore() }

    expect(graph.getSampledPointPositionsMap().get(0)).toEqual([40, 128])
    expect(graph.getSampledLinks().positions).toEqual([120, 128])
    expect(reads).toHaveLength(2)
    expect(graph.simulation.data.linkTopologyRevision).toBe(revision)

    graph.render(undefined, 0)
    expect(graph.simulation.data.linkTopologyRevision).toBeGreaterThan(revision)
    await expect.poll(() => graph.getSampledPointPositionsMap().get(0)).toEqual([80, 128])
    await expect.poll(() => graph.getSampledLinkPositionsMap().get(1)?.slice(0, 2)).toEqual([168, 160])
    expect(graph.getConnectedPointIndices(1)).toEqual([1, 2])
  } finally { restore(); destroy() }
})

it('keeps the applied labels and neighbors when a reused link array fails to upload', async () => {
  const { graph, links, destroy } = await createScene()
  try {
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([120, 128])
    const revision = graph.simulation.data.linkTopologyRevision
    links.set([1, 2])
    graph.setLinks(links)
    const prototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
    const write = prototype.write
    const failWrite = vi.spyOn(prototype, 'write').mockImplementation(function (this: Buffer, ...args) {
      if (this.id === 'cosmos-link-style') throw new Error('Link upload failed')
      return write.apply(this, args)
    })
    try { expect(() => graph.render(undefined, 0)).toThrow('Link upload failed') } finally { failWrite.mockRestore() }

    expect(graph.simulation.data.linkTopologyRevision).toBe(revision)
    expect(graph.getSampledLinks().positions).toEqual([120, 128])
    expect(graph.getNeighboringPointIndices(0)).toEqual([1])

    graph.render(undefined, 0)
    expect(graph.simulation.data.linkTopologyRevision).toBeGreaterThan(revision)
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([168, 160])
    expect(graph.getNeighboringPointIndices(0)).toEqual([])
    expect(graph.getConnectedPointIndices(0)).toEqual([1, 2])
  } finally { destroy() }
})

it('waits for compatible link records after a partial renderer upload fails', async () => {
  const { graph, destroy } = await createScene()
  const { reads, restore } = observeReads(graph)
  try {
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([120, 128])

    graph.setLinks(Float32Array.of(1, 2))
    graph.setPointRenderOrder([1])
    const prototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
    const write = prototype.write
    const failWrite = vi.spyOn(prototype, 'write').mockImplementation(function (this: Buffer, ...args) {
      if (this.id === 'cosmos-point-order') throw new Error('Point order upload failed')
      return write.apply(this, args)
    })
    try { expect(() => graph.render(undefined, 0)).toThrow('Point order upload failed') } finally { failWrite.mockRestore() }
    expect(graph.getConnectedPointIndices(0)).toEqual([0, 1])

    graph.simulation.setLinks(Float32Array.of(0, 2))
    graph.simulation.applyData(0)
    expect(graph.getConnectedPointIndices(0)).toEqual([0, 2])
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(reads).toHaveLength(1)

    graph.render(undefined, 0)
    await expect.poll(() => graph.getSampledLinks().positions).toEqual([88, 160])
    expect(reads).toHaveLength(2)
  } finally { restore(); destroy() }
})

it('retries after a rejected label read and releases its result buffer', async () => {
  const { graph, destroy } = await createScene()
  const { reads, holdNext, restore } = observeReads(graph)
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const rejected = holdNext()
    expect(graph.getSampledPoints()).toEqual(emptyPoints)
    const rejectedBuffer = await rejected.sampled
    rejected.release(new Error('Sample read failed'))

    await expect.poll(() => graph.getSampledPoints().indices.length).toBe(3)
    expect(rejectedBuffer.destroyed).toBe(true)
    expect(reads).toHaveLength(2)
  } finally { report.mockRestore(); restore(); destroy() }
})

it('samples on a borrowed device during a host pass and discards results after destruction', async () => {
  const { device, graph, destroy } = await createScene()
  const { reads, holdNext, restore } = observeReads(graph)
  const target = createHostTarget(device, ...viewport)
  try {
    const pending = holdNext()
    const hostPass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try {
      graph.drawToRenderPass(hostPass)
      expect(graph.getSampledPoints()).toEqual(emptyPoints)
    } finally { hostPass.end() }
    expect(target.pixel(await target.read(), 40, 128)).toEqual([255, 0, 0, 255])
    const pendingBuffer = await pending.sampled

    graph.destroy()
    pending.release()
    await expect.poll(() => pendingBuffer.destroyed).toBe(true)
    expect(graph.getSampledPoints()).toEqual(emptyPoints)
    expect(graph.getSampledPointPositionsMap().size).toBe(0)
    expect(graph.getSampledLinks()).toEqual(emptyLinks)
    expect(graph.getSampledLinkPositionsMap().size).toBe(0)
    expect(reads).toHaveLength(1)

    const bytes = Uint8Array.of(1, 2, 3, 4)
    const borrowedBuffer = device.createBuffer({ data: bytes, usage: Buffer.COPY_SRC })
    try { expect(await borrowedBuffer.readAsync()).toEqual(bytes) } finally { borrowedBuffer.destroy() }
  } finally { target.destroy(); restore(); destroy() }
})
