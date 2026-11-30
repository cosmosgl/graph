import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { cpus } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import { build } from 'vite'
import { checkNativeGpu } from '../../../scripts/qualification-adapter.mjs'
import { assertYoutubeFixtureAsset, captureBenchmarkSource, sha256 } from './benchmark-source.mjs'
import { prepareLassoBenchmarkFixture } from './benchmark-lasso-fixture.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const repo = resolve(lab, '../..')
const { values } = parseArgs({ options: {
  output: { type: 'string' }, bundles: { type: 'string' }, workload: { type: 'string' },
  resume: { type: 'boolean' }, warmup: { type: 'string', default: '4' }, samples: { type: 'string', default: '12' },
  'moving-samples': { type: 'string', default: '32' },
} })
assert.ok(values.output && values.bundles, 'Supply --output <capture directory> and --bundles <sealed directory containing source.json, webgl.js and webgpu.js>')
const output = resolve(values.output)
const bundleDir = resolve(values.bundles)
const names = ['lasso-22500', 'dense-1000000', 'hubs-1000000', 'youtube-65536', 'youtube-1000000']
const selected = values.workload ? values.workload.split(',') : names
assert.ok(selected.length && selected.every(s => names.includes(s)), 'Choose --workload from ' + names.join(', '))
const lassoFixtureFile = '__cosmos_benchmark_lasso.bin'
const needsLasso = selected.includes('lasso-22500')
const warmup = Number(values.warmup)
const count = Number(values.samples)
const movingCount = Number(values['moving-samples'])
for (const [n, min, max] of [[warmup, 1, 100], [count, 2, 100], [movingCount, 2, 180]]) {
  assert.ok(Number.isSafeInteger(n) && n >= min && n <= max, 'Invalid benchmark window')
}
const cpu = cpus()[0].model
assert.match(cpu, /Apple M3/i, 'Requires the native M3')
const orders = [['webgl', 'webgpu'], ['webgpu', 'webgl']]
const viewports = Object.fromEntries(names.map(name => [name, name === 'lasso-22500'
  ? { width: 680, height: 536, dpr: 1 } : { width: 961, height: 541, dpr: 2 }]))
const protocol = { warmup, count, movingCount, viewports, orders, cpu }
const site = join(output, 'site')
const sourceManifest = JSON.parse(await readFile(join(bundleDir, 'source.json'), 'utf8'))
const bundles = {}
for (const engine of orders[0]) {
  bundles[engine] = await sha256(join(bundleDir, engine + '.js'))
  assert.equal(bundles[engine], sourceManifest.sha256[engine + '.js'], 'Sealed bundle digest changed')
}
const save = async (name, object) => {
  const path = join(output, name + '.json')
  await writeFile(path + '.tmp', JSON.stringify(object, null, 2) + '\n')
  await rename(path + '.tmp', path)
}
const digest = value => createHash('sha256').update(value).digest('hex')
const pageFiles = async () => {
  const files = await readdir(site, { recursive: true, withFileTypes: true })
  const hashes = {}
  for (const file of files.filter(f => f.isFile())) {
    const path = join(file.parentPath ?? file.path, file.name)
    hashes[relative(site, path)] = await sha256(path)
  }
  return hashes
}

