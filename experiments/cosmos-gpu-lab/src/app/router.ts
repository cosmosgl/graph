export type AppRoute =
  | { kind: 'home' }
  | { kind: 'roadmap'; section?: string }
  | { kind: 'production-audit' }
  | { kind: 'feature-inventory-bookmark'; section: string | null }
  | { kind: 'performance'; section?: string }
  | { kind: 'numerical-research' }
  | { kind: 'concept'; conceptId: string }
  | { kind: 'experiment'; experimentId: string }

export function currentSection (): string | null {
  return new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('section')
}

export function articleSectionId (pageId: string, section?: string): string {
  return `doc-${pageId}${section ? `-${section}` : ''}`
}

export function conceptHref (conceptId: string): string {
  return `#/concepts/${encodeURIComponent(conceptId)}`
}

export function experimentHref (experimentId: string, pageId?: string, section?: string): string {
  const root = `#/${encodeURIComponent(experimentId)}`
  return pageId ? `${root}?section=${encodeURIComponent(articleSectionId(pageId, section))}` : root
}

export function experimentSectionHref (experimentId: string, section?: string | null): string {
  return section ? `${experimentHref(experimentId)}?section=${encodeURIComponent(section)}` : experimentHref(experimentId)
}

export function roadmapHref (section?: string): string {
  return section ? `#/roadmap?section=${encodeURIComponent(section)}` : '#/roadmap'
}

const roadmapSectionRedirects = new Map([
  ['how-to-read-coverage', 'feature-coverage'],
  ['completed-in-the-lab', 'completed-checkpoints'],
  ['future-directions', 'what-remains'],
  ['optional-postprocessing-package', 'what-remains'],
  ['named-shader-hooks-and-external-effect-packages', 'what-remains'],
  ['current-focus', 'what-remains'],
  ['production-graph-api', 'porting-guide'],
  ['how-to-port-a-module', 'port-the-public-behavior'],
  ['run-the-same-story-twice', 'replay-the-same-scene-and-gesture'],
  ['draw-and-step-a-real-webgpu-graph', 'verify-the-installed-packages'],
  ['move-the-feature-stories-onto-webgpu', 'replay-the-same-scene-and-gesture'],
  ['compare-the-built-packages-in-the-lab', 'replay-the-same-scene-and-gesture'],
  ['qualify-and-release-the-replacement', 'verify-the-installed-packages'],
  ['working-candidate-and-remaining-release-checks', 'recorded-qualification'],
  ['local-qualification', 'recorded-qualification'],
])

export function readRoute (): AppRoute {
  const segments = window.location.hash
    .split('?')[0]
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)

  if (segments.length === 0) return { kind: 'home' }
  if (segments[0] === 'feature-inventory') return { kind: 'feature-inventory-bookmark', section: currentSection() }
  if (segments[0] === 'roadmap') {
    const section = currentSection() ?? undefined
    const destination = section && roadmapSectionRedirects.get(section)
    if (destination) {
      window.history.replaceState(window.history.state, '', roadmapHref(destination))
      return { kind: 'roadmap', section: destination }
    }
    return { kind: 'roadmap', section }
  }
  if (segments[0] === 'performance') return { kind: 'performance', section: currentSection() ?? undefined }
  if (segments[0] === 'production-audit') return { kind: 'production-audit' }
  // Send bookmarks to the retired Validation workflow to the comparison they describe.
  if (segments[0] === 'validation-workflow') {
    const oldSection = currentSection()
    if (oldSection === 'performance-against-production-webgl') {
      window.history.replaceState(window.history.state, '', '#/performance?section=measurements')
      return { kind: 'performance', section: 'measurements' }
    }
    const section = oldSection === 'first-migration-rules' || oldSection === 'drawing-and-picking'
      ? 'replay-the-same-scene-and-gesture'
      : 'verify-the-installed-packages'
    window.history.replaceState(window.history.state, '', roadmapHref(section))
    return { kind: 'roadmap', section }
  }
  if (segments[0] === 'numerical-research') return { kind: 'numerical-research' }
  // Send bookmarks to the retired glossary to the relevant Lab reference.
  if (segments[0] === 'vocabulary') {
    if (segments[1] === 'ulp') {
      window.history.replaceState(window.history.state, '', experimentHref('neighborhood-forces', 'precision'))
      return { kind: 'experiment', experimentId: 'neighborhood-forces' }
    }
    if (segments[1] === 'reduction') {
      window.history.replaceState(window.history.state, '', conceptHref('reduction'))
      return { kind: 'concept', conceptId: 'reduction' }
    }
  }
  // Send other bookmarks to retired reference pages to the experiment catalog.
  if (['learn', 'architecture', 'vocabulary'].includes(segments[0])) {
    window.history.replaceState(window.history.state, '', '#/?section=experiment-catalog')
    return { kind: 'home' }
  }
  if (segments[0] === 'concepts' && segments[1]) {
    return { kind: 'concept', conceptId: decodeURIComponent(segments[1]) }
  }

  const experimentId = decodeURIComponent(segments.join('/'))
  const bookmark = currentSection() ?? ''
  if (experimentId === 'viewer-comparison' && /^doc-(?:migration-results|migration-benchmark|performance-audit)(?:-|$)/.test(bookmark)) {
    if (bookmark === 'doc-migration-results-youtube-capacity' || bookmark === 'doc-migration-results-results-at-262-144-points') {
      window.history.replaceState(window.history.state, '', experimentSectionHref('youtube-network', 'try-friendships-262k'))
      return { kind: 'experiment', experimentId: 'youtube-network' }
    }
    if (/^doc-migration-results-(?:youtube-|box-selection-at-one-million-points$)/.test(bookmark)) {
      window.history.replaceState(window.history.state, '', experimentHref('production-graph-api', 'youtube-selection'))
      return { kind: 'experiment', experimentId: 'production-graph-api' }
    }
    if (/^doc-migration-results-(?:dense-communities|hub-communities)(?:-|$)/.test(bookmark)) {
      window.history.replaceState(window.history.state, '', experimentHref('production-forces', 'scale-timing'))
      return { kind: 'experiment', experimentId: 'production-forces' }
    }
    const section = bookmark.startsWith('doc-migration-results') ? 'frames' : 'measurements'
    window.history.replaceState(window.history.state, '', `#/performance?section=${section}`)
    return { kind: 'performance', section }
  }
  const timingBookmark = experimentId === 'production-forces' && /^doc-(package|draw)-timings(?:-|$)/.exec(bookmark)
  if (timingBookmark) {
    const section = /measures|measurements/.test(bookmark) ? 'measurements' : timingBookmark[1] === 'package' ? 'frames' : 'drawing'
    window.history.replaceState(window.history.state, '', `#/performance?section=${section}`)
    return { kind: 'performance', section }
  }
  if (experimentId === 'integrated-webgpu' && ['run-results', 'run-diagnostics'].includes(currentSection() ?? '')) {
    return { kind: 'experiment', experimentId: 'integrated-webgpu-benchmarks' }
  }
  // Preserve bookmarks to the selection case and its evidence from before the split.
  if (experimentId === 'integrated-webgpu' && /^(?:(?:try|finding)-shape-selection$|doc-selection(?:-|$))/.test(currentSection() ?? '')) {
    return { kind: 'experiment', experimentId: 'selection' }
  }
  return { kind: 'experiment', experimentId }
}
