import type { RenderPass } from '@luma.gl/core'
import type { ResolvedGraphDrawOptions } from '@/graph/host-rendering'
import type { Lines } from '@/graph/modules/Lines'
import type { Points, WebGLDrawScale } from '@/graph/modules/Points'

/** Record WebGL draws in an open host pass. */
export function recordWebGLDraw (
  renderPass: RenderPass,
  draw: ResolvedGraphDrawOptions,
  points: Points | undefined,
  lines: Lines | undefined,
  graphScale: WebGLDrawScale
): void {
  const scale: WebGLDrawScale = {
    pixelRatio: draw.pixelRatio,
    // The stored CSS limit uses the Graph's ratio. Keep the hardware limit fixed in backing pixels.
    maxPointSize: graphScale.maxPointSize * (graphScale.pixelRatio / draw.pixelRatio),
  }

  if (draw.picking) {
    const { alpha, linkIndexOffset = 0 } = draw.picking
    // Draw points after links so points win picks where they overlap.
    if (draw.links) lines?.drawPicking(renderPass, scale, alpha, linkIndexOffset)
    if (draw.points) points?.drawPicking(renderPass, scale, alpha)
    return
  }
  if (draw.links) lines?.draw(renderPass, scale)
  if (draw.points) points?.draw(renderPass, scale)
}
