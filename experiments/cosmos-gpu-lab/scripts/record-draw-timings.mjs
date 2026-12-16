import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sampleColumns, summarize } from './package-timing-samples.mjs'
import { sha256 } from './benchmark-source.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const study = join(lab, 'src/experiments/production-forces')
const [input, destination] = process.argv.slice(2)
assert.ok(input, 'Pass the result.json from the native drawing benchmark')
const path = resolve(input)
const captureDir = dirname(path)
const raw = JSON.parse(await readFile(path, 'utf8'))
const previous = JSON.parse(await readFile(join(study, 'package-timings.json'), 'utf8'))
const { protocol } = raw.manifest
const { tick, count, warmup, viewport, orders } = protocol
const engines = ['webgl', 'webgpu']
const modes = ['points', 'links', 'both', 'owned']
const ids = ['dense-1000000', 'youtube-1000000']
assert.equal(tick, 16)
assert.deepEqual(orders, [engines, [...engines].reverse()])
assert.deepEqual(viewport, { width: 961, height: 541, dpr: 2 })
assert.ok(count >= 2 && warmup > 0)
assert.equal(raw.runs.length, ids.length * orders.length * engines.length)

const workloads = []
const runs = []
for (const id of ids) {
  const fixture = previous.workloads.find(workload => workload.id === id)
  const pose = raw.poses[id]
  assert.equal(pose.engine, 'webgl')
  assert.equal(pose.tick, tick)
  assert.equal(pose.pointCount, fixture.points)
  assert.equal(pose.linkCount, fixture.links)
  assert.equal(pose.initialHash, fixture.hashes.positions)
  assert.deepEqual(pose.hashes, fixture.hashes)
  assert.deepEqual(pose.camera, fixture.camera)
  assert.equal(await sha256(join(captureDir, pose.file)), pose.sha256)
  const controls = previous.runs.filter(row => row.workload === id && row.engine === 'webgl')
  assert.equal(controls.length, 2)
  assert.ok(controls.every(row => row.validation.manualPositionHashes[tick] === pose.sha256),
    `The frozen ${id} layout differs from the WebGL frame study at tick ${tick}`)

  for (const [index, order] of orders.entries()) {
    for (const engine of order) {
      const run = raw.runs.find(row => row.workload === id && row.engine === engine && row.block === index + 1)
      assert.equal(run?.status, 'complete', `Incomplete ${id}, ${engine}, block ${index + 1}`)
      assert.equal(run.adapter.type, engine)
      assert.equal(run.adapter.gpu, 'apple')
      if (engine === 'webgl') assert.match(run.adapter.renderer, /Apple M3/i)
      else assert.equal(run.adapter.fallback, false)
      assert.deepEqual(run.viewport, viewport)
      assert.deepEqual(run.camera, pose.camera)
      assert.deepEqual(run.hashes, pose.hashes)
      const proof = run.validation
      assert.equal(proof.beforeHash, pose.sha256)
      assert.equal(proof.afterHash, pose.sha256)
      assert.equal(proof.tickCount, 0, 'Replay graph advanced during drawing')
      assert.deepEqual(run.modeOrder, protocol.modeOrders[index])
      assert.equal(proof.paint.clear.differentFromClear, 0)
      assert.ok(proof.contributions.pointContribution > 10 && proof.contributions.linkContribution > 10)
      for (const mode of ['clear', ...modes]) {
        const paint = proof.paint[mode]
        assert.equal(paint.width, viewport.width * viewport.dpr)
        assert.equal(paint.height, viewport.height * viewport.dpr)
        if (mode !== 'clear') assert.ok(paint.differentFromClear > 10)
        assert.equal(await sha256(join(captureDir, paint.file)), paint.sha256)
      }
      const samples = {}
      const summary = {}
      for (const mode of [...modes, 'emptyFence']) {
        const rows = run.samples[mode]
        assert.ok(rows.length > 0)
        if (mode !== 'emptyFence') {
          assert.equal(rows.length, count)
          assert.ok(rows.every((row, i) => row.tick === tick && row.round === i + 1))
        }
        assert.ok(rows.every(row => row.submitMs >= 0 && row.submitMs <= row.ms))
        summary[mode] = summarize(rows)
        samples[mode] = sampleColumns(rows)
      }
      runs.push({ workload: id, engine, block: run.block, modeOrder: run.modeOrder, started: run.started,
        finished: run.finished, adapter: run.adapter, luma: run.luma,
        summary, samples, validation: proof })
    }
  }
  workloads.push({
    id, title: fixture.title, points: fixture.points, links: fixture.links, camera: pose.camera, hashes: pose.hashes,
    positionHash: pose.sha256,
    description: `Reference tick ${tick} · zoom ${pose.camera.zoom} · ${viewport.width} × ${viewport.height} CSS px at ${viewport.dpr}×.`,
    checks: [
      `The frozen position array matches both earlier WebGL runs at tick ${tick}. Both packages retained those exact coordinates throughout timing.`,
      'A clear-only control and captures of each draw mode verified that points and links contributed visible pixels.',
    ],
  })
}
const browsers = [...new Set(raw.runs.map(run => run.browser))]
assert.equal(browsers.length, 1)
for (const engine of engines) assert.equal(raw.bundles[engine], previous.packages[engine].sha256)
const report = {
  device: 'Apple M3', browser: `Chrome ${browsers[0]}`, date: raw.manifest.started.slice(0, 10) + ' UTC',
  packages: previous.packages, packageRevision: raw.packageRevision, protocol,
  harnessRevision: raw.source.revision, harnessArchiveSha256: raw.source.snapshotSha256,
  runnerSha256: raw.manifest.runnerSha256, started: raw.manifest.started, finished: raw.manifest.updated,
  capture: relative(lab, path), workloads, runs,
}
const output = destination ?? join(study, 'draw-timings.json')
await writeFile(output, JSON.stringify(report, null, 2) + '\n')
console.log(`Recorded ${runs.length} native drawing sessions in ${output}`)
