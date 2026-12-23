import { WebGPUCapacityError } from '../Shared/compute'

export const pointStride = 24
const idLane = 18
// Only fill, size, stroke and their default flags can affect the next animation.
// Shapes, images and rings always come from the current draw target.
const animatedLanes = [0, 1, 2, 3, 4, 6, 8, 9, 10, 11, 19, 21, 22]
const staticOnlySlots = new WeakMap<Uint32Array, Uint8Array>()

function matchesAnimatedStyle (attributes: Float32Array, offset: number): boolean {
  for (const lane of animatedLanes) {
    if (!Object.is(attributes[lane], attributes[offset + lane])) return false
  }
  return true
}

/** Dense buffers contain one Point per ID. Compact buffers start with a shared Point,
 * followed by exceptions in ascending ID order. Each exception stores its uint32 ID in effects.z. */
export interface PointStyleTable { attributes: Float32Array; ids?: Uint32Array }

type WritePoint = (id: number, target: Float32Array, offset: number, dense: boolean) => void

/** A binding with R slots needs at least N - R + 1 occurrences of the shared style.
 * Split IDs on a bit where two styles differ. Equal styles always stay together,
 * so we can discard either half as soon as it has too few IDs. Each split fixes
 * one more bit, bounding the depth even for adversarial inputs. */
function findSharedStyle (
  count: number, minimum: number, write: WritePoint, shared: Float32Array, scratch: Float32Array
): boolean {
  const ids = new Uint32Array(count)
  for (let i = 0; i < count; i++) ids[i] = i
  // Repeated splits on e.g. sizes can reuse the same resolved lane.
  const cached = new Uint32Array(count)
  const base = new Uint32Array(shared.buffer)
  const words = new Uint32Array(scratch.buffer)
  // Match Object.is by retaining signed zeros and normalizing NaN payloads.
  const bits = (record: Float32Array, raw: Uint32Array, lane: number): number => Number.isNaN(record[lane]) ? 0x7fc00000 : raw[lane]!
  const search = (start: number, end: number, cachedLane = -1): boolean => {
    if (end - start < minimum) return false
    write(ids[start]!, shared, 0, false)
    for (let i = start + 1; i < start + minimum; i++) {
      write(ids[i]!, scratch, 0, false)
      let lane = 0
      while (lane < pointStride && (lane === idLane || Object.is(shared[lane], scratch[lane]))) lane++
      if (lane === pointStride) continue

      const a = bits(shared, base, lane)
      const b = bits(scratch, words, lane)
      const bit = 1 << (31 - Math.clz32(a ^ b))
      // [start, i) already matches the base. The first mismatch belongs on the right.
      if (lane !== cachedLane) {
        for (let j = start; j < i; j++) cached[ids[j]!] = a
        cached[ids[i]!] = b
        for (let j = i + 1; j < end; j++) {
          write(ids[j]!, scratch, 0, false)
          cached[ids[j]!] = bits(scratch, words, lane)
        }
      }
      let split = i
      for (let j = i + 1; j < end; j++) {
        const id = ids[j]!
        if (((cached[id]! ^ a) & bit) !== 0) continue
        ids[j] = ids[split]!
        ids[split++] = id
      }
      return search(start, split, lane) || search(split, end, lane)
    }
    return true
  }
  return search(0, count)
}

export function packPointStyles (
  count: number, limit: number, tryShared: boolean, write: WritePoint
): PointStyleTable {
  const recordBytes = pointStride * Float32Array.BYTES_PER_ELEMENT
  const denseFits = count * recordBytes <= limit
  const dense = (): PointStyleTable => {
    const attributes = new Float32Array(count * pointStride)
    for (let i = 0; i < count; i++) write(i, attributes, i * pointStride, true)
    return { attributes }
  }
  if (!count || (!tryShared && denseFits)) return dense()
  const record = (id: number): Float32Array => {
    const values = new Float32Array(pointStride)
    write(id, values, 0, false)
    return values
  }
  if (limit < recordBytes) {
    throw new WebGPUCapacityError(`The point style overrides require at least one ${recordBytes}-byte record (storage binding: ${limit} bytes).`)
  }
  // Compare the resolved style once. The ID is assigned only when writing GPU records.
  const same = (a: Float32Array, b: Float32Array): boolean => {
    for (let i = 0; i < pointStride; i++) if (i !== idLane && !Object.is(a[i], b[i])) return false
    return true
  }
  const first = record(0)
  const shared = same(first, record(count - 1)) ? first : record(count >>> 1)
  const scratch = new Float32Array(pointStride)
  const exceptions: number[] = []
  const maxExceptions = denseFits ? Math.floor(count / 4) : Math.floor(limit / recordBytes) - 1
  const minimum = count - maxExceptions
  const collect = (): boolean => {
    exceptions.length = 0
    for (let i = 0; i < count; i++) {
      write(i, scratch, 0, false)
      if (same(shared, scratch)) continue
      if (exceptions.length >= maxExceptions) return false
      exceptions.push(i)
    }
    return true
  }
  if (!collect()) {
    // The first point can itself be exceptional. Boyer–Moore finds any
    // strictly predominant record without retaining all distinct records.
    // Only a failed initial guess pays for this pass; collect verifies it.
    let votes = 0
    for (let i = 0; i < count; i++) {
      write(i, scratch, 0, false)
      if (!votes) shared.set(scratch)
      votes += same(shared, scratch) ? 1 : -1
    }
    if (!collect()) {
      if (denseFits) return dense()
      // Boyer–Moore already ruled out a strict majority. Only a binding
      // that can fit a smaller plurality needs the exact search.
      exceptions.length = 0
      if (minimum > count / 2 || !findSharedStyle(count, minimum, write, shared, scratch) || !collect()) {
        throw new WebGPUCapacityError(`The point style overrides exceed this device's ${limit}-byte storage binding. ` +
          `No style is shared by the required ${minimum} of ${count} points.`)
      }
    }
  }
  const attributes = new Float32Array((1 + exceptions.length) * pointStride)
  const words = new Uint32Array(attributes.buffer)
  attributes.set(shared)
  let staticOnly: Uint8Array | undefined
  const ids = Uint32Array.from(exceptions)
  for (let slot = 0; slot < ids.length; slot++) {
    const id = ids[slot]!
    const offset = (slot + 1) * pointStride
    write(id, attributes, offset, false)
    words[offset + idLane] = id
    if (matchesAnimatedStyle(attributes, offset)) {
      staticOnly ??= new Uint8Array(Math.ceil(ids.length / 8))
      staticOnly[slot >>> 3]! |= 1 << (slot & 7)
    }
  }
  if (staticOnly) staticOnlySlots.set(ids, staticOnly)
  return { attributes, ids }
}

