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
import { captureBenchmarkSource, sha256 } from './benchmark-source.mjs'

const lab = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: {
  output: { type: 'string' }, bundles: { type: 'string' }, resume: { type: 'boolean' }, workload: { type: 'string' },
} })
assert.ok(values.output && values.bundles, 'Supply --bundles <sealed directory> and --output <fresh directory>')
const output = resolve(values.output)
const site = join(output, 'site')
const bundleDir = resolve(values.bundles)
const names = ['dense-1000000', 'youtube-1000000']
const selected = values.workload ? values.workload.split(',') : names
assert.ok(selected.every(id => names.includes(id)) && selected.length)
const viewport = { width: 961, height: 541, dpr: 2 }
const orders = [['webgl', 'webgpu'], ['webgpu', 'webgl']]
const modes = ['points', 'links', 'both', 'owned']
const modeOrders = [modes, modes.toReversed()]
const cpu = cpus()[0].model
assert.match(cpu, /Apple M3/i)
const protocol = { tick: 16, warmup: 4, count: 12, viewport, orders, modeOrders, cpu }
const prior = JSON.parse(await readFile(join(lab, 'src/experiments/production-forces/package-timings.json')))
const bundles = {}
const sourceManifest = JSON.parse(await readFile(join(bundleDir, 'source.json')))
for (const engine of orders[0]) {
  bundles[engine] = await sha256(join(bundleDir, engine + '.js'))
  assert.equal(bundles[engine], sourceManifest.sha256[engine + '.js'])
  assert.equal(bundles[engine], prior.packages[engine].sha256, 'Use the packages from the original frame comparison')
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
async function save(file, record) {
  const path = join(output, file + '.json')
  await writeFile(path + '.tmp', JSON.stringify(record, null, 2) + '\n')
  await rename(path + '.tmp', path)
}
async function assetHashes() {
  const paths = await readdir(site, { withFileTypes: true, recursive: true })
  const hashes = {}
  for (const f of paths.filter(f => f.isFile())) {
    const path = join(f.parentPath ?? f.path, f.name)
    hashes[relative(site, path)] = await sha256(path)
  }
  return hashes
}
let capture
if (values.resume) {
  capture = JSON.parse(await readFile(join(output, 'result.json')))
  assert.deepEqual(capture.manifest.protocol, protocol)
  assert.deepEqual(capture.bundles, bundles)
  assert.equal(capture.packageRevision, sourceManifest.source)
  assert.deepEqual(capture.manifest.assets, await assetHashes())
  assert.equal(capture.manifest.runnerSha256, await sha256(fileURLToPath(import.meta.url)))
  for (const p of Object.values(capture.poses)) assert.equal(await sha256(join(output, p.file)), p.sha256)
} else {
  await mkdir(dirname(output), { recursive: true })
  await mkdir(output)
  await mkdir(join(output, 'poses'))
  const source = await captureBenchmarkSource(resolve(lab, '../..'), lab, output)
  await build({ configFile: false, root: lab, base: './', logLevel: 'warn', build: {
    assetsInlineLimit: 0, outDir: site, rollupOptions: { input: join(lab, 'graph-drawing-benchmark.html') },
  } })
  for (const engine of orders[0]) await copyFile(join(bundleDir, engine + '.js'), join(site, engine + '.js'))
  const assets = await assetHashes()
  assert.ok(Object.values(assets).includes(prior.workloads.find(w => w.id === 'youtube-1000000').hashes.source))
  for (const engine of orders[0]) assert.equal(assets[engine + '.js'], bundles[engine])
  capture = { source, bundles, packageRevision: sourceManifest.source,
    manifest: { protocol, assets, runnerSha256: await sha256(fileURLToPath(import.meta.url)),
      node: process.version, started: new Date().toISOString(), command: process.argv.slice(2) }, poses: {}, runs: [] }
  await save('result', capture)
}
const server = createServer(async (req, res) => {
  try {
    const name = new URL(req.url, 'http://localhost').pathname
    const path = /^\/poses\/(dense|youtube)-1000000\.f32$/.test(name) ? join(output, name) : resolve(site, '.' + name)
    if (!path.startsWith(site + sep) && !path.startsWith(join(output, 'poses') + sep)) { res.writeHead(403).end(); return }
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.html') ? 'text/html' : 'application/octet-stream'
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(await readFile(path))
  } catch { if (!res.headersSent) res.writeHead(404); res.end() }
})
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + server.address().port + '/graph-drawing-benchmark.html'
console.log('Capture', output)

async function browserSession(entry, action) {
  const browser = await chromium.launch({ channel: 'chrome', headless: false, timeout: 20000 })
  const timeout = setTimeout(() => browser.close().catch(() => {}), 240000)
  try {
    entry.browser = browser.version()
    const cdp = await browser.newBrowserCDPSession()
    entry.devices = (await cdp.send('SystemInfo.getInfo')).gpu.devices.map(d => d.deviceString)
    assert.ok(entry.devices.some(d => /Apple M3/i.test(d)), 'Chrome is not using native M3')
    const page = await browser.newPage({ viewport: { width: viewport.width + 24, height: viewport.height + 32 }, deviceScaleFactor: viewport.dpr })
    page.on('pageerror', error => entry.errors.push(String(error)))
    page.on('console', m => { if (m.type() === 'error') entry.errors.push(m.text()) })
    await page.bringToFront()
    await page.goto(url)
    await page.waitForFunction(() => typeof window.openDrawing === 'function')
    await action(page)
    await page.evaluate(() => window.disposeDrawing())
    assert.deepEqual(entry.errors, [], 'Unexpected browser errors')
  } finally { clearTimeout(timeout); await browser.close() }
}

function validateInput(entry, ref) {
  checkNativeGpu(entry.adapter, entry.engine, 'apple')
  if (entry.engine === 'webgl') assert.match(entry.adapter.renderer, /Apple M3/i)
  assert.equal(entry.pointCount, ref.points)
  assert.equal(entry.linkCount, ref.links)
  assert.deepEqual(entry.viewport, ref.viewport)
  assert.deepEqual(entry.hashes, ref.hashes)
  assert.deepEqual(entry.camera, ref.camera)
  const { enableRenderLoop, ...common } = entry.config
  assert.equal(enableRenderLoop, false)
  assert.deepEqual(common, ref.config)
}

async function makePose(workload, ref) {
  const entry = { workload, engine: 'webgl', file: 'poses/' + workload + '.f32', errors: [] }
  const expectedHash = prior.runs.find(run => run.workload === workload && run.engine === 'webgl').validation.manualPositionHashes[protocol.tick]
  try {
    await browserSession(entry, async page => {
      const { data, ...result } = await page.evaluate(args => window.openDrawing(args), {
        ...protocol, engine: 'webgl', workload, expectedHash,
      })
      Object.assign(entry, result)
      validateInput(entry, ref)
      assert.equal(entry.tick, protocol.tick)
      const bytes = Buffer.from(data, 'base64')
      assert.equal(bytes.length, ref.points * 8)
      assert.equal(digest(bytes), expectedHash)
      assert.equal(entry.sha256, expectedHash)
      await writeFile(join(output, entry.file), bytes)
    })
  } catch (e) {
    entry.errors.push(String(e))
    await save(workload + '-pose-failed-' + Date.now(), entry)
    throw e
  }
  capture.poses[workload] = entry
  await save('result', capture)
  console.log(workload, 'verified WebGL pose at tick', entry.tick)
}

async function pixelChecks(page, prefix) {
  const base64 = {}
  const paint = {}
  for (const mode of ['clear', ...modes]) {
    await page.evaluate(mode => window.paintDrawing(mode), mode)
    const file = prefix + '-' + mode + '.png'
    const png = await page.locator('#graph canvas').screenshot({ path: join(output, file), timeout: 20000 })
    base64[mode] = png.toString('base64')
    paint[mode] = { file, sha256: digest(png) }
  }
  const images = await page.evaluate(async base64 => {
    const pixels = {}
    const info = {}
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    for (const [name, bytes] of Object.entries(base64)) {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + bytes)).blob())
      canvas.width = bitmap.width; canvas.height = bitmap.height
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
      pixels[name] = new Uint32Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
      info[name] = { width: canvas.width, height: canvas.height }
    }
    const blankColor = pixels.clear[0]
    let pointContribution = 0
    let linkContribution = 0
    for (const [name, values] of Object.entries(pixels)) {
      let differentFromClear = 0
      for (const value of values) if (value !== blankColor) differentFromClear++
      info[name].differentFromClear = differentFromClear
    }
    for (let i = 0; i < pixels.both.length; i++) {
      if (pixels.both[i] !== pixels.links[i]) pointContribution++
      if (pixels.both[i] !== pixels.points[i]) linkContribution++
    }
    return { info, contributions: { pointContribution, linkContribution }, blankRgba: Array.from(new Uint8Array(Uint32Array.of(blankColor).buffer)) }
  }, base64)
  for (const key of Object.keys(paint)) Object.assign(paint[key], images.info[key])
  return { paint, contributions: images.contributions, blankRgba: images.blankRgba }
}

