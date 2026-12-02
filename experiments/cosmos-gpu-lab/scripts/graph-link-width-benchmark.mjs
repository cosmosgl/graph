import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { cpus } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'vite'
import { checkNativeGpu } from '../../../scripts/qualification-adapter.mjs'
import { captureBenchmarkSource, sha256 } from './benchmark-source.mjs'
import { drawingAssetHashes, saveDrawingRecord, serveDrawingSite, withDrawingBrowser } from './graph-drawing-host.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: {
  output: { type: 'string' }, bundles: { type: 'string' }, drawing: { type: 'string' }, resume: { type: 'boolean' },
} })
assert.ok(values.output && values.bundles && values.drawing, 'Supply --bundles <sealed packages>, --drawing <fixed-pose capture> and --output <fresh directory>')
const output = resolve(values.output)
const bundleDir = resolve(values.bundles)
const drawing = resolve(values.drawing)
const site = join(output, 'site')
const base = JSON.parse(await readFile(join(drawing, 'result.json')))
const workload = 'youtube-1000000'
const pose = base.poses[workload]
const study = JSON.parse(await readFile(join(lab, 'src/experiments/production-forces/draw-timings.json')))
const fixture = study.workloads.find(item => item.id === workload)
assert.equal(pose.sha256, fixture.positionHash)
assert.equal(await sha256(join(drawing, pose.file)), pose.sha256)
const engines = ['webgl', 'webgpu']
const ratios = [1, 2]
const widths = [0.5, 1, 2]
const bundleManifest = JSON.parse(await readFile(join(bundleDir, 'source.json')))
const bundles = {}
for (const engine of engines) {
  bundles[engine] = await sha256(join(bundleDir, engine + '.js'))
  assert.equal(bundles[engine], bundleManifest.sha256[engine + '.js'])
  assert.equal(bundles[engine], study.packages[engine].sha256)
}
assert.equal(bundleManifest.source, study.packageRevision)
const cpu = cpus()[0].model
assert.match(cpu, /Apple M3/i)
const schedule = []
for (const block of [1, 2]) {
  for (const dpr of block === 1 ? ratios : ratios.toReversed()) {
    for (const engine of block === 1 ? engines : engines.toReversed()) {
      const rotate = (ratios.indexOf(dpr) * 2 + engines.indexOf(engine)) % widths.length
      const order = [...widths.slice(rotate), ...widths.slice(0, rotate)]
      for (const linkWidthScale of block === 1 ? order : order.toReversed()) schedule.push({ block, dpr, engine, linkWidthScale })
    }
  }
}
const protocol = { workload, tick: pose.tick, warmup: 4, count: 12, cssWidth: 961, cssHeight: 541,
  ratios, widths, orders: [engines, engines.toReversed()], schedule, scissorSize: 16, cpu }
assert.equal(protocol.tick, 16)
const save = (file, obj) => saveDrawingRecord(output, file, obj)
let raw
if (values.resume) {
  raw = JSON.parse(await readFile(join(output, 'result.json')))
  assert.deepEqual(raw.manifest.protocol, protocol)
  assert.deepEqual(raw.bundles, bundles)
  assert.equal(raw.pose.sha256, await sha256(join(output, pose.file)))
  assert.deepEqual(raw.manifest.assets, await drawingAssetHashes(site))
  assert.equal(raw.manifest.runnerSha256, await sha256(fileURLToPath(import.meta.url)))
  assert.equal(raw.manifest.hostSha256, await sha256(fileURLToPath(new URL('./graph-drawing-host.mjs', import.meta.url))))
} else {
  await mkdir(dirname(output), { recursive: true })
  await mkdir(output)
  await mkdir(join(output, 'poses'))
  await copyFile(join(drawing, pose.file), join(output, pose.file))
  const source = await captureBenchmarkSource(resolve(lab, '../..'), lab, output)
  await build({ configFile: false, root: lab, base: './', logLevel: 'warn', build: {
    assetsInlineLimit: 0, outDir: site, rollupOptions: { input: join(lab, 'graph-drawing-benchmark.html') },
  } })
  for (const engine of engines) await copyFile(join(bundleDir, engine + '.js'), join(site, engine + '.js'))
  const assets = await drawingAssetHashes(site)
  assert.ok(Object.values(assets).includes(fixture.hashes.source))
  for (const engine of engines) assert.equal(assets[engine + '.js'], bundles[engine])
  raw = { source, bundles, packageRevision: bundleManifest.source, pose, poseCapture: relative(lab, drawing),
    manifest: { protocol, assets, runnerSha256: await sha256(fileURLToPath(import.meta.url)),
      hostSha256: await sha256(fileURLToPath(new URL('./graph-drawing-host.mjs', import.meta.url))),
      node: process.version, started: new Date().toISOString(), command: process.argv.slice(2) }, runs: [] }
  await save('result', raw)
}

