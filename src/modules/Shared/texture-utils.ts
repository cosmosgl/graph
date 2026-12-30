import type { Device, Texture, TextureFormat, TextureProps } from '@luma.gl/core'
import { textureFormatDecoder } from '@luma.gl/core'

/** Allocate and initialize a texture, releasing it if the upload fails. */
export function createTextureWithData (device: Device, props: Omit<TextureProps, 'data'>, data: ArrayBufferView): Texture {
  const texture = device.createTexture(props)
  try {
    texture.writeData(data)
    return texture
  } catch (error) {
    texture.destroy()
    throw error
  }
}

/**
 * Calculates bytesPerRow for texture uploads.
 * @param format - Texture format
 * @param width - Texture width in pixels
 * @returns bytesPerRow in bytes
 */
export function getBytesPerRow (format: TextureFormat, width: number): number {
  const formatInfo = textureFormatDecoder.getInfo(format)
  return width * (formatInfo.bytesPerPixel ?? 0)
}
