import { describe, expect, it } from 'vitest'
import { defaultConfigValues } from '@cosmos.gl/graph'
import { GraphData } from '@/graph/modules/GraphData'
import type { GraphConfigInterface } from '@/graph/config'

describe('link indices', () => {
  it('keeps point indices above 2^24 exact when links come as a Uint32Array', () => {
    const far = 2 ** 24 + 1
    const data = new GraphData({ ...defaultConfigValues } as unknown as GraphConfigInterface)
    data.inputPointPositions = new Float32Array(2 * (far + 1))
    data.updatePoints()

    // A Float32Array rounds 16,777,217 to 16,777,216: the link reaches the wrong point.
    data.inputLinks = new Float32Array([0, far])
    data.updateLinks()
    expect(data.getConnectedPointIndices(0)).toEqual([0, far - 1])

    data.inputLinks = new Uint32Array([0, far])
    data.updateLinks()
    expect(data.getConnectedPointIndices(0)).toEqual([0, far])
  })
})
