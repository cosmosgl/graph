import { assert, expect, it } from 'vitest'
import { WebGPUCapacityError } from '@cosmos.gl/graph'
import { interruptedPointTable, packPointStyles, pointStride, type PointStyleTable } from '../../src/webgpu/modules/Points/style-table'

const bytes = pointStride * Float32Array.BYTES_PER_ELEMENT

function packSizes (sizes: number[], limit: number): PointStyleTable {
  return packPointStyles(sizes.length, limit, false, (id, target, offset) => { target[offset + 4] = sizes[id]! })
}

it('fits every ordering of four 8s, three 12s and three 16s in a 672-byte binding', () => {
  let orders = 0
  function visit (sizes: number[], a: number, b: number, c: number): void {
    if (a) visit([...sizes, 8], a - 1, b, c)
    if (b) visit([...sizes, 12], a, b - 1, c)
    if (c) visit([...sizes, 16], a, b, c - 1)
    if (sizes.length !== 10) return

    const { attributes, ids } = packSizes(sizes, 672)
    expect(attributes.byteLength).toBe(672)
    expect(attributes[4]).toBe(8)
    expect(ids).toEqual(Uint32Array.from(sizes.flatMap((size, id) => size === 8 ? [] : [id])))

    // Reconstruct the sizes from the physical exception keys read by the shader.
    const keys = new Uint32Array(attributes.buffer)
    const decoded = new Array<number>(10).fill(attributes[4]!)
    for (let offset = pointStride; offset < attributes.length; offset += pointStride) {
      decoded[keys[offset + 18]!] = attributes[offset + 4]!
    }
    expect(decoded).toEqual(sizes)
    orders++
  }
  visit([], 4, 3, 3)
  expect(orders).toBe(4200)
})

it.each([
  { sizes: [8, 8, 8, 8], records: 1 },
  { sizes: [12, 8, 8, 16, 8, 8, 20], records: 4 },
  { sizes: [8, 8, 8, 12, 16, 12, 16, 12], records: 6 }, // Two tied modes, neither is a majority.
  { sizes: [8, 8, 12, 16, 20, 24, 28, 32], records: 7 }, // Just one pair.
  { sizes: [0, 0, 0, -0, 16, -0, 16, -0], records: 6 },
  { sizes: [8, 12, 16, 20, 24], records: 5 },
])('requires exactly $records records for sizes $sizes', ({ sizes, records }) => {
  const limit = records * bytes
  expect(packSizes(sizes, limit).attributes.byteLength).toBe(limit)
  assert.throws(() => packSizes(sizes, limit - 1), WebGPUCapacityError, /storage binding/)
})

it('ignores ID bits and NaN payloads but preserves shape and size inheritance when finding a shared style', () => {
  const { attributes, ids } = packPointStyles(10, 672, false, (id, target, offset) => {
    const words = new Uint32Array(target.buffer)
    words[offset] = 0x7fc00000 + id
    target[offset + 4] = 8
    target[offset + 5] = Number(id >= 4 && id < 7)
    words[offset + 18] = id
    target[offset + 19] = id < 7 ? 16 : 0 // The last three sizes are explicitly equal to the default.
  })
  expect(attributes[0]).toBeNaN()
  expect(attributes[19]).toBe(16)
  expect(ids).toEqual(Uint32Array.of(4, 5, 6, 7, 8, 9))
  // Shape-only changes snap to the target. The explicit sizes must survive a freeze.
  const frozen = interruptedPointTable(ids, new Uint32Array(), 10, 10, 672)
  expect(frozen.ids).toEqual(Uint32Array.of(7, 8, 9))
})

it('needs only the shared record when shapes, outlines and images move during a transition', () => {
  const limit = 4 * bytes
  const styles = (first: number): PointStyleTable => packPointStyles(8, limit, false, (id, row, offset) => {
    row[offset + 5] = Number(id === first) // Shape
    row[offset + 15] = id === first + 1 ? 1 : -1 // Outline alpha
    row[offset + 7] = id === first + 2 ? 48 : 0 // Image size
    row[offset + 20] = id === first + 2 ? 0 : -1 // Image index
  })
  const prior = styles(0)
  const next = styles(3)
  expect(prior.ids).toEqual(Uint32Array.of(0, 1, 2))
  expect(next.ids).toEqual(Uint32Array.of(3, 4, 5))
  expect(interruptedPointTable(prior.ids, next.ids, 8, 8, limit).ids).toEqual(new Uint32Array())
})

it('merges overlapping exceptions once and drops removed points and static overrides', () => {
  const limit = 5 * bytes
  const prior = packPointStyles(12, limit, false, (id, row, offset) => {
    row[offset + 4] = Number(id === 3 || id === 10)
    row[offset + 5] = Number(id === 2) // Shape only here, but the target changes its size.
    row[offset + 21] = Number(id === 1) // The stroke still depends on the default color.
  })
  const next = packPointStyles(10, limit, false, (id, row, offset) => {
    row[offset + 4] = Number(id === 2 || id === 3)
    row[offset + 20] = Number(id === 1 || id === 4) // Image only.
  })
  const frozen = interruptedPointTable(prior.ids, next.ids, 12, 10, limit)
  expect(frozen.ids).toEqual(Uint32Array.of(1, 2, 3))
})
