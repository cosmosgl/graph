import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkNativeGpu } from '../../../scripts/qualification-adapter.mjs'
import { sha256 } from './benchmark-source.mjs'
import { sampleColumns, summarize } from './package-timing-samples.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const [input, destination] = process.argv.slice(2)
assert.ok(input, 'Pass result.json from the completed WebGPU collision profile')
const path = resolve(input)
const raw = JSON.parse(await readFile(path))
const dir = join(lab, 'src/experiments/production-forces')
const prior = JSON.parse(await readFile(join(dir, 'collision-timings.json')))
const { protocol } = raw.manifest
const modes = ['off', 'on', 'split', 'timestamp']
const gpuStages = ['grid', 'slots', 'contacts', 'integration']
const gpuMetrics = [...gpuStages, 'collision', 'other', 'span', 'gaps']
const wallMetrics = ['ms', 'submitMs']
assert.ok(protocol.profile && !protocol.smoke)
assert.deepEqual(protocol.modes, modes)
assert.deepEqual(protocol.orders, [['webgpu'], ['webgpu']])
assert.deepEqual(protocol.modeOrders, [modes, modes.toReversed()])
assert.deepEqual(protocol.workloads, [prior.workload.id])
assert.deepEqual(protocol.viewport, prior.workload.viewport)
assert.equal(protocol.ticksPerTrajectory, 8)
assert.equal(protocol.warmup, 2)
assert.equal(protocol.count, 12)
assert.equal(protocol.startTick, 0)
assert.equal(protocol.initialAlpha, 1)
assert.match(protocol.cpu, /Apple M3/i)
assert.equal(raw.runs.length, modes.length * 2)
assert.equal(new Set(raw.runs.map(r => r.browser)).size, 1)
assert.equal(await sha256(join(dirname(path), 'source.tar.gz')), raw.source.snapshotSha256)
assert.equal(raw.packageRevision, prior.packageRevision)
assert.equal(raw.manifest.assets['webgpu.js'], prior.packages.webgpu.sha256)
assert.equal(raw.bundles.webgpu, prior.packages.webgpu.sha256)
assert.match(raw.manifest.probeSha256, /^[a-f0-9]{64}$/)
assert.equal(await sha256(join(dirname(path), 'collision-timestamp-probe.mjs')), raw.manifest.probeSha256)

function summarizeMetrics(samples, keys) {
  return Object.fromEntries(keys.map(key => [key, summarize(samples.map(row => ({ ms: row[key] })))]))
}

const runs = []
for (let block = 1; block <= 2; block++) {
  for (const mode of protocol.modeOrders[block - 1]) {
    const r = raw.runs.find(run => run.block === block && run.mode === mode)
    assert.ok(r?.status === 'complete' && !r.errors.length)
    assert.equal(r.engine, 'webgpu')
    checkNativeGpu(r.adapter, 'webgpu', 'apple')
    assert.ok(r.devices.some(name => /Apple M3/i.test(name)))

    // The uninstrumented block used these exact seeds, warmups and workload.
    // Compare all million final XY slots in each trajectory through its hash.
    const baseline = prior.runs.find(row => row.engine === 'webgpu' && row.block === block && row.mode === (mode === 'off' ? 'off' : 'on'))
    assert.deepEqual(r.config, baseline.config)
    assert.deepEqual(r.forces, baseline.forces)
    assert.deepEqual(r.hashes, prior.workload.hashes)
    assert.deepEqual(r.viewport, prior.workload.viewport)
    assert.equal(r.pointCount, prior.workload.points)
    assert.equal(r.linkCount, prior.workload.links)
    assert.equal(r.poseHash, prior.workload.hashes.positions)
    assert.equal(r.validation.check.beforeHash, r.poseHash)
    assert.deepEqual(r.validation.camera, r.camera)
    for (const key of ['first', 'last']) {
      assert.equal(r.validation.check[key].afterHash, baseline.checkpoints[key].afterHash)
    }
    assert.deepEqual(sampleColumns(r.trajectories), baseline.trajectories)
    assert.equal(r.validation.verifiedSteps, (1 + protocol.warmup + protocol.count) * protocol.ticksPerTrajectory)
    assert.equal(r.samples.length, protocol.count * protocol.ticksPerTrajectory)
    assert.equal(r.emptyFence.length, 4)
    summarize(r.emptyFence)

    const timestamped = mode === 'timestamp'
    const metrics = timestamped ? [...wallMetrics, ...gpuMetrics] : wallMetrics
    if (mode === 'split' || timestamped) {
      assert.equal(r.probe.mode, mode)
      assert.equal(r.probe.strategy, 'luma-split-compute-passes')
      assert.equal(r.probe.timestampFeature, true)
      assert.equal(r.probe.ticksChecked, r.validation.verifiedSteps)
      assert.deepEqual(r.probe.passes, raw.runs.find(run => run.mode === 'split').probe.passes)
    } else assert.equal(r.probe, undefined)

    const samples = r.samples.map((input, i) => {
      const row = { ...input }
      assert.equal(row.tick, i % protocol.ticksPerTrajectory + 1)
      assert.equal(row.round, Math.floor(i / protocol.ticksPerTrajectory) + 1)
      assert.ok(row.ms >= row.submitMs && row.submitMs >= 0)
      assert.ok(Math.abs(row.afterAlpha - 0.001 ** (row.tick / baseline.config.simulationDecay)) < 1e-9)
      if (timestamped) {
        row.collision = gpuStages.reduce((sum, key) => sum + row[key], 0)
        const gaps = row.span - row.collision - row.other
        // All five intervals are disjoint and come from the same GPU clock.
        assert.ok(gaps >= -1e-6 && row.span > 0 && row.collision > 0, 'GPU intervals exceed their enclosing span')
        row.gaps = Math.max(0, gaps)
      } else assert.equal(row.span, undefined)
      assert.ok(metrics.every(key => Number.isFinite(row[key]) && row[key] >= 0))
      return row
    })
    const summary = {}
    for (let tick = 1; tick <= protocol.ticksPerTrajectory; tick++) {
      summary['tick' + tick] = summarizeMetrics(samples.filter(row => row.tick === tick), metrics)
    }
    summary.first = summary.tick1
    summary.later = summarizeMetrics(samples.filter(row => row.tick > 1), metrics)
    runs.push({ block, mode, engine: r.engine, started: r.started, finished: r.finished, adapter: r.adapter,
      luma: r.luma, forces: r.forces, probe: r.probe, summary, samples: sampleColumns(samples),
      afterHashes: r.trajectories.map(series => series.afterHash), emptyFence: sampleColumns(r.emptyFence) })
  }
}
const report = { started: raw.manifest.started, finished: raw.manifest.updated, device: 'Apple M3', browser: 'Chrome ' + raw.runs[0].browser,
  packages: prior.packages, packageRevision: raw.packageRevision, harnessRevision: raw.source.revision,
  harnessArchiveSha256: raw.source.snapshotSha256, runnerSha256: raw.manifest.runnerSha256, probeSha256: raw.manifest.probeSha256,
  siteAssets: raw.manifest.assets, protocol, workload: prior.workload, runs,
  captures: [relative(lab, path), relative(lab, join(dirname(path), 'source.tar.gz'))] }
const output = destination ?? join(dir, 'collision-profile.json')
await writeFile(output, JSON.stringify(report, null, 2) + '\n')
console.log('Saved', runs.length, 'sessions to', output)
