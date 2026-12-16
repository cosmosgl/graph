import { formatMs, timeCeiling } from './performance-chart-scale'
import { headingSlug } from './sections'

type Highlight = {
  title: string;
  condition: string;
  medians: readonly [number | null, number | null];
  series?: 'engines' | 'phases' | 'collision';
}

const series = {
  engines: [['WebGL', 'webgl'], ['WebGPU', 'webgpu']],
  phases: [['First step', 'first'], ['Ticks 2–8', 'later']],
  collision: [['Collision off', 'webgpu'], ['Collision on', 'webgpu']],
} as const

export function renderOverview (highlights: Highlight[]): HTMLElement {
  const nav = document.createElement('nav')
  nav.className = 'perf-overview'
  nav.setAttribute('aria-label', 'Benchmark highlights and links to the full results')
  for (const highlight of highlights) {
    const link = document.createElement('a')
    link.href = `#${headingSlug(highlight.title)}`
    const title = document.createElement('strong')
    title.textContent = highlight.title
    const condition = document.createElement('span')
    condition.className = 'perf-overview-condition'
    condition.textContent = highlight.condition
    link.append(title, condition)

    const maximum = timeCeiling(highlight.medians)
    for (const [index, [label, tone]] of series[highlight.series ?? 'engines'].entries()) {
      const value = highlight.medians[index]
      const row = document.createElement('span')
      row.className = 'perf-overview-reading'
      row.dataset.series = tone
      const name = document.createElement('span')
      name.textContent = label
      const track = document.createElement('span')
      track.setAttribute('aria-hidden', 'true')
      if (value !== null) {
        const fill = document.createElement('span')
        fill.className = 'perf-overview-bar'
        fill.style.width = `${value / maximum * 100}%`
        track.append(fill)
      }
      const reading = document.createElement('span')
      reading.textContent = value === null ? 'No pair' : `${formatMs(value)} ms`
      row.append(name, track, reading)
      link.append(row)
    }
    const scale = document.createElement('small')
    scale.textContent = `0–${formatMs(maximum)} ms`
    link.append(scale)
    nav.append(link)
  }
  return nav
}
