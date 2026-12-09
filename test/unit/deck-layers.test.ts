import { describe, it, expect } from 'vitest'
import { defaultConfigValues } from '@cosmos.gl/graph'
import { CosmosGraphLayer } from '@cosmos.gl/deck-layers'

describe('CosmosGraphLayer', () => {
  it('passes deck\'s prop check with constant, function and unset style accessors', () => {
    const constants = new CosmosGraphLayer({
      id: 'graph',
      getPointSize: 4,
      getPointColor: [74, 92, 191, 230],
      getLinkColor: [0, 0, 255, 51],
      getLinkWidth: 1.5,
    })
    expect(() => constants.validateProps()).not.toThrow()
    const functions = new CosmosGraphLayer({ id: 'graph', getPointSize: (): number => 4, getLinkColor: (): [number, number, number] => [0, 0, 0] })
    expect(() => functions.validateProps()).not.toThrow()
    expect(() => new CosmosGraphLayer({ id: 'graph' }).validateProps()).not.toThrow()
  })

  it('bounds the space\'s square when there is nothing to measure, and places input as the engine will', () => {
    const square = (size: number): number[][] => [[0, 0, 0], [size, size, 0]]
    const spaceSize = defaultConfigValues.spaceSize
    // No points yet, every point absent, or positions the graph rescales on load: the square
    // the graph starts in — what getBounds always returned before layouts could leave it
    expect(new CosmosGraphLayer({ id: 'empty' }).getBounds()).toEqual(square(spaceSize))
    expect(new CosmosGraphLayer({ id: 'absent', points: { length: 2, initialPositions: new Float32Array([NaN, NaN, NaN, 5]) } }).getBounds())
      .toEqual(square(spaceSize))
    expect(new CosmosGraphLayer({
      id: 'rescaled',
      points: { length: 2, initialPositions: new Float32Array([-6000, 0, 9000, 0]) },
      config: { rescalePositions: true, spaceSize: 1000 },
    }).getBounds()).toEqual(square(1000))
    // Object points through getPointPosition: an infinite coordinate lands on the matching
    // edge of the space, NaN leaves the point out, and a missing position is seeded in the
    // middle half
    const objects = [{ p: [-6000, 500] }, { p: [Infinity, -Infinity] }, { p: [NaN, 7] }, { p: [1e39, 300] }]
    expect(new CosmosGraphLayer<{ p: number[] }>({
      id: 'objects',
      points: objects,
      getPointPosition: (d): [number, number] => d.p as [number, number],
      config: { spaceSize: 1000 },
    }).getBounds()).toEqual([[-6000, 0, 0], [1000, 500, 0]])
    expect(new CosmosGraphLayer<{ p: number[] | null }>({
      id: 'unseeded objects',
      points: [{ p: [100, 100] }, { p: null }],
      getPointPosition: (d): [number, number] | null => d.p as [number, number] | null,
      config: { spaceSize: 1000 },
    }).getBounds()).toEqual([[100, 100, 0], [750, 750, 0]])
  })
})
