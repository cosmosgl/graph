import { renderResultChart, type ResultChart } from '../../runtime/result-chart'
import framesUrl from './package-timings.json?url&no-inline'
import drawUrl from './draw-timings.json?url&no-inline'
import './package-timings.css'

type Engine = 'webgl' | 'webgpu'
type Statistic = 'p50' | 'p95'
type Metric = 'draw' | 'step' | 'stepAndDraw' | 'movingCompleted' | 'moving' | 'emptyFence' | 'points' | 'links' | 'both' | 'owned'
type Summary = { n: number; p50: number | null; p95: number | null }
type Session = { workload: string; engine: Engine; block: number; summary: Partial<Record<Metric, Summary>> }
type Workload = { id: string; title: string; points: number; links: number; description: string; checks: string[] }
type PackageTimingReport = {
  date: string;
  browser: string;
  device: string;
  workloads: Workload[];
  runs: Session[];
}
type TimingStudy = {
  url: string;
  filename: string;
  modes: readonly (readonly [Metric, string, string])[];
  diagnostics: readonly (readonly [Metric, string])[];
  overview?: (report: PackageTimingReport) => HTMLElement;
}

const engines = ['webgl', 'webgpu'] as const
const names = { webgl: 'WebGL', webgpu: 'WebGPU' }
const integer = new Intl.NumberFormat('en-US')
const milliseconds = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const formatMs = (value: number): string => milliseconds.format(value)

