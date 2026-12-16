import source from '../docs/roadmap.md?raw'
import { coverage, renderCoverage } from './coverage'
import { renderMarkdown } from './markdown'
import { roadmapHref } from './router'

function addMigrationContents (article: HTMLElement): void {
  const parked = article.querySelector('#parked-investigations + ul')
  parked?.setAttribute('role', 'list')
  const parkedCount = parked?.children.length ?? 0
  const contents = document.createElement('nav')
  contents.className = 'migration-jumps migration-contents'
  contents.setAttribute('aria-label', 'On this page')
  contents.innerHTML = `<a href="${roadmapHref('feature-coverage')}">${coverage.length} features</a>
    <a href="${roadmapHref('parked-investigations')}">${parkedCount} parked investigations</a>`
  article.querySelector('#porting-guide')?.before(contents)
}

export function renderMigrationPage (host: HTMLElement): void {
  renderMarkdown(host, source, {}, {
    sectionNavigation: 'permalinks',
    examples: { featureCoverage: renderCoverage },
  })
  addMigrationContents(host.querySelector('article')!)
}
