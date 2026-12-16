import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from './benchmark-source.mjs'
import { sampleColumns, summarize } from './package-timing-samples.mjs'
import { checkNativeGpu } from '../../../scripts/qualification-adapter.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const [input, destination] = process.argv.slice(2)
assert.ok(input, 'Pass the path to result.json from the completed force benchmark')
const path = resolve(input)
const raw = JSON.parse(await readFile(path))
const protocol = raw.manifest.protocol
const workloads = ['youtube-1000000', 'hubs-1000000']
const modes = ['normal', 'off', 'repulsion', 'springs']
const engines = ['webgl', 'webgpu']
assert.deepEqual([...protocol.workloads].sort(), [...workloads].sort())
assert.deepEqual(protocol.modes, modes)
assert.deepEqual(protocol.orders, [engines, engines.toReversed()])
assert.deepEqual(protocol.modeOrders, [modes, modes.toReversed()])
assert.equal(protocol.smoke, false)
assert.equal(protocol.count, 12)
assert.equal(protocol.warmup, 2)
assert.equal(protocol.initialAlpha, 1)
assert.equal(protocol.startTick, 0)
assert.match(protocol.cpu, /Apple M3/i)
assert.equal(raw.runs.length, 2 * modes.length * workloads.length * engines.length)
assert.equal(await sha256(join(dirname(path), 'source.tar.gz')), raw.source.snapshotSha256)
const prior = JSON.parse(await readFile(join(lab, 'src/experiments/production-forces/package-timings.json')))
assert.equal(raw.packageRevision, prior.packageRevision)
for (const engine of engines) {
  assert.equal(raw.bundles[engine], prior.packages[engine].sha256)
  assert.equal(raw.bundles[engine], raw.manifest.assets[engine + '.js'])
}
const browsers = new Set(raw.runs.map(x => x.browser))
assert.equal(browsers.size, 1)
const specs = []
const runs = []
for (const workload of workloads) {
  const ref = prior.workloads.find(item => item.id === workload)
  const normal = raw.runs.find(row => row.workload === workload && row.mode === 'normal')
  // Hubs pins point 0 plus one anchor for every group of 65 points.
  const expectedPins = workload === 'hubs-1000000' ? 1 + Math.ceil((ref.points - 2) / 65) : 0
  const expectedIsolated = normal.samples[0].isolatedLive
  assert.ok(Number.isSafeInteger(expectedIsolated) && expectedIsolated >= 0)
  const forceFor = { repulsion: 'simulationRepulsion', springs: 'simulationLinkSpring' }
  specs.push({ id: workload, title: ref.title, points: ref.points, links: ref.links, hashes: ref.hashes, viewport: ref.viewport })
  for (const [index, order] of protocol.orders.entries()) {
    const block = index + 1
    for (const engine of order) {
      const run = { workload, engine, block, summary: {}, samples: {}, controls: {}, modes: {} }
      for (const mode of modes) {
        const r = raw.runs.find(x => x.workload === workload && x.engine === engine && x.block === block && x.mode === mode)
        assert.ok(r && r.status === 'complete' && !r.errors.length, 'Missing completed ' + [workload, engine, block, mode].join(' '))
        checkNativeGpu(r.adapter, engine, 'apple')
        assert.ok(r.devices.some(name => /Apple M3/i.test(name)))
        assert.equal(r.pointCount, ref.points)
        assert.equal(r.linkCount, ref.links)
        assert.deepEqual(r.viewport, ref.viewport)
        assert.deepEqual(r.camera, ref.camera)
        assert.deepEqual(r.hashes, ref.hashes)
        assert.equal(r.poseHash, ref.hashes.positions)
        assert.equal(r.validation.poseHash, r.poseHash)
        assert.equal(r.initialAlpha, 1)
        assert.equal(r.samples.length, protocol.count)
        assert.equal(r.validation.measured, protocol.count)
        assert.equal(r.validation.verifiedSteps, protocol.warmup + protocol.count)
        assert.equal(r.emptyFence.length, 4)
        summarize(r.emptyFence)
        const expectedForces = Object.fromEntries(Object.entries(normal.forces).map(([key, strength]) =>
          [key, mode === 'normal' || key === forceFor[mode] ? strength : 0]))
        assert.deepEqual(r.forces, expectedForces)
        if (forceFor[mode]) assert.ok(r.forces[forceFor[mode]] > 0)
        for (const [index, sample] of r.samples.entries()) {
          assert.equal(sample.round, index + 1)
          assert.equal(sample.tick, 1)
          assert.equal(sample.beforeHash, ref.hashes.positions)
          assert.equal(sample.pinned, expectedPins)
          assert.equal(sample.isolatedLive, expectedIsolated)
          assert.ok(sample.movedIsolated >= 0 && sample.movedIsolated <= sample.isolatedLive)
          assert.ok(Number.isFinite(sample.ms) && sample.ms >= sample.submitMs && sample.submitMs >= 0)
          assert.ok(Math.abs(sample.afterAlpha - r.validation.expectedAfterAlpha) < 1e-10)
          assert.match(sample.afterHash, /^[a-f0-9]{64}$/)
          assert.equal(sample.absent, workload === 'hubs-1000000' ? 1 : 0)
          assert.ok(mode === 'off' ? sample.moved === 0 : sample.moved > 0)
          if (mode === 'springs') assert.equal(sample.movedIsolated, 0)
          if (mode === 'off') assert.equal(sample.afterHash, sample.beforeHash)
        }
        run.summary[mode] = summarize(r.samples)
        run.samples[mode] = sampleColumns(r.samples)
        run.controls[mode] = sampleColumns(r.emptyFence)
        run.modes[mode] = { started: r.started, finished: r.finished, forces: r.forces, config: r.config, validation: r.validation }
        run.adapter = r.adapter
        run.luma = r.luma
      }
      runs.push(run)
    }
  }
}
const report = {
  started: raw.manifest.started, finished: raw.manifest.updated, device: 'Apple M3', browser: 'Chrome ' + raw.runs[0].browser,
  packages: prior.packages, packageRevision: raw.packageRevision,
  harnessRevision: raw.source.revision, harnessArchiveSha256: raw.source.snapshotSha256, runnerSha256: raw.manifest.runnerSha256,
  siteAssets: raw.manifest.assets, protocol, workloads: specs, runs,
  captures: [relative(lab, path), relative(lab, join(dirname(path), 'source.tar.gz'))],
}
const out = destination ?? join(lab, 'src/experiments/production-forces/force-timings.json')
await writeFile(out, JSON.stringify(report, null, 2) + '\n')
console.log('Saved', raw.runs.length, 'force sessions to', out)
