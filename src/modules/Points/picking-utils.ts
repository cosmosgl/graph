import type { Hovered } from '@/graph/modules/Store'
import {
  PICKING_RESOLUTION_SCALE,
  MAX_PICKING_BUFFER_DIMENSION,
  PICKING_WINDOW_SIZE,
} from '@/graph/modules/Points/picking-constants'

/** A cursor-centered read window into the picking buffer, in buffer pixels. */
export interface PickingWindow {
  /** Bottom-left corner of the clamped window. */
  x: number;
  y: number;
  /** Unclamped cursor position in buffer pixels (may sit outside the window at edges). */
  centerX: number;
  centerY: number;
}

/** Element-wise equality for two numeric arrays (used to diff the view transform). */
export function numberArraysEqual (a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (const [i, value] of a.entries()) {
    if (value !== b[i]) return false
  }
  return true
}

/**
 * Picking-buffer dimensions for a given screen size: `PICKING_RESOLUTION_SCALE`
 * of the screen, capped at `MAX_PICKING_BUFFER_DIMENSION`, and never smaller
 * than one read window.
 */
export function getPickingBufferSize (screenWidth: number, screenHeight: number): { width: number; height: number } {
  const scale = Math.min(PICKING_RESOLUTION_SCALE, MAX_PICKING_BUFFER_DIMENSION / Math.max(screenWidth, screenHeight))
  return {
    width: Math.max(PICKING_WINDOW_SIZE, Math.ceil(screenWidth * scale)),
    height: Math.max(PICKING_WINDOW_SIZE, Math.ceil(screenHeight * scale)),
  }
}

/**
 * Maps the cursor (bottom-left-origin CSS px, matching the framebuffer
 * orientation) into a `PICKING_WINDOW_SIZE` window clamped inside the buffer.
 */
export function getPickingWindow (
  bufferWidth: number,
  bufferHeight: number,
  mouseX: number,
  mouseY: number,
  screenWidth: number,
  screenHeight: number
): PickingWindow {
  const centerX = mouseX * (bufferWidth / screenWidth)
  const centerY = mouseY * (bufferHeight / screenHeight)
  const half = Math.floor(PICKING_WINDOW_SIZE / 2)
  const x = Math.min(Math.max(Math.round(centerX) - half, 0), bufferWidth - PICKING_WINDOW_SIZE)
  const y = Math.min(Math.max(Math.round(centerY) - half, 0), bufferHeight - PICKING_WINDOW_SIZE)
  return { x, y, centerX, centerY }
}

/**
 * Reads a 1×1 [index, _, _, validity] pixel from the link index buffer.
 * Alpha > 0 marks a rasterized link (the buffer clears to transparent black,
 * so link index 0 stays distinguishable from "empty").
 */
export function resolvePickedLinkIndex (pixels: Float32Array): number | undefined {
  const index = pixels[0] as number
  return (pixels[3] as number) > 0 && index >= 0 ? index : undefined
}

/**
 * Return the nearest occupied sample's float offset, or -1 for an empty window.
 * Scan bottom-up on both backends so equal distances keep the same winner.
 * WebGPU copies padded rows top-down, so it supplies a negative stride.
 */
export function nearestPointOffset (
  pixels: Float32Array, cursorX: number, cursorY: number, rowStride = PICKING_WINDOW_SIZE * 4
): number {
  let bestOffset = -1
  let bestDistanceSq = Infinity
  let row = rowStride < 0 ? (1 - PICKING_WINDOW_SIZE) * rowStride : 0
  for (let py = 0; py < PICKING_WINDOW_SIZE; py++, row += rowStride) {
    for (let px = 0; px < PICKING_WINDOW_SIZE; px++) {
      const offset = row + px * 4
      if (pixels[offset]! < 0) continue
      // Pixel centers sit at +0.5
      const dx = px + 0.5 - cursorX
      const dy = py + 0.5 - cursorY
      const distanceSq = dx * dx + dy * dy
      if (distanceSq < bestDistanceSq) {
        bestDistanceSq = distanceSq
        bestOffset = offset
      }
    }
  }
  return bestOffset
}

/** WebGL stores [index, x, y, _] in each point sample. */
export function resolveNearestPickedPoint (pixels: Float32Array, cursorX: number, cursorY: number): Hovered | undefined {
  const offset = nearestPointOffset(pixels, cursorX, cursorY)
  if (offset < 0) return undefined
  return { index: pixels[offset]!, position: [pixels[offset + 1]!, pixels[offset + 2]!] }
}
