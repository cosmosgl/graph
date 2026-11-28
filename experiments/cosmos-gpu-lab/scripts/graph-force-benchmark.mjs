import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'vite'
import { checkNativeGpu } from '../../../scripts/qualification-adapter.mjs'
import { captureBenchmarkSource, sha256 } from './benchmark-source.mjs'
import { drawingAssetHashes, saveDrawingRecord, serveDrawingSite, withDrawingBrowser } from './graph-drawing-host.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: {
  output: { type: 'string' }, bundles: { type: 'string' }, resume: { type: 'boolean' },
  smoke: { type: 'boolean' }, workload: { type: 'string' }, collision: { type: 'boolean' },
} })
assert.ok(values.output && values.bundles, 'Supply --bundles <sealed packages> and --output <fresh directory>')
const output = resolve(values.output)
const site = join(output, 'site')
const bundleDir = resolve(values.bundles)
const engines = ['webgl', 'webgpu']
const collisionStudy = Boolean(values.collision)
const modes = collisionStudy ? ['on', 'off'] : ['normal', 'off', 'repulsion', 'springs']
const workloads = collisionStudy ? ['hubs-1000000'] : ['youtube-1000000', 'hubs-1000000']
const selected = values.workload ? values.workload.split(',') : workloads
assert.ok(selected.length && selected.every(id => workloads.includes(id)) && new Set(selected).size === selected.length)
const cpu = cpus()[0].model
assert.match(cpu, /Apple M3/i)
const viewport = { width: 961, height: 541, dpr: 2 }
const smoke = Boolean(values.smoke)
const orders = smoke ? [engines] : [engines, engines.toReversed()]
const protocol = { workloads: selected, modes, smoke, orders, warmup: smoke ? 1 : 2, count: smoke ? 2 : 12, viewport,
  modeOrders: [modes, modes.toReversed()], startTick: 0, initialAlpha: 1, cpu }
if (collisionStudy) protocol.ticksPerTrajectory = 8
const reference = JSON.parse(await readFile(join(lab, 'src/experiments/production-forces/package-timings.json')))
const seal = JSON.parse(await readFile(join(bundleDir, 'source.json')))
assert.equal(seal.source, reference.packageRevision)
const bundles = {}
for (const engine of engines) {
  bundles[engine] = await sha256(join(bundleDir, engine + '.js'))
  assert.equal(bundles[engine], seal.sha256[engine + '.js'])
  assert.equal(bundles[engine], reference.packages[engine].sha256, 'Require original frame-study packages')
}
const hostSha256 = await sha256(fileURLToPath(new URL('./graph-drawing-host.mjs', import.meta.url)))
const runnerSha256 = await sha256(fileURLToPath(import.meta.url))
const pageName = 'graph-force-benchmark.html'
const save = (name, data) => saveDrawingRecord(output, name, data)
let capture
if (values.resume) {
  capture = JSON.parse(await readFile(join(output, 'result.json')))
  assert.deepEqual(capture.manifest.protocol, protocol)
  assert.deepEqual(capture.bundles, bundles)
  assert.equal(capture.packageRevision, seal.source)
  assert.equal(capture.manifest.runnerSha256, runnerSha256, 'Runner has changed. Start a new capture.')
  assert.equal(capture.manifest.hostSha256, hostSha256)
  assert.deepEqual(capture.manifest.assets, await drawingAssetHashes(site))
} else {
  await mkdir(dirname(output), { recursive: true })
  await mkdir(output)
  const source = await captureBenchmarkSource(resolve(lab, '../..'), lab, output)
  await build({ configFile: false, root: lab, base: './', logLevel: 'warn', build: {
    assetsInlineLimit: 0, outDir: site, rollupOptions: { input: join(lab, pageName) },
  } })
  for (const engine of engines) await copyFile(join(bundleDir, engine + '.js'), join(site, engine + '.js'))
  const assets = await drawingAssetHashes(site)
  for (const engine of engines) assert.equal(assets[engine + '.js'], bundles[engine])
  assert.ok(Object.values(assets).includes(reference.workloads.find(w => w.id === 'youtube-1000000').hashes.source))
  capture = { source, bundles, packageRevision: seal.source, runs: [],
    manifest: { protocol, runnerSha256, hostSha256, assets, node: process.version, command: process.argv.slice(2), started: new Date().toISOString() } }
  await save('result', capture)
}

