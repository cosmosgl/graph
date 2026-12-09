/** Each set bit marks a greyed item. An empty selection greys every item. */
export class HighlightMask {
  public readonly words: Uint32Array
  public readonly greyCount: number
  public readonly isActive: boolean

  public constructor (public readonly count: number, indices?: readonly number[]) {
    this.isActive = indices !== undefined
    this.words = new Uint32Array(Math.ceil(count / 32))
    let greyCount = 0
    if (indices) {
      this.words.fill(0xffffffff)
      if (count % 32) this.words[this.words.length - 1] = 0xffffffff >>> (32 - count % 32)
      greyCount = count
      for (const id of indices) {
        if (!Number.isInteger(id) || id < 0 || id >= count) continue
        const word = id >>> 5
        const bit = 1 << (id & 31)
        if ((this.words[word]! & bit) !== 0) {
          this.words[word]! &= ~bit
          greyCount--
        }
      }
    }
    this.greyCount = greyCount
  }

  public isGreyed (id: number): boolean { return (this.words[id >>> 5]! & (1 << (id & 31))) !== 0 }
}

const empty = new Uint32Array(0)

/** Store only changed words as [index, changed bits, next grey bits]. An absent mask has no greyed items. */
export function changedHighlightWords (next?: HighlightMask, previous?: HighlightMask): Uint32Array {
  const current = next?.words ?? empty
  const prior = previous?.words ?? empty
  const length = Math.max(current.length, prior.length)
  let first = 0
  while (first < length && (current[first] ?? 0) === (prior[first] ?? 0)) first++
  if (first === length) return empty
  let last = first
  let count = 1
  for (let word = first + 1; word < length; word++) {
    if ((current[word] ?? 0) === (prior[word] ?? 0)) continue
    last = word
    count++
  }
  const changes = new Uint32Array(count * 3)
  let at = 0
  for (let word = first; word <= last; word++) {
    const grey = current[word] ?? 0
    const changed = grey ^ (prior[word] ?? 0)
    if (!changed) continue
    changes[at++] = word
    changes[at++] = changed
    changes[at++] = grey
  }
  return changes
}
