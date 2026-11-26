import { prepareGraphWorkload } from '../src/experiments/performance-lab/workload.ts'
import { arrayHash } from '../src/experiments/production-graph-api/youtube-oracle.ts'
import { observePresentation } from '../src/experiments/viewer-comparison/benchmark/presentation.ts'
import { loadGraphPackage } from '../src/experiments/viewer-comparison/production-bundle.ts'

function check(condition, message) {
  if (!condition) throw new Error(message)
}

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))
const host = document.querySelector('#graph')
let hidden = document.hidden
document.addEventListener('visibilitychange', () => { hidden ||= document.hidden })

// WebGL's luma promise checks completion using setTimeout. Poll the same public
// fence at posted tasks to avoid the nested timer clamp in the manual cost.
// Keep the resource alive until luma's own promise has finished polling it.
function completion(device) {
  const channel = new MessageChannel()
  let poll
  let generation = 0
  channel.port1.onmessage = event => { if (event.data === generation) poll() }
  return {
    async wait() {
      const token = ++generation
      const fence = device.createFence()
      const finished = fence.signaled.finally(() => fence.destroy())
      if (device.info.type === 'webgpu') { await finished; return }
      device.submit()
      const deadline = performance.now() + 20000
      await new Promise((resolve, reject) => {
        finished.then(resolve, reject)
        poll = () => {
          if (fence.destroyed || fence.isSignaled()) resolve()
          else if (device.isLost || performance.now() > deadline) reject(new Error('WebGL completion fence timed out or device lost'))
          else channel.port2.postMessage(token)
        }
        poll()
      })
    },
    close() { channel.port1.close(); channel.port2.close() },
  }
}

