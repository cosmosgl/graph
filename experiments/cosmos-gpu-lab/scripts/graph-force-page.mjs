import { prepareGraphWorkload } from '../src/experiments/performance-lab/workload.ts'
import { arrayHash } from '../src/experiments/production-graph-api/youtube-oracle.ts'
import { loadGraphPackage } from '../src/experiments/viewer-comparison/production-bundle.ts'
import { completion } from './graph-frame-completion.mjs'
import { measureCollisionSeries } from './graph-collision-series.mjs'

const forceKeys = [
  'simulationGravity', 'simulationCenter', 'simulationLinkSpring', 'simulationRepulsion',
  'simulationAttractor', 'simulationCluster', 'simulationCollision', 'simulationRepulsionFromMouse',
]
const isolated = { off: null, repulsion: 'simulationRepulsion', springs: 'simulationLinkSpring' }
const host = document.querySelector('#graph')
let hidden = document.hidden
document.addEventListener('visibilitychange', () => { hidden ||= document.hidden })

function check(condition, reason) {
  if (!condition) throw new Error(reason)
}

function forceOverrides(mode) {
  if (mode === 'normal') return {}
  check(Object.hasOwn(isolated, mode), 'Unknown force configuration: ' + mode)
  // Leaving the selected key untouched preserves the real package default on
  // YouTube and the workload-specific strength on the hubs fixture.
  return Object.fromEntries(forceKeys.filter(key => key !== isolated[mode]).map(key => [key, 0]))
}

function checkMotion(before, after, mode, pins, incident, expectedAbsent) {
  check(before.length === after.length, 'Wrong number of output coordinates')
  let moved = 0
  let absent = 0
  let isolatedLive = 0
  let movedIsolated = 0
  let squaredSum = 0
  let maxSquared = 0
  for (let i = 0; i < before.length; i += 2) {
    const x = after[i]
    const y = after[i + 1]
    if (Number.isNaN(before[i])) {
      check(Number.isNaN(x) && Number.isNaN(y), 'An absent point became live')
      absent++
      continue
    }
    check(Number.isFinite(x) && Number.isFinite(y), 'A live point became nonfinite')
    const squared = (x - before[i]) ** 2 + (y - before[i + 1]) ** 2
    if (!incident[i / 2]) {
      isolatedLive++
      if (squared !== 0) movedIsolated++
    }
    if (squared !== 0) moved++
    squaredSum += squared
    maxSquared = Math.max(maxSquared, squared)
  }
  for (const id of pins) {
    check(after[2 * id] === before[2 * id] && after[2 * id + 1] === before[2 * id + 1], 'Pinned point moved: ' + id)
  }
  check(absent === expectedAbsent, 'Unexpected absent slots: ' + absent)
  check(mode === 'off' ? moved === 0 : moved > 0, 'Unexpected number of moved points for ' + mode + ': ' + moved)
  check(mode !== 'springs' || movedIsolated === 0, 'Spring moved a point with no incident link')
  return { moved, absent, pinned: pins.length, isolatedLive, movedIsolated,
    rmsDelta: Math.sqrt(squaredSum / (before.length / 2 - absent)), maxDelta: Math.sqrt(maxSquared) }
}

