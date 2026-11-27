import source from '../docs/performance.md?raw'
import framesUrl from '../experiments/production-forces/package-timings.json?url&no-inline'
import drawingUrl from '../experiments/production-forces/draw-timings.json?url&no-inline'
import rasterUrl from '../experiments/production-forces/link-raster-timings.json?url&no-inline'
import { renderMarkdown } from './markdown'
import { formatMs, timeCeiling } from './performance-chart-scale'
import { renderWidthPlot } from './performance-width-plot'
import './performance-page.css'

type Engine = 'webgl' | 'webgpu'
type Stat = 'p50' | 'p95'
type Summary = { n: number; p50: number; p95: number }
type Session = { engine: Engine; workload: string; summary: Record<string, Summary> }
type Report = { workloads: Array<{ id: string; title: string }>; runs: Session[] }
type LinkCase = { dpr: number; widthScale: number }
type LinkReport = { cases: LinkCase[]; runs: Array<LinkCase & { engine: Engine; summary: Summary }> }
type Row = { workload: string; webgl: number | null; webgpu: number | null }

const engines = ['webgl', 'webgpu'] as const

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

function pairPlot (row: Row, maximum: number): HTMLElement {
  const scale = document.createElement('span')
  scale.className = 'perf-pair-scale'
  if (row.webgl !== null && row.webgpu !== null) {
    const gap = document.createElement('span')
    gap.className = 'perf-gap'
    gap.style.left = `${Math.min(row.webgl, row.webgpu) / maximum * 100}%`
    gap.style.width = `${Math.abs(row.webgl - row.webgpu) / maximum * 100}%`
    scale.append(gap)
  }
  for (const engine of engines) {
    const value = row[engine]
    if (value === null) continue
    const dot = document.createElement('span')
    dot.className = 'perf-dot'
    dot.dataset.engine = engine
    dot.style.left = `${value / maximum * 100}%`
    scale.append(dot)
  }
  return scale
}

function pairTable (caption: string, rows: Row[]): HTMLTableElement {
  const maximum = timeCeiling(rows.flatMap(row => [row.webgl, row.webgpu]))
  const table = document.createElement('table')
  table.className = 'perf-pairs'
  table.setAttribute('aria-label', `${caption} in milliseconds`)
  const head = table.createTHead().insertRow()
  const graphHeader = document.createElement('th')
  graphHeader.scope = 'col'
  graphHeader.textContent = 'Graph'
  head.append(graphHeader)
  const axisCell = document.createElement('th')
  axisCell.scope = 'col'
  axisCell.className = 'perf-plot-cell'
  axisCell.setAttribute('aria-hidden', 'true')
  const axis = document.createElement('span')
  axis.className = 'perf-pair-axis'
  for (const tick of ['0', `${formatMs(maximum)} ms`]) {
    const label = document.createElement('span')
    label.textContent = tick
    axis.append(label)
  }
  axisCell.append(axis)
  head.append(axisCell)
  for (const engine of engines) {
    const key = document.createElement('th')
    key.scope = 'col'
    key.className = `perf-key perf-key-${engine}`
    key.textContent = engine === 'webgl' ? 'WebGL' : 'WebGPU'
    head.append(key)
  }
  const body = table.createTBody()
  for (const row of rows) {
    const tr = body.insertRow()
    const name = document.createElement('th')
    name.scope = 'row'
    name.textContent = row.workload
    tr.append(name)
    const plot = tr.insertCell()
    plot.className = 'perf-plot-cell'
    plot.setAttribute('aria-hidden', 'true')
    plot.append(pairPlot(row, maximum))
    for (const engine of engines) {
      const value = row[engine]
      const cell = tr.insertCell()
      cell.className = 'perf-time'
      cell.dataset.engine = engine
      cell.textContent = value === null ? 'No pair' : formatMs(value)
    }
  }
  return table
}

function workloadRows (report: Report, metric: string, stat: Stat): Row[] {
  return report.workloads.map(({ id, title }) => {
    const entries = report.runs.filter(run => run.workload === id)
    const mean = (engine: Engine): number | null => pairedMean(entries.filter(s => s.engine === engine).map(s => s.summary[metric]), stat)
    return { workload: title, webgl: mean('webgl'), webgpu: mean('webgpu') }
  })
}

function workloadChart (slot: HTMLElement, report: Report, name: string, options: Record<string, string>, stat: () => Stat): () => void {
  const picker = field(name, options)
  const input = picker.querySelector('select')!
  const region = document.createElement('div')
  const update = (): void => {
    region.replaceChildren(pairTable(options[input.value], workloadRows(report, input.value, stat())))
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
            return { dpr, widthScale, webgl: mean('webgl'), webgpu: mean('webgpu') }
          })
          slot.replaceChildren(renderWidthPlot(rows))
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
