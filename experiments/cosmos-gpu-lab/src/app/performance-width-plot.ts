import { formatMs, timeCeiling } from './performance-chart-scale'
import './performance-width-plot.css'

type WidthRow = { dpr: number; widthScale: number; webgl: number | null; webgpu: number | null }
const engines = ['webgl', 'webgpu'] as const
const engineNames = { webgl: 'WebGL', webgpu: 'WebGPU' }
const svgNamespace = 'http://www.w3.org/2000/svg'

function span (className: string, text = ''): HTMLSpanElement {
  const node = document.createElement('span')
  node.className = className
  node.textContent = text
  return node
}

function readings (rows: readonly WidthRow[], dpr: number): HTMLElement {
  const alternative = document.createElement('div')
  alternative.className = 'visually-hidden'
  const table = document.createElement('table')
  table.setAttribute('aria-label', `Link draw time in milliseconds at ${dpr}× pixel ratio`)
  const head = table.createTHead().insertRow()
  for (const title of ['Link width', 'WebGL (ms)', 'WebGPU (ms)']) {
    const th = document.createElement('th')
    th.scope = 'col'
    th.textContent = title
    head.append(th)
  }
  const body = table.createTBody()
  for (const row of rows) {
    const tr = body.insertRow()
    const width = document.createElement('th')
    width.scope = 'row'
    width.textContent = `${row.widthScale}×`
    tr.append(width)
    for (const engine of engines) {
      const value = row[engine]
      tr.insertCell().textContent = value === null ? 'No pair' : formatMs(value)
    }
  }
  alternative.append(table)
  return alternative
}

function widthPanel (dpr: number, rows: readonly WidthRow[], maximum: number): HTMLElement {
  const panel = document.createElement('figure')
  panel.className = 'performance-width-panel'
  panel.dataset.dpr = String(dpr)
  panel.dataset.axisMax = String(maximum)
  const caption = document.createElement('figcaption')
  caption.textContent = `${dpr}× pixel ratio`
  const field = document.createElement('div')
  field.className = 'performance-width-field'
  field.setAttribute('aria-hidden', 'true')
  const paths = document.createElementNS(svgNamespace, 'svg')
  paths.setAttribute('viewBox', '0 0 100 100')
  paths.setAttribute('preserveAspectRatio', 'none')
  field.append(paths,
    span('performance-width-ceiling', `${formatMs(maximum)} ms`),
    span('performance-width-zero', '0')
  )
  const minWidth = rows[0].widthScale
  const range = rows[rows.length - 1].widthScale - minWidth
  const xAt = (width: number): number => range ? (width - minWidth) / range * 100 : 50
  const missing: string[] = []
  for (const row of rows) {
    const tick = span('performance-width-tick', `${row.widthScale}×`)
    tick.style.left = `${xAt(row.widthScale)}%`
    field.append(tick)
  }
  for (const engine of engines) {
    let path = ''
    let connected = false
    for (const row of rows) {
      const value = row[engine]
      if (value === null) {
        missing.push(`${engineNames[engine]} at ${row.widthScale}× width`)
        connected = false
        continue
      }
      const x = xAt(row.widthScale)
      const y = value / maximum * 100
      path += `${connected ? 'L' : 'M'}${x} ${100 - y} `
      connected = true
      const marker = span('performance-width-marker')
      marker.dataset.engine = engine
      marker.dataset.width = String(row.widthScale)
      marker.dataset.ms = String(value)
      marker.style.left = `${x}%`
      marker.style.bottom = `${y}%`
      const other = row[engine === 'webgl' ? 'webgpu' : 'webgl']
      const above = other === null || value > other || (value === other && engine === 'webgl')
      const label = span('performance-width-value', formatMs(value))
      label.dataset.side = above ? 'above' : 'below'
      marker.append(label)
      field.append(marker)
    }
    const line = document.createElementNS(svgNamespace, 'path')
    line.dataset.engine = engine
    line.setAttribute('d', path.trim())
    line.setAttribute('vector-effect', 'non-scaling-stroke')
    paths.append(line)
  }
  panel.append(caption, field, readings(rows, dpr))
  if (missing.length) {
    const note = document.createElement('small')
    note.className = 'performance-width-missing'
    note.setAttribute('aria-hidden', 'true')
    note.textContent = `No pair for ${missing.join(', ')}.`
    panel.append(note)
  }
  return panel
}

export function renderWidthPlot (rows: readonly WidthRow[]): HTMLElement {
  const group = document.createElement('div')
  group.className = 'performance-width-plots'
  if (!rows.length) {
    group.textContent = 'No link-width measurements.'
    return group
  }
  const widths = [...new Set(rows.map(row => row.widthScale))].sort((a, b) => a - b)
  const ratios = [...new Set(rows.map(row => row.dpr))].sort((a, b) => a - b)
  const maximum = timeCeiling(rows.flatMap(row => [row.webgl, row.webgpu]))
  for (const dpr of ratios) {
    const samples = widths.map(widthScale => rows.find(row => row.dpr === dpr && row.widthScale === widthScale) ??
      { dpr, widthScale, webgl: null, webgpu: null })
    group.append(widthPanel(dpr, samples, maximum))
  }
  const legend = document.createElement('div')
  legend.className = 'performance-width-legend'
  legend.append('Link width (× default)')
  for (const engine of engines) {
    legend.append(span(`perf-key perf-key-${engine}`, engineNames[engine]))
  }
  group.append(legend)
  return group
}