async function open({ engine, kind, pointCount, viewport, mode, warmup, count }) {
  check(!navigator.userAgent.includes('HeadlessChrome') && !hidden, 'Expected visible, foreground Chrome')
  check(devicePixelRatio === viewport.dpr, 'Unexpected device pixel ratio')
  host.style.width = viewport.width + 'px'
  host.style.height = viewport.height + 'px'
  const fixture = await prepareGraphWorkload(kind, pointCount)
  const GRAPH = await loadGraphPackage(engine, document, './' + engine + '.js')
  const settings = { ...fixture.config, enableRenderLoop: mode === 'moving', pixelRatio: viewport.dpr }
  const samples = {}
  const positions = {}
  const state = window.frameBenchmarkState = { stage: 'initializing', tick: 0, samples, positions }
  let lastTickTime
  let running = false
  let deviceError
  let observer
  const target = warmup + count
  const health = () => {
    check(!hidden && !document.hidden, 'The measured browser was hidden')
    check(!deviceError, String(deviceError))
  }
  const graph = new GRAPH(host, {
    ...settings,
    onSimulationTick() {
      const tick = ++state.tick
      if (!running || mode !== 'moving') return
      const now = performance.now()
      if (tick > warmup) samples.moving.push({ tick, ms: now - lastTickTime })
      lastTickTime = now
      // The frame's draw follows this public callback in the same JS task.
      // Observe its completion without ever stalling the automatic render loop.
      queueMicrotask(() => {
        try {
          const fence = device.createFence()
          let done = false
          fence.signaled.then(() => { done = true }, cause => { deviceError = cause }).finally(() => fence.destroy())
          observer.submitted(tick, () => done || fence.isSignaled())
          if (tick === target) graph.pause()
        } catch (cause) { deviceError = cause }
      })
    },
  })
  await graph.ready
  const device = graph.simulation.device
  const waiter = completion(device)
  let disposed = false
  device.lost.then(() => { if (!disposed) deviceError = new Error('Graph device lost') })
  async function snapshot() {
    // The reference's asynchronous read can time out on the million-point graph.
    // This paused qualification read sits outside every sample on both engines.
    const xy = engine === 'webgl' ? graph.getPointPositionsArray() : await graph.getPointPositionsAsync()
    check(xy?.length === 2 * pointCount, 'Incorrect point count')
    let absent = 0
    for (let i = 0; i < xy.length; i += 2) {
      if (Number.isNaN(xy[i]) && Number.isNaN(xy[i + 1])) absent++
      else check(Number.isFinite(xy[i]) && Number.isFinite(xy[i + 1]), 'Nonfinite layout at slot ' + (i / 2))
    }
    check(absent === (kind === 'dense' || kind === 'hubs' ? 1 : 0), 'Unexpected absent slots: ' + absent)
    positions[state.tick] = await arrayHash(xy)
  }
  function camera() {
    const origin = kind === 'dense' || kind === 'hubs' ? 4096 : 2048
    const center = graph.spaceToScreenPosition([origin, origin])
    const zoom = graph.getZoomLevel()
    const expected = origin === 4096 ? Math.min(viewport.width, viewport.height) / 8000 : kind === 'lasso' ? 0.4 : 0.25
    check(Math.abs(zoom - expected) < 1e-6 && Math.abs(center[0] - viewport.width / 2) < 0.01 &&
      Math.abs(center[1] - viewport.height / 2) < 0.01, 'Unexpected camera: ' + JSON.stringify({ center, zoom }))
    return { center, zoom }
  }
  function dispose() {
    disposed = true
    observer?.destroy()
    waiter.close()
    graph.destroy()
  }
  window.disposeFrameBenchmark = dispose
  fixture.apply(graph, viewport.width, viewport.height)
  graph.renderOneFrame()
  await waiter.wait()
  health()
  const canvas = host.querySelector('canvas')
  check(canvas && canvas.width === viewport.width * viewport.dpr && canvas.height === viewport.height * viewport.dpr, 'Incorrect backing size')
  check(state.tick === 0 && !graph.isSimulationRunning, 'Fixture did not start paused on tick 0')
  const initialCamera = camera()
  await snapshot()
  async function record(metric, tick, action) {
    const start = performance.now()
    action()
    const submitMs = performance.now() - start
    await waiter.wait()
    const ms = performance.now() - start
    const rows = samples[metric] ??= []
    rows.push({ tick, ms, submitMs })
    health()
  }
  async function run() {
    state.stage = 'warmup'
    let cadence
    if (mode === 'moving') {
      samples.moving = []
      const refresh = []
      let last = await nextFrame()
      for (let i = 0; i < 8; i++) {
        const now = await nextFrame()
        refresh.push(now - last)
        last = now
      }
      observer = observePresentation(health)
      running = true
      graph.unpause()
      const deadline = performance.now() + 90000
      let frame = 0
      while ((observer.frames.at(-1)?.tick ?? 0) < target) {
        const latest = await observer.after(frame, deadline - performance.now())
        frame = latest.frame
      }
      check(state.tick === target && samples.moving.length === count, 'Failed to hold target automatic tick')
      const frames = observer.frames.filter(f => f.tick >= warmup && f.tick <= target)
      samples.movingCompleted = frames.slice(1).map((f, i) => ({ tick: f.tick, ms: f.time - frames[i].time, tickDelta: f.tick - frames[i].tick }))
      cadence = { frames, refresh, submitted: target, observed: observer.frames.length, windowStart: frames[0]?.tick, windowEnd: frames.at(-1)?.tick }
      observer.destroy()
      running = false
    } else {
      for (let i = 0; i < 4; i++) await record('emptyFence', 0, () => {})
      if (mode === 'combined') graph.unpause()
      for (let tick = 1; tick <= target; tick++) {
        state.stage = (tick <= warmup ? 'warmup' : 'timing') + ' tick ' + tick
        if (tick <= warmup) {
          if (mode === 'combined') graph.renderOneFrame()
          else { graph.step(); graph.renderOneFrame() }
          await waiter.wait()
        } else if (mode === 'combined') {
          await record('stepAndDraw', tick, () => graph.renderOneFrame())
        } else {
          await record('step', tick, () => graph.step())
          check(state.tick === tick, 'step did not advance exactly one tick')
          await record('draw', tick, () => graph.renderOneFrame())
        }
        check(state.tick === tick, 'Draw advanced the wrong number of simulation ticks')
        if (tick === warmup) { await snapshot(); await waiter.wait() }
      }
      graph.pause()
    }
    state.stage = 'checking output'
    await waiter.wait()
    await snapshot()
    check(positions[0] !== positions[target], 'Layout did not change')
    camera()
    health()
    // Explicitly redraw the held final tick so a compositor screenshot can
    // validate the real canvas after the timers and full-position checks.
    graph.renderOneFrame()
    await waiter.wait()
    check(state.tick === target, 'Final paused draw advanced simulation')
    return { samples, positions, cadence, tick: state.tick }
  }
  window.measureFrameBenchmark = run
  return {
    pointCount, linkCount: fixture.linkCount, hashes: fixture.hashes, camera: initialCamera, config: settings,
    adapter: device.info, luma: window.luma.VERSION,
  }
}

window.openFrameBenchmark = open
