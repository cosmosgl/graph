import source from '../docs/performance.md?raw'
import framesUrl from '../experiments/production-forces/package-timings.json?url&no-inline'
import drawingUrl from '../experiments/production-forces/draw-timings.json?url&no-inline'
import rasterUrl from '../experiments/production-forces/link-raster-timings.json?url&no-inline'
import { renderMarkdown } from './markdown'
import './performance-page.css'

type Engine = 'webgl' | 'webgpu'
type Stat = 'p50' | 'p95'
type Summary = { n: number; p50: number; p95: number }
type Session = { engine: Engine; workload: string; summary: Record<string, Summary> }
type Report = { workloads: Array<{ id: string; title: string }>; runs: Session[] }
type LinkCase = { dpr: number; widthScale: number }
type LinkReport = { cases: LinkCase[]; runs: Array<LinkCase & { engine: Engine; summary: Summary }> }
type Row = { labels: string[]; webgl: number | null; webgpu: number | null }

const engines = ['webgl', 'webgpu'] as const
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })

async function readReport<T> (url: string): Promise<T> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Could not load measured timings (HTTP ${response.status})`)
  return await response.json() as T
}

function field (name: string, choices: Record<string, string>): HTMLLabelElement {
  const label = document.createElement('label')
  label.append(name)
  const input = document.createElement('select')
  input.setAttribute('aria-label', name)
  for (const [value, title] of Object.entries(choices)) input.add(new Option(title, value))
  label.append(input)
  return label
}

function pairedMean (summaries: Summary[], stat: Stat): number | null {
  if (summaries.length !== 2 || !summaries.every(s => s?.n > 0 && Number.isFinite(s[stat]))) return null
  return (summaries[0][stat] + summaries[1][stat]) / 2
}

function chart (caption: string, columns: string[], rows: Row[]): HTMLTableElement {
  const table = document.createElement('table')
  table.className = 'performance-chart'
  table.setAttribute('aria-label', caption)
  const head = table.createTHead().insertRow()
  for (const name of [...columns, 'WebGL (ms)', 'WebGPU (ms)']) {
    const th = document.createElement('th'); th.scope = 'col'; th.textContent = name; head.append(th)
  }
  const maximum = Math.max(1, ...rows.flatMap(row => engines.map(engine => row[engine] ?? 0)))
  const body = table.createTBody()
  for (const row of rows) {
    const tr = body.insertRow()
    for (const text of row.labels) {
      const th = document.createElement('th'); th.scope = 'row'; th.textContent = text; tr.append(th)
    }
    for (const engine of engines) {
      const value = row[engine]
      const cell = tr.insertCell()
      cell.textContent = value === null ? 'No pair' : format.format(value)
      if (value === null) continue
      const track = document.createElement('span'); track.className = 'performance-track'; track.setAttribute('aria-hidden', 'true')
      const bar = document.createElement('i'); bar.className = engine; bar.style.width = `${value / maximum * 100}%`
      track.append(bar); cell.append(track)
    }
  }
  return table
}

function workloadRows (report: Report, metric: string, stat: Stat): Row[] {
  return report.workloads.map(({ id, title }) => {
    const entries = report.runs.filter(run => run.workload === id)
    const mean = (engine: Engine): number | null => pairedMean(entries.filter(s => s.engine === engine).map(s => s.summary[metric]), stat)
    return { labels: [title], webgl: mean('webgl'), webgpu: mean('webgpu') }
  })
}

function workloadChart (slot: HTMLElement, report: Report, name: string, options: Record<string, string>, stat: () => Stat): () => void {
  const picker = field(name, options)
  const input = picker.querySelector('select')!
  const region = document.createElement('div')
  const update = (): void => {
    region.replaceChildren(chart(options[input.value], ['Graph'], workloadRows(report, input.value, stat())))
  }
  input.addEventListener('change', update)
  slot.append(picker, region)
  return update
}

export async function renderPerformancePage (host: HTMLElement): Promise<void> {
  const [frames, drawing, raster] = await Promise.all([readReport<Report>(framesUrl), readReport<Report>(drawingUrl), readReport<LinkReport>(rasterUrl)])
  const statistic = field('Statistic', { p50: 'Median', p95: '95th percentile' })
  const input = statistic.querySelector('select')!
  const stat = (): Stat => input.value as Stat
  const updates: Array<() => void> = []
  renderMarkdown(host, source, {}, {
    sectionNavigation: 'permalinks',
    tables: false,
    linkTerms: false,
    examples: {
      frames: slot => {
        updates.push(workloadChart(slot, frames, 'Frame measurement', {
          movingCompleted: 'Moving frame interval', step: 'Step only', draw: 'Draw only', stepAndDraw: 'Step and draw',
        }, stat))
        slot.prepend(statistic)
      },
      drawing: slot => {
        updates.push(workloadChart(slot, drawing, 'Draw', {
          both: 'Points and links', points: 'Points only', links: 'Links only', owned: 'Ordinary paused frame',
        }, stat))
      },
      links: slot => {
        updates.push(() => {
          const rows = raster.cases.map(({ dpr, widthScale }) => {
            const matches = raster.runs.filter(run => run.dpr === dpr && run.widthScale === widthScale)
            const mean = (engine: Engine): number | null => pairedMean(matches.filter(r => r.engine === engine).map(r => r.summary), stat())
            return { labels: [`${dpr}×`, `${widthScale}×`], webgl: mean('webgl'), webgpu: mean('webgpu') }
          })
          slot.replaceChildren(chart('YouTube links by pixel ratio and link width', ['Pixel ratio', 'Link width'], rows))
        })
      },
      downloads: slot => {
        for (const [title, url, filename] of [
          ['Frames', framesUrl, 'package-timings'], ['Drawing', drawingUrl, 'draw-timings'], ['Link width', rasterUrl, 'link-raster-timings'],
        ]) {
          const link = document.createElement('a'); link.textContent = `${title} JSON`; link.href = url; link.download = `cosmos-${filename}.json`
          slot.append(link)
        }
      },
    },
  })
  for (const update of updates) update()
  input.addEventListener('change', () => { for (const update of updates) update() })
}
