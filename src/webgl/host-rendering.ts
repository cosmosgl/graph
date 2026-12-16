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

  // Draw points last so they win picks where points and links overlap.
  if (draw.links) lines?.draw(renderPass, scale, draw.picking)
  if (draw.points) {
    if (draw.picking) points?.drawPicking(renderPass, scale, draw.picking.alpha)
    else points?.draw(renderPass, scale)
  }
}
