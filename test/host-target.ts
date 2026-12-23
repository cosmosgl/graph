import { Buffer, Texture, luma, type Device, type CreateDeviceProps } from '@luma.gl/core'
import { webgl2Adapter } from '@luma.gl/core/webgl'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { expect } from 'vitest'
import { graphBackend } from './graph-contract'

export async function createContractDevice (
  options?: Pick<CreateDeviceProps, 'createCanvasContext' | 'onError'>
): Promise<{ device: Device; destroy: () => void }> {
  const device = await (graphBackend === 'webgpu'
    ? luma.createDevice({ type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false, ...options })
    : luma.createDevice({
      type: 'webgl',
      adapters: [webgl2Adapter],
      createCanvasContext: { canvas: document.createElement('canvas') },
      ...options,
    }))
  return {
    device,
    destroy: (): void => {
      device.canvasContext?.destroy()
      device.destroy()
    },
  }
}

export async function expectBorrowedDeviceUsable (device: Device): Promise<void> {
  const buffer = device.createBuffer({ byteLength: 4, usage: Buffer.COPY_DST | Buffer.COPY_SRC })
  try {
    const bytes = new Uint8Array([1, 2, 3, 4])
    buffer.write(bytes)
    expect(await buffer.readAsync()).toEqual(bytes)
  } finally { buffer.destroy() }
}

export function createHostTarget (device: Device, width: number, height: number): {
  framebuffer: ReturnType<Device['createFramebuffer']>;
  read: () => Promise<Uint8Array>;
  pixel: (pixels: Uint8Array, x: number, y: number) => number[];
  destroy: () => void;
} {
  const texture = device.createTexture({ width, height, format: 'rgba8unorm', usage: Texture.RENDER | Texture.COPY_SRC })
  const framebuffer = device.createFramebuffer({ width, height, colorAttachments: [texture] })
  const { byteLength, bytesPerRow } = texture.computeMemoryLayout()
  const buffer = device.createBuffer({ byteLength, usage: Buffer.COPY_DST | Buffer.MAP_READ })
  return {
    framebuffer,
    read: async (): Promise<Uint8Array> => {
      device.submit()
      texture.readBuffer({}, buffer)
      return await buffer.readAsync()
    },
    pixel: (pixels, x, y): number[] => {
      // WebGL reads framebuffer rows from the bottom.
      const row = device.type === 'webgl' ? height - 1 - y : y
      const i = row * bytesPerRow + x * 4
      return Array.from(pixels.subarray(i, i + 4))
    },
    destroy: (): void => {
      buffer.destroy()
      framebuffer.destroy()
      texture.destroy()
    },
  }
}
