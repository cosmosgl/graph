import { defineExperiment } from '../../runtime/experiment'
import { readStudyRecord } from '../../runtime/study-record'
import recordedSummary from './recorded-summary.json'
import { cases } from './cases'
export const experiment = defineExperiment({
  id: 'viewer-comparison',
  title: 'Graph interaction in WebGL and WebGPU',
  summary: 'Compare clicks and drags on the same small graph in the WebGL Graph package and the Lab WebGPU prototype.',
  tags: ['integration', 'rendering', 'interaction'],
  presentation: 'demo',
  headerContent: 'question-only',
  showCaseChooser: false,
  showPeerLinks: false,
  showRecordedSummary: false,
  initialEvidence: 'on-request',
  howItWorks: {
    title: 'What the pilot found',
    summary: 'Both viewers picked and dragged points in the recorded Karate Club checks. Matching WebGL’s short-link opacity ' +
      'cleared all 557 interior pixel mismatches across two fixed styles on Apple M3. ' +
      '[Link-color evidence](#/viewer-comparison?section=doc-link-color-evidence)\n\n' +
      'For current migration checks, [run the same application with both built Graph packages](#/production-graph-api).\n\n' +
      '[Replay prototype diagnostics](#/viewer-comparison?section=try-diagnostics)',
    relatedExperiments: ['production-graph-api'],
  },
  cases,
  study: {
    record: readStudyRecord(recordedSummary, 'viewer-comparison'),
    recipePage: 'agent-recipe',
  },
  create: async (host, caseId) => (await import('./view')).createView(host, caseId === 'diagnostics'),
  pages: [
    {
      kind: 'markdown',
      id: 'link-color-evidence',
      title: 'Link-color evidence',
      load: async (): Promise<string> => (await import('./link-color-evidence.md?raw')).default,
    },
    { kind: 'markdown', id: 'method', title: 'Historical comparison method', load: async (): Promise<string> => (await import('./method.md?raw')).default },
    { kind: 'markdown', id: 'findings', title: 'Graph comparison findings', load: async (): Promise<string> => (await import('./findings.md?raw')).default },
    {
      kind: 'markdown',
      id: 'agent-recipe',
      title: 'Reproduce with an agent',
      load: async (): Promise<string> => (await import('./agent-recipe.md?raw')).default,
    },
  ],
})
