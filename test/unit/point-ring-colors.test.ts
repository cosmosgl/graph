import { expect, it } from 'vitest'
import { createDefaultConfig } from '@/graph/config'
import { GraphData } from '@/graph/modules/GraphData'

it('validates all ring colors again when the point count changes', () => {
  const data = new GraphData(createDefaultConfig())
  const colors = Float32Array.of(1, 0, 0, 1, NaN, 0, 1, 1)
  data.inputPointRingColors = colors
  data.inputPointPositions = new Float32Array(2)
  data.update()
  expect(data.pointRingColors).toBeUndefined()

  data.inputPointPositions = new Float32Array(4)
  data.update()
  expect(data.pointRingColors).toEqual(colors)

  data.inputPointPositions = new Float32Array()
  data.update()
  expect(data.pointRingColors).toBeUndefined()
  expect(data.inputPointRingColors).toBe(colors)

  data.inputPointPositions = new Float32Array(4)
  data.update()
  expect(data.pointRingColors).toEqual(colors)
})

it('keeps the applied ring colors until a resubmitted array is resolved', () => {
  const data = new GraphData(createDefaultConfig())
  const colors = Float32Array.of(1, 0, 0, 1)
  data.inputPointPositions = new Float32Array(2)
  data.inputPointRingColors = colors
  data.update()
  const applied = data.pointRingColors
  expect(applied).toEqual(colors)

  colors.set([0, 0, 1, 1])
  data.update()
  expect(data.pointRingColors).toBe(applied)
  data.inputPointRingColors = colors
  expect(data.pointRingColors).toEqual(Float32Array.of(1, 0, 0, 1))

  data.updatePointRingColor()
  expect(data.pointRingColors).toEqual(colors)
  expect(data.pointRingColors).not.toBe(colors)
})
