import { Buffer, Texture, type CommandBuffer } from '@luma.gl/core'
import { expect, it } from 'vitest'
import { Graph } from '@cosmos.gl/graph'
import { resourceScope } from '../../src/webgpu/modules/Shared/resource-scope'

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
