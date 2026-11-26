// Publish a completed native M3 block to the static Lab. Keep the full raw capture in captures/.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const lab = fileURLToPath(new URL('../', import.meta.url))
const [input, destination] = process.argv.slice(2)
assert.ok(input, 'Pass the path to the benchmark result.json')
const path = resolve(input)
const raw = JSON.parse(await readFile(path, 'utf8'))
const { warmup, count, movingCount, orders, cpu } = raw.manifest.protocol
const specs = [
  ['lasso-22500', 'Lasso · 22,500 points', 22500, 0, 'Seeded 25-cluster Lasso Selection scene.'],
  ['dense-1000000', 'Dense communities · 1M points', 1000000, 999990, 'Dense communities with weighted springs, repulsion and collision.'],
  ['hubs-1000000', 'Hubs · 1M points', 1000000, 999990, 'The hub fixture has the same point and link counts as the dense fixture.'],
  ['youtube-65536', 'YouTube · 65,536 points', 65536, 432898, 'Induced SNAP YouTube graph at a fixed camera.'],
  ['youtube-1000000', 'YouTube · 1M points', 1000000, 2852734, 'Induced SNAP YouTube graph at a fixed camera.'],
]
const metrics = ['draw', 'step', 'stepAndDraw', 'movingCompleted', 'moving', 'emptyFence']
const engines = ['webgl', 'webgpu']
const blocks = [1, 2]
assert.deepEqual(orders, [engines, [...engines].reverse()])
assert.match(cpu, /Apple M3/i)

function summarize(samples) {
  const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b)
  assert.ok(sorted.every(value => Number.isFinite(value) && value >= 0), 'Invalid duration')
  const n = sorted.length
  if (!n) return { n: 0, p50: null, p95: null }
  return {
    n,
    p50: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1],
  }
}

// Group numeric columns in the download. Screenshots, per-refresh observations
// and the complete individual browser receipts stay in the raw capture.
function sampleColumns(rows) {
  return Object.fromEntries(Object.keys(rows[0] ?? {}).map(key => [key, rows.map(row => row[key])]))
}

const runs = []
const workloads = []
for (const [id, title, points, links, description] of specs) {
  const sessions = raw.runs.filter(run => run.workload === id)
  assert.equal(sessions.length, 4, `Expected both engines in both orders for ${id}`)
  const first = sessions[0]
  for (const block of blocks) {
    for (const engine of engines) {
      const run = sessions.find(item => item.block === block && item.engine === engine)
      assert.ok(run, `Missing block ${block}, ${engine} in ${id}`)
      assert.equal(run.status, 'complete', `Incomplete ${id} ${engine} order ${block}: ${run.errors.join(' / ')}`)
      assert.equal(run.pointCount, points)
      assert.equal(run.linkCount, links)
      assert.ok(run.inputHash && run.inputHash === first.inputHash, `Mismatched inputs for ${id}`)
      assert.deepEqual(run.viewport, first.viewport)
      assert.equal(run.adapter.type, engine)
      assert.equal(run.adapter.gpu, 'apple')
      if (engine === 'webgl') assert.match(run.adapter.renderer, /Apple M3/i)
      else assert.equal(run.adapter.fallback, false)
      assert.deepEqual(run.camera, first.camera)
      assert.deepEqual(run.hashes, first.hashes)
      assert.deepEqual(run.config, first.config)
      assert.equal(run.validation.matchedPositions, true)
      const modes = run.validation.modes
      assert.deepEqual(Object.keys(modes).sort(), ['combined', 'moving', 'split'])
      for (const [mode, proof] of Object.entries(modes)) {
        assert.equal(proof.status, 'complete')
        assert.equal(proof.positions[0], run.hashes.positions)
        assert.ok(proof.paint.differentFromCorner > 10)
        assert.equal(proof.tick, warmup + (mode === 'moving' ? movingCount : count))
        assert.equal(proof.paint.width, run.viewport.width * run.viewport.dpr)
        assert.equal(proof.paint.height, run.viewport.height * run.viewport.dpr)
      }
      assert.deepEqual(modes.split.positions, modes.combined.positions)
      const summary = Object.fromEntries(metrics.map(key => [key, summarize(run.samples[key])]))
      for (const key of metrics) {
        const { n, p50, p95 } = run.summary[key]
        assert.deepEqual(summary[key], { n, p50, p95 })
        if (['draw', 'step', 'stepAndDraw', 'moving'].includes(key)) {
          assert.equal(n, key === 'moving' ? movingCount : count)
          assert.ok(run.samples[key].every((sample, i) => sample.tick === warmup + i + 1))
        }
      }
      const { frames } = modes.moving.cadence
      assert.ok(frames.length >= 2, 'No completed moving-frame interval')
      assert.deepEqual(run.samples.movingCompleted, frames.slice(1).map((f, i) => ({
        tick: f.tick, ms: f.time - frames[i].time, tickDelta: f.tick - frames[i].tick,
      })))
      runs.push({
        workload: id, engine, block, status: run.status, started: run.started, finished: run.finished,
        adapter: run.adapter, luma: run.luma,
        samples: Object.fromEntries(metrics.map(key => [key, sampleColumns(run.samples[key])])),
        summary,
        validation: {
          manualPositionHashes: modes.split.positions,
          movingPositionHashes: modes.moving.positions,
          paint: Object.fromEntries(Object.entries(modes).map(([mode, proof]) => [mode, proof.paint])),
          observedWindow: [frames[0].tick, frames.at(-1).tick],
        },
      })
    }
  }
  const { viewport, hashes, inputHash, camera, config } = first
  workloads.push({
    id, title, points, links, viewport, camera, config, hashes, inputHash,
    description: `${description} ${viewport.width} × ${viewport.height} CSS px at ${viewport.dpr}×.`,
    checks: [
      'All sessions started with the same complete position array, input channels, camera and viewport.',
      `Within each engine, separate step and draw calls and a combined frame produced identical full position arrays at ticks 0, ${warmup} and ${warmup + count}.`,
      `All 12 final canvases contained a visible graph. The automatic loop reached tick ${warmup + movingCount} in every session.`,
    ],
  })
}
assert.equal(runs.length, raw.runs.length)
const browsers = new Set(raw.runs.map(run => run.browser))
assert.equal(browsers.size, 1, 'Browser version changed during the block')
const capture = relative(lab, dirname(path))
const report = {
  date: raw.manifest.started.slice(0, 10) + ' UTC', started: raw.manifest.started, finished: raw.manifest.updated,
  browser: `Chrome ${raw.runs[0].browser}`,
  device: 'Apple M3', packages: {
    webgl: { label: 'reference', sha256: raw.bundles.webgl },
    webgpu: { label: `candidate ${raw.packageRevision.slice(0, 8)}`, sha256: raw.bundles.webgpu },
  },
  packageRevision: raw.packageRevision, harnessRevision: raw.source.revision, harnessArchiveSha256: raw.source.snapshotSha256,
  runnerSha256: raw.manifest.runnerSha256, siteAssets: raw.manifest.assets, protocol: raw.manifest.protocol,
  workloads, runs,
  captures: [join(capture, basename(path)), join(capture, 'source.tar.gz')],
}
for (const engine of engines) assert.match(report.packages[engine].sha256, /^[a-f0-9]{64}$/)
const out = destination ?? join(lab, 'src/experiments/production-forces/package-timings.json')
await writeFile(out, JSON.stringify(report, null, 2) + '\n')
console.log(`Saved ${runs.length} sessions, ${workloads.length} workloads to ${out}`)
