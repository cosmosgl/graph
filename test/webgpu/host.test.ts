import { Buffer, Texture, type CommandBuffer } from '@luma.gl/core'
import type { WebGPUDevice } from '@luma.gl/core/webgpu'
import { expect, it } from 'vitest'
import { Graph } from '@cosmos.gl/graph'
import { resourceScope } from '@/graph/webgpu/modules/Shared/resource-scope'
import { createContractDevice, createHostTarget } from '../host-target'

it('keeps a deferred first host draw valid when a shrunken layout grows back', async () => {
  const resources = resourceScope()
  try {
    const { device } = resources.own(await createContractDevice())
    const graph = resources.own(new Graph(null, {
      webgpu: true,
      enableSimulation: false,
      fitViewOnInit: false,
      rescalePositions: false,
      pixelRatio: 1,
      pointDefaultColor: '#ff0000',
    }, Promise.resolve(device)))
    await graph.ready
    const positions = new Float32Array(64 * 2).fill(-2000)
    positions.set([1984, 2048, 2048, 2048, 2112, 2048])
    const sizes = Float32Array.from({ length: 64 }, (_, i) => 20 + 2 * (i % 3))
    graph.setPointPositions(positions)
    graph.setPointSizes(sizes)
    graph.render(0, 0)
    graph.setPointPositions(positions.subarray(0, 6))
    graph.setPointSizes(sizes.subarray(0, 3))
    graph.render(0, 0)

    // The simulation has grown, but the first host pass still records three displayed points.
    graph.simulation.setPointPositions(positions)
    graph.simulation.setPointSizes(sizes)
    graph.simulation.applyData(0)
    const target = resources.own(createHostTarget(device, 192, 96))
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [192, 96])
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
    try { graph.drawToRenderPass(pass) } finally { pass.end() }
    const held = encoder.finish()
    graph.render(0, 0)

    const gpu = (device as WebGPUDevice).handle
    let error: GPUError | null
    gpu.pushErrorScope('validation')
    try { device.submit(held) } finally { error = await gpu.popErrorScope() }
    expect(error, error?.message).toBeNull()
    const pixels = await target.read()
    for (const x of [32, 96, 160]) expect(target.pixel(pixels, x, 48)).toEqual([255, 0, 0, 255])
  } finally { resources.destroy() }
})

it('preserves each explicit encoder’s color, camera and pick ID in either submission order', async () => {
  const width = 128
  const height = 64
  const graph = new Graph(null, {
    webgpu: true,
    pixelRatio: 1,
    enableSimulation: false,
    rescalePositions: false,
    fitViewOnInit: false,
    pointDefaultSize: 12,
    linkDefaultWidth: 4,
    linkDefaultArrows: false,
    linkVisibilityMinTransparency: 1,
  })
  await graph.ready
  const device = graph.simulation.device!
  const texture = device.createTexture({ width, height, format: 'rgba8unorm', usage: Texture.RENDER | Texture.COPY_SRC })
  const framebuffer = device.createFramebuffer({ width, height, colorAttachments: [texture] })
  const readbacks = resourceScope()
  const cameras = [
    { y: -16, picking: { alpha: 7 / 255, linkIndexOffset: 80 }, expectedPick: [81, 0, 0, 7] },
    { y: 16, picking: { alpha: 19 / 255, linkIndexOffset: 1000 }, expectedPick: [233, 3, 0, 19] },
  ]
  function record (index: number, capture: Buffer): CommandBuffer {
    const { y, picking } = cameras[index]!
    graph.setViewTransform({ k: 1, x: 0, y }, [width, height])
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
    try {
      graph.drawToRenderPass(pass, { points: false, picking })
      graph.drawToRenderPass(pass, { links: false })
    } finally { pass.end() }
    encoder.copyTextureToBuffer({ sourceTexture: texture, destinationBuffer: capture, width, height, bytesPerRow: width * 4 })
    return encoder.finish()
  }
  try {
    const center = graph.config.spaceSize / 2
    graph.setPointPositions(Float32Array.of(center - 32, center, center + 32, center))
    graph.setPointColors(Float32Array.of(1, 0, 0, 1, 0, 1, 0, 1))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render()
    device.submit()
    for (const reverse of [false, true]) {
      // Each order must produce its own pixels, even though both expect identical frames.
      const captures = cameras.map(() => readbacks.own(device.createBuffer({
        byteLength: width * height * 4, usage: Buffer.COPY_DST | Buffer.MAP_READ,
      })))
      const first = record(0, captures[0]!)
      if (reverse) {
        // A host can hold the first buffer across hundreds of other camera draws.
        const pass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
        try {
          for (let x = 0; x < 257; x++) {
            graph.setViewTransform({ k: 1, x, y: 0 }, [width, height])
            graph.drawToRenderPass(pass, { links: false })
          }
        } finally { pass.end() }
      }
      // The first buffer remains unsubmitted when the default encoder rotates.
      device.submit()
      const second = record(1, captures[1]!)
      for (const commands of reverse ? [second, first] : [first, second]) device.submit(commands)
      for (const [i, { y, expectedPick }] of cameras.entries()) {
        const bytes = await captures[i]!.readAsync()
        const pixel = (x: number, row: number): number[] => {
          const start = (row * width + x) * 4
          return Array.from(bytes.subarray(start, start + 4))
        }
        const row = height / 2 + y
        expect(pixel(32, row)).toEqual([255, 0, 0, 255])
        expect(pixel(96, row)).toEqual([0, 255, 0, 255])
        expect(pixel(64, row)).toEqual(expectedPick)
        expect(pixel(32, height / 2 - y)).toEqual([0, 0, 0, 0])
      }
    }
  } finally {
    readbacks.destroy()
    framebuffer.destroy()
    texture.destroy()
    graph.destroy()
  }
})