function element<K extends keyof HTMLElementTagNameMap> (tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function select (label: string, options: readonly (readonly [string, string])[]): [HTMLLabelElement, HTMLSelectElement] {
  const field = element('label', label)
  const input = element('select')
  input.setAttribute('aria-label', label)
  for (const [value, text] of options) input.add(new Option(text, value))
  field.append(input)
  return [field, input]
}

function samples (session: Session | undefined, metric: Metric, stat: Statistic): { n: number; value: number } | undefined {
  const summary = session?.summary[metric]
  const value = summary?.[stat]
  if (!summary || summary.n < 1 || typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return { n: summary.n, value }
}

function chartBar (sessions: Session[], engine: Engine, metric: Metric, stat: Statistic): ResultChart['bars'][number] {
  const values = sessions.filter(session => session.engine === engine)
    .flatMap(session => samples(session, metric, stat)?.value ?? []).sort((a, b) => a - b)
  if (values.length < 2) return [names[engine], values[0] ?? null]
  return [names[engine], [values[0], values[values.length - 1]]]
}

function movingOverview (report: PackageTimingReport): HTMLTableElement {
  const table = element('table')
  table.className = 'package-timing-overview'
  table.append(element('caption', 'Normal moving frames · mean of the two session medians'))
  const header = table.createTHead().insertRow()
  for (const title of ['Workload', 'WebGL (ms)', 'WebGPU (ms)']) {
    const cell = element('th', title); cell.scope = 'col'; header.append(cell)
  }
  const body = table.createTBody()
  for (const workload of report.workloads) {
    const row = body.insertRow()
    const name = element('th', workload.title); name.scope = 'row'; row.append(name)
    for (const engine of engines) {
      const sessions = report.runs.filter(session => session.workload === workload.id && session.engine === engine)
      const first = samples(sessions.find(session => session.block === 1), 'movingCompleted', 'p50')
      const second = samples(sessions.find(session => session.block === 2), 'movingCompleted', 'p50')
      row.insertCell().textContent = first && second ? formatMs((first.value + second.value) / 2) : 'No paired estimate'
    }
  }
  return table
}

function orderTable (sessions: Session[], stat: Statistic, study: TimingStudy): HTMLElement {
  const table = element('table')
  table.append(element('caption', `Session ${stat} in ms and sample count (n)`))
  const header = table.createTHead().insertRow()
  for (const text of ['Mode', 'First engine in pair', 'WebGL', 'WebGPU']) {
    const cell = element('th', text); cell.scope = 'col'; header.append(cell)
  }
  const body = table.createTBody()
  for (const [key, title] of [...study.modes, ...study.diagnostics]) {
    for (const block of [1, 2]) {
      const row = body.insertRow()
      if (block === 1) {
        const name = element('th', title); name.rowSpan = 2; row.append(name)
      }
      row.insertCell().textContent = block === 1 ? 'WebGL' : 'WebGPU'
      for (const engine of engines) {
        const reading = samples(sessions.find(session => session.engine === engine && session.block === block), key, stat)
        row.insertCell().textContent = reading ? `${formatMs(reading.value)} (n=${reading.n})` : 'No samples'
      }
    }
  }
  const region = element('div'); region.className = 'package-timing-orders'; region.tabIndex = 0
  region.setAttribute('role', 'region'); region.setAttribute('aria-label', 'Timing samples in both engine orders')
  region.append(table)
  return region
}

function list (values: string[]): HTMLUListElement {
  const items = element('ul')
  for (const text of values) items.append(element('li', text))
  return items
}

function renderReport (host: HTMLElement, report: PackageTimingReport, study: TimingStudy): void {
  host.replaceChildren()
  if (!report.workloads.length) {
    host.append(element('p', 'No recorded timing sessions are available.'))
    return
  }
  const provenance = element('p', [report.device, report.browser, report.date].filter(Boolean).join(' · '))
  const [workloadLabel, workloadSelect] = select('Workload', report.workloads.map(workload => [workload.id, workload.title]))
  const [statLabel, statSelect] = select('Statistic', [['p50', 'Median (p50)'], ['p95', '95th percentile (p95)']])
  const controls = element('div'); controls.className = 'scale-toolbar'; controls.append(workloadLabel, statLabel)
  const details = element('div')
  function update (): void {
    const workload = report.workloads.find(item => item.id === workloadSelect.value)!
    const stat = statSelect.value as Statistic
    const sessions = report.runs.filter(session => session.workload === workload.id)
    const maximum = Math.max(0, ...study.modes.flatMap(([key]) => sessions.map(session => samples(session, key, stat)?.value ?? 0)))
    const intro = element('p', `${integer.format(workload.points)} points · ${integer.format(workload.links)} links. ${workload.description}`)
    const caption = element('p', `Session ${stat} ranges in ms · all charts for this graph share a scale`)
    caption.className = 'result-chart-context'
    details.replaceChildren(intro, caption)
    for (const [key, title, context] of study.modes) {
      details.append(renderResultChart({
        title,
        context,
        unit: 'ms',
        scaleMax: maximum,
        formatValue: formatMs,
        bars: [chartBar(sessions, 'webgl', key, stat), chartBar(sessions, 'webgpu', key, stat)],
      }))
    }
    if (workload.checks.length) details.append(element('h4', 'Correctness checks'), list(workload.checks))
    details.append(orderTable(sessions, stat, study))
  }
  for (const input of [statSelect, workloadSelect]) input.addEventListener('change', update)
  host.append(provenance)
  if (study.overview) host.append(study.overview(report))
  host.append(controls, details)
  update()
  const evidence = element('a', 'Download timings, individual samples and package hashes (JSON)')
  evidence.href = study.url; evidence.download = study.filename
  host.append(evidence)
}

function loadTimings (host: HTMLElement, study: TimingStudy): void {
  host.classList.add('package-timings')
  host.textContent = 'Loading the recorded sessions…'
  fetch(study.url).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    renderReport(host, await response.json() as PackageTimingReport, study)
  }).catch((error: unknown) => {
    host.textContent = `Could not load the timing report. ${String(error)}`
  })
}

const frames: TimingStudy = {
  url: framesUrl,
  filename: 'cosmos-package-timings.json',
  modes: [
    ['draw', 'Draw only', 'One draw from the current positions.'],
    ['step', 'Step only', 'One simulation step without drawing.'],
    ['stepAndDraw', 'Step + draw', 'One simulation step and its draw, timed together.'],
    ['movingCompleted', 'Normal moving frames', 'Interval between observed completions while the graph runs.'],
  ],
  diagnostics: [['moving', 'Simulation callback interval'], ['emptyFence', 'Empty GPU completion wait']],
  overview: movingOverview,
}
const drawing: TimingStudy = {
  url: drawUrl,
  filename: 'cosmos-draw-timings.json',
  modes: [
    ['points', 'Points only', 'Draw the points in the host render pass.'],
    ['links', 'Links only', 'Draw the links in the same pass at the same camera.'],
    ['both', 'Points and links', 'Draw both layers together in one host pass.'],
  ],
  diagnostics: [['owned', 'Ordinary paused frame'], ['emptyFence', 'Empty GPU completion wait']],
}

export function renderPackageTimings (host: HTMLElement): void {
  loadTimings(host, frames)
}

export function renderDrawTimings (host: HTMLElement): void {
  loadTimings(host, drawing)
}
