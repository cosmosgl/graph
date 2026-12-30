import { expect, it, vi } from 'vitest'
import { TransitionEasing, type GraphConfig } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

const config: GraphConfig = {
  enableRenderLoop: false,
  enableSimulation: false,
  fitViewOnInit: false,
  rescalePositions: false,
  pixelRatio: 1,
  curvedLinks: false,
  pointSamplingDistance: 400,
  linkSamplingDistance: 400,
}
const view = { k: 1, x: 0, y: 0 }
const nonBlocking = { nonBlocking: true }

it('samples the applied point order independently of highlighting and returns isolated snapshots', async () => {
  const graph = createContractGraph(null, config)
  try {
    await graph.ready
    graph.setViewTransform(view, [200, 200])
    graph.setPointPositions(new Float32Array(8).fill(2048))
    graph.render(undefined, 0)

    const pointSample = (): ReturnType<typeof graph.getSampledPoints> => graph.getSampledPoints(nonBlocking)
    await expect.poll(pointSample).toEqual({ indices: [3], positions: [2048, 2048] })
    graph.setConfigPartial({ highlightedPointIndices: [0] })
    graph.setPointRenderOrder([1])
    expect(pointSample().indices).toEqual([3])
    graph.render(undefined, 0)
    await expect.poll(pointSample).toEqual({ indices: [1], positions: [2048, 2048] })

    const flat = pointSample()
    flat.indices[0] = 99
    flat.positions[0] = 0
    const map = graph.getSampledPointPositionsMap(nonBlocking)
    map.get(1)![1] = 0
    map.delete(1)
    expect(pointSample()).toEqual({ indices: [1], positions: [2048, 2048] })
    expect([...graph.getSampledPointPositionsMap(nonBlocking)]).toEqual([[1, [2048, 2048]]])
  } finally { graph.destroy() }
})

it('samples point and link cells using the current CSS viewport and sampling distances', async () => {
  const graph = createContractGraph(null, { ...config, pointSamplingDistance: 150, linkSamplingDistance: 150 })
  const sampleIds = (): number[][] => [graph.getSampledPoints(nonBlocking).indices, graph.getSampledLinks().indices]
  try {
    await graph.ready
    graph.setViewTransform(view, [128, 192])
    graph.setPointPositions(Float32Array.of(1994, 2048, 2006, 2048, 2090, 2048, 2102, 2048))
    graph.setLinks(Float32Array.of(0, 1, 2, 3))
    graph.render(undefined, 0)
    await expect.poll(() => graph.getSampledLinks().indices).toEqual([1])
    await expect.poll(sampleIds).toEqual([[3], [1]])

    graph.setViewTransform(view, [256, 192])
    await expect.poll(sampleIds).toEqual([[1, 3], [0, 1]])
    graph.setConfigPartial({ pointSamplingDistance: 400, linkSamplingDistance: 400 })
    await expect.poll(sampleIds).toEqual([[3], [1]])
    graph.setConfigPartial({ pointSamplingDistance: 64, linkSamplingDistance: 64 })
    await expect.poll(sampleIds).toEqual([[1, 3], [0, 1]])
    graph.setConfigPartial({ pixelRatio: 2 })
    // Pan away and back so the comparison at DPR 2 uses fresh samples.
    graph.setViewTransform({ ...view, x: 400 }, [256, 192])
    await expect.poll(sampleIds).toEqual([[], []])
    graph.setViewTransform(view, [256, 192])
    await expect.poll(sampleIds).toEqual([[1, 3], [0, 1]])
  } finally { graph.destroy() }
})

