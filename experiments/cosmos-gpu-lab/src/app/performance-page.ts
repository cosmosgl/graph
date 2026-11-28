import source from '../docs/performance.md?raw'
import framesUrl from '../experiments/production-forces/package-timings.json?url&no-inline'
import forcesUrl from '../experiments/production-forces/force-timings.json?url&no-inline'
import collisionUrl from '../experiments/production-forces/collision-timings.json?url&no-inline'
import drawingUrl from '../experiments/production-forces/draw-timings.json?url&no-inline'
import rasterUrl from '../experiments/production-forces/link-raster-timings.json?url&no-inline'
import { renderMarkdown } from './markdown'
import { formatMs, timeCeiling } from './performance-chart-scale'
import { renderWidthPlot } from './performance-width-plot'
import './performance-page.css'

type Engine = 'webgl' | 'webgpu'
type Stat = 'p50' | 'p95'
type Summary = { n: number; p50: number; p95: number }
type Session = { engine: Engine; summary: Record<string, Summary> }
type Report = { workloads: Array<{ id: string; title: string }>; runs: Array<Session & { workload: string }> }
type CollisionReport = { runs: Array<Session & { mode: 'off' | 'on' }> }
type LinkCase = { dpr: number; widthScale: number }
type LinkReport = { cases: LinkCase[]; runs: Array<LinkCase & { engine: Engine; summary: Summary }> }
type Row = { label: string; webgl: number | null; webgpu: number | null }

const engines = ['webgl', 'webgpu'] as const
const engineNames = { webgl: 'WebGL', webgpu: 'WebGPU' }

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

function groupedBars (caption: string, rows: Row[]): HTMLElement {
  const maximum = timeCeiling(rows.flatMap(row => [row.webgl, row.webgpu]))
  const chart = document.createElement('figure')
  chart.className = 'perf-bars'
  chart.dataset.axisMax = String(maximum)
  chart.setAttribute('aria-label', `${caption} in milliseconds`)

  const header = document.createElement('div')
  header.className = 'perf-bar-header'
  header.setAttribute('aria-hidden', 'true')
  const legend = document.createElement('div')
  legend.className = 'perf-bar-legend'
  for (const engine of engines) {
    const key = document.createElement('span')
    key.dataset.engine = engine
    key.textContent = engineNames[engine]
    legend.append(key)
  }
  const axis = document.createElement('div')
  axis.className = 'perf-bar-axis'
  for (const tick of ['0', `${formatMs(maximum)} ms`]) {
    const label = document.createElement('span')
    label.textContent = tick
    axis.append(label)
  }
  header.append(legend, axis)

  const groups = document.createElement('dl')
  for (const row of rows) {
    const group = document.createElement('div')
    group.className = 'perf-bar-group'
    const workload = document.createElement('dt')
    workload.textContent = row.label
    const bars = document.createElement('dd')
    for (const engine of engines) {
      const value = row[engine]
      const bar = document.createElement('div')
      bar.className = 'perf-bar-row'
      bar.dataset.engine = engine
      const name = document.createElement('span')
      name.className = 'visually-hidden'
      name.textContent = `${engineNames[engine]} `
      bar.append(name)
      if (value !== null) {
        const fill = document.createElement('span')
        fill.className = 'perf-bar-fill'
        fill.style.width = `${value / maximum * 100}%`
        bar.append(fill)
      }
      const time = document.createElement('span')
      time.className = 'perf-bar-value'
      time.textContent = value === null ? 'No pair' : `${formatMs(value)} ms`
      bar.append(time)
      bars.append(bar)
    }
    group.append(workload, bars)
    groups.append(group)
  }
  chart.append(header, groups)
  return chart
}

function timingRow (label: string, sessions: Session[], metric: string, stat: Stat): Row {
  const mean = (engine: Engine): number | null => pairedMean(sessions.filter(s => s.engine === engine).map(s => s.summary[metric]), stat)
  return { label, webgl: mean('webgl'), webgpu: mean('webgpu') }
}

function workloadRows (report: Report, metric: string, stat: Stat): Row[] {
  return report.workloads.map(({ id, title }) => timingRow(title, report.runs.filter(run => run.workload === id), metric, stat))
}

function selectedChart (slot: HTMLElement, name: string, options: Record<string, string>, rows: (value: string) => Row[]): () => void {
  const picker = field(name, options)
  const input = picker.querySelector('select')!
  const region = document.createElement('div')
  const update = (): void => {
    region.replaceChildren(groupedBars(options[input.value], rows(input.value)))
  }
  input.addEventListener('change', update)
  slot.append(picker, region)
  return update
}

export async function renderPerformancePage (host: HTMLElement): Promise<void> {
  const [frames, forces, collision, drawing, raster] = await Promise.all([
    readReport<Report>(framesUrl), readReport<Report>(forcesUrl), readReport<CollisionReport>(collisionUrl),
    readReport<Report>(drawingUrl), readReport<LinkReport>(rasterUrl),
  ])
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
        updates.push(selectedChart(slot, 'Frame measurement', {
          movingCompleted: 'Moving frame interval', step: 'Step only', draw: 'Draw only', stepAndDraw: 'Step and draw',
        }, metric => workloadRows(frames, metric, stat())))
        slot.prepend(statistic)
      },
      forces: slot => {
        const graphs = Object.fromEntries(forces.workloads.map(({ id, title }) => [id, title]))
        const settings = { normal: 'Normal settings', off: 'All strengths zero', repulsion: 'Repulsion only', springs: 'Link springs only' }
        updates.push(selectedChart(slot, 'Force benchmark graph', graphs, id => {
          const sessions = forces.runs.filter(run => run.workload === id)
          return Object.entries(settings).map(([metric, label]) => timingRow(label, sessions, metric, stat()))
        }))
      },
      collision: slot => {
        const steps = { tick1: 'Tick 1 after reset', later: 'Ticks 2–8' }
        const ticks = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`tick${i + 1}`, `Tick ${i + 1}`]))
        updates.push(selectedChart(slot, 'Simulation steps', { overview: 'First and later steps', ...ticks }, selected => {
          const phases = selected === 'overview' ? steps : { [selected]: ticks[selected] }
          return Object.entries(phases).flatMap(([metric, phase]) => (['off', 'on'] as const).map(mode =>
            timingRow(`${phase} · collision ${mode}`, collision.runs.filter(run => run.mode === mode), metric, stat())))
        }))
      },
      drawing: slot => {
        updates.push(selectedChart(slot, 'Draw', {
          both: 'Points and links', points: 'Points only', links: 'Links only', owned: 'Ordinary paused frame',
        }, metric => workloadRows(drawing, metric, stat())))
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
          ['Frames', framesUrl, 'package-timings'], ['Forces', forcesUrl, 'force-timings'],
          ['Collision', collisionUrl, 'collision-timings'], ['Drawing', drawingUrl, 'draw-timings'], ['Link width', rasterUrl, 'link-raster-timings'],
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
