import { Graph, LinkArrowPosition, PointShape } from '@cosmos.gl/graph'

export const arrowPosition = (): { div: HTMLDivElement; graph: Graph; destroy?: () => void } => {
  // Create container div
  const div = document.createElement('div')
  div.style.height = '100vh'
  div.style.width = '100%'

  // One link per row, drawn as a horizontal line, stacked vertically.
  const rows = [
    { hasArrow: false, position: LinkArrowPosition.Midpoint, rgb: [0.6, 0.62, 0.68], targetSize: 10 }, // Grey — no arrow
    { hasArrow: true, position: LinkArrowPosition.Midpoint, rgb: [0.25, 0.55, 0.95], targetSize: 10 }, // Blue — on the midpoint
    { hasArrow: true, position: LinkArrowPosition.Target, rgb: [1.0, 0.42, 0.38], targetSize: 32 }, // Coral — circle edge
    { hasArrow: true, position: LinkArrowPosition.Target, rgb: [1.0, 0.42, 0.38], targetSize: 54, shape: PointShape.Diamond },
    // Same endpoint, with an inset stroke and a ring drawn over the link.
    { hasArrow: true, position: LinkArrowPosition.Target, rgb: [1.0, 0.42, 0.38], targetSize: 54, shape: PointShape.Diamond, outlined: true },
  ]

  const pointPositions = new Float32Array(rows.length * 2 * 2)
  const pointSizes = new Float32Array(rows.length * 2)
  const pointShapes = new Float32Array(rows.length * 2).fill(PointShape.Circle)
  const strokeWidths = new Float32Array(rows.length * 2)
  const outlinedPointIndices: number[] = []
  const links = new Float32Array(rows.length * 2)
  const linkColors = new Float32Array(rows.length * 4)

  rows.forEach((row, i) => {
    const y = ((rows.length - 1) / 2 - i) * 120

    // Two points per link (source on the left, target on the right).
    const sourceIndex = i * 2
    const targetIndex = i * 2 + 1
    pointPositions.set([-300, y, 300, y], sourceIndex * 2)
    pointSizes.set([10, row.targetSize], sourceIndex)
    pointShapes[targetIndex] = row.shape ?? PointShape.Circle
    if (row.outlined) {
      strokeWidths[targetIndex] = 3
      outlinedPointIndices.push(targetIndex)
    }

    links.set([sourceIndex, targetIndex], i * 2)
    linkColors.set([...row.rgb, 1], i * 4)
  })

  const graph = new Graph(div, {
    backgroundColor: '#2d313a',
    enableSimulation: false,
    rescalePositions: false,
    pointDefaultColor: '#d9d9e6',
    pointDefaultStrokeColor: '#6694d4',
    outlinedPointIndices,
    outlinedPointRingColor: '#72dac9',
    linkDefaultWidth: 3,
    linkArrowsSizeScale: 1.5,
    // Keep long links at full opacity so the three colors stay easy to tell apart.
    linkVisibilityMinTransparency: 1,
    // The default for every link without a position of its own: 'midpoint' or 'target'.
    linkDefaultArrowPosition: 'midpoint',
  })

  graph.setPointPositions(pointPositions)
  graph.setPointSizes(pointSizes)
  graph.setPointShapes(pointShapes)
  graph.setPointStrokeWidths(strokeWidths)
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