const { url, close } = await serveDrawingSite(output, site, pageName)
console.log('Capture', output)
const lifecycle = { ready: () => typeof window.openForceBenchmark === 'function', dispose: () => window.disposeForceBenchmark() }

async function measure(workload, block, engine, mode) {
  const ref = reference.workloads.find(row => row.id === workload)
  const entry = { workload, block, engine, mode, started: new Date().toISOString(), status: 'failed', errors: [] }
  let stage = 'initializing graph'
  try {
    await withDrawingBrowser(url, viewport, entry, async page => {
      const settings = collisionStudy ? { collision: Number(mode === 'on'), ticksPerTrajectory: protocol.ticksPerTrajectory } : { mode }
      const metadata = await page.evaluate(args => window.openForceBenchmark(args), {
        workload, engine, ...settings, viewport, warmup: protocol.warmup, count: protocol.count,
      })
      Object.assign(entry, metadata)
      checkNativeGpu(entry.adapter, engine, 'apple')
      if (engine === 'webgl') assert.match(entry.adapter.renderer, /Apple M3/i)
      assert.equal(entry.pointCount, ref.points)
      assert.equal(entry.linkCount, ref.links)
      assert.deepEqual(entry.hashes, ref.hashes, 'Fixture data differ from the M3 frame study')
      assert.deepEqual(entry.viewport, viewport)
      assert.equal(entry.poseHash, ref.hashes.positions)
      assert.equal(entry.initialAlpha, 1)
      stage = 'timing and checking steps'
      const result = await page.evaluate(collision => collision ? window.measureCollisionBenchmark() : window.measureForceBenchmark(), collisionStudy)
      Object.assign(entry, result)
      assert.equal(entry.validation.poseHash, entry.poseHash)
      if (collisionStudy) {
        assert.equal(entry.forces.simulationCollision, settings.collision)
        assert.ok(entry.forces.simulationRepulsion > 0 && entry.forces.simulationLinkSpring > 0)
        assert.equal(entry.samples.length, protocol.count * protocol.ticksPerTrajectory)
        assert.equal(entry.trajectories.length, protocol.count)
        for (const [index, sample] of entry.samples.entries()) {
          assert.equal(sample.tick, index % protocol.ticksPerTrajectory + 1)
          assert.equal(sample.round, Math.floor(index / protocol.ticksPerTrajectory) + 1)
          assert.ok(Number.isFinite(sample.ms) && sample.ms >= sample.submitMs && sample.submitMs >= 0)
        }
        return
      }
      assert.equal(entry.samples.length, protocol.count)
      assert.equal(entry.validation.measured, protocol.count)
      for (const sample of entry.samples) {
        assert.equal(sample.tick, 1)
        assert.ok(Number.isFinite(sample.ms) && sample.ms >= sample.submitMs && sample.submitMs >= 0)
        assert.ok(Number.isFinite(sample.afterAlpha) && sample.afterAlpha <= 1 && sample.afterAlpha > 0)
        assert.match(sample.afterHash, /^[a-f0-9]{64}$/)
        assert.equal(sample.absent, workload === 'hubs-1000000' ? 1 : 0)
        assert.ok(mode === 'off' ? sample.moved === 0 : sample.moved > 0, 'Unexpected motion for ' + mode)
      }
    }, lifecycle)
    entry.status = 'complete'
  } catch (cause) {
    entry.errors.push(stage + ': ' + String(cause))
    console.error(workload, block, engine, mode, entry.errors)
  }
  entry.finished = new Date().toISOString()
  await save([workload, block, engine, mode, Date.now()].join('-'), entry)
  return entry
}

try {
  for (const workload of selected) {
    for (const [index, order] of orders.entries()) {
      const block = index + 1
      for (const mode of protocol.modeOrders[index]) {
        for (const engine of order) {
          const previous = capture.runs.findIndex(r => r.workload === workload && r.block === block && r.engine === engine && r.mode === mode)
          if (capture.runs[previous]?.status === 'complete') continue
          const entry = await measure(workload, block, engine, mode)
          if (previous < 0) capture.runs.push(entry)
          else capture.runs[previous] = entry
          capture.manifest.updated = entry.finished
          await save('result', capture)
          console.log(workload, 'block', block, engine, mode, entry.status)
          assert.equal(entry.status, 'complete', 'Incomplete force session, see the retained receipt')
        }
      }
    }
  }
} finally { await close() }
