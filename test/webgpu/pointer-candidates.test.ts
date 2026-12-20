import { Buffer, luma, PipelineFactory, ShaderFactory } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { RenderKernel } from '@luma.gl/graph/api'
import { expect, it, vi, type MockInstance } from 'vitest'
import { Graph } from '@cosmos.gl/graph'
import { createDefaultConfig } from '@/graph/config'
import { GraphData, PointShape } from '@/graph/modules/GraphData'
import { PointerCandidates } from '../../src/webgpu/pointer-candidates'
import { GraphRenderer, type GraphPick, type GraphView } from '../../src/webgpu/renderer'

it.each([
  { stage: 'draws', buffers: ['cosmos-pick-bounds'], kernels: [] },
  { stage: 'compact', buffers: ['cosmos-pick-bounds', 'cosmos-pick-draws'], kernels: ['candidates', 'prefix'] },
])('cleans up a failed pointer candidate construction at $stage', async ({ stage, buffers, kernels }) => {
  const device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    waitForPageLoad: false,
    // Distinguish the two attempts' pipelines even if the factory would reuse them.
    _cachePipelines: false,
  })
  const error = new Error(`Injected ${stage} allocation failure`)
  let injectFailure = true
  const created: Array<{ buffer: Buffer; destroy: MockInstance<Buffer['destroy']> }> = []
  const createBuffer = device.createBuffer.bind(device)
  const allocate = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
    if (injectFailure && stage === 'draws' && 'id' in props && props.id === 'cosmos-pick-draws') {
      injectFailure = false
      throw error
    }
    const buffer = createBuffer(props)
    created.push({ buffer, destroy: vi.spyOn(buffer, 'destroy') })
    return buffer
  })
  const shaderFactory = ShaderFactory.getDefaultShaderFactory(device)
  const createShader = shaderFactory.createShader.bind(shaderFactory)
  const shader = vi.spyOn(shaderFactory, 'createShader').mockImplementation(props => {
    if (injectFailure && stage === 'compact' && props.id === 'cosmos-pick-compact-compute') {
      injectFailure = false
      throw error
    }
    return createShader(props)
  })
  const pipelineFactory = PipelineFactory.getDefaultPipelineFactory(device)
  const compile = vi.spyOn(pipelineFactory, 'createComputePipeline')
  const release = vi.spyOn(pipelineFactory, 'release')
  const cleanupCounts = (): { buffers: unknown[]; kernels: unknown[] } => ({
    buffers: created.map(({ buffer, destroy }) => [buffer.id, destroy.mock.calls.length]),
    kernels: compile.mock.calls.map(([props], index) => [
      props.entryPoint, release.mock.calls.filter(([resource]) => resource === compile.mock.results[index]?.value).length,
    ]),
  })
  let picker: PointerCandidates | undefined
  try {
    let thrown: unknown
    try { picker = new PointerCandidates(device) } catch (cause) { thrown = cause }
    expect(thrown).toBe(error)
    expect(cleanupCounts()).toEqual({
      buffers: buffers.map(id => [id, 1]),
      kernels: kernels.map(entryPoint => [entryPoint, 1]),
    })

    picker = new PointerCandidates(device)
    expect(picker.draws).toBe(created.at(-1)?.buffer)
    expect(picker.draws.destroyed).toBe(false)
    picker.destroy()
    picker = undefined
    expect(cleanupCounts()).toEqual({
      buffers: [...buffers, 'cosmos-pick-bounds', 'cosmos-pick-draws'].map(id => [id, 1]),
      kernels: [...kernels, 'candidates', 'prefix', 'compact'].map(entryPoint => [entryPoint, 1]),
    })
    expect(device.isLost).toBe(false)
  } finally {
    picker?.destroy()
    allocate.mockRestore()
    shader.mockRestore()
    compile.mockRestore()
    release.mockRestore()
    for (const { destroy } of created) destroy.mockRestore()
    device.destroy()
  }
})

