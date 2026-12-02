import { Buffer, Texture, luma, type CommandBuffer } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect, it, vi } from 'vitest'
import { Graph, LinkStyle } from '../../src/webgpu'
import { resourceScope } from '../../src/webgpu/modules/Shared/resource-scope'
import { testHostDrawPixelRatio } from '../host-draw'

testHostDrawPixelRatio(async () => {
  const device = await luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false })
  return { device, destroy: (): void => device.destroy() }
})

it('preserves each explicit encoder’s color, camera and pick ID in either submission order', async () => {
  const width = 128
  const height = 64
  const graph = new Graph(null, {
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

it('composes visual and pick passes on a borrowed WebGPU device', async () => {
  const errors: string[] = []
  const device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    waitForPageLoad: false,
    createCanvasContext: { canvas: document.createElement('canvas'), autoResize: false },
    onError: err => { errors.push(err.message); return true },
  })
  const canvasTarget = vi.spyOn(device.canvasContext!, 'getCurrentFramebuffer')
  const graph = new Graph(null, {
    spaceSize: 128,
    enableSimulation: false,
    rescalePositions: false,
    pixelRatio: 1,
    pointDefaultSize: 16,
    linkDefaultWidth: 2,
    linkVisibilityMinTransparency: 1,
    linkDefaultArrows: false,
    linkDashLength: 2,
    linkDashGap: 8,
    hoveredLinkWidthIncrease: 8,
    hoveredLinkColor: '#00ff00',
    renderHoveredPointRing: false,
    hoveredPointRingColor: '#ff0000',
  }, Promise.resolve(device))
  const width = 96
  const height = 64
  const target = device.createTexture({ width, height, format: 'rgba8unorm', usage: Texture.RENDER | Texture.COPY_SRC })
  const framebuffer = device.createFramebuffer({ width, height, colorAttachments: [target] })
  const staging = device.createBuffer({ byteLength: 256, usage: Buffer.COPY_DST | Buffer.COPY_SRC })
  const pixel = async (x: number, y: number): Promise<number[]> => {
    device.commandEncoder.copyTextureToBuffer({ sourceTexture: target, destinationBuffer: staging, origin: [x, y, 0], width: 1, height: 1, bytesPerRow: 256 })
    device.submit()
    return Array.from(await staging.readAsync(0, 4))
  }
  const draw = (isPicking = false, pixelRatio?: number, viewport?: [number, number, number, number]): void => {
    const pass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
    try {
      if (viewport) pass.setParameters({ viewport })
      graph.drawToRenderPass(pass, {
        pixelRatio,
        picking: isPicking ? { alpha: 7 / 255, linkIndexOffset: 1000 } : undefined,
      })
    } finally { pass.end() }
  }
  try {
    const swiftShader = device.info.gpuArchitecture?.toLowerCase().includes('swiftshader')
    if (import.meta.env.COSMOS_TEST_SWIFTSHADER) {
      expect(device.info.type).toBe('webgpu')
      expect(device.info.fallback).toBe(true)
      expect(swiftShader).toBe(true)
    }
    graph.setPointPositions(new Float32Array([32, 64, 96, 64]))
    graph.setLinks(new Float32Array([0, 1]))
    graph.setPointColors(new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]))
    graph.setLinkStyles(new Float32Array([LinkStyle.Dashed]))
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [width, height])
    graph.render()
    await graph.ready
    graph.renderOneFrame()
    expect(canvasTarget).not.toHaveBeenCalled()
    expect(graph.spaceToScreenPosition([32, 64])).toEqual([16, 32])

    draw(true)
    expect(await pixel(16, 32)).toEqual([1, 0, 0, 7])
    expect(await pixel(80, 32)).toEqual([2, 0, 0, 7])
    // A dash gap belongs to the link in the host's picking pass.
    expect(await pixel(50, 32)).toEqual([233, 3, 0, 7])
    expect(await pixel(16, 46)).toEqual([0, 0, 0, 0])
    // Deck thumbnails move the render viewport inside a shared target. The
    // shader still receives framebuffer-relative fragment coordinates there.
    const thumbnail: [number, number, number, number] = [32, 16, 48, 32]
    graph.setViewTransform({ k: 0.5, x: 12, y: 8 }, [48, 32])
    expect(graph.spaceToScreenPosition([32, 64])).toEqual([8, 16])
    draw(false, 1, thumbnail)
    expect(await pixel(40, 32)).toEqual([255, 0, 0, 255])
    expect(await pixel(72, 32)).toEqual([0, 255, 0, 255])
    draw(true, 1, thumbnail)
    expect(await pixel(40, 32)).toEqual([1, 0, 0, 7])
    expect(await pixel(72, 32)).toEqual([2, 0, 0, 7])
    graph.setViewTransform({ k: 1, x: 0, y: 0 }, [width, height])
    draw()
    expect(await pixel(50, 32)).toEqual([0, 0, 0, 0])
    expect(await pixel(16, 41)).toEqual([0, 0, 0, 0])

    graph.setHostHoveredPoint(0)
    graph.setHostHoveredLink(0)
    graph.setConfigPartial({ linkDashLength: 32 })
    draw()
    // Sample the antialiased red ring at the same device pixel as the WebGL control.
    const ringAlpha = swiftShader ? 100 : 95
    expect(await pixel(16, 41)).toEqual([ringAlpha, 0, 0, ringAlpha])
    expect((await pixel(32, 35))[1]).toBe(255)
    expect(graph.config.focusedPointIndex).toBeUndefined()
    draw(true)
    expect(await pixel(50, 38)).toEqual([233, 3, 0, 7]) // host pick includes the widened host-hover stroke

    // A Retina application can share a graph with a host drawing at one device pixel per CSS pixel.
    graph.setConfigPartial({ pixelRatio: 2 })
    draw(false, 1)
    expect(await pixel(16, 32)).toEqual([255, 0, 0, 255])
    expect(await pixel(80, 32)).toEqual([0, 255, 0, 255])
    draw(true, 1)
    expect(await pixel(16, 32)).toEqual([1, 0, 0, 7])
    expect(await pixel(80, 32)).toEqual([2, 0, 0, 7])
    expect(await pixel(50, 32)).toEqual([233, 3, 0, 7])
    expect(graph.config.pixelRatio).toBe(2)

    // Put the green point directly under the red host-hover ring. The overlay
    // must paint over the green fill, while the host pick still returns point 1.
    graph.setPointPosition(1, 32, 55)
    graph.setHostHoveredPoint(undefined)
    draw(false, 1)
    expect(await pixel(16, 41)).toEqual([0, 255, 0, 255])
    graph.setHostHoveredPoint(0)
    draw(false, 1)
    expect(await pixel(16, 41)).toEqual([ringAlpha, 255 - ringAlpha, 0, 255])
    draw(true, 1)
    expect(await pixel(16, 41)).toEqual([2, 0, 0, 7])

    graph.destroy()
    // The host can keep drawing and reading its own targets after the graph releases its resources.
    draw()
    expect(await pixel(16, 32)).toEqual([0, 0, 0, 0])
    expect(errors).toEqual([])
  } finally {
    canvasTarget.mockRestore()
    graph.destroy()
    staging.destroy()
    framebuffer.destroy()
    target.destroy()
    device.destroy()
  }
})
