import source from '../docs/roadmap.md?raw'
import { coverage, renderCoverage } from './coverage'
import { renderMarkdown } from './markdown'
import { migrationFocus, research } from './research'
import { experimentHref, roadmapHref } from './router'

function renderCurrentFocus (host: HTMLElement): void {
  const id = migrationFocus.experiment
  const focus = research[id]
  host.className = 'migration-focus'
  host.innerHTML = `<p class="migration-next">${focus.next}</p>
    <p>${focus.conclusion} <a href="${experimentHref(id, focus.evidence)}">Study findings</a></p>`
}

function addMigrationContents (article: HTMLElement): void {
  const parkedCount = article.querySelectorAll('#parked-investigations ~ ul > li').length
  const contents = document.createElement('nav')
  contents.className = 'migration-jumps migration-contents'
  contents.setAttribute('aria-label', 'On this page')
  contents.innerHTML = `<a href="${roadmapHref('feature-coverage')}">${coverage.length} features</a>
    <a href="${roadmapHref('parked-investigations')}">${parkedCount} parked investigations</a>`
  article.firstElementChild!.after(contents)
}

export function renderMigrationPage (host: HTMLElement): void {
  renderMarkdown(host, source, {}, {
    sectionNavigation: 'permalinks',
    examples: {
      migrationFocus: renderCurrentFocus,
      featureCoverage: renderCoverage,
    },
  })
  const article = host.querySelector('article')!
  for (const list of article.querySelectorAll('#what-remains + ul, #parked-investigations + p + ul')) list.setAttribute('role', 'list')
  addMigrationContents(article)
}
