import { toFiniteCoordinate, type PositionScales } from '@/graph/modules/Points/position-utils'

/** Freeze the submitted layout before the caller can reuse its input or move a single point. */
export function captureFitTargets (xy: Float32Array, { x, y }: PositionScales): Float32Array {
  const targets = xy.slice()
  if (x && y) {
    for (let i = 0; i < targets.length; i += 2) {
      targets[i] = x(targets[i]!)
      targets[i + 1] = y(targets[i + 1]!)
    }
  }
  return targets
}

export function writePosition (packed: Float32Array, at: number, x: number, y: number, pinned: boolean, edge: number): void {
  const absent = Number.isNaN(x) || Number.isNaN(y)
  // A snapped absence has no prior location. An animated exit can retain its
  // last finite location for restoration; the fourth lane excludes both from queries and forces.
  packed[at] = absent ? NaN : toFiniteCoordinate(x, edge)
  packed[at + 1] = absent ? NaN : toFiniteCoordinate(y, edge)
  packed[at + 2] = Number(pinned)
  packed[at + 3] = Number(absent)
}

export function unpackPositions (packed: Float32Array, out?: Float32Array): Float32Array {
  const length = packed.length / 2
  const result = out && out.length >= length ? out : new Float32Array(length)
  for (let i = 0; i < packed.length / 4; i++) {
    const missing = packed[4 * i + 3]! > 0.5
    result[2 * i] = missing ? NaN : packed[4 * i]!
    result[2 * i + 1] = missing ? NaN : packed[4 * i + 1]!
  }
  return result
}
