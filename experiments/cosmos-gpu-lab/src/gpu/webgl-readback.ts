import type { Texture, TextureReadOptions } from '@luma.gl/core'

// Synchronous WebGL reads keep the texture's bottom-up row order.
export function readRgba8WebGL (texture: Texture): Uint8Array {
  const data = texture.readDataSyncWebGL()
  return ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
}

export function readRgba32fWebGL (texture: Texture, options?: TextureReadOptions): Float32Array {
  const data = texture.readDataSyncWebGL(options)
  return ArrayBuffer.isView(data) ? new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4) : new Float32Array(data)
}