it.each([5, 65536])('picks the visible part of a point at each viewport edge with %i slots', async count => {
  const host = document.createElement('div')
  host.style.cssText = 'width:128px;height:128px'
  document.body.append(host)
  let report!: (hit: string) => void
  const graph = new Graph(host, {
    webgpu: true,
    spaceSize: 128,
    pixelRatio: 1,
    fitViewOnInit: false,
    rescalePositions: false,
    enableSimulation: false,
    enableRenderLoop: false,
    backgroundColor: '#000',
    pointDefaultSize: 32,
    pointDefaultColor: '#f00',
    linkDefaultColor: '#0f0',
    linkDefaultWidth: 6,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
    onPointClick: (id): void => report(`point ${id}`),
    onBackgroundClick: (): void => report('background'),
  })
  const scan = vi.spyOn(PointerCandidates.prototype, 'select')
  try {
    await graph.ready
    // Screen y increases downwards. Point 4's square overlaps the top-left
    // corner, but its circle has no sample inside the viewport.
    const xy = new Float32Array(count * 2).fill(NaN)
    xy.set([-4, 64, 132, 64, 64, 132, 64, -4, -12, 140])
    graph.setPointPositions(xy, true)
    graph.setLinks(Float32Array.of(0, 1, 2, 3))
    graph.render(0, 0)
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [128, 128])
    graph.setConfigPartial({ onLinkClick: (id): void => report(`link ${id}`) })
    const canvas = host.querySelector('canvas')!
    const { left, top } = canvas.getBoundingClientRect()
    function click (x: number, y: number): Promise<string> {
      return new Promise(resolve => {
        report = resolve
        canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, view: window, clientX: left + x, clientY: top + y }))
      })
    }

    for (const pixelRatio of [1, 2]) {
      for (const renderLinks of [false, true]) {
        graph.setConfigPartial({ pixelRatio, renderLinks })
        graph.renderOneFrame()
        const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true })!
        copy.drawImage(canvas, 0, 0)
        for (const [id, x, y] of [[0, 2, 64], [1, 126, 64], [2, 64, 2], [3, 64, 126]] as const) {
          expect([...copy.getImageData(x * pixelRatio, y * pixelRatio, 1, 1).data]).toEqual([255, 0, 0, 255])
          expect(await click(x, y)).toBe(`point ${id}`)
        }
        expect(await click(32, 64)).toBe(renderLinks ? 'link 0' : 'background')
        expect(await click(64, 32)).toBe(renderLinks ? 'link 1' : 'background')
        expect(await click(2, 2)).toBe('background')
      }
    }
    graph.setConfigPartial({ onLinkClick: undefined })
    expect(await click(32, 64)).toBe('background')
    expect(scan.mock.calls.length > 0).toBe(count === 65536)
  } finally {
    scan.mockRestore()
    graph.destroy()
    host.remove()
  }
}, 120000)

