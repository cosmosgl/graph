import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createContractGraph } from '../graph-contract'
import { createContractSimulation } from '../simulation-contract'

describe.each(['Graph', 'standalone simulation'])('cluster positions through %s', entry => {
  let target: ReturnType<typeof createContractGraph> | ReturnType<typeof createContractSimulation>
  beforeEach(async () => {
    const config = { rescalePositions: false }
    target = entry === 'Graph' ? createContractGraph(null, config) : createContractSimulation(config)
    await target.ready
  })
  afterEach(() => { target.destroy() })

  const apply = (): void => {
    if ('render' in target) target.render(0, 0)
    else target.applyData(0)
  }
  const readFresh = (): Promise<readonly number[]> | readonly number[] =>
    'getClusterPositionsAsync' in target && target.getClusterPositionsAsync
      ? target.getClusterPositionsAsync()
      : target.getClusterPositions({ nonBlocking: false })

  it('reads centroids for the applied cluster membership', async () => {
    target.setPointPositions(Float32Array.of(10, 20, 30, 40))
    target.setPinnedPoints([0, 1])
    apply()
    expect(await readFresh()).toEqual([])

    target.setPointClusters([undefined, undefined])
    apply()
    expect(await readFresh()).toEqual([NaN, NaN])
    target.step()
    await expect.poll(() => target.getClusterPositions({ nonBlocking: true })).toEqual([NaN, NaN])

    target.setPointClusters([0, 2])
    expect(await readFresh()).toEqual([NaN, NaN])
    const pending = 'getClusterPositionsAsync' in target ? target.getClusterPositionsAsync?.() : undefined
    apply()
    if (pending) expect(await pending).toEqual([])
    expect(await readFresh()).toEqual([10, 20, NaN, NaN, 30, 40])

    target.setPointClusters([]) // Length must match the two applied points.
    apply()
    expect(await readFresh()).toEqual([])
  })
})
