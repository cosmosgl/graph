import { Buffer, Texture, type Device } from '@luma.gl/core'
import { expect, it } from 'vitest'
import { Graph } from '@cosmos.gl/graph'

export function testHostDrawPixelRatio (createDevice: () => Promise<{ device: Device; destroy(): void }>): void {
  it('uses the host pixel ratio for point and link color and picking', async () => {
    const { device, destroy } = await createDevice()
    const graph = new Graph(null, {
      webgpu: device.type === 'webgpu',
      pixelRatio: 2,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 16,
      pointDefaultColor: '#ff0000',
      linkDefaultWidth: 6,
      linkDefaultColor: '#00ff00',
      linkDefaultArrows: false,
      linkVisibilityMinTransparency: 1,
    }, Promise.resolve(device))
    const size = 128
    const target = device.createTexture({ width: size, height: size, format: 'rgba8unorm', usage: Texture.RENDER | Texture.COPY_SRC })
    const framebuffer = device.createFramebuffer({ width: size, height: size, colorAttachments: [target] })
    const { byteLength, bytesPerRow } = target.computeMemoryLayout()
    const buffer = device.createBuffer({ byteLength, usage: Buffer.COPY_DST | Buffer.MAP_READ })
    const render = async (pixelRatio?: number, picking?: { alpha: number; linkIndexOffset: number }): Promise<Uint8Array> => {
      const viewportSize = 64 * (pixelRatio ?? 2)
      const offset = (size - viewportSize) / 2
      const pass = device.beginRenderPass({ framebuffer, clearColor: [0, 0, 0, 0] })
      try {
        pass.setParameters({ viewport: [offset, offset, viewportSize, viewportSize] })
        graph.drawToRenderPass(pass, { pixelRatio, picking })
      } finally { pass.end() }
      device.submit()
      target.readBuffer({}, buffer)
      return await buffer.readAsync()
    }
    const at = (pixels: Uint8Array, x: number, y: number): number[] => {
      const i = y * bytesPerRow + x * 4
      return Array.from(pixels.subarray(i, i + 4))
    }
    try {
      graph.setPointPositions(Float32Array.of(2036, 2048, 2060, 2048))
      graph.setLinks(Float32Array.of(0, 1))
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [64, 64])
      graph.render()
      await graph.ready
      expect(graph.spaceToScreenPosition([2036, 2048])).toEqual([20, 32])

      // The small host viewport runs at 1× even though the graph is configured for 2×.
      // Probe far enough from antialiasing edges and beyond the 1× point and link.
      const color1x = await render(1)
      expect(at(color1x, 52, 64)).toEqual([255, 0, 0, 255])
      expect(at(color1x, 64, 64)).toEqual([0, 255, 0, 255])
      expect(at(color1x, 41, 64)).toEqual([0, 0, 0, 0])
      expect(at(color1x, 64, 68)).toEqual([0, 0, 0, 0])

      const pick = { alpha: 7 / 255, linkIndexOffset: 2 }
      const pick1x = await render(1, pick)
      expect(at(pick1x, 52, 64)).toEqual([1, 0, 0, 7])
      expect(at(pick1x, 64, 64)).toEqual([3, 0, 0, 7])
      expect(at(pick1x, 41, 64)).toEqual([0, 0, 0, 0])
      // Links have an additional five CSS pixels of pick width.
      expect(at(pick1x, 64, 71)).toEqual([0, 0, 0, 0])

      // When the next pass omits the override, it uses the graph's original 2× ratio.
      const color2x = await render()
      expect(at(color2x, 29, 64)).toEqual([255, 0, 0, 255])
      expect(at(color2x, 64, 68)).toEqual([0, 255, 0, 255])
      const pick2x = await render(undefined, pick)
      expect(at(pick2x, 29, 64)).toEqual([1, 0, 0, 7])
      expect(at(pick2x, 64, 71)).toEqual([3, 0, 0, 7])
      expect(graph.config.pixelRatio).toBe(2)
      expect(graph.spaceToScreenPosition([2036, 2048])).toEqual([20, 32])

      graph.setConfigPartial({ linkBlending: false })
      graph.setLinkWidths(Float32Array.of(0.125))
      graph.render()
      graph.setViewTransform({ k: 1, x: 0, y: 0.125 }, [64, 64])
      const thinLink = await render(1)
      // The nearest sample is 0.375 backing pixels from the centerline. The host's
      // 1 px floor reaches it, while a floor computed with the graph's 2× ratio misses.
      const green = [63, 64].map(y => at(thinLink, 64, y)[1])
      expect(green).toEqual(expect.arrayContaining([0, 255]))
    } finally {
      graph.destroy()
      buffer.destroy()
      framebuffer.destroy()
      target.destroy()
      destroy()
    }
  })
}
