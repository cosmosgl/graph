import { expect, it } from 'vitest'
import { getWantedSlotCount } from '@/graph/modules/ForceManyBody/settings'

it('chooses the smallest count that leaves at most 1% of the points in fuller cells', () => {
  // Numbers of points in cells holding more than 8, 16, and 32 points.
  expect(getWantedSlotCount(1000, [0, 0, 0])).toBe(8)
  expect(getWantedSlotCount(1000, [10, 0, 0])).toBe(8)
  expect(getWantedSlotCount(1000, [50, 0, 0])).toBe(16)
  expect(getWantedSlotCount(1000, [50, 20, 0])).toBe(32)
  expect(getWantedSlotCount(1000, [50, 20, 11])).toBe(64)
})
