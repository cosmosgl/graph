import { prepareGraphWorkload } from '../src/experiments/performance-lab/workload.ts'
import { arrayHash } from '../src/experiments/production-graph-api/youtube-oracle.ts'
import { loadGraphPackage } from '../src/experiments/viewer-comparison/production-bundle.ts'
import { completion } from './graph-frame-completion.mjs'

function check(value, reason) {
  if (!value) throw new Error(reason)
}

const host = document.querySelector('#graph')
let hidden = document.hidden
document.addEventListener('visibilitychange', () => { hidden ||= document.hidden })
const layers = {
  points: { points: true, links: false },
  links: { points: false, links: true },
  both: { points: true, links: true },
  clear: { points: false, links: false },
}

async function open({ engine, workload, viewport, tick, warmup, count, modeOrder, poseFile, expectedHash, linkWidthScale }) {
  check(!navigator.userAgent.includes('HeadlessChrome') && !hidden, 'Expected foreground Chrome')
  check(devicePixelRatio === viewport.dpr, 'Device pixel ratio changed')
  const [kind, n] = workload.split('-')
  const pointCount = Number(n)
  const fixture = await prepareGraphWorkload(kind, pointCount)
  host.style.width = viewport.width + 'px'
  host.style.height = viewport.height + 'px'
  const Graph = await loadGraphPackage(engine, document, { url: './' + engine + '.js', replay: true })
  const config = { ...fixture.config, enableRenderLoop: false, pixelRatio: viewport.dpr }
  if (linkWidthScale !== undefined) config.linkWidthScale = linkWidthScale
  let tickCount = 0
  let disposed = false
  let lost = false
  const graph = new Graph(host, { ...config, onSimulationTick() { tickCount++ } })
  await graph.ready
  const device = graph.simulation.device
  device.lost.then(() => { if (!disposed) lost = true })
  const wait = completion(device)
  function health() {
    check(!lost && !hidden && !document.hidden, 'Device lost or browser hidden')
  }
  function camera() {
    const origin = kind === 'dense' ? 4096 : 2048
    const center = graph.spaceToScreenPosition([origin, origin])
    const zoom = graph.getZoomLevel()
    const expected = kind === 'dense' ? Math.min(viewport.width, viewport.height) / 8000 : 0.25
    check(Math.abs(zoom - expected) < 1e-6 && Math.abs(center[0] - viewport.width / 2) < 0.01 &&
      Math.abs(center[1] - viewport.height / 2) < 0.01, 'Incorrect camera')
    return { center, zoom }
  }
  async function positions() {
    const xy = engine === 'webgl' ? graph.getPointPositionsArray() : await graph.getPointPositionsAsync()
    check(xy?.length === 2 * pointCount, 'Incorrect point count')
    let absent = 0
    for (let i = 0; i < xy.length; i += 2) {
      if (Number.isNaN(xy[i]) && Number.isNaN(xy[i + 1])) absent++
      else check(Number.isFinite(xy[i]) && Number.isFinite(xy[i + 1]), 'Invalid XY')
    }
    check(absent === (kind === 'dense' ? 1 : 0), 'Unexpected absent slots')
    return xy
  }
  window.disposeDrawing = () => { disposed = true; wait.close(); graph.destroy() }
  fixture.apply(graph, viewport.width, viewport.height)
  graph.renderOneFrame()
  await wait.wait()
  const canvas = host.querySelector('canvas')
  check(canvas.width === viewport.width * viewport.dpr && canvas.height === viewport.height * viewport.dpr, 'Wrong backing dimensions')
  check(tickCount === 0 && !graph.isSimulationRunning, 'Graph started moving')
  const initialHash = await arrayHash(await positions())
  check(initialHash === fixture.hashes.positions, 'Initial positions differ from input')
  const metadata = { config, camera: camera(), adapter: device.info, luma: window.luma.VERSION,
    pointCount, linkCount: fixture.linkCount, initialHash, hashes: fixture.hashes, viewport }
  health()
  if (!poseFile) {
    check(engine === 'webgl', 'Expected reference for shared positions')
    for (let i = 1; i <= tick; i++) {
      graph.step()
      graph.renderOneFrame()
      await wait.wait()
      check(tickCount === i, 'Reference advanced the wrong number of ticks')
    }
    const xy = await positions()
    const sha256 = await arrayHash(xy)
    check(sha256 === expectedHash, 'Reference positions differ from previously qualified tick ' + tick + ': ' + sha256)
    const reader = new FileReader()
    const data = await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result.split(',')[1])
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(new Blob([xy]))
    })
    health()
    return { ...metadata, tick: tickCount, sha256, data }
  }
  const response = await fetch('./' + poseFile)
  check(response.ok, 'Missing shared pose')
  const pose = new Float32Array(await response.arrayBuffer())
  check(pose.length === 2 * pointCount && await arrayHash(pose) === expectedHash, 'Invalid shared positions')
  graph.setPointPositions(pose, true)
  graph.render(undefined, 0)
  graph.pause()
  graph.renderOneFrame()
  await wait.wait()
  const beforeHash = await arrayHash(await positions())
  check(beforeHash === expectedHash && tickCount === 0 && !graph.isSimulationRunning, 'Failed to hold shared positions')
  camera()
  const hex = config.backgroundColor ?? '#222222'
  check(/^#[0-9a-f]{6}$/i.test(hex), 'Expected an opaque fixture background')
  const clearColor = [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16) / 255).concat(1)
  function draw(mode) {
    if (mode === 'owned') { graph.renderOneFrame(); return }
    const mask = mode === 'scissored' ? layers.links : layers[mode]
    check(mask, 'Unknown geometry mask')
    const framebuffer = device.canvasContext.getCurrentFramebuffer()
    const pass = device.beginRenderPass({ framebuffer, clearColor, clearDepth: 1, clearStencil: false })
    if (mode === 'scissored') pass.setParameters({ scissorRect: [(canvas.width - 16) / 2, (canvas.height - 16) / 2, 16, 16] })
    try { graph.drawToRenderPass(pass, mask) } finally { pass.end() }
    device.submit()
  }
  window.paintDrawing = async mode => { draw(mode); await wait.wait(); health() }
  async function measure(order) {
    const samples = Object.fromEntries([...order, 'emptyFence'].map(name => [name, []]))
    window.drawingState = { samples, round: 0 }
    await wait.wait()
    for (let i = 0; i < 4; i++) {
      const start = performance.now()
      await wait.wait()
      samples.emptyFence.push({ tick, ms: performance.now() - start, submitMs: 0 })
    }
    for (let round = 0; round < warmup + count; round++) {
      window.drawingState.round = round + 1
      for (let i = 0; i < order.length; i++) {
        const mode = order[(round + i) % order.length]
        const start = performance.now()
        draw(mode)
        const submitMs = performance.now() - start
        await wait.wait()
        const ms = performance.now() - start
        if (round >= warmup) samples[mode].push({ tick, round: round + 1 - warmup, ms, submitMs })
        health()
      }
    }
    const afterHash = await arrayHash(await positions())
    check(afterHash === beforeHash && tickCount === 0 && !graph.isSimulationRunning, 'Drawing changed the held positions')
    camera()
    return { samples, beforeHash, afterHash, tickCount }
  }
  window.measureDrawing = (order = modeOrder) => measure(order)
  const linkSettings = {}
  if (linkWidthScale !== undefined) {
    for (const key of ['linkDefaultWidth', 'linkWidthScale', 'linkBlending', 'linkDefaultArrows', 'scaleLinksOnZoom', 'curvedLinks']) {
      linkSettings[key] = graph.config[key]
    }
  }
  return { ...metadata, positionHash: beforeHash, linkSettings }
}

window.openDrawing = open
