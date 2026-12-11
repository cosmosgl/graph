import { experimentHref } from '../../app/router'
import { defineExperiment } from '../../runtime/experiment'

export const experiment = defineExperiment({
  id: 'hub-communities',
  title: 'Hub Communities',
  summary: 'Compare the motion of a highly connected hub in a million-point graph.',
  tags: ['integration', 'rendering', 'interaction'],
  presentation: 'demo',
  showPeerLinks: false,
  cases: [{
    id: 'moving-hub',
    title: 'Watch a hub with 8,192 links',
    kind: 'demonstrate',
    question: 'How does a highly connected hub move in the two viewers?',
    description: '1,000,000 points and 999,990 links. Press Run to watch the hub with 8,192 links move away from the rightmost community.',
    reference: 'The workspace WebGL Graph with the same starting positions, links, styles and camera.',
    acceptance: 'Start both simulations and watch the hub move. Use Fit to see all eight communities.',
    recorded: {
      conclusion: 'Both viewers kept the hub visible as it moved away from the rightmost community.',
      date: '20 November 2026',
      environment: 'Apple M3, visible Chrome 157, production WebGL and experimental WebGPU.',
      scope: 'The million-point hub fixture with a moving hub and default forces.',
      limits: 'The recorded benchmark ran each viewer separately.',
      evidence: [{ label: 'About the layout', page: 'layout' }],
    },
  }],
  create: async host => (await import('../viewer-comparison/large-comparison-view')).createLargeComparisonView(host, {
    kind: 'hubs',
    title: 'Hub Communities',
    benchmark: { href: experimentHref('production-forces', 'scale-timing') },
  }),
  pages: [{
    kind: 'markdown',
    id: 'layout',
    title: 'About the layout',
    load: async (): Promise<string> => (await import('./layout.md?raw')).default,
  }],
})