it('samples applied link endpoints and curved midpoints and omits links to absent points', async () => {
  const graph = createContractGraph(null, { ...config, pointSamplingDistance: 24, linkSamplingDistance: 48 })
  const xy = Float32Array.of(2016, 2048, 2080, 2048, 2080, 2112, 1976, 2120, 2000, 2120)
  const links = Float32Array.of(0, 1, 3, 4)
  const horizontalAngle = expect.closeTo(0, 4)
  const straightSurvivor = [1, [1988, 2120, horizontalAngle]]
  const linkSample = (): Array<[number, [number, number, number]]> => [...graph.getSampledLinkPositionsMap()]
  const pointIds = (): number[] => [...graph.getSampledPoints(nonBlocking).indices].sort((a, b) => a - b)
  try {
    await graph.ready
    graph.setViewTransform(view, [200, 200])
    graph.setPointPositions(xy)
    graph.setLinks(links)
    graph.render(undefined, 0)
    await expect.poll(pointIds).toEqual([0, 1, 2, 3, 4])
    await expect.poll(linkSample).toEqual([[0, [2048, 2048, horizontalAngle]], straightSurvivor])

    links.set([1, 2])
    graph.setLinks(links)
    expect(linkSample()).toEqual([[0, [2048, 2048, horizontalAngle]], straightSurvivor])
    // A style refresh and live position edit must still use the applied endpoints.
    graph.setConfigPartial({ linkDefaultColor: '#00ff00' })
    graph.setPointPosition(0, 2008, 2048)
    await expect.poll(linkSample).toEqual([[0, [2044, 2048, horizontalAngle]], straightSurvivor])
    graph.render(undefined, 0)
    const angle = expect.closeTo(-Math.PI / 2, 4)
    await expect.poll(linkSample).toEqual([[0, [2080, 2080, angle]], straightSurvivor])

    graph.setConfigPartial({ curvedLinks: true, curvedLinkSegments: 8, curvedLinkWeight: 1, curvedLinkControlPointDistance: 0.5 })
    const curvedSurvivor = [1, [1988, 2126, horizontalAngle]]
    const curved = [[0, [2064, 2080, angle]], curvedSurvivor]
    const expectedFlat = { indices: [0, 1], positions: [2064, 2080, 1988, 2126], angles: [angle, horizontalAngle] }
    await expect.poll(linkSample).toEqual(curved)
    const flat = graph.getSampledLinks()
    expect(flat).toEqual(expectedFlat)
    flat.indices.length = 0
    flat.positions[0] = 0
    flat.angles[0] = 0
    const map = graph.getSampledLinkPositionsMap()
    map.get(0)![0] = 0
    map.clear()
    expect(linkSample()).toEqual(curved)
    expect(graph.getSampledLinks()).toEqual(expectedFlat)

    const withAbsentPoint = xy.slice()
    withAbsentPoint.set([NaN, NaN], 2)
    graph.setPointPositions(withAbsentPoint)
    graph.render(undefined, 0)
    await expect.poll(pointIds).toEqual([0, 2, 3, 4])
    await expect.poll(linkSample).toEqual([curvedSurvivor])
    graph.setPointPositions(xy)
    graph.render(undefined, 0)
    await expect.poll(pointIds).toEqual([0, 1, 2, 3, 4])
    await expect.poll(linkSample).toEqual(curved)
  } finally { graph.destroy() }
})

it('draws, samples and indexes links after their endpoint array is reused', async () => {
  const { device, destroy: destroyDevice } = await createContractDevice()
  const target = createRenderTarget(device, 128)
  const graph = createContractGraph(null, {
    ...config, pointDefaultSize: 0, linkDefaultColor: '#00ff00', linkDefaultWidth: 6, linkVisibilityMinTransparency: 1,
  }, Promise.resolve(device))
  const links = Float32Array.of(0, 1)
  const original: [number, number] = [2048, 2048]
  const replacement: [number, number] = [2096, 2072]
  const green = [0, 255, 0, 255]
  const blank = [0, 0, 0, 0]
  const midpoint = (): number[] => graph.getSampledLinks().positions
  const pixel = (position: [number, number]): number[] => target.pixel(...graph.spaceToScreenPosition(position))
  try {
    await graph.ready
    graph.setViewTransform(view, [128, 128])
    graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2096, 2096))
    graph.setLinks(links)
    graph.render(undefined, 0)
    await expect.poll(midpoint).toEqual(original)
    await target.draw(graph)
    expect([pixel(original), pixel(replacement)]).toEqual([green, blank])
    expect(graph.getNeighboringPointIndices(0)).toEqual([1])

    links.set([1, 2])
    graph.setLinks(links)
    graph.render(undefined, 0)
    await expect.poll(midpoint).toEqual(replacement)
    await target.draw(graph)
    expect([pixel(original), pixel(replacement)]).toEqual([blank, green])
    expect(graph.getNeighboringPointIndices(0)).toEqual([])
    expect(graph.getNeighboringPointIndices(1)).toEqual([2])
    expect(graph.getConnectedPointIndices(0)).toEqual([1, 2])

    graph.setLinks(new Float32Array())
    graph.render(undefined, 0)
    await expect.poll(midpoint).toEqual([])
    expect(graph.getNeighboringPointIndices(1)).toEqual([])
    await target.draw(graph)
    expect(pixel(replacement)).toEqual(blank)
  } finally { graph.destroy(); target.destroy(); destroyDevice() }
})

it('samples live point positions and link midpoints during a position transition', async () => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:200px'
  document.body.append(host)
  const graph = createContractGraph(host, { ...config, pointSamplingDistance: 32, transitionEasing: TransitionEasing.Linear })
  let now = performance.now()
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const leftPoint = (): [number, number] | undefined => graph.getSampledPointPositionsMap(nonBlocking).get(0)
  const midpoint = (): number[] => graph.getSampledLinks().positions
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(1992, 2048, 2104, 2048))
    graph.setLinks(Float32Array.of(0, 1))
    graph.render(undefined, 0)
    graph.renderOneFrame()
    await expect.poll(leftPoint).toEqual([1992, 2048])
    await expect.poll(midpoint).toEqual([2048, 2048])

    graph.setPointPositions(Float32Array.of(2024, 2048, 2104, 2048))
    graph.render(undefined, 1000)
    now += 500
    graph.renderOneFrame()
    await expect.poll(leftPoint).toEqual([2008, 2048])
    await expect.poll(midpoint).toEqual([2056, 2048])

    now += 500
    graph.renderOneFrame()
    await expect.poll(leftPoint).toEqual([2024, 2048])
    await expect.poll(midpoint).toEqual([2064, 2048])
  } finally { clock.mockRestore(); graph.destroy(); host.remove() }
})
