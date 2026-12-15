/**
 * Explore the same 50,000-point graph in WebGL2 and WebGPU.
 * Switch renderers to preserve your edited layout and camera.
 * Choose “Compare both” to benchmark both renderers from the original layout.
 *
 * Each run starts from the same seeded layout and camera. The second pair
 * reverses the renderer order. Runs go WebGL2 → WebGPU → WebGPU → WebGL2.
 * Each run draws the fixed layout with all geometry, circles only, and links
 * only, without stepping the simulation. The second pair reverses that order.
 * Then it draws the full graph with one simulation step per frame.
 * Each draw workload and the force phase have 12 warm-up and 60 measured frames.
 * Both renderers check for GPU completion using the same posted-task loop.
 * Draw and step times include that wait. Force benchmark FPS includes
 * browser pacing and GPU waits after stepping and drawing.
 * Before timing, each pass samples 20 empty waits. Close draw or step times are
 * reported without a winner when either run pair falls within the sum of
 * the two renderers' worst 95th-percentile empty waits, with a 0.1 ms minimum.
 * The table averages the two run medians and the two run frame rates
 * for each renderer.
 */
import type { Device } from '@luma.gl/core'
import type { WebGLDevice } from '@luma.gl/core/webgl'
import { Graph, defaultConfigValues, getRgbaColor, type GraphConfig } from '@cosmos.gl/graph'
import { generateHyperbolicGraph } from '../utils'

const renderers = ['WebGL2', 'WebGPU'] as const
type Renderer = typeof renderers[number]
const drawWorkloads = [
  { id: 'full', label: 'Full graph', mask: { points: true, links: true } },
  { id: 'circles', label: 'Circles only', mask: { points: true, links: false } },
  { id: 'links', label: 'Links only', mask: { points: false, links: true } },
] as const
type DrawWorkload = typeof drawWorkloads[number]
type Viewport = [width: number, height: number]
type Display = { size: Viewport; pixelRatio: number; backing: Viewport }
type Camera = Parameters<Graph<boolean>['setViewTransform']>[0]
type LiveView = { camera: Camera; alpha: number }
type Snapshot = LiveView & { positions: Float32Array }
type ActiveGraph = { graph: Graph<boolean>; signal: AbortSignal; view?: LiveView }
type Metrics = { fps: number; tick: number; draw: Record<DrawWorkload['id'], number>; completionOverhead: number }
type Results = Record<Renderer, Metrics[]>

const warmupFrames = 12
const measuredFrames = 60
const calibrationWaits = 20

