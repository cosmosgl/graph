import { expect, it } from 'vitest'
import { Graph, LinkArrowPosition, type GraphConfig } from '@cosmos.gl/graph'
import type { Lines } from '@/graph/modules/Lines'

async function createScene (config: GraphConfig): Promise<{ graph: Graph; lines: Lines }> {
  const graph = new Graph(null, {
    spaceSize: 200,
    pixelRatio: 1,
    enableSimulation: false,
    rescalePositions: false,
    scalePointsOnZoom: false,
    pointDefaultSize: 40,
    linkDefaultWidth: 4,
    linkDefaultArrows: true,
    linkVisibilityMinTransparency: 1,
    onLinkMouseOver: (): void => {},
    ...config,
  })
  graph.setPointPositions(Float32Array.of(0, 100, 100, 100))
  graph.setLinks(Float32Array.of(0, 1))
  graph.render()
  await graph.ready
  graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])
  return { graph, lines: (graph as unknown as { lines: Lines }).lines }
}

it('discards a pending link hover pick when a new arrow position takes effect', async () => {
  const { graph, lines } = await createScene({ linkDefaultWidth: 6, linkArrowsSizeScale: 1.5 })
  try {
    // The cursor is on the wide part of the midpoint arrow, outside the link body.
    lines.store.screenMousePosition = [37, 108]
    expect(lines.pickLinkSync()).toBe(0)
    lines.requestPickLink()
    expect(lines.hasPendingPickReadback).toBe(true)

    graph.setConfigPartial({ linkDefaultArrowPosition: 'target' })
    expect(lines.hasPendingPickReadback).toBe(false)
    expect(lines.pickLinkSync()).toBeUndefined()

    // A per-link replacement only moves the arrow once render() applies it.
    lines.requestPickLink()
    graph.setLinkArrowPositions(Float32Array.of(LinkArrowPosition.Midpoint))
    expect(lines.hasPendingPickReadback).toBe(true)
    graph.render()
    expect(lines.hasPendingPickReadback).toBe(false)
    expect(lines.pickLinkSync()).toBe(0)
  } finally { graph.destroy() }
})

it('refills the link index buffer when an image changes a target footprint before a draw', async () => {
  const { graph, lines } = await createScene({ linkDefaultArrowPosition: 'target' })
  try {
    graph.setPointImageIndices(Float32Array.of(-1, 0))
    graph.setPointImageSizes(Float32Array.of(0, 80))
    graph.render()
    // Between the point's edge (20 px) and the image's (40 px).
    lines.store.screenMousePosition = [70, 100]
    expect(lines.pickLinkSync()).toBe(0)
    graph.setImageData([new ImageData(4, 4)])
    expect(lines.pickLinkSync()).toBeUndefined()
  } finally { graph.destroy() }
})

it('allocates the size texture for index picking only for an enabled target arrow', async () => {
  const { graph, lines } = await createScene({ linkDefaultArrowPosition: 'target', linkDefaultArrows: false })
  try {
    const { points } = graph as unknown as { points: { drawnSizeTexture?: unknown } }
    lines.store.screenMousePosition = [90, 100]
    expect(lines.pickLinkSync()).toBe(0)
    expect(points.drawnSizeTexture).toBeUndefined()

    graph.setLinkArrows([true])
    graph.setLinks(Float32Array.of(0, 1))
    graph.render()
    expect(lines.pickLinkSync()).toBeUndefined()
    expect(points.drawnSizeTexture).toBeDefined()

    graph.setConfigPartial({ linkDefaultArrowPosition: 'midpoint' })
    expect(lines.pickLinkSync()).toBe(0)
    expect(points.drawnSizeTexture).toBeUndefined()
  } finally { graph.destroy() }
})