async function checkPaint(page, entry, prefix, hasControls) {
  const paint = {}
  const base64 = {}
  for (const mode of hasControls ? ['clear', 'links', 'scissored'] : ['clear', 'links']) {
    await page.evaluate(mode => window.paintDrawing(mode), mode)
    const file = prefix + '-' + mode + '.png'
    const bytes = await page.locator('#graph canvas').screenshot({ path: join(output, file), timeout: 20000 })
    base64[mode] = bytes.toString('base64')
    paint[mode] = { file, sha256: await sha256(join(output, file)) }
  }
  const info = await page.evaluate(async base64 => {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const metrics = {}
    let full
    for (const [mode, data] of Object.entries(base64)) {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())
      canvas.width = bitmap.width; canvas.height = bitmap.height
      ctx.drawImage(bitmap, 0, 0); bitmap.close()
      const { width, height } = canvas
      const pixels = ctx.getImageData(0, 0, width, height).data
      const histogram = new Uint32Array(256)
      let changed = 0, rgbExcessSum = 0, outsideChanged = 0, insideMismatch = 0
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b, a] = [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]]
        if (a !== 255) throw new Error('Nonopaque canvas')
        histogram[r]++
        const differs = r !== 34 || g !== 34 || b !== 34
        if (differs) changed++
        rgbExcessSum += r + g + b - 102
        if (mode === 'scissored') {
          const row = Math.floor((i / 4) / width)
          const col = (i / 4) % width
          const inside = Math.abs(col + 0.5 - width / 2) < 8 && Math.abs(row + 0.5 - height / 2) < 8
          if (!inside && differs) outsideChanged++
          if (inside && (r !== full[i] || g !== full[i + 1] || b !== full[i + 2])) insideMismatch++
        }
      }
      metrics[mode] = { width, height, differentFromClear: changed, rgbExcessSum,
        meanRgbAboveClear: rgbExcessSum / (3 * width * height), redHistogram: Array.from(histogram) }
      if (mode === 'links') full = pixels
      if (mode === 'scissored') Object.assign(metrics[mode], { outsideChanged, insideMismatch })
    }
    return metrics
  }, base64)
  for (const [mode, proof] of Object.entries(info)) {
    Object.assign(paint[mode], proof)
    assert.equal(proof.width, protocol.cssWidth * entry.dpr)
    assert.equal(proof.height, protocol.cssHeight * entry.dpr)
  }
  assert.equal(paint.clear.differentFromClear, 0)
  assert.ok(paint.links.rgbExcessSum > 0)
  if (hasControls) {
    assert.equal(paint.scissored.outsideChanged, 0)
    assert.equal(paint.scissored.insideMismatch, 0)
    assert.equal(paint.scissored.differentFromClear, protocol.scissorSize ** 2)
    const previous = base.runs.filter(r => r.workload === workload && r.engine === entry.engine)
    assert.equal(previous.length, 2)
    assert.ok(previous.every(r => r.validation.paint.links.sha256 === paint.links.sha256), 'Original links-only pixels changed')
  }
  return paint
}

const server = await serveDrawingSite(output, site)
console.log('Capture', output)
try {
  for (const spec of schedule) {
    const { engine, block, linkWidthScale, dpr } = spec
    const id = [engine, block, 'dpr' + dpr, 'width' + linkWidthScale].join('-')
    const priorIndex = raw.runs.findIndex(r => r.id === id)
    if (raw.runs[priorIndex]?.status === 'complete') continue
    const hasControls = dpr === 2 && linkWidthScale === 1
    const viewport = { width: protocol.cssWidth, height: protocol.cssHeight, dpr }
    const entry = { id, ...spec, workload, tick: protocol.tick, viewport, status: 'failed', errors: [], started: new Date().toISOString() }
    const prefix = id + '-' + Date.now()
    let stage = 'setup'
    try {
      await withDrawingBrowser(server.url, viewport, entry, async page => {
        Object.assign(entry, await page.evaluate(args => window.openDrawing(args), {
          ...protocol, viewport, engine, linkWidthScale, modeOrder: ['links'], poseFile: pose.file, expectedHash: pose.sha256,
        }))
        checkNativeGpu(entry.adapter, engine, 'apple')
        if (engine === 'webgl') assert.match(entry.adapter.renderer, /Apple M3/i)
        assert.equal(entry.pointCount, fixture.points)
        assert.equal(entry.linkCount, fixture.links)
        assert.deepEqual(entry.hashes, fixture.hashes)
        assert.deepEqual(entry.camera, pose.camera)
        assert.equal(entry.positionHash, pose.sha256)
        assert.deepEqual(entry.linkSettings, { linkDefaultWidth: 1, linkWidthScale, linkBlending: true,
          linkDefaultArrows: false, scaleLinksOnZoom: false, curvedLinks: false })
        const requested = dpr * linkWidthScale
        entry.geometry = { requestedDevicePx: requested, carrierDevicePx: Math.max(1, requested) + 1, thinAlpha: Math.min(1, requested) }
        stage = 'timing links'
        const { samples, ...checks } = await page.evaluate(() => window.measureDrawing())
        entry.samples = samples
        entry.validation = checks
        if (hasControls) {
          stage = 'scissor timing'
          const order = block === 1 ? ['links', 'scissored', 'clear'] : ['clear', 'scissored', 'links']
          entry.controls = { order, ...await page.evaluate(order => window.measureDrawing(order), order) }
        }
        stage = 'paint'
        entry.validation.paint = await checkPaint(page, entry, prefix, hasControls)
      })
      entry.status = 'complete'
    } catch (error) { entry.errors.push(stage + ': ' + error); console.error(id, entry.errors) }
    entry.finished = new Date().toISOString()
    await save(prefix, entry)
    if (priorIndex < 0) raw.runs.push(entry)
    else raw.runs[priorIndex] = entry
    raw.manifest.updated = entry.finished
    await save('result', raw)
    console.log(id, entry.status)
  }
  if (raw.runs.some(r => r.status !== 'complete')) process.exitCode = 1
} finally { await server.close() }
