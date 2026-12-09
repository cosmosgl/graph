import { describe, it, expect } from 'vitest'
import { createDefaultConfig } from '@/graph/config'
import { GraphData } from '@/graph/modules/GraphData'

/** Resolves `order` against `pointsNumber` points; `undefined` means index order. */
const resolve = (pointsNumber: number, order: ArrayLike<number> | undefined): number[] | undefined => {
  const data = new GraphData(createDefaultConfig())
  data.inputPointPositions = new Float32Array(pointsNumber * 2)
  data.inputPointRenderOrder = order
  data.update()
  return data.pointRenderOrder && Array.from(data.pointRenderOrder)
}

describe('resolving a render order', () => {
  it('draws a partial list on top in list order, with the rest underneath in index order', () => {
    expect(resolve(8, [7, 2])).toEqual([0, 1, 3, 4, 5, 6, 7, 2])
  })

  it('gives a repeated index its last position', () => {
    expect(resolve(6, [3, 5, 3])).toEqual([0, 1, 2, 4, 5, 3])
  })

  it('ignores entries that are not point indices', () => {
    expect(resolve(4, [-1, 1.5, NaN, 4, 0])).toEqual([1, 2, 3, 0])
  })

  it('takes a full permutation as is', () => {
    expect(resolve(4, new Uint32Array([3, 1, 0, 2]))).toEqual([3, 1, 0, 2])
  })

  it('leaves the order unset when it resolves to index order', () => {
    expect(resolve(4, undefined)).toBeUndefined()
    expect(resolve(4, [])).toBeUndefined()
    expect(resolve(4, [0, 1, 2, 3])).toBeUndefined()
    // The last point is already on top
    expect(resolve(4, [3])).toBeUndefined()
    expect(resolve(4, [9])).toBeUndefined()
  })

  it('applies an out-of-range index once the point count grows, and drops it when it shrinks', () => {
    const data = new GraphData(createDefaultConfig())
    data.inputPointRenderOrder = [5, 0]
    data.inputPointPositions = new Float32Array(4 * 2)
    data.update()
    expect(Array.from(data.pointRenderOrder ?? [])).toEqual([1, 2, 3, 0])
    data.inputPointPositions = new Float32Array(6 * 2)
    data.update()
    expect(Array.from(data.pointRenderOrder ?? [])).toEqual([1, 2, 3, 4, 5, 0])
    data.inputPointPositions = new Float32Array(4 * 2)
    data.update()
    expect(Array.from(data.pointRenderOrder ?? [])).toEqual([1, 2, 3, 0])
  })

  it('re-resolves an array edited in place once it is set again', () => {
    const data = new GraphData(createDefaultConfig())
    const order = [1]
    data.inputPointPositions = new Float32Array(4 * 2)
    data.inputPointRenderOrder = order
    data.update()
    expect(Array.from(data.pointRenderOrder ?? [])).toEqual([0, 2, 3, 1])
    order[0] = 2
    data.inputPointRenderOrder = order
    data.update()
    expect(Array.from(data.pointRenderOrder ?? [])).toEqual([0, 1, 3, 2])
  })
})
