import type { GraphConfigInterface } from '@/graph/config'

/** Options for drawing a Graph into a host-owned render pass. */
export interface GraphDrawOptions {
  points?: boolean;
  links?: boolean;
  /** Backing pixels per CSS pixel in the host viewport. Defaults to the Graph's `pixelRatio`. */
  pixelRatio?: number;
  picking?: { alpha: number; linkIndexOffset?: number };
}

export type ResolvedGraphDrawOptions = Required<Omit<GraphDrawOptions, 'picking'>> & Pick<GraphDrawOptions, 'picking'>

export function resolveGraphDrawOptions (
  config: Pick<GraphConfigInterface, 'pixelRatio' | 'renderLinks'>, options?: GraphDrawOptions
): ResolvedGraphDrawOptions {
  return {
    points: options?.points ?? true,
    links: (options?.links ?? true) && config.renderLinks,
    pixelRatio: options?.pixelRatio ?? config.pixelRatio,
    picking: options?.picking,
  }
}
