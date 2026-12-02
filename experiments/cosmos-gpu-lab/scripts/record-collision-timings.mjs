import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkNativeGpu } from '../../../scripts/qualification-adapter.mjs'
import { sha256 } from './benchmark-source.mjs'
import { sampleColumns, summarize } from './package-timing-samples.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const [input, destination] = process.argv.slice(2)
assert.ok(input, 'Pass result.json from the completed M3 collision benchmark')
const path = resolve(input)
const raw = JSON.parse(await readFile(path))
const prior = JSON.parse(await readFile(join(lab, 'src/experiments/production-forces/force-timings.json')))
const workload = prior.workloads.find(row => row.id === 'hubs-1000000')
const baseline = prior.runs.find(row => row.workload === workload.id).modes.normal
const engines = ['webgl', 'webgpu']
const modes = ['on', 'off']
const protocol = raw.manifest.protocol
assert.equal(protocol.smoke, false)
assert.deepEqual(protocol.workloads, [workload.id])
assert.deepEqual(protocol.orders, [engines, engines.toReversed()])
assert.deepEqual(protocol.modes, modes)
assert.deepEqual(protocol.modeOrders, [modes, modes.toReversed()])
assert.equal(protocol.warmup, 2)
assert.equal(protocol.count, 12)
assert.equal(protocol.ticksPerTrajectory, 8)
assert.equal(protocol.initialAlpha, 1)
assert.equal(protocol.startTick, 0)
assert.match(protocol.cpu, /Apple M3/i)
assert.equal(await sha256(join(dirname(path), 'source.tar.gz')), raw.source.snapshotSha256)
assert.equal(raw.packageRevision, prior.packageRevision)
for (const engine of engines) {
  assert.equal(raw.manifest.assets[engine + '.js'], prior.packages[engine].sha256)
  assert.equal(raw.bundles[engine], prior.packages[engine].sha256)
}
assert.equal(raw.runs.length, 8)
assert.equal(new Set(raw.runs.map(r => r.browser)).size, 1)
const expectedPins = 1 + Math.ceil((workload.points - 2) / 65)
const runs = []
function checkMotion(check) {
  assert.match(check.afterHash, /^[a-f0-9]{64}$/)
  assert.equal(check.absent, 1)
  assert.equal(check.pinned, expectedPins)
  assert.ok(check.moved > 0 && check.moved <= workload.points - expectedPins - check.absent)
  assert.ok(Number.isFinite(check.maxDelta) && check.maxDelta >= check.rmsDelta && check.rmsDelta > 0)
}
for (const [index, order] of protocol.orders.entries()) {
  const block = index + 1
  for (const mode of protocol.modeOrders[index]) {
    for (const engine of order) {
      const r = raw.runs.find(run => run.block === block && run.engine === engine && run.mode === mode)
      assert.ok(r && r.status === 'complete' && !r.errors.length, 'Missing validated ' + [block, engine, mode].join(' '))
      checkNativeGpu(r.adapter, engine, 'apple')
      assert.ok(r.devices.some(name => /Apple M3/i.test(name)))
      assert.equal(r.workload, workload.id)
      assert.equal(r.pointCount, workload.points)
      assert.equal(r.linkCount, workload.links)
      assert.deepEqual(r.hashes, workload.hashes)
      assert.deepEqual(r.viewport, workload.viewport)
      assert.deepEqual(r.camera, baseline.validation.camera)
      assert.deepEqual(r.validation.camera, r.camera)
      const strength = mode === 'on' ? 1 : 0
      assert.deepEqual(r.config, { ...baseline.config, simulationCollision: strength })
      assert.deepEqual(r.forces, { ...baseline.forces, simulationCollision: strength })
      assert.equal(r.poseHash, workload.hashes.positions)
      assert.equal(r.validation.poseHash, r.poseHash)
      assert.equal(r.initialAlpha, protocol.initialAlpha)
      assert.equal(r.validation.verifiedSteps, (1 + protocol.warmup + protocol.count) * protocol.ticksPerTrajectory)
      assert.equal(r.samples.length, protocol.count * protocol.ticksPerTrajectory)
      assert.equal(r.trajectories.length, protocol.count)
      assert.equal(r.emptyFence.length, 4)
      summarize(r.emptyFence)
      for (const [i, trajectory] of r.trajectories.entries()) {
        assert.equal(trajectory.round, i + 1)
        assert.equal(trajectory.beforeHash, r.poseHash)
        checkMotion(trajectory)
      }
      for (const [i, sample] of r.samples.entries()) {
        const tick = i % protocol.ticksPerTrajectory + 1
        assert.equal(sample.tick, tick)
        assert.equal(sample.round, Math.floor(i / protocol.ticksPerTrajectory) + 1)
        assert.ok(Number.isFinite(sample.ms) && sample.ms >= sample.submitMs && sample.submitMs >= 0)
        const expectedAlpha = 0.001 ** (tick / baseline.config.simulationDecay)
        assert.ok(Math.abs(sample.afterAlpha - expectedAlpha) < 1e-9, 'Incorrect cooling at tick ' + tick)
      }
      const check = r.validation.check
      assert.equal(check.beforeHash, r.poseHash)
      for (const [checkpoint, tick] of [[check.first, 1], [check.last, protocol.ticksPerTrajectory]]) {
        assert.equal(checkpoint.tick, tick)
        checkMotion(checkpoint)
        assert.equal(checkpoint.overlap.stride, 61)
        assert.ok(Number.isInteger(checkpoint.overlap.pairs) && checkpoint.overlap.pairs >= 0)
        assert.ok(Number.isFinite(checkpoint.overlap.rmsDepth) && Number.isFinite(checkpoint.overlap.maxDepth))
      }
      const summary = {}
      for (let tick = 1; tick <= protocol.ticksPerTrajectory; tick++) {
        summary['tick' + tick] = summarize(r.samples.filter(s => s.tick === tick))
      }
      summary.later = summarize(r.samples.filter(s => s.tick > 1))
      // The engine's complete probes and every final-position check stay in the raw receipts.
      const checkpoints = Object.fromEntries(['first', 'last'].map(name => {
        const { probes, ...motion } = check[name]
        return [name, motion]
      }))
      runs.push({ block, mode, engine, started: r.started, finished: r.finished, adapter: r.adapter, luma: r.luma,
        config: r.config, forces: r.forces, summary, samples: sampleColumns(r.samples),
        emptyFence: sampleColumns(r.emptyFence), checkBeforeHash: check.beforeHash, checkpoints, trajectories: sampleColumns(r.trajectories) })
    }
  }
}