async function open({ engine, workload, viewport, mode, warmup, count, collision, ticksPerTrajectory, profile = false }) {
  check(!navigator.userAgent.includes('HeadlessChrome') && !hidden && devicePixelRatio === viewport.dpr, 'Expected foreground Chrome at the requested DPR')
  const [kind, n] = workload.split('-')
  const pointCount = Number(n)
  check(['hubs', 'youtube'].includes(kind) && pointCount === 1000000, 'Unknown force workload')
  const fixture = await prepareGraphWorkload(kind, pointCount)
  host.style.width = viewport.width + 'px'
  host.style.height = viewport.height + 'px'
  const Graph = await loadGraphPackage(engine, document, { url: './' + engine + '.js', replay: true })
  const probe = profile ? window.collisionProfile : undefined
  check(!profile || probe, 'Missing collision profiler')
  probe?.enableTimestamps(window.luma)
  const collisionStudy = collision !== undefined
  if (collisionStudy) {
    check(kind === 'hubs' && [0, 1].includes(collision) && ticksPerTrajectory === 8, 'Unexpected collision study configuration')
    check(fixture.config.simulationCollision === 1, 'Expected normal hub collision strength')
  }
  const overrides = collisionStudy ? { simulationCollision: collision } : forceOverrides(mode)
  const config = { ...fixture.config, ...overrides, enableRenderLoop: false, pixelRatio: viewport.dpr }
  let ticks = 0
  let afterAlpha
  let lost = false
  let disposed = false
  const graph = new Graph(host, { ...config, onSimulationTick(alpha) { ticks++; afterAlpha = alpha } })
  await graph.ready
  const device = graph.simulation.device
  probe?.attach(device)
  const waiter = completion(device)
  device.lost.then(() => { if (!disposed) lost = true })
  window.disposeForceBenchmark = () => { disposed = true; waiter.close(); graph.destroy() }
  const health = () => check(!hidden && !document.hidden && !lost, 'Device lost or browser hidden')
  const positions = () => engine === 'webgl' ? graph.getPointPositionsArray() : graph.getPointPositionsAsync()
  fixture.apply(graph, viewport.width, viewport.height)
  graph.renderOneFrame()
  await waiter.wait()
  health()
  check(ticks === 0 && !graph.isSimulationRunning && graph.config.enableSimulation, 'Expected a paused simulation at tick 0')
  const before = await positions()
  const poseHash = await arrayHash(before)
  check(before.length === 2 * pointCount && poseHash === fixture.hashes.positions, 'Initial GPU XY differs from fixture')
  const pins = graph.graph.inputPinnedPoints ?? []
  check(await arrayHash(Uint32Array.from(pins)) === fixture.hashes.pins, 'Wrong pin IDs')
  const { inputLinks, inputLinkStrength } = graph.graph
  check(inputLinks?.length === 2 * fixture.linkCount && await arrayHash(inputLinks) === fixture.hashes.links, 'Unexpected topology')
  check(inputLinkStrength?.length === fixture.linkCount && await arrayHash(inputLinkStrength) === fixture.hashes.weights, 'Unexpected spring weights')
  const incident = new Uint8Array(pointCount)
  for (const id of inputLinks) incident[id] = 1
  const forces = Object.fromEntries(forceKeys.map(key => [key, graph.config[key]]))
  function camera() {
    const origin = kind === 'hubs' ? 4096 : 2048
    const center = graph.spaceToScreenPosition([origin, origin])
    const zoom = graph.getZoomLevel()
    const expected = kind === 'hubs' ? Math.min(viewport.width, viewport.height) / 8000 : 0.25
    check(Math.abs(zoom - expected) < 1e-6 && Math.abs(center[0] - viewport.width / 2) < 0.01 &&
      Math.abs(center[1] - viewport.height / 2) < 0.01, 'Unexpected force benchmark camera: ' + JSON.stringify({ center, zoom }))
    return { center, zoom }
  }
  const initialAlpha = 1
  const expectedAfterAlpha = 0.001 ** (1 / graph.config.simulationDecay)
  async function reset() {
    const ticksBeforeReset = ticks
    graph.setPointPositions(before, true)
    graph.render(initialAlpha, 0)
    await waiter.wait()
    const beforeHash = await arrayHash(await positions())
    check(beforeHash === poseHash && !graph.isSimulationRunning && ticks === ticksBeforeReset, 'Failed to restore the exact pre-step state')
    check(graph.graph.linksNumber === fixture.linkCount && graph.graph.inputLinks === inputLinks, 'Topology changed before step')
    camera()
    await waiter.wait()
    health()
    return beforeHash
  }
  async function step(tick) {
    const previous = ticks
    probe?.begin(tick)
    const start = performance.now()
    graph.step()
    const submitMs = performance.now() - start
    await waiter.wait()
    const ms = performance.now() - start
    probe?.end()
    health()
    check(ticks === previous + 1 && Math.abs(afterAlpha - expectedAfterAlpha ** tick) < 1e-10, 'Step or cooling mismatch: ' + afterAlpha)
    return { tick, ms, submitMs, afterAlpha }
  }
  async function emptyFences() {
    const samples = []
    await waiter.wait()
    for (let i = 0; i < 4; i++) {
      const start = performance.now()
      await waiter.wait()
      samples.push({ ms: performance.now() - start, submitMs: 0 })
    }
    return samples
  }
  async function snapshot(xy) {
    const motion = checkMotion(before, xy, collisionStudy ? 'normal' : mode, pins, incident, kind === 'hubs' ? 1 : 0)
    return { afterHash: await arrayHash(xy), ...motion }
  }

  if (collisionStudy) {
    const sizes = graph.graph.inputPointSizes
    check(sizes?.length === pointCount && await arrayHash(sizes) === fixture.hashes.sizes, 'Unexpected collision point sizes')
    check(forces.simulationCollision === collision && forces.simulationRepulsion === fixture.config.simulationRepulsion &&
      forces.simulationLinkSpring === fixture.config.simulationLinkSpring, 'Collision comparison changed another force')
    const radii = Float32Array.from(sizes, size => size / 2 + graph.config.simulationCollisionPadding)
    window.measureCollisionBenchmark = async () => {
      const emptyFence = await emptyFences()
      const result = await measureCollisionSeries({ reset, step, positions, snapshot, warmup, count, ticksPerTrajectory, radii, pins, probe })
      check(ticks === (1 + warmup + count) * ticksPerTrajectory, 'Collision series advanced unexpected ticks')
      const validation = { poseHash, initialAlpha, expectedAfterAlpha, verifiedSteps: ticks, camera: camera(), check: result.check }
      if (probe) {
        const manifest = probe.manifest()
        probe.destroy()
        return { samples: result.samples, trajectories: result.trajectories, emptyFence, validation, probe: manifest }
      }
      return { samples: result.samples, trajectories: result.trajectories, emptyFence, validation }
    }
  } else {
    window.measureForceBenchmark = async () => {
      const samples = []
      const emptyFence = await emptyFences()
      for (let i = 0; i < warmup + count; i++) {
        const beforeHash = await reset()
        const duration = await step(1)
        const result = await snapshot(await positions())
        if (i >= warmup) samples.push({ round: i - warmup + 1, ...duration, beforeHash, ...result })
      }
      return { samples, emptyFence, validation: { poseHash, initialAlpha, expectedAfterAlpha, measured: samples.length, verifiedSteps: ticks, camera: camera() } }
    }
  }
  return { adapter: device.info, luma: window.luma.VERSION, pointCount, linkCount: fixture.linkCount,
    hashes: fixture.hashes, config, forces, poseHash, initialAlpha, viewport, camera: camera() }
}

window.openForceBenchmark = open
