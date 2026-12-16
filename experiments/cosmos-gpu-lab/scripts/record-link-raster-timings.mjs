// Publish the six links-only comparisons together, after checking the original
// pose, both engine orders, captured images and projected ribbon areas.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from './benchmark-source.mjs'
import { sampleColumns, summarize } from './package-timing-samples.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const study = join(lab, 'src/experiments/production-forces')
const [input, destination] = process.argv.slice(2)
assert.ok(input, 'Pass result.json from the link width benchmark')
const path = resolve(input)
const dir = dirname(path)
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const [raw, geometry, drawing] = await Promise.all([
  json(path), json(join(dir, 'ribbon-coverage.json')), json(join(study, 'draw-timings.json')),
])
const fixture = drawing.workloads.find(workload => workload.id === 'youtube-1000000')
const engines = ['webgl', 'webgpu']
const count = raw.manifest.protocol.count
assert.ok(count >= 2)
assert.equal(raw.runs.length, 24)
assert.deepEqual(raw.manifest.protocol.orders, [engines, engines.toReversed()])
assert.equal(raw.manifest.protocol.scissorSize, 16)
assert.equal(raw.packageRevision, drawing.packageRevision)
assert.equal(raw.pose.sha256, fixture.positionHash)
assert.equal(await sha256(join(dir, raw.pose.file)), fixture.positionHash)
assert.equal(geometry.positionSha256, fixture.positionHash)
assert.equal(geometry.linkCount, fixture.links)
assert.equal(geometry.linksSha256, fixture.hashes.links)
assert.equal(geometry.sourceSha256, fixture.hashes.source)
assert.deepEqual(geometry.camera, fixture.camera)
assert.deepEqual(geometry.viewport, { width: 961, height: 541 })
assert.equal(geometry.tick, 16)
assert.equal(geometry.cells.length, 6)
for (const engine of engines) assert.equal(raw.bundles[engine], drawing.packages[engine].sha256)

const runs = []
for (const dpr of [1, 2]) {
  for (const widthScale of [0.5, 1, 2]) {
    const cell = geometry.cells.find(cell => cell.dpr === dpr && cell.widthScale === widthScale)
    assert.equal(cell?.ribbonWidthDevicePx, Math.max(widthScale * dpr, 1) + 1)
    assert.ok(cell.lowerRibbonPixels <= cell.estimatedRibbonPixels && cell.estimatedRibbonPixels <= cell.upperRibbonPixels)
    for (const block of [1, 2]) {
      for (const engine of engines) {
        const run = raw.runs.find(row => row.dpr === dpr && row.linkWidthScale === widthScale && row.block === block && row.engine === engine)
        assert.equal(run?.status, 'complete', `Incomplete DPR ${dpr}, width ${widthScale}, ${engine}, block ${block}`)
        assert.equal(run.adapter.type, engine)
        assert.equal(run.adapter.gpu, 'apple')
        if (engine === 'webgl') assert.match(run.adapter.renderer, /Apple M3/i)
        else assert.equal(run.adapter.fallback, false)
        assert.deepEqual(run.camera, fixture.camera)
        assert.deepEqual(run.viewport, { width: 961, height: 541, dpr })
        assert.deepEqual(run.hashes, fixture.hashes)
        assert.equal(run.positionHash, fixture.positionHash)
        assert.equal(run.geometry.carrierDevicePx, cell.ribbonWidthDevicePx)
        assert.equal(run.geometry.thinAlpha, cell.thinAlpha)
        assert.deepEqual(run.linkSettings, {
          linkDefaultWidth: 1, linkWidthScale: widthScale, linkBlending: true,
          linkDefaultArrows: false, scaleLinksOnZoom: false, curvedLinks: false,
        })
        const proof = run.validation
        assert.equal(proof.tickCount, 0)
        assert.equal(proof.beforeHash, fixture.positionHash)
        assert.equal(proof.afterHash, fixture.positionHash)
        const rows = run.samples.links
        assert.equal(rows.length, count)
        assert.ok(rows.every((row, i) => row.tick === 16 && row.round === i + 1 && row.submitMs >= 0 && row.submitMs <= row.ms))
        assert.equal(proof.paint.clear.differentFromClear, 0)
        assert.ok(proof.paint.links.differentFromClear > 0)
        const paint = {}
        for (const [name, { redHistogram, ...pic }] of Object.entries(proof.paint)) {
          assert.equal(pic.width, 961 * dpr)
          assert.equal(pic.height, 541 * dpr)
          assert.equal(redHistogram.reduce((a, b) => a + b), pic.width * pic.height)
          assert.equal(await sha256(join(dir, pic.file)), pic.sha256)
          paint[name] = pic
        }
        if (dpr === 2 && widthScale === 1) {
          const prior = drawing.runs.find(row => row.workload === fixture.id && row.block === block && row.engine === engine)
          assert.equal(proof.paint.links.sha256, prior.validation.paint.links.sha256, 'Original links image changed')
        }
        const samples = Object.fromEntries(Object.entries(run.samples).map(([name, rows]) => [name, sampleColumns(rows)]))
        let controls
        if (run.controls) {
          assert.equal(run.controls.tickCount, 0)
          assert.equal(run.controls.afterHash, fixture.positionHash)
          assert.equal(paint.scissored.differentFromClear, 16 * 16)
          assert.equal(paint.scissored.outsideChanged, 0)
          assert.equal(paint.scissored.insideMismatch, 0)
          controls = {}
          for (const name of ['links', 'scissored', 'clear']) {
            const observations = run.controls.samples[name]
            assert.equal(observations.length, count)
            controls[name] = { ...summarize(observations), samples: sampleColumns(observations) }
          }
        }
        assert.equal(Boolean(controls), dpr === 2 && widthScale === 1)
        runs.push({
          engine, block, dpr, widthScale, luma: run.luma, adapter: run.adapter,
          summary: summarize(rows), submit: summarize(rows.map(({ submitMs }) => ({ ms: submitMs }))),
          samples, controls, validation: { ...proof, paint },
        })
      }
    }
  }
}
const browsers = new Set(raw.runs.map(row => row.browser))
assert.equal(browsers.size, 1)
const report = {
  device: raw.manifest.protocol.cpu, browser: `Chrome ${[...browsers][0]}`,
  workload: fixture.id, tick: 16, pointCount: fixture.points, linkCount: fixture.links,
  camera: fixture.camera, hashes: fixture.hashes, positionHash: fixture.positionHash,
  packages: drawing.packages, protocol: raw.manifest.protocol, cases: geometry.cells, runs,
  visibleCenterlines: geometry.visibleCenterlines, clippedCenterlineCssPx: geometry.clippedCenterlineCssPx,
  capture: relative(lab, path), harnessRevision: raw.source.revision, harnessArchiveSha256: raw.source.snapshotSha256,
  runnerSha256: raw.manifest.runnerSha256, hostSha256: raw.manifest.hostSha256,
  started: raw.manifest.started, finished: raw.manifest.updated,
}
const output = destination ?? join(study, 'link-raster-timings.json')
await writeFile(output, JSON.stringify(report, null, 2) + '\n')
console.log(`Saved ${runs.length} package measurements for ${report.cases.length} link-width and pixel-ratio settings.`)