function probeRms(a, b) {
  assert.ok(a.length > 1 && a.length === b.length)
  let squared = 0
  for (const [i, [id, x, y]] of a.entries()) {
    assert.equal(id, b[i][0])
    squared += (x - b[i][1]) ** 2 + (y - b[i][2]) ** 2
  }
  const rms = Math.sqrt(squared / a.length)
  assert.ok(Number.isFinite(rms))
  return rms
}
// Compare the same free IDs on fresh seeded trajectories. Same-setting repeats
// bound the position drift seen without toggling collision.
const comparisons = []
for (const engine of engines) {
  const probes = (block, mode, key) => raw.runs.find(r => r.engine === engine && r.block === block && r.mode === mode).validation.check[key].probes
  for (const key of ['first', 'last']) {
    const repeatRms = Object.fromEntries(modes.map(mode => [mode, probeRms(probes(1, mode, key), probes(2, mode, key))]))
    const toggleRms = [1, 2].map(block => probeRms(probes(block, 'off', key), probes(block, 'on', key)))
    assert.ok(Math.min(...toggleRms) > Math.max(...Object.values(repeatRms)), 'Toggle movement did not exceed repeat drift on ' + engine + ' at ' + key)
    comparisons.push({ engine, tick: key === 'first' ? 1 : protocol.ticksPerTrajectory, count: probes(1, 'on', key).length, repeatRms, toggleRms })
  }
}
const report = { started: raw.manifest.started, finished: raw.manifest.updated, device: 'Apple M3', browser: 'Chrome ' + raw.runs[0].browser,
  packages: prior.packages, packageRevision: raw.packageRevision, harnessRevision: raw.source.revision,
  harnessArchiveSha256: raw.source.snapshotSha256, runnerSha256: raw.manifest.runnerSha256, siteAssets: raw.manifest.assets,
  protocol, workload, comparisons, runs, captures: [relative(lab, path), relative(lab, join(dirname(path), 'source.tar.gz'))] }
const output = destination ?? join(lab, 'src/experiments/production-forces/collision-timings.json')
await writeFile(output, JSON.stringify(report, null, 2) + '\n')
console.log('Saved', runs.length, 'collision sessions to', output)