let capture
if (values.resume) {
  capture = JSON.parse(await readFile(join(output, 'result.json'), 'utf8'))
  assert.deepEqual(capture.manifest.protocol, protocol, 'Use the original sampling protocol when resuming')
  assert.deepEqual(capture.bundles, bundles, 'Use the same sealed packages')
  assert.equal(capture.packageRevision, sourceManifest.source)
  assert.deepEqual(await pageFiles(), capture.manifest.assets, 'Archived browser harness or engine changed')
  assert.equal(await sha256(fileURLToPath(import.meta.url)), capture.manifest.runnerSha256, 'Runner changed; use a fresh output directory')
} else {
  await mkdir(dirname(output), { recursive: true })
  await mkdir(output)
  const source = await captureBenchmarkSource(repo, lab, output)
  await build({ configFile: false, root: lab, base: './', logLevel: 'warn', build: {
    assetsInlineLimit: 0, outDir: site, rollupOptions: { input: join(lab, 'graph-frame-benchmark.html') },
  } })
  for (const engine of orders[0]) await copyFile(join(bundleDir, engine + '.js'), join(site, engine + '.js'))
  if (needsLasso) await writeFile(join(site, lassoFixtureFile), await prepareLassoBenchmarkFixture())
  const assets = await pageFiles()
  for (const engine of orders[0]) assert.equal(assets[engine + '.js'], bundles[engine])
  capture = {
    source, bundles, packageRevision: sourceManifest.source,
    manifest: { ...protocol, protocol, sourceManifest, assets, runnerSha256: await sha256(fileURLToPath(import.meta.url)),
      node: process.version, started: new Date().toISOString(), command: process.argv.slice(2) },
    runs: [],
  }
}
if (values.resume && needsLasso) {
  assert.ok(Object.hasOwn(capture.manifest.assets, lassoFixtureFile),
    'Frozen site lacks the Lasso mesh. Start a fresh capture to generate it.')
}
if (selected.some(workload => workload.startsWith('youtube-'))) {
  const datasetDigest = '1b4f834c6acf374905934cc4fd65ded5ef8116fd73016db5e15ee8177da0f8b5'
  assertYoutubeFixtureAsset(capture.manifest.assets, datasetDigest, values.resume)
}
if (!values.resume) await save('result', capture)
const server = createServer(async (request, response) => {
  try {
    const path = resolve(site, '.' + new URL(request.url, 'http://localhost').pathname)
    if (!path.startsWith(site + sep)) { response.writeHead(403).end(); return }
    const data = await readFile(path)
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.html') ? 'text/html' : 'application/octet-stream'
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(data)
  } catch { response.writeHead(404).end() }
})
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + server.address().port + '/graph-frame-benchmark.html'
console.log('Capture', output)
const resultFor = (block, workload, engine) => capture.runs.find(r => r.block === block && r.workload === workload && r.engine === engine)

function distribution(rows) {
  const quantiles = field => {
    const sorted = rows.map(row => row[field]).sort((a, b) => a - b)
    const n = sorted.length
    return n ? [(sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2, sorted[Math.ceil(n * 0.95) - 1]] : [null, null]
  }
  const [p50, p95] = quantiles('ms')
  const [submitP50, submitP95] = rows.length && rows[0].submitMs !== undefined ? quantiles('submitMs') : [null, null]
  return { n: rows.length, p50, p95, submitP50, submitP95 }
}

async function paintedCanvas(page, path) {
  const screenshot = await page.locator('#graph canvas').screenshot({ path, timeout: 15000 })
  const proof = await page.evaluate(async base64 => {
    const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob())
    const c = document.createElement('canvas')
    c.width = image.width; c.height = image.height
    const ctx = c.getContext('2d')
    ctx.drawImage(image, 0, 0)
    image.close()
    const rgba = ctx.getImageData(0, 0, c.width, c.height).data
    const pixels = new Uint32Array(rgba.buffer)
    let different = 0
    for (const p of pixels) if (p !== pixels[0]) different++
    return { width: c.width, height: c.height, differentFromCorner: different }
  }, screenshot.toString('base64'))
  assert.ok(proof.differentFromCorner > 10, 'Paused final canvas has no visible graph')
  return { ...proof, sha256: digest(screenshot), file: path.split(sep).at(-1) }
}

