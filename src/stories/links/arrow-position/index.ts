import { Graph, LinkArrowPosition } from '@cosmos.gl/graph'

export const arrowPosition = (): { div: HTMLDivElement; graph: Graph; destroy?: () => void } => {
  // Create container div
  const div = document.createElement('div')
  div.style.height = '100vh'
  div.style.width = '100%'

  // One link per row, drawn as a horizontal line, stacked vertically.
  const rows = [
    { hasArrow: false, position: LinkArrowPosition.Midpoint, rgb: [0.6, 0.62, 0.68], targetSize: 10 }, // Grey — no arrow
    { hasArrow: true, position: LinkArrowPosition.Midpoint, rgb: [0.25, 0.55, 0.95], targetSize: 10 }, // Blue — on the midpoint
    { hasArrow: true, position: LinkArrowPosition.Target, rgb: [1.0, 0.42, 0.38], targetSize: 32 }, // Coral — at the target point
  ]

  const pointPositions = new Float32Array(rows.length * 2 * 2)
  const pointSizes = new Float32Array(rows.length * 2)
  const links = new Float32Array(rows.length * 2)
  const linkColors = new Float32Array(rows.length * 4)

  rows.forEach((row, i) => {
    const y = (1 - i) * 120

    // Two points per link (source on the left, target on the right).
    const sourceIndex = i * 2
    const targetIndex = i * 2 + 1
    pointPositions.set([-300, y, 300, y], sourceIndex * 2)
    pointSizes.set([10, row.targetSize], sourceIndex)

    links.set([sourceIndex, targetIndex], i * 2)
    linkColors.set([...row.rgb, 1], i * 4)
  })

  const graph = new Graph(div, {
    backgroundColor: '#2d313a',
    enableSimulation: false,
    rescalePositions: false,
    pointDefaultColor: '#d9d9e6',
    linkDefaultWidth: 3,
    linkArrowsSizeScale: 1.5,
    // Keep long links at full opacity so the three colors stay easy to tell apart.
    linkVisibilityMinTransparency: 1,
    // The default for every link without a position of its own: 'midpoint' or 'target'.
    linkDefaultArrowPosition: 'midpoint',
  })

  graph.setPointPositions(pointPositions)
  graph.setPointSizes(pointSizes)
  graph.setLinks(links)
  graph.setLinkColors(linkColors)
  // Which links have an arrow at all…
  graph.setLinkArrows(rows.map(row => row.hasArrow))
  // …and where it sits on each of them.
  graph.setLinkArrowPositions(new Float32Array(rows.map(row => row.position)))

  graph.render()
  graph.fitView(0)

  return { div, graph }
}
