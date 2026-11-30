import type { ExperimentCase } from '../../runtime/experiment'

export const cases: ExperimentCase[] = [{
  id: 'compare-viewers',
  title: 'Compare clicks and drags in WebGL and WebGPU',
  kind: 'compare',
  question: 'Does each viewer highlight the same point on the 34-point Karate Club graph?',
  description: 'Production WebGL and the Lab WebGPU prototype both start with the same 34-point Karate Club graph.',
  reference: 'Production WebGL with the same graph data, point styles and link styles.',
  acceptance: 'The live views are for exploration. Separate recorded checks cover frame intervals, picking and fixed-position pixels.',
  recorded: {
    conclusion: 'Point clicks and drags worked in both panels. Applying production’s short-link opacity in the candidate ' +
      'cleared all 557 original interior color failures across the two frozen styles.',
    date: '18–19 November 2026',
    environment: 'Apple M3; visible Chromium 157; production WebGL and experimental WebGPU.',
    scope: '34 points and 78 links, point interaction checks and two fixed-position color styles.',
    limits: 'The color result covers one device and two fresh styles. An earlier slow response to a click remains unexplained.',
    evidence: [
      { label: 'Link-color evidence', page: 'link-color-evidence' },
      { label: 'Recorded prototype benchmark results', page: 'migration-results' },
      { label: 'Graph comparison findings', page: 'findings' },
      { label: 'Historical comparison method', page: 'method' },
    ],
  },
}, {
  id: 'diagnostics',
  title: 'Replay prototype diagnostics',
  kind: 'compare',
  question: 'How did the prototype compare with production WebGL in the original paint and interaction checks?',
  description: 'Replay the original same-geometry paint, update and host-driven frame checks, and export the results.',
  reference: 'The workspace WebGL Graph and the Lab WebGPU prototype on the original fixtures.',
  acceptance: 'Compare the reported pixels and point IDs with the historical method and its declared limits.',
  evidence: [{ label: 'Historical comparison method', page: 'method' }],
  recorded: null,
}, {
  id: 'link-color-evidence',
  title: 'Investigate link-color differences',
  kind: 'recorded',
  question: 'What caused the original interior link colors to differ?',
  description: 'Frozen draws isolate individual links and check how projected length affects opacity.',
  reference: 'The production renderer and experimental renderer using the same frozen positions, camera and styles.',
  acceptance: 'Exact interior IDs and the existing 2/255 interior color tolerance; geometric edge pixels are evaluated separately.',
  recorded: {
    conclusion: 'WebGL boosted opacity on short links. The candidate matched every interior RGBA byte after applying the same rule.',
    date: '19 November 2026',
    environment: 'Apple M3, native Chrome 157; production WebGL and experimental WebGPU.',
    scope: 'Frozen Karate Club geometry and two styles, with point-only, link-only, smoothing and distance-opacity controls.',
    limits: 'Two styles at one camera on one GPU. Results for other adapters, styles and moving layouts are still open.',
    evidence: [{ label: 'Link-color evidence', page: 'link-color-evidence' }],
    charts: [{
      title: 'The short-link rule cleared the interior color mismatches',
      context: 'Mismatched interior pixels across two frozen Karate Club styles',
      unit: 'pixels',
      bars: [['Original candidate', 557], ['With opacity rule', 0]],
    }],
  },
}]