async function measure(workload, engine, block, ref) {
  const pose = capture.poses[workload]
  const modeOrder = modeOrders[block - 1]
  const prefix = [workload, block, engine, Date.now()].join('-')
  const entry = { workload, engine, block, modeOrder, tick: protocol.tick, started: new Date().toISOString(), status: 'failed', errors: [] }
  let stage = 'setup'
  try {
    await browserSession(entry, async page => {
      Object.assign(entry, await page.evaluate(args => window.openDrawing(args), {
        ...protocol, engine, workload, modeOrder, poseFile: pose.file, expectedHash: pose.sha256,
      }))
      validateInput(entry, ref)
      assert.equal(entry.positionHash, pose.sha256)
      stage = 'timing'
      const { samples, ...checks } = await page.evaluate(() => window.measureDrawing())
      entry.samples = samples
      for (const [key, rows] of Object.entries(samples)) {
        assert.equal(rows.length, key === 'emptyFence' ? 4 : protocol.count)
        assert.ok(rows.every(r => r.tick === protocol.tick && r.submitMs >= 0 && Number.isFinite(r.ms) && r.ms >= r.submitMs))
      }
      stage = 'paint'
      entry.validation = { ...checks, ...await pixelChecks(page, prefix) }
      const { paint, contributions, blankRgba } = entry.validation
      assert.deepEqual(blankRgba, workload.startsWith('dense') ? [24, 32, 43, 255] : [34, 34, 34, 255])
      assert.equal(paint.clear.differentFromClear, 0, 'Clear-only pass contains geometry')
      for (const [mode, proof] of Object.entries(paint)) {
        assert.equal(proof.width, viewport.width * viewport.dpr)
        assert.equal(proof.height, viewport.height * viewport.dpr)
        if (mode !== 'clear') assert.ok(proof.differentFromClear > 10, mode + ' did not paint')
      }
      assert.ok(contributions.pointContribution > 10 && contributions.linkContribution > 10, 'Both layers must contribute at the held pose')
    })
    entry.status = 'complete'
  } catch (e) { entry.errors.push(stage + ': ' + String(e)); console.error(workload, block, engine, entry.errors) }
  entry.finished = new Date().toISOString()
  await save(prefix, entry)
  return entry
}

try {
  for (const workload of selected) {
    const ref = prior.workloads.find(w => w.id === workload)
    if (!capture.poses[workload]) await makePose(workload, ref)
    for (const [index, order] of orders.entries()) {
      const block = index + 1
      for (const engine of order) {
        const previous = capture.runs.findIndex(r => r.workload === workload && r.engine === engine && r.block === block)
        if (capture.runs[previous]?.status === 'complete') continue
        const entry = await measure(workload, engine, block, ref)
        if (previous < 0) capture.runs.push(entry)
        else capture.runs[previous] = entry
        capture.manifest.updated = entry.finished
        await save('result', capture)
        console.log(workload, block, engine, entry.status)
      }
    }
  }
  if (capture.runs.some(r => r.status !== 'complete')) process.exitCode = 1
} finally { await new Promise(resolve => server.close(resolve)) }