async function run(block, workload, engine) {
  const [kind, n] = workload.split('-')
  const viewport = viewports[workload]
  const entry = { block, workload, engine, viewport, status: 'failed', samples: {}, summary: {}, validation: { modes: {}, matchedPositions: false }, errors: [] }
  const started = Date.now()
  entry.started = new Date(started).toISOString()
  const prefix = [workload, block, engine, started].join('-')
  let browser
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: false, timeout: 20000 })
    entry.browser = browser.version()
    const cdp = await browser.newBrowserCDPSession()
    const devices = (await cdp.send('SystemInfo.getInfo')).gpu.devices.map(d => d.deviceString)
    assert.ok(devices.some(d => /Apple M3/i.test(d)), 'Chrome did not report a native M3')
    entry.devices = devices
    const modes = block === 1 ? ['split', 'combined', 'moving'] : ['moving', 'combined', 'split']
    for (const mode of modes) {
      const page = await browser.newPage({ viewport: { width: viewport.width + 24, height: viewport.height + 32 }, deviceScaleFactor: viewport.dpr })
      const diagnostics = []
      page.on('pageerror', error => diagnostics.push(String(error)))
      page.on('console', message => { if (message.type() === 'error') diagnostics.push(message.text()) })
      let stage = 'opening package'
      let timedOut = false
      const timeout = setTimeout(() => { timedOut = true; page.close().catch(() => {}) }, 150000)
      try {
        await page.bringToFront()
        await page.goto(url)
        await page.waitForFunction(() => typeof window.openFrameBenchmark === 'function', undefined, { timeout: 10000 })
        const metadata = await page.evaluate(args => window.openFrameBenchmark(args), {
          engine, kind, mode, pointCount: Number(n), viewport, warmup, count: mode === 'moving' ? movingCount : count,
        })
        checkNativeGpu(metadata.adapter, engine, 'apple')
        if (engine === 'webgl') assert.match(metadata.adapter.renderer ?? '', /Apple M3/i)
        assert.equal(metadata.pointCount, Number(n))
        const expectedLinks = kind === 'lasso' ? 0 : kind === 'youtube' ? (Number(n) === 65536 ? 432898 : 2852734) : 999990
        assert.equal(metadata.linkCount, expectedLinks)
        const { config, ...identity } = metadata
        const { enableRenderLoop, ...commonConfig } = config
        assert.equal(enableRenderLoop, mode === 'moving')
        const inputHash = digest(JSON.stringify({ hashes: metadata.hashes, commonConfig, viewport }))
        if (entry.inputHash) assert.equal(inputHash, entry.inputHash, 'Fixture or camera changed across modes')
        Object.assign(entry, identity, { config: commonConfig, inputHash })
        stage = 'measuring ' + mode
        const { samples, positions, tick, cadence } = await page.evaluate(() => window.measureFrameBenchmark())
        assert.equal(tick, warmup + (mode === 'moving' ? movingCount : count))
        for (const [metric, rows] of Object.entries(samples)) {
          assert.ok(rows.every(r => Number.isFinite(r.ms) && r.ms >= 0), 'Invalid timing for ' + metric)
          if (metric === 'emptyFence') (entry.samples[metric] ??= []).push(...rows)
          else entry.samples[metric] = rows
        }
        stage = 'paint qualification'
        const paint = await paintedCanvas(page, join(output, prefix + '-' + mode + '.png'))
        await page.evaluate(() => window.disposeFrameBenchmark())
        assert.deepEqual(diagnostics, [], 'Unexpected browser errors')
        entry.validation.modes[mode] = { status: 'complete', tick, positions, paint, cadence }
        console.log([workload, block, engine, mode, 'complete'].join(' '))
      } catch (cause) {
        const partial = !page.isClosed() ? await page.evaluate(() => window.frameBenchmarkState).catch(() => null) : null
        const failure = { mode, stage, timedOut, reason: String(cause), diagnostics, partial }
        entry.validation.modes[mode] = { status: 'failed', ...failure }
        entry.errors.push(failure.reason)
        console.error(workload, block, engine, mode, stage, failure.reason)
      } finally {
        clearTimeout(timeout)
        await page.close().catch(() => {})
      }
    }
    if (!entry.errors.length) {
      const { split, combined } = entry.validation.modes
      assert.deepEqual(split.positions, combined.positions, 'Full initial, warm and final positions differ between split and combined')
      entry.validation.matchedPositions = true
      const others = capture.runs.filter(r => r.workload === workload && r.status === 'complete')
      assert.ok(others.every(r => r.inputHash === entry.inputHash), 'The two packages or blocks received different fixtures')
      entry.status = 'complete'
    }
  } catch (cause) { entry.errors.push(String(cause)); console.error(workload, block, engine, String(cause)) }
  finally { await browser?.close() }
  entry.summary = Object.fromEntries(Object.entries(entry.samples).map(([key, rows]) => [key, distribution(rows)]))
  entry.wallMs = Date.now() - started
  entry.finished = new Date().toISOString()
  await save(prefix, entry)
  return entry
}

try {
  for (const workload of selected) {
    for (const [index, order] of orders.entries()) {
      for (const engine of order) {
        const block = index + 1
        const old = resultFor(block, workload, engine)
        if (old?.status === 'complete') continue
        const current = await run(block, workload, engine)
        if (old) capture.runs.splice(capture.runs.indexOf(old), 1)
        capture.runs.push(current)
        capture.manifest.updated = new Date().toISOString()
        await save('result', capture)
      }
    }
  }
  if (capture.runs.some(row => row.status !== 'complete')) process.exitCode = 1
} finally { await new Promise(resolve => server.close(resolve)) }
