import type { Device } from '@luma.gl/core'
import type { Graph, GraphDrawOptions } from '@cosmos.gl/graph'
import { createHostTarget } from './host-target'

export function createRenderTarget (device: Device, width: number, height = width): {
  draw: (graph: Graph<boolean>, options?: GraphDrawOptions) => Promise<void>;
  pixel: (x: number, y: number) => number[];
  destroy: () => void;
} {
  const target = createHostTarget(device, width, height)
  let pixels: Uint8Array
  return {
    async draw (graph, options): Promise<void> {
      const pass = device.beginRenderPass({ framebuffer: target.framebuffer, clearColor: [0, 0, 0, 0] })
      try {
        graph.drawToRenderPass(pass, options)
      } finally {
        pass.end()
      }
      pixels = await target.read()
    },
    pixel: (x, y) => target.pixel(pixels, x, y),
    destroy: target.destroy,
  }
}
