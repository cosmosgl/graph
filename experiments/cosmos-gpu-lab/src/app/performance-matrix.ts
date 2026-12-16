import { formatMs, timeCeiling, type Timing } from './performance-chart-scale'
import './performance-matrix.css'

type MatrixRow = { label: string; cells: Array<readonly [Timing, Timing]> }

type MatrixOptions = {
  caption: string;
  columns: readonly string[];
  rows: readonly MatrixRow[];
  series?: 'engines' | 'phases';
  scale?: 'row' | 'shared';
}

const seriesNames = { engines: ['WebGL', 'WebGPU'], phases: ['First step', 'Ticks 2–8'] } as const
const fractionalMs = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

function reading (value: number | null, series: 'engines' | 'phases'): string {
  if (value === null) return 'No pair'
  if (series === 'phases' && value < 1) {
    return value > 0 && value < 0.005 ? '<0.01' : fractionalMs.format(value)
  }
  return formatMs(value)
}

function metricChart (
  workload: string, metric: string, pair: readonly [Timing, Timing], series: 'engines' | 'phases', maximum: number
): HTMLElement {
  const figure = document.createElement('figure')
  figure.className = 'perf-matrix-cell'
  const caption = document.createElement('figcaption')
  caption.textContent = metric
  const table = document.createElement('table')
  table.setAttribute('aria-label', `${workload}, ${metric} in milliseconds`)
  const head = table.createTHead().insertRow()
  for (const title of [series === 'engines' ? 'Engine' : 'Step', 'Median', 'P95']) {
    const th = document.createElement('th')
    th.scope = 'col'
    th.textContent = title
    head.append(th)
  }
  const body = table.createTBody()
  pair.forEach((timing, index) => {
    const row = body.insertRow()
    const label = document.createElement('th')
    label.scope = 'row'
    const seriesAndBar = document.createElement('span')
    seriesAndBar.className = 'perf-matrix-series'
    const name = document.createElement('span')
    name.textContent = seriesNames[series][index]
    const track = document.createElement('span')
    track.className = 'perf-matrix-track'
    track.setAttribute('aria-hidden', 'true')
    if (timing.p50 !== null) {
      const fill = document.createElement('span')
      fill.className = 'perf-matrix-fill'
      fill.style.width = `${timing.p50 / maximum * 100}%`
      track.append(fill)
    }
    seriesAndBar.append(name, track)
    label.append(seriesAndBar)
    row.append(label)
    row.insertCell().textContent = reading(timing.p50, series)
    row.insertCell().textContent = reading(timing.p95, series)
  })
  figure.append(caption, table)
  return figure
}

function medians (row: MatrixRow): Array<number | null> {
  return row.cells.flatMap(([first, second]) => [first.p50, second.p50])
}

export function renderTimingMatrix ({
  caption, columns, rows, series = 'engines', scale = 'shared',
}: MatrixOptions): HTMLElement {
  const matrix = document.createElement('figure')
  matrix.className = 'perf-matrix'
  matrix.dataset.series = series
  matrix.setAttribute('aria-label', caption)
  if (!rows.length || !columns.length) {
    matrix.textContent = 'No recorded measurements.'
    return matrix
  }
  matrix.style.setProperty('--perf-metric-count', String(columns.length))
  const sharedMaximum = scale === 'shared' ? timeCeiling(rows.flatMap(medians)) : undefined
  for (const row of rows) {
    const maximum = sharedMaximum ?? timeCeiling(medians(row))
    const group = document.createElement('section')
    group.className = 'perf-matrix-group'
    group.dataset.axisMax = String(maximum)
    const header = document.createElement('header')
    const title = document.createElement('h3')
    title.textContent = row.label
    const axis = document.createElement('span')
    axis.textContent = `Median bar scale 0–${formatMs(maximum)} ms`
    header.append(title, axis)
    const metrics = document.createElement('div')
    metrics.className = 'perf-matrix-metrics'
    row.cells.forEach((pair, index) => metrics.append(metricChart(row.label, columns[index], pair, series, maximum)))
    group.append(header, metrics)
    matrix.append(group)
  }
  return matrix
}
