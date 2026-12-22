import { expect, it } from 'vitest'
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
  expect(() => packSizes(sizes, limit - 1)).toThrow(/storage binding/)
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
