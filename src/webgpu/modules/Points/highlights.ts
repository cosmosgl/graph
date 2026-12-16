import type { Buffer } from '@luma.gl/core'
import { HighlightMask } from '@/graph/webgpu/modules/Shared/highlight-mask'

/** Upload only the contiguous span between the first and last changed words. */
export function writeChangedRange (buffer: Buffer, next: Uint32Array, previous: Uint32Array): boolean {
  let first = 0
  while (first < next.length && next[first] === previous[first]) first++
  if (first === next.length) return false
  let end = next.length
  while (next[end - 1] === previous[end - 1]) end--
  buffer.write(next.subarray(first, end), first * Uint32Array.BYTES_PER_ELEMENT)
  return true
}

export class PointHighlightMask extends HighlightMask {
  public get splitsOrder (): boolean { return this.greyCount > 0 && this.greyCount < this.count }

  public sameMembership (other: PointHighlightMask): boolean {
    if (this.count !== other.count || this.greyCount !== other.greyCount) return false
    if (!this.greyCount || this.greyCount === this.count) return true
    for (let i = 0; i < this.words.length; i++) {
      if (this.words[i] !== other.words[i]) return false
    }
    return true
  }

  public drawOrder (base?: Uint32Array): Uint32Array {
    if (!this.splitsOrder && base) return base
    const order = new Uint32Array(this.count)
    let back = 0
    let front = this.greyCount
    for (let i = 0; i < this.count; i++) {
      const id = base?.[i] ?? i
      if (this.isGreyed(id)) order[back++] = id
      else order[front++] = id
    }
    return order
  }
}
