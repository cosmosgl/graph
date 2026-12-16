import type { Graph, GraphConfig } from '../../../../../dist/index.js'
import { loadYoutubeFixture, youtubeFixtureHash } from '../million-graph/youtube-fixture'
import { forceConfig, loadForce } from '../production-forces/fixture'
import { scaleFixture } from '../production-forces/scale-fixture'
import { arrayHash } from '../production-graph-api/youtube-oracle'
import { applyComparisonInput, origin, prepareComparisonInput, seed } from '../viewer-comparison/comparison-input'

export type GraphWorkloadName = 'lasso' | 'dense' | 'hubs' | 'youtube'

type GraphWorkload = {
  pointCount: number;
  linkCount: number;
  hashes: Record<string, string>;
  config: GraphConfig;
  apply: (graph: Graph, width: number, height: number) => void;
}

async function channelHashes (channels: Record<string, Float32Array | Uint32Array>): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all(Object.entries(channels).map(async ([name, array]) => [name, await arrayHash(array)])))
}

async function lassoWorkload (): Promise<GraphWorkload> {
  const pointCount = 22500
  const response = await fetch('/__cosmos_benchmark_lasso.bin')
  if (!response.ok) throw new Error('Missing prepared Storybook lasso fixture')
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength !== pointCount * 7 * 4) throw new Error('Invalid Storybook lasso fixture dimensions')
  const positions = new Float32Array(bytes, 0, 2 * pointCount)
  const colors = new Float32Array(bytes, 2 * pointCount * 4, 4 * pointCount)
  const memberships = new Uint32Array(bytes, 6 * pointCount * 4, pointCount)
  const clusters = Array.from(memberships)
  const hashes = await channelHashes({ positions, colors, clusters: memberships })
  return {
    pointCount,
    linkCount: 0,
    hashes,
    config: {
      enableRenderLoop: false,
      fitViewOnInit: false,
      spaceSize: 4096,
      backgroundColor: '#1a1a2e',
      pointDefaultSize: 8,
      pointDefaultColor: '#4B5BBF',
      pointGreyoutOpacity: 0.2,
      scalePointsOnZoom: true,
      linkDefaultWidth: 0.8,
      linkDefaultColor: '#5F74C2',
      linkDefaultArrows: false,
      linkGreyoutOpacity: 0,
      curvedLinks: true,
      renderHoveredPointRing: true,
      hoveredPointRingColor: '#4B5BBF',
      enableDrag: true,
      simulationLinkDistance: 1,
      simulationLinkSpring: 2,
      simulationRepulsion: 8,
      simulationGravity: 1.5,
      simulationCluster: 0.3,
      simulationFriction: 0.7,
      simulationDecay: 10000000,
      randomSeed: 'lasso-replay',
    },
    apply (graph): void {
      graph.setPointPositions(positions)
      graph.setPointColors(colors)
      graph.setPointClusters(clusters)
      graph.zoom(0.9)
      graph.render(1, 0)
      graph.setZoomLevel(0.4)
      graph.pause()
    },
  }
}

export async function prepareGraphWorkload (name: GraphWorkloadName, pointCount: number): Promise<GraphWorkload> {
  if (name === 'lasso') {
    if (pointCount !== 22500) throw new Error('The lasso story contains 22,500 points')
    return await lassoWorkload()
  }
  if (name === 'youtube') {
    const scene = await loadYoutubeFixture(pointCount)
    const input = prepareComparisonInput(scene, 2)
    const hashes = await channelHashes({
      positions: input.positions,
      links: scene.graph.links,
      weights: scene.graph.weights,
      pins: Uint32Array.from(input.pinned),
    })
    return {
      pointCount,
      linkCount: scene.graph.links.length / 2,
      hashes: { ...hashes, source: youtubeFixtureHash },
      config: {
        enableRenderLoop: false,
        fitViewOnInit: false,
        rescalePositions: false,
        enableZoom: false,
        initialZoomLevel: 0.25,
        randomSeed: seed,
        pointDefaultSize: 2,
      },
      apply (graph): void {
        applyComparisonInput(graph, input)
        graph.render(1, 0)
        graph.setZoomTransformByPointPositions(Float32Array.of(origin, origin), 0, 0.25, 0)
        graph.pause()
      },
    }
  }
  const scene = scaleFixture(name, pointCount)
  const { positions, links, weights, sizes, colors, linkColors, linkWidths, pinned } = scene
  return {
    pointCount,
    linkCount: scene.metadata.linkCount,
    hashes: await channelHashes({ positions, links, weights, sizes, colors, linkColors, linkWidths, pins: Uint32Array.from(pinned) }),
    config: forceConfig(name),
    apply: (graph, width, height) => loadForce(graph, name, { width, height }, pointCount),
  }
}
