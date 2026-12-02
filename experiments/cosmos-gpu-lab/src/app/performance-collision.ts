import { formatMs, pairedTiming, timeCeiling, type Summary, type Timing } from './performance-chart-scale'
import './performance-collision.css'

type Engine = 'webgpu' | 'webgl'
type Mode = 'off' | 'on'
type CollisionRun = { engine: string; mode: string; summary: Record<string, Summary> }
type Modes = Record<Mode, Timing>
type Step = { label: string } & Record<Engine, Modes>

const engines = ['webgpu', 'webgl'] as const
const names = { webgpu: 'WebGPU', webgl: 'WebGL' }
const modes = ['off', 'on'] as const

function readStep (runs: CollisionRun[], key: string, label: string): Step {
  const forEngine = (engine: Engine): Modes => {
    const sessions = runs.filter(run => run.engine === engine)
    const stats = (mode: Mode): Timing => pairedTiming(sessions.filter(run => run.mode === mode).map(run => run.summary[key]))
    return { off: stats('off'), on: stats('on') }
  }
  return { label, webgl: forEngine('webgl'), webgpu: forEngine('webgpu') }
}

function differenceLabel (difference: number): string {
  if (difference === 0) return 'Same median with collision on and off'
  const rounded = Math.round(Math.abs(difference)) || '<1'
  return `${rounded} ms ${difference > 0 ? 'longer' : 'shorter'} with collision`
}

function barTrack (value: number | null, maximum: number, className: string): HTMLSpanElement {
  const track = document.createElement('span')
  track.className = className
  track.setAttribute('aria-hidden', 'true')
  if (value !== null) {
    const bar = document.createElement('span')
    bar.className = 'collision-bar-fill'
    bar.style.width = `${value / maximum * 100}%`
    track.append(bar)
  }
  return track
}

function barGroup (engine: Engine, later: Modes, maximum: number): HTMLElement {
  const group = document.createElement('div')
  group.className = 'collision-bar-group'
  group.dataset.engine = engine
  group.setAttribute('role', 'group')
  group.setAttribute('aria-label', names[engine])
  const heading = document.createElement('div')
  heading.className = 'collision-bar-heading'
  const name = document.createElement('strong')
  name.textContent = names[engine]
  heading.append(name)
  if (later.on.p50 !== null && later.off.p50 !== null) {
    heading.append(` ${differenceLabel(later.on.p50 - later.off.p50)}`)
  }
  group.append(heading)
  for (const mode of modes) {
    const value = later[mode].p50
    const row = document.createElement('div')
    row.className = 'collision-bar-row'
    const label = document.createElement('span')
    label.textContent = `Collision ${mode}`
    const duration = document.createElement('span')
    duration.textContent = value === null ? 'No pair' : `${Math.round(value)} ms`
    row.append(label, barTrack(value, maximum, 'collision-bar-track'), duration)
    group.append(row)
  }
  return group
}

function comparisonTable (mode: Mode, steps: Step[], maximum: number): HTMLTableElement {
  const table = document.createElement('table')
  table.createCaption().textContent = `Collision ${mode}`
  table.createTHead().innerHTML = '<tr><th scope="col">Step</th><th scope="col">Engine</th><th scope="col">Median (ms)</th><th scope="col">P95 (ms)</th></tr>'
  for (const step of steps) {
    const body = table.createTBody()
    const label = document.createElement('th')
    label.scope = 'rowgroup'
    label.rowSpan = engines.length
    label.textContent = step.label
    for (const engine of ['webgl', 'webgpu'] as const) {
      const row = body.insertRow()
      row.dataset.engine = engine
      if (row.sectionRowIndex === 0) row.append(label)
      const name = document.createElement('th')
      name.scope = 'row'
      name.textContent = names[engine]
      row.append(name)
      for (const value of [step[engine][mode].p50, step[engine][mode].p95]) {
        const reading = document.createElement('span')
        reading.className = 'collision-step-reading'
        const duration = document.createElement('span')
        duration.textContent = value === null ? 'No pair' : formatMs(value)
        reading.append(barTrack(value, maximum, 'collision-mini-track'), duration)
        row.insertCell().append(reading)
      }
    }
  }
  return table
}

export function renderCollision (runs: CollisionRun[]): HTMLElement {
  const later = readStep(runs, 'later', '2–8 pooled')
  const maximum = timeCeiling(engines.flatMap(engine => modes.map(mode => later[engine][mode].p50)))
  const section = document.createElement('div')
  const figure = document.createElement('figure')
  figure.className = 'collision-step-chart'
  figure.dataset.axisMax = String(maximum)
  const caption = document.createElement('figcaption')
  caption.textContent = 'Median whole-step time, steps 2–8 after reset (rounded to milliseconds)'
  const axis = document.createElement('div')
  axis.className = 'collision-bar-axis'
  axis.setAttribute('aria-hidden', 'true')
  const scale = document.createElement('div')
  for (let index = 0; index < 4; index++) {
    const tick = document.createElement('span')
    tick.style.left = `${index / 3 * 100}%`
    tick.textContent = `${formatMs(index / 3 * maximum)}${index === 3 ? ' ms' : ''}`
    scale.append(tick)
  }
  axis.append(scale)
  figure.append(caption, axis)
  for (const engine of engines) figure.append(barGroup(engine, later[engine], maximum))

  const steps = Array.from({ length: 8 }, (_, i) => readStep(runs, `tick${i + 1}`, String(i + 1)))
  steps.push(later)
  const timings = steps.flatMap(step => [step.webgl.off, step.webgpu.off, step.webgl.on, step.webgpu.on])
  const detailMaximum = timeCeiling(timings.flatMap(({ p50, p95 }) => [p50, p95]))
  const comparison = document.createElement('section')
  comparison.className = 'collision-step-comparison'
  comparison.dataset.axisMax = String(detailMaximum)
  const title = document.createElement('h3')
  title.textContent = 'Compare engines at each step'
  const note = document.createElement('p')
  note.textContent = `Million-point hub graph · All median and P95 bars below share a 0–${formatMs(detailMaximum)} ms scale.`
  const panels = document.createElement('div')
  panels.className = 'collision-mode-panels'
  for (const mode of modes) panels.append(comparisonTable(mode, steps, detailMaximum))
  comparison.append(title, note, panels)
  section.append(figure, comparison)
  return section
}