/** Generate the same lookup for independently bound current/previous snapshots and the pick scan. */
export function readPointStyle (name: string, buffer: string): string {
  return `fn ${name}(id: u32, records: u32) -> Point {
    if (records == 0u) { return ${buffer}[id]; }
    let base = ${buffer}[0];
    var lo = 1u; var hi = records;
    while (lo < hi) {
      let mid = lo + (hi - lo) / 2u;
      let key = bitcast<u32>(${buffer}[mid].effects.z);
      if (key < id) { lo = mid + 1u; } else { hi = mid; }
    }
    if (lo < records && bitcast<u32>(${buffer}[lo].effects.z) == id) {
      var entry = ${buffer}[lo]; entry.effects.z = base.effects.z; return entry;
    }
    return base;
  }`
}

// Visit the sorted union without building a Set of millions of IDs before
// we know whether the result fits. The two lists can overlap.
function visitExceptions (previous: Uint32Array | undefined, next: Uint32Array, retained: number, visit: (id: number) => void): void {
  const nextStatic = staticOnlySlots.get(next)
  const previousStatic = previous && staticOnlySlots.get(previous)
  const oldLength = previous?.length ?? 0
  let i = 0
  let j = 0
  while (i < next.length || j < oldLength) {
    const a = next[i] ?? Infinity
    const b = previous?.[j] ?? Infinity
    const id = Math.min(a, b < retained ? b : Infinity)
    if (id === Infinity) break
    const useNext = id === a && !(nextStatic && (nextStatic[i >>> 3]! & (1 << (i & 7))))
    const useOld = id === b && !(previousStatic && (previousStatic[j >>> 3]! & (1 << (j & 7))))
    if (useNext || useOld) visit(id)
    if (id === a) i++
    if (id === b) j++
  }
}

/** Added points start at their targets. Choose the larger group of uncovered
 * IDs to share a record. Only the other group needs extra slots. */
export function interruptedPointTable (
  previous: Uint32Array | undefined, next: Uint32Array | undefined, fromCount: number, toCount: number, limit: number
): { ids?: Uint32Array; mixShared: boolean } {
  const capacity = Math.floor(limit / (pointStride * Float32Array.BYTES_PER_ELEMENT))
  if (!next || (!previous && toCount <= capacity)) return { mixShared: false }
  const retained = Math.min(fromCount, toCount)
  let retainedShared = retained
  let addedShared = toCount - retained
  visitExceptions(previous, next, retained, id => {
    if (id < retained) retainedShared--
    else addedShared--
  })
  // A dense source has no shared record for the retained points.
  const mixShared = !!previous && retainedShared >= addedShared
  const count = toCount - (mixShared ? retainedShared : addedShared)
  if (toCount <= capacity && count + 1 >= toCount) return { mixShared: false }
  if (count + 1 > capacity) {
    throw new WebGPUCapacityError(`The interrupted point styles exceed this device's ${limit}-byte storage binding.`)
  }
  const ids = new Uint32Array(count)
  let slot = 0
  if (!mixShared) for (let i = 0; i < retained; i++) ids[slot++] = i
  visitExceptions(previous, next, retained, id => {
    if (mixShared ? id < retained : id >= retained) ids[slot++] = id
  })
  if (mixShared) for (let i = retained; i < toCount; i++) ids[slot++] = i
  return { ids, mixShared }
}