function nextFrame (signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise(resolve => {
    const finish = (): void => { signal.removeEventListener('abort', cancel); resolve() }
    const frame = requestAnimationFrame(finish)
    const cancel = (): void => { cancelAnimationFrame(frame); finish() }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function abortable<T> (work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort = (): void => {}
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = (): void => reject(signal.reason)
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      work.then(resolve, reject)
    })
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function completionCheck (device: Device): { ready: () => boolean; destroy: () => void } {
  device.submit()
  if (device.type === 'webgl') {
    // Luma's WebGL fence polls on a timer and keeps polling after loss or deletion.
    const { gl } = device as WebGLDevice
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    if (!sync) throw new Error('Could not create a WebGL fence.')
    gl.flush()
    return {
      ready: (): boolean => {
        const status = gl.clientWaitSync(sync, 0, 0)
        if (status === gl.TIMEOUT_EXPIRED) return false
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return true
        throw new Error('The WebGL fence wait failed.')
      },
      destroy: (): void => { gl.deleteSync(sync) },
    }
  }
  const fence = device.createFence()
  let ready = false
  let failure: { reason: unknown } | undefined
  fence.signaled.then(() => { ready = true }, reason => { failure = { reason } })
  return {
    ready: (): boolean => {
      if (failure) throw failure.reason
      return ready
    },
    destroy: (): void => { fence.destroy() },
  }
}

function createCompletionSampler (device: Device, signal: AbortSignal): { wait: () => Promise<void>; close: () => void } {
  const { port1, port2 } = new MessageChannel()
  let poll: (() => void) | undefined
  port1.onmessage = (): void => { poll?.() }
  return {
    wait: async (): Promise<void> => {
      signal.throwIfAborted()
      if (device.isLost) throw new Error('The graphics device was lost.')
      const check = completionCheck(device)
      let abort = (): void => {}
      try {
        await new Promise<void>((resolve, reject) => {
          abort = (): void => reject(signal.reason)
          poll = (): void => {
            try {
              signal.throwIfAborted()
              if (device.isLost) throw new Error('The graphics device was lost.')
              if (check.ready()) resolve()
              else port2.postMessage(null)
            } catch (error) { reject(error) }
          }
          signal.addEventListener('abort', abort, { once: true })
          port2.postMessage(null)
        })
      } finally {
        poll = undefined
        signal.removeEventListener('abort', abort)
        check.destroy()
      }
    },
    close: (): void => { port1.close(); port2.close() },
  }
}

function median (samples: number[]): number {
  samples.sort((a, b) => a - b)
  const middle = (samples.length - 1) / 2
  return (samples[Math.floor(middle)]! + samples[Math.ceil(middle)]!) / 2
}

function displayFor (size: Viewport, pixelRatio: number): Display {
  const [width, height] = size
  const backing: Viewport = [Math.max(1, Math.round(width * pixelRatio)), Math.max(1, Math.round(height * pixelRatio))]
  return { size, pixelRatio, backing }
}

function renderResults (panel: HTMLDivElement, results: Results): void {
  const [webgl, webgpu] = renderers
  const displayed = (backend: Renderer, value: (run: Metrics) => number): number =>
    Number((results[backend].reduce((sum, run) => sum + value(run), 0) / 2).toFixed(1))
  const glStep = displayed(webgl, run => run.tick)
  const gpuStep = displayed(webgpu, run => run.tick)
  const glFps = displayed(webgl, run => run.fps)
  const gpuFps = displayed(webgpu, run => run.fps)

  // Each backend's first and second entries belong to the forward and reverse pairs.
  const first = results[webgl][0]!.tick - results[webgpu][0]!.tick
  const second = results[webgl][1]!.tick - results[webgpu][1]!.tick
  const mixed = first * second < 0
  const uncertainty = Math.max(0.1, Math.max(...results[webgl].map(run => run.completionOverhead)) +
    Math.max(...results[webgpu].map(run => run.completionOverhead)))
  const stepNote = panel.querySelector('th [data-result-note]')!
  stepNote.textContent = ''
  let stepLeader: Renderer | undefined
  let stepSavings = ''
  if (mixed) stepNote.textContent = 'Step times varied between runs.'
  else if (glStep === gpuStep) stepNote.textContent = 'Median step times were equal.'
  else if (Math.min(Math.abs(first), Math.abs(second)) <= uncertainty) stepNote.textContent = 'Step times were too close to distinguish.'
  else {
    stepLeader = glStep < gpuStep ? webgl : webgpu
    const reduction = Math.round(100 * Math.abs(glStep - gpuStep) / Math.max(glStep, gpuStep))
    const percentage = reduction > 0 ? `${reduction}%` : 'under 1%'
    stepSavings = `${percentage} less time`
  }

  let fpsLeader: Renderer | undefined
  if (glFps !== gpuFps) fpsLeader = glFps > gpuFps ? webgl : webgpu
  const rows = panel.querySelectorAll<HTMLTableRowElement>('tr[data-metric]')
  const metrics = [
    { values: [glStep, gpuStep], unit: 'ms', leader: stepLeader },
    { values: [glFps, gpuFps], unit: 'FPS', leader: fpsLeader },
    ...drawWorkloads.map(({ id }) => {
      const glDraw = displayed(webgl, run => run.draw[id])
      const gpuDraw = displayed(webgpu, run => run.draw[id])
      let leader: Renderer | undefined
      if (glDraw !== gpuDraw) {
        const differences = results[webgl].map((run, index) => run.draw[id] - results[webgpu][index]!.draw[id])
        if (differences.every(delta => delta > uncertainty)) leader = webgpu
        if (differences.every(delta => delta < -uncertainty)) leader = webgl
      }
      return { values: [glDraw, gpuDraw], unit: 'ms', leader }
    }),
  ]
  for (const [row, { values, unit, leader }] of metrics.entries()) {
    for (const [column, backend] of renderers.entries()) {
      const cell = rows[row]!.cells[column + 1]!
      const value = `${values[column]!.toFixed(1)} ${unit}`
      if (backend === leader) {
        const emphasis = document.createElement('strong')
        emphasis.textContent = value
        cell.replaceChildren(emphasis)
      } else cell.textContent = value
    }
  }

  if (stepLeader) {
    const note = document.createElement('span')
    note.setAttribute('data-result-note', '')
    note.textContent = stepSavings
    rows[0]!.cells[renderers.indexOf(stepLeader) + 1]!.append(note)
  }

  panel.hidden = false
}

export function backendComparison (): { div: HTMLDivElement; destroy: () => void } {
  const { spaceSize } = defaultConfigValues
  const data = generateHyperbolicGraph({ nodeCount: 50_000, avgDegree: 10, spaceSize, seed: 42 })
  const backgroundColor = '#2d313a'
  const clearColor = getRgbaColor(backgroundColor)
  const config: GraphConfig = {
    spaceSize,
    backgroundColor,
    linkDefaultColor: 'rgba(113, 141, 209, 0.3)',
    linkDefaultWidth: 0.8,
    rescalePositions: false,
    fitViewOnInit: false,
    randomSeed: 'backend-comparison',
    simulationRepulsionSamples: 16,
  }

  const div = document.createElement('div')
  div.className = 'cosmos-backend-comparison'
  div.innerHTML = `
    <style>
      .cosmos-backend-comparison {
        --line: #2e333b;
        --text: #e0e0e0;
        --muted: #9aa3ad;
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100vh;
        overflow: hidden;
        background: ${backgroundColor};
        color: var(--text);
        font: 12px/1.5 ui-monospace, monospace;
      }
      .cosmos-backend-comparison [data-toolbar] {
        display: flex;
        flex: none;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px 20px;
        padding: 6px 12px;
        background: #1a1d23;
        border-bottom: 1px solid var(--line);
        color: var(--muted);
      }
      .cosmos-backend-comparison [data-renderer-control] {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .cosmos-backend-comparison [data-renderers] {
        display: inline-flex;
        border: 1px solid var(--line);
        border-radius: 6px;
      }
      .cosmos-backend-comparison button {
        border: 0;
        padding: 3px 10px;
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
      }
      .cosmos-backend-comparison button:hover { color: var(--text); }
      .cosmos-backend-comparison button:focus-visible { outline: 2px solid #9bc5ff; outline-offset: -2px; }
      .cosmos-backend-comparison button[aria-disabled="true"] { opacity: 0.65; cursor: default; }
      .cosmos-backend-comparison [data-renderer]:first-child { border-radius: 5px 0 0 5px; }
      .cosmos-backend-comparison [data-renderer]:last-child {
        border-radius: 0 5px 5px 0;
        border-left: 1px solid var(--line);
      }
      .cosmos-backend-comparison [aria-pressed="true"] {
        background: var(--line);
        color: var(--text);
      }
      .cosmos-backend-comparison [data-benchmark] {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        max-width: 100%;
        row-gap: 4px;
      }
      .cosmos-backend-comparison [data-compare] {
        flex: none;
        box-sizing: border-box;
        inline-size: calc(12ch + 22px);
        border: 1px solid var(--line);
        border-radius: 6px;
        background: #242831;
        color: var(--text);
        white-space: nowrap;
      }
      .cosmos-backend-comparison [data-progress]:has(span:not(:empty)) {
        display: grid;
        margin-inline-start: 8px;
        max-inline-size: calc(100% - 8px);
        color: var(--text);
      }
      .cosmos-backend-comparison [data-progress] span,
      .cosmos-backend-comparison [data-progress]::before { grid-area: 1 / 1; }
      /* Reserve the longest phase label so wrapping does not change the measured viewport. */
      .cosmos-backend-comparison [data-progress]:has(span:not(:empty))::before {
        content: 'Run 4 of 4 · WebGL2 · Force simulation';
        visibility: hidden;
      }
      .cosmos-backend-comparison [data-counts] { margin-inline-start: auto; }
      .cosmos-backend-comparison [data-scene] { position: relative; flex: 1; min-height: 0; }
      .cosmos-backend-comparison [data-viewport] { position: absolute; inset: 0; overflow: hidden; }
      .cosmos-backend-comparison [data-status] {
        position: absolute;
        top: 12px;
        left: 12px;
        max-width: min(420px, calc(100% - 24px));
        margin: 0;
        box-sizing: border-box;
        overflow-wrap: anywhere;
      }
      .cosmos-backend-comparison [data-status]:not(:empty),
      .cosmos-backend-comparison [data-results] {
        padding: 10px 12px;
        border: 1px solid var(--line);
        border-radius: 6px;
        background: rgba(26, 29, 35, 0.94);
      }
      .cosmos-backend-comparison [data-status][role="alert"] { color: #ffc1b7; }
      .cosmos-backend-comparison [data-results] {
        position: absolute;
        bottom: 12px;
        left: 12px;
        width: min(480px, calc(100% - 24px));
        max-height: calc(100% - 24px);
        overflow: auto;
        box-sizing: border-box;
        background: #1a1d23;
      }
      .cosmos-backend-comparison [data-results] table { width: 100%; border-collapse: collapse; table-layout: fixed; }
      .cosmos-backend-comparison [data-results] tr,
      .cosmos-backend-comparison [data-results] tbody tr:nth-child(even) { border: 0; background: transparent; }
      .cosmos-backend-comparison [data-results] thead tr { border-bottom: 1px solid var(--line); }
      .cosmos-backend-comparison [data-results] th[scope="col"]:not(:first-child) { width: min(14ch, 27%); }
      .cosmos-backend-comparison [data-results] th:first-child { padding-left: 0; text-align: left; }
      .cosmos-backend-comparison [data-results] th[scope="rowgroup"] { padding-top: 12px; }
      .cosmos-backend-comparison [data-results] th,
      .cosmos-backend-comparison [data-results] td {
        padding: 4px 0 4px 8px;
        border: 0;
        background: transparent;
        font-weight: 400;
        text-align: right;
        vertical-align: top;
      }
      .cosmos-backend-comparison [data-results] th span,
      .cosmos-backend-comparison [data-results] td span,
      .cosmos-backend-comparison [data-results-guidance] { color: var(--muted); }
      .cosmos-backend-comparison [data-results] td { white-space: nowrap; }
      .cosmos-backend-comparison [data-results] [data-result-note]:not(:empty) { display: block; white-space: normal; }
      .cosmos-backend-comparison [data-results-guidance] { margin: 8px 0 0; }
    </style>
    <div data-toolbar>
      <div data-renderer-control>
        <span>Renderer</span>
        <div data-renderers role="group" aria-label="Renderer">
          <button type="button" data-renderer="WebGL2" aria-pressed="true">WebGL2</button>
          <button type="button" data-renderer="WebGPU" aria-pressed="false">WebGPU</button>
        </div>
      </div>
      <div data-benchmark>
        <button type="button" data-compare>Compare both</button>
        <span data-progress role="status" aria-atomic="true"><span></span></span>
      </div>
      <span data-counts>${(data.pointPositions.length / 2).toLocaleString()} points · ${(data.links.length / 2).toLocaleString()} links</span>
    </div>
    <div data-scene>
      <div data-viewport></div>
      <p data-status role="alert"></p>
      <div data-results hidden role="region" aria-label="Benchmark results">
        <table>
          <thead><tr><th scope="col"><strong>Simulation</strong></th><th scope="col">WebGL2</th><th scope="col">WebGPU</th></tr></thead>
          <tbody>
            <tr data-metric>
              <th scope="row">Median step time<span data-result-note></span></th><td></td><td></td>
            </tr>
            <tr data-metric><th scope="row">Benchmark FPS</th><td></td><td></td></tr>
          </tbody>
          <tbody>
            <tr><th scope="rowgroup" colspan="3"><strong>Rendering only</strong> <span>· median draw time</span></th></tr>
            ${drawWorkloads.map(({ label }) => `<tr data-metric><th scope="row">${label}</th><td></td><td></td></tr>`).join('')}
          </tbody>
        </table>
        <p data-results-guidance>Shorter times and higher FPS are better.</p>
      </div>
    </div>`

  const rendererButtons = renderers.map(backend => ({ backend, button: div.querySelector<HTMLButtonElement>(`[data-renderer="${backend}"]`)! }))
  const run = div.querySelector<HTMLButtonElement>('[data-compare]')!
  const progress = div.querySelector<HTMLElement>('[data-progress] span')!
  const errorStatus = div.querySelector<HTMLElement>('[data-status]')!
  const host = div.querySelector<HTMLDivElement>('[data-viewport]')!
  const resultsPanel = div.querySelector<HTMLDivElement>('[data-results]')!
  const controller = new AbortController()
  const { signal } = controller
  let active: ActiveGraph | undefined
  let saved: Snapshot | undefined
  let task: Promise<void> | undefined
  let scaleFrame = 0
  let interrupted = false
  let selected: Renderer = 'WebGL2'
  document.addEventListener('visibilitychange', () => { interrupted ||= document.hidden }, { signal })

  const viewport = (): Viewport => [host.clientWidth, host.clientHeight]
  const centered = ([width, height]: Viewport): Camera => {
    const k = 0.9 * Math.min(width, height) / spaceSize
    return { k, x: (1 - k) * width / 2, y: (1 - k) * height / 2 }
  }

  function selectRenderer (backend: Renderer): void {
    selected = backend
    for (const option of rendererButtons) option.button.setAttribute('aria-pressed', String(option.backend === backend))
  }

  function readyGraph (): ActiveGraph | undefined {
    return active?.graph.isReady && !active.graph.simulation.device?.isLost ? active : undefined
  }

  function watchPreviewScale ({ graph, signal }: ActiveGraph, pixelRatio: number): void {
    const device = graph.simulation.device!
    const update = (): void => {
      if (signal.aborted) return
      const ratio = window.devicePixelRatio
      if (ratio !== pixelRatio && !device.isLost) {
        pixelRatio = ratio
        graph.setConfigPartial({ pixelRatio })
        if (device.type === 'webgl') {
          // Use the same rounding as the WebGPU renderer for fractional scales.
          device.canvasContext!.setDrawingBufferSize(...displayFor(viewport(), pixelRatio).backing)
        }
      }
      // A DPR change can leave the CSS viewport and its resize events unchanged.
      scaleFrame = requestAnimationFrame(update)
    }
    scaleFrame = requestAnimationFrame(update)
  }

  function setBusy (busy: boolean): void {
    // Keep the focused control in the tab order while an async action is in flight.
    for (const { button } of rendererButtons) button.setAttribute('aria-disabled', String(busy))
    run.setAttribute('aria-disabled', String(busy || !readyGraph()))
    host.inert = busy
  }

  function releaseGraph (): void {
    cancelAnimationFrame(scaleFrame)
    scaleFrame = 0
    const previous = active
    active = undefined
    previous?.graph.destroy()
    host.replaceChildren()
  }

  async function openGraph (
    backend: Renderer, positions: Float32Array, camera: Camera, display: Display, view?: LiveView
  ): Promise<ActiveGraph> {
    signal.throwIfAborted()
    releaseGraph()
    selectRenderer(backend)
    const graph = new Graph(host, {
      ...config,
      webgpu: backend === 'WebGPU',
      pixelRatio: display.pixelRatio,
      enableRenderLoop: !!view,
      showFPSMonitor: !!view,
      enableZoom: !!view,
      enableDrag: !!view,
      onZoom: view && (({ transform }): void => { view.camera = transform }),
      onSimulationTick: view && ((alpha): void => { view.alpha = alpha }),
    })
    const current = active = { graph, signal, view }
    try {
      await abortable(graph.ready, signal)
      signal.throwIfAborted()
      const device = graph.simulation.device!
      const loss = new AbortController()
      device.lost.then(({ message }) => {
        const error = new Error(message ? `The graphics device was lost. ${message}` : 'The graphics device was lost.')
        loss.abort(error)
        if (view && active === current && !host.inert && !signal.aborted) {
          releaseGraph()
          errorStatus.textContent = error.message
          setBusy(false)
        }
      })
      current.signal = AbortSignal.any([signal, loss.signal])
      if (device.isLost) throw new Error('The graphics device was lost.')

      if (view && window.devicePixelRatio !== display.pixelRatio) {
        display = displayFor(display.size, window.devicePixelRatio)
        graph.setConfigPartial({ pixelRatio: display.pixelRatio })
      }
      graph.pause()
      graph.setPointPositions(positions.slice())
      graph.setPointColors(data.pointColors)
      graph.setPointSizes(data.pointSizes)
      graph.setLinks(data.links)
      if (view) view.camera = camera
      graph.setViewTransform(camera, display.size)
      if (backend === 'WebGL2') device.canvasContext!.setDrawingBufferSize(...display.backing)
      graph.render(0, 0)
      if (view) {
        watchPreviewScale(current, display.pixelRatio)
        // The native render loop paints the saved positions before resuming simulation.
        await nextFrame(current.signal)
        current.signal.throwIfAborted()
        if (view.alpha > 0) graph.start(view.alpha)
      }
      return current
    } catch (error) {
      if (active === current) releaseGraph()
      throw error
    }
  }

  async function saveView (): Promise<void> {
    const current = readyGraph()
    if (!current?.view) return
    const { graph, signal, view } = current
    const running = graph.isSimulationRunning
    try {
      signal.throwIfAborted()
      graph.pause()
      const positions = await abortable(graph.getPointPositionsAsync(), signal)
      signal.throwIfAborted()
      if (positions.length !== data.pointPositions.length) throw new Error('Could not save the current point positions.')
      saved = { positions, camera: view.camera, alpha: running ? view.alpha : 0 }
    } catch (error) {
      if (signal.aborted || graph.simulation.device?.isLost) releaseGraph()
      else {
        if (running) graph.unpause()
      }
      throw error
    }
  }

  async function openPreview (backend: Renderer): Promise<void> {
    const size = viewport()
    const { positions, camera, alpha } = saved ?? { positions: data.pointPositions, camera: centered(size), alpha: 1 }
    await openGraph(backend, positions, camera, displayFor(size, window.devicePixelRatio), { camera, alpha })
  }

  function checkDisplay ({ size, pixelRatio }: Display): void {
    if (interrupted) throw new Error('The tab was hidden. Run the comparison again with this tab visible.')
    const [width, height] = viewport()
    if (window.devicePixelRatio !== pixelRatio || width !== size[0] || height !== size[1]) {
      throw new Error('The viewport or display scale changed. Run the comparison again.')
    }
  }

  async function measure (
    { graph, signal }: ActiveGraph, display: Display, workloads: readonly DrawWorkload[], showPhase: (label: string) => void
  ): Promise<Metrics> {
    const device = graph.simulation.device!
    const context = device.canvasContext!
    const gl = device.type === 'webgl' ? (device as WebGLDevice).gl : undefined
    const [backingWidth, backingHeight] = display.backing
    const completion = createCompletionSampler(device, signal)
    const drawFrame = async (mask?: DrawWorkload['mask']): Promise<number> => {
      // Match WebGPU's rounded backing size even when luma's WebGL auto-resize floors it.
      if (mask || gl) context.setDrawingBufferSize(backingWidth, backingHeight)
      if (mask) {
        const framebuffer = context.getCurrentFramebuffer()
        if (!framebuffer) throw new Error('The comparison canvas has no drawable area.')
        const pass = device.beginRenderPass({ framebuffer, clearColor, clearDepth: 1, clearStencil: false })
        try { graph.drawToRenderPass(pass, mask) } finally { pass.end() }
      } else graph.renderOneFrame()
      // The completion sampler submits the pass before waiting for the GPU.
      await completion.wait()
      const completedAt = performance.now()
      checkDisplay(display)
      if (context.canvas.width !== backingWidth || context.canvas.height !== backingHeight ||
          (gl && (gl.drawingBufferWidth !== backingWidth || gl.drawingBufferHeight !== backingHeight))) {
        throw new Error('The canvas backing size does not match the comparison viewport.')
      }
      return completedAt
    }
    try {
      checkDisplay(display)
      await completion.wait()
      const emptyWaits: number[] = []
      for (let i = 0; i < calibrationWaits; i++) {
        const start = performance.now()
        await completion.wait()
        emptyWaits.push(performance.now() - start)
        checkDisplay(display)
      }
      emptyWaits.sort((a, b) => a - b)
      const completionOverhead = emptyWaits[Math.ceil(0.95 * calibrationWaits) - 1]!
      const draw = { full: 0, circles: 0, links: 0 }
      for (const { id, label, mask } of workloads) {
        showPhase(label)
        const draws: number[] = []
        for (let i = 0; i < warmupFrames + measuredFrames; i++) {
          await nextFrame(signal)
          signal.throwIfAborted()
          checkDisplay(display)
          const start = performance.now()
          const completedAt = await drawFrame(mask)
          if (i >= warmupFrames) draws.push(completedAt - start)
        }
        draw[id] = median(draws)
      }

      showPhase('Force simulation')
      graph.start(1)
      graph.pause() // The explicit step below supplies the only tick in each frame.
      await completion.wait()
      const ticks: number[] = []
      let measurementStart = 0
      let completedAt = 0
      for (let i = 0; i < warmupFrames + measuredFrames; i++) {
        await nextFrame(signal)
        signal.throwIfAborted()
        checkDisplay(display)
        const start = performance.now()
        graph.step()
        await completion.wait()
        if (i >= warmupFrames) ticks.push(performance.now() - start)
        checkDisplay(display)
        completedAt = await drawFrame()
        if (i === warmupFrames - 1) measurementStart = completedAt
      }
      return {
        fps: 1000 * measuredFrames / (completedAt - measurementStart),
        tick: median(ticks),
        draw,
        completionOverhead,
      }
    } finally {
      completion.close()
    }
  }

  function operate (action: () => Promise<void>): void {
    if (host.inert || signal.aborted) return
    setBusy(true)
    errorStatus.textContent = ''
    task = action().catch(error => {
      if (signal.aborted) return
      errorStatus.textContent = error instanceof Error ? error.message : String(error)
    }).finally(() => {
      task = undefined
      run.textContent = 'Compare both'
      progress.textContent = ''
      if (signal.aborted) releaseGraph()
      else setBusy(false)
    })
  }

  const preview = (backend: Renderer): void => operate(async () => {
    await saveView()
    await openPreview(backend)
  })

  for (const { backend, button } of rendererButtons) {
    button.addEventListener('click', () => {
      if (backend !== selected || !readyGraph()) preview(backend)
    })
  }
  const compare = (): void => operate(async () => {
    run.textContent = 'Comparing…'
    const initial = selected
    const pixelRatio = window.devicePixelRatio
    resultsPanel.hidden = true
    await saveView()
    const results: Results = { [renderers[0]]: [], [renderers[1]]: [] }
    let display: Display | undefined
    interrupted = document.hidden
    try {
      for (const [index, backend] of [renderers[0], renderers[1], renderers[1], renderers[0]].entries()) {
        const workloads = index < 2 ? drawWorkloads : [...drawWorkloads].reverse()
        const showPhase = (label: string): void => {
          const message = `Run ${index + 1} of 4 · ${backend} · ${label}`
          if (progress.textContent !== message) progress.textContent = message
        }
        showPhase(workloads[0]!.label)
        // Read the canvas size after laying out the progress text.
        display ??= displayFor(viewport(), pixelRatio)
        checkDisplay(display)
        const graph = await openGraph(backend, data.pointPositions, centered(display.size), display)
        results[backend].push(await measure(graph, display, workloads, showPhase))
      }
    } finally {
      progress.textContent = ''
      if (!signal.aborted) await openPreview(initial)
    }
    renderResults(resultsPanel, results)
  })
  run.addEventListener('click', () => {
    if (readyGraph()) compare()
  })

  preview(selected)
  return { div, destroy: (): void => { controller.abort(); if (!task) releaseGraph() } }
}
