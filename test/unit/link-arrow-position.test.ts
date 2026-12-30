import { expect, it } from 'vitest'
import { createDefaultConfig } from '@/graph/config'
import { GraphData } from '@/graph/modules/GraphData'

it('resolves and reuses numeric arrow flags until their input changes', () => {
  const data = new GraphData({ ...createDefaultConfig(), linkDefaultArrows: true })
  data.inputLinks = new Float32Array([0, 1, 1, 0])
  const flags = [true, false]
  data.linkArrowsBoolean = flags
  data.update()
  const resolved = data.linkArrows
  expect(resolved).toEqual([1, 0])
  expect(data.linkArrows).toBe(resolved)

  flags[0] = false
  data.linkArrowsBoolean = flags
  data.update()
  expect(data.linkArrows).toEqual([0, 0])

  data.linkArrowsBoolean = [false]
  data.update()
  expect(data.linkArrows).toEqual([1, 1])
})