it.each([
  { path: 'direct', count: 257 },
  { path: 'compact', count: 65537 },
])('picks the original foreground IDs for scattered, coincident and moving candidates ($path, $count slots)', async ({ path, count }) => {
  const errors: string[] = []
  const device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    waitForPageLoad: false,
    onError: error => { errors.push(error.message); return true },
  })
  const config = createDefaultConfig()
  Object.assign(config, { curvedLinks: false, linkDefaultArrows: false, pointDefaultSize: 12, linkDefaultWidth: 6 })
  // Compact picking becomes eligible at 65,536 slots with a supported camera
  // and link configuration. One extra slot starts a 513th workgroup on its own.
  const last = count - 1
  const order = [last, last - 31, 127, 32, 31]
  const positions = new Float32Array(count * 4)
  const xy = new Float32Array(count * 2)
  function place (id: number, x: number, y: number): void {
    positions.set([x, y, 0, 0], 4 * id)
    xy.set([x, y], 2 * id)
  }
  for (let i = 0; i < count; i++) place(i, -500, -500)
  for (const id of order) place(id, 42, 70)
  place(0, 16, 22)
  place(1, 230, 22)
  place(2, 190, 40)
  place(3, 110, 22)
  place(4, 77, 22)
  place(5, 104, 118)
  place(6, 253, 112)
  const links = new Float32Array(count * 2)
  for (const id of order) links.set([0, 1], 2 * id)
  const data = new GraphData(config)
  data.inputPointPositions = xy
  data.inputLinks = links
  data.inputPointRenderOrder = order
  data.inputPointSizes = new Float32Array(count).fill(12)
  data.inputPointSizes[2] = 96
  data.inputPointSizes[3] = 0
  data.inputPointColors = new Float32Array(count * 4)
  data.inputPointShapes = new Float32Array(count).fill(PointShape.None)
  data.inputImageData = [new ImageData(1, 1)]
  data.inputPointImageIndices = new Float32Array(count).fill(-1)
  data.inputPointImageIndices[5] = 0
  data.inputPointImageSizes = new Float32Array(count)
  data.inputPointImageSizes[5] = 32
  positions[4 * 4 + 3] = 1 // An absent point centered directly on the visible link.
  data.update()
  const live = device.createBuffer({ data: positions, usage: Buffer.STORAGE | Buffer.COPY_DST })
  const renderer = new GraphRenderer(device, data, config, () => ({ device, buffer: live, count, pointCount: count, version: 0 }))
  const indirect = vi.spyOn(RenderKernel.prototype, 'drawIndirect')
  const view: GraphView = { width: 256, height: 128, x: 0, y: 128, scale: 1, pixelRatio: 2 }
  const projected: GraphView = { ...view, pointProjection: { origin: [0, 0], transform: [1, 1, -1, -1] } }
  // The small host scene supplies the direct raster reference for every probe.
  // Only the high-ID link and the dense draw order need it at full size too.
  const camera = path === 'compact' ? projected : view
  async function check (x: number, y: number, expected: GraphPick | null, pickView = camera): Promise<void> {
    expect(await renderer.pick(x, 128 - y, pickView)).toEqual(expected)
  }
  try {
    renderer.update()
    await check(42, 70, { kind: 'point', index: 31, position: [42, 70] })
    await check(110, 22, { kind: 'link', index: last })
    if (path === 'compact') await check(110, 22, { kind: 'link', index: last }, view)
    await check(234, 40, { kind: 'point', index: 2, position: [190, 40] })
    await check(105, 85, null)
    await check(77, 22, { kind: 'link', index: last })
    // Pointer sprites include unpainted shapes and transparent image texels.
    await check(116, 118, { kind: 'point', index: 5, position: [104, 118] })
    await check(255, 113, { kind: 'point', index: 6, position: [253, 112] })
    expect(indirect).toHaveBeenCalledTimes(path === 'compact' ? 14 : 0)

    // At 20 CSS pixels the pick window reaches the image but clears the 12 px shape.
    renderer.setImageData([])
    await check(124, 118, null)
    renderer.setImageData([new ImageData(1, 1)])
    await check(124, 118, { kind: 'point', index: 5, position: [104, 118] })

    // A caller can update the borrowed live buffer without sending Cosmos an invalidation.
    live.write(Float32Array.of(86, 85, 0, 0), 31 * 16)
    await check(42, 70, { kind: 'point', index: 32, position: [42, 70] })
    await check(86, 85, { kind: 'point', index: 31, position: [86, 85] })
    live.write(Float32Array.of(140, 78, 0, 0), last * 16)
    await check(140, 78, { kind: 'point', index: last, position: [140, 78] })
    // Pile all points onto one pixel. A later custom-order entry still wins.
    for (let i = 0; i < count; i++) place(i, 58, 68)
    live.write(positions)
    const foreground: GraphPick = { kind: 'point', index: 31, position: [58, 68] }
    await check(58, 68, foreground)
    if (path === 'compact') await check(58, 68, foreground, view)
    indirect.mockClear()
    config.curvedLinks = true
    await check(58, 68, foreground)
    expect(indirect).not.toHaveBeenCalled()
    expect(errors).toEqual([])
  } finally {
    indirect.mockRestore()
    renderer.destroy()
    live.destroy()
    device.destroy()
  }
}, 120000)
