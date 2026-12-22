export const pointStride = 24
const shapeLane = 5
const idLane = 18
// The GPU needs every physical ID. Only the interruption planner can skip
// shape-only slots, since the draw target supplies the shape immediately.
const shapeOnlySlots = new WeakMap<Uint32Array, Uint8Array>()

/** Dense buffers contain one Point per ID. Compact buffers start with a shared Point,
 * followed by exceptions in ascending ID order. Each exception stores its uint32 ID in effects.z. */
export interface PointStyleTable { attributes: Float32Array; ids?: Uint32Array }

type WritePoint = (id: number, target: Float32Array, offset: number, dense: boolean, shapeOnly?: boolean) => void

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
  if (limit < recordBytes) throw new Error(`The point style overrides require at least one ${recordBytes}-byte record (storage binding: ${limit} bytes).`)
  // Compare the resolved style once. The ID is assigned only when writing GPU records.
  const sameExceptShape = (a: Float32Array, b: Float32Array): boolean => {
    for (let i = 0; i < shapeLane; i++) if (!Object.is(a[i], b[i])) return false
    for (let i = shapeLane + 1; i < idLane; i++) if (!Object.is(a[i], b[i])) return false
    for (let i = idLane + 1; i < pointStride; i++) if (!Object.is(a[i], b[i])) return false
    return true
  }
  const same = (a: Float32Array, b: Float32Array): boolean => Object.is(a[shapeLane], b[shapeLane]) && sameExceptShape(a, b)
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
      const matches = sameExceptShape(shared, scratch)
      if (matches && Object.is(shared[shapeLane], scratch[shapeLane])) continue
      if (exceptions.length >= maxExceptions) return false
      // Mark shape-only IDs (including zero) until we know the exact bitset size.
      exceptions.push(matches ? -i - 1 : i)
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
        throw new Error(`The point style overrides exceed this device's ${limit}-byte storage binding. ` +
          `No style is shared by the required ${minimum} of ${count} points.`)
      }
    }
  }
  const attributes = new Float32Array((1 + exceptions.length) * pointStride)
  const words = new Uint32Array(attributes.buffer)
  attributes.set(shared)
  let shapeOnly: Uint8Array | undefined
  const ids = new Uint32Array(exceptions.length)
  for (let slot = 0; slot < exceptions.length; slot++) {
    const entry = exceptions[slot]!
    const id = entry < 0 ? -entry - 1 : entry
    ids[slot] = id
    const offset = (slot + 1) * pointStride
    if (entry < 0) {
      attributes.set(shared, offset)
      shapeOnly ??= new Uint8Array(Math.ceil(exceptions.length / 8))
      shapeOnly[slot >>> 3]! |= 1 << (slot & 7)
    }
    write(id, attributes, offset, false, entry < 0)
    words[offset + idLane] = id
  }
  if (shapeOnly) shapeOnlySlots.set(ids, shapeOnly)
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

/** A new slot starts at its target style. If a count changes, retain exceptions
 * for the smaller side of that boundary as well as exceptions from either input. */
export function interruptedPointTable (
  previous: Uint32Array | undefined, next: Uint32Array | undefined, fromCount: number, toCount: number, limit: number
): { ids?: Uint32Array; mixShared: boolean } {
  const denseFits = toCount * pointStride * 4 <= limit
  if (!next || (!previous && denseFits)) return { mixShared: false }
  const oldSlots = Math.min(fromCount, toCount)
  const mixShared = !!previous && oldSlots >= toCount - oldSlots
  const exceptions = new Set<number>()
  const include = (ids: Uint32Array, count: number): void => {
    // GPU-frozen tables have no mask. Keep every surviving exception in them.
    const shapeOnly = shapeOnlySlots.get(ids)
    for (let slot = 0; slot < ids.length && ids[slot]! < count; slot++) {
      if (shapeOnly && (shapeOnly[slot >>> 3]! & (1 << (slot & 7)))) continue
      exceptions.add(ids[slot]!)
    }
  }
  include(next, toCount)
  if (previous) include(previous, oldSlots)
  const start = mixShared ? oldSlots : 0
  const end = mixShared ? toCount : oldSlots
  for (let i = start; i < end; i++) exceptions.add(i)
  if (denseFits && exceptions.size + 1 >= toCount) return { mixShared: false }
  if ((exceptions.size + 1) * pointStride * 4 > limit) throw new Error(`The interrupted point styles exceed this device's ${limit}-byte storage binding.`)
  return { ids: Uint32Array.from(exceptions).sort(), mixShared }
}
