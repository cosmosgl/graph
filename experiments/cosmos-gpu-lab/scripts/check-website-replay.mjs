import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { gzipSync, gunzipSync } from 'node:zlib'
import { chromium } from 'playwright'

const { positionals: [site, scene, output], values } = parseArgs({
  allowPositionals: true,
  options: { roads: { type: 'string' }, limit: { type: 'boolean' }, 'expect-limit': { type: 'boolean' } },
})
assert.ok(site && ['roads', 'stress'].includes(scene) && output,
  'Usage: check-website-replay.mjs <site-dir> <roads|stress> <fresh-output-dir> [--roads <gzip>] [--limit | --expect-limit]')
const pkg = JSON.parse(await readFile(join(site, 'replay-package.json'), 'utf8'))
const isRoads = scene === 'roads'
const cap = 128 * 1024 ** 2
const expectLimit = values['expect-limit'] === true
const limit = values.limit || expectLimit ? cap : null
const points = isRoads ? (pkg.smoke ? 7 : 1_890_815) : (pkg.smoke ? 1_000_000 : 10_000_000)
const links = isRoads ? (pkg.smoke ? 4 : 2_315_222) : 0
assert.ok(!limit || pkg.backend === 'webgpu', 'The storage binding limit applies to WebGPU')
assert.ok(!expectLimit || (!isRoads && !pkg.smoke), 'Build the full site to check the 10M capacity refusal')

function smallRoadsFixture () {
  const bytes = Buffer.alloc(16 + (points + links) * 8)
  bytes.write('CGD1')
  bytes.writeUInt32LE(points, 4)
  bytes.writeUInt32LE(links, 8)
  const positions = [-0.6, 0.12, -0.5, 0.24, -0.4, 0.12, -0.3, 0.24, -0.2, 0.12, -0.5, 0.05, -0.3, 0.05]
  positions.forEach((value, index) => bytes.writeFloatLE(value, 16 + 4 * index))
  const endpoints = [0, 1, 1, 2, 2, 3, 3, 4]
  endpoints.forEach((value, index) => bytes.writeUInt32LE(value, 16 + 8 * points + 4 * index))
  return gzipSync(bytes)
}

const report = { package: pkg, scene, points, links, limit, expectLimit, errors: [] }
let fixture
if (isRoads) {
  assert.ok(values.roads || pkg.smoke, 'Provide the archived Roads gzip for the full-size site')
  fixture = values.roads ? await readFile(values.roads) : smallRoadsFixture()
  report.fixtureSha256 = createHash('sha256').update(fixture).digest('hex')
  if (!pkg.smoke) assert.equal(report.fixtureSha256, 'c6039f43346347f44b50b18440372facec8a56603ddb403808ac9e07cecb585c')
  const header = gunzipSync(fixture)
  assert.equal(header.readUInt32LE(4), points)
  assert.equal(header.readUInt32LE(8), links)
  report.fixtureFetches = 0
}

// Observe the browser's actual canvas and GPU commands independently of the Lab scene counters.
function observeGpu ({ backend, points, links, limit }) {
  const maxRecordedDraws = 128
  const sceneCanvasHost = '#example-viewer .example-canvas'
  const probe = { draws: [], completed: 0, workers: 0, errors: [] }
  const gpuContexts = new WeakMap()
  let benchmarkGpu
  window.websiteReplayProbe = () => ({ ...probe, ...benchmarkGpu })
  const contexts = new WeakMap()
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
    const context = getContext.call(this, kind, ...args)
    if (context && (kind === 'webgl2' || kind === 'webgpu')) contexts.set(this, { kind, context })
    if (kind === 'webgpu' && context && this.closest(sceneCanvasHost)) {
      benchmarkGpu = gpuContexts.get(context) ?? benchmarkGpu
    }
    return context
  }
  const canvasInfo = window.websiteReplayCanvasInfo = canvas => {
    const { kind, context } = contexts.get(canvas) ?? {}
    if (kind === 'webgl2') {
      const debug = context.getExtension('WEBGL_debug_renderer_info')
      return { kind, renderer: debug ? context.getParameter(debug.UNMASKED_RENDERER_WEBGL) : 'unknown' }
    }
    return { kind }
  }
  const expectedKind = backend === 'webgl' ? 'webgl2' : 'webgpu'
  const record = (draws, kind, mode, vertices, instances, elements) => {
    if (kind !== expectedKind || (elements !== points && (links === 0 || elements !== links))) return
    if (draws.length < maxRecordedDraws) draws.push({ kind, mode, vertices, instances, elements })
  }
  window.Worker = class extends Worker {
    constructor (...args) {
      super(...args)
      probe.workers++
    }
  }
  const gl = WebGL2RenderingContext.prototype
  const drawn = new WeakSet()
  const drawArrays = gl.drawArrays
  const drawInstanced = gl.drawArraysInstanced
  gl.drawArrays = function (mode, first, count) {
    drawArrays.call(this, mode, first, count)
    if (this.canvas.closest?.(sceneCanvasHost) && mode === this.POINTS) {
      record(probe.draws, 'webgl2', mode, count, 1, count)
      if (count === points) drawn.add(this)
    }
  }
  gl.drawArraysInstanced = function (mode, first, count, instances) {
    drawInstanced.call(this, mode, first, count, instances)
    if (this.canvas.closest?.(sceneCanvasHost)) record(probe.draws, 'webgl2', mode, count, instances, instances)
  }
  const clientWait = gl.clientWaitSync
  const completed = new WeakSet()
  gl.clientWaitSync = function (fence, ...args) {
    const value = clientWait.call(this, fence, ...args)
    if (drawn.has(this) && !completed.has(fence) && (value === this.ALREADY_SIGNALED || value === this.CONDITION_SATISFIED)) {
      completed.add(fence)
      probe.completed++
    }
    return value
  }
  if (backend !== 'webgpu' || !window.GPUAdapter) return

  const devices = new WeakMap()
  const configure = GPUCanvasContext.prototype.configure
  GPUCanvasContext.prototype.configure = function (configuration) {
    configure.call(this, configuration)
    const state = devices.get(configuration.device)
    gpuContexts.set(this, state)
    if (this.canvas.closest?.(sceneCanvasHost)) benchmarkGpu = state
  }
  const find = GPU.prototype.requestAdapter
  GPU.prototype.requestAdapter = async function (...args) {
    const adapter = await find.apply(this, args)
    if (adapter && limit) {
      Object.defineProperty(adapter.limits, 'maxStorageBufferBindingSize', { value: Math.min(adapter.limits.maxStorageBufferBindingSize, limit) })
    }
    return adapter
  }
  const make = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function (options) {
    const available = this.limits.maxStorageBufferBindingSize
    const requested = options?.requiredLimits?.maxStorageBufferBindingSize
    if (limit && requested > available) throw new DOMException('Requested binding exceeds the replay limit', 'OperationError')
    const device = await make.call(this, options)
    const { vendor, architecture, device: adapterDevice, description, isFallbackAdapter } = this.info
    const info = { vendor, architecture, adapterDevice, description, isFallbackAdapter,
      available, requested, granted: device.limits.maxStorageBufferBindingSize, maxBufferSize: device.limits.maxBufferSize }
    const state = { device: info, draws: [], totalDraws: 0, completed: 0, errors: [] }
    devices.set(device, state)
    device.addEventListener('uncapturederror', event => state.errors.push(event.error.message))
    return device
  }

  // A draw belongs to the submission that contains its command buffer.
  const encoders = new WeakMap()
  const passes = new WeakMap()
  const fullDrawBuffers = new WeakMap()
  const createEncoder = GPUDevice.prototype.createCommandEncoder
  GPUDevice.prototype.createCommandEncoder = function (...args) {
    const encoder = createEncoder.apply(this, args)
    const state = devices.get(this)
    if (state) encoders.set(encoder, { state, queue: this.queue, fullDraw: false })
    return encoder
  }
  const beginPass = GPUCommandEncoder.prototype.beginRenderPass
  GPUCommandEncoder.prototype.beginRenderPass = function (...args) {
    const pass = beginPass.apply(this, args)
    const encoder = encoders.get(this)
    if (encoder) passes.set(pass, encoder)
    return pass
  }
  const finish = GPUCommandEncoder.prototype.finish
  GPUCommandEncoder.prototype.finish = function (...args) {
    const buffer = finish.apply(this, args)
    const encoder = encoders.get(this)
    if (encoder?.fullDraw) fullDrawBuffers.set(buffer, encoder)
    return buffer
  }

  const trackDraws = (prototype, observe) => {
    for (const method of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) {
      const draw = prototype[method]
      prototype[method] = function (...args) {
        draw.apply(this, args)
        observe(this, method === 'draw' ? args : [])
      }
    }
  }
  trackDraws(GPURenderPassEncoder.prototype, (pass, [vertices, instances = 1]) => {
    const encoder = passes.get(pass)
    if (!encoder) return
    encoder.state.totalDraws++
    if (vertices !== undefined) record(encoder.state.draws, 'webgpu', null, vertices, instances, instances)
    if (vertices === 4 && instances === points) encoder.fullDraw = true
  })

  // Bundle commands draw only when a render pass executes the bundle.
  const bundleEncoders = new WeakMap()
  const bundles = new WeakMap()
  const createBundle = GPUDevice.prototype.createRenderBundleEncoder
  GPUDevice.prototype.createRenderBundleEncoder = function (...args) {
    const encoder = createBundle.apply(this, args)
    if (devices.has(this)) bundleEncoders.set(encoder, { totalDraws: 0, draws: [], fullDraw: false })
    return encoder
  }
  trackDraws(GPURenderBundleEncoder.prototype, (encoder, [vertices, instances = 1]) => {
    const summary = bundleEncoders.get(encoder)
    if (!summary) return
    summary.totalDraws++
    if (vertices !== undefined) record(summary.draws, 'webgpu', null, vertices, instances, instances)
    if (vertices === 4 && instances === points) summary.fullDraw = true
  })
  const finishBundle = GPURenderBundleEncoder.prototype.finish
  GPURenderBundleEncoder.prototype.finish = function (...args) {
    const bundle = finishBundle.apply(this, args)
    const summary = bundleEncoders.get(this)
    if (summary) bundles.set(bundle, summary)
    bundleEncoders.delete(this)
    return bundle
  }
  const executeBundles = GPURenderPassEncoder.prototype.executeBundles
  GPURenderPassEncoder.prototype.executeBundles = function (commands) {
    const sequence = Array.from(commands)
    executeBundles.call(this, sequence)
    const encoder = passes.get(this)
    if (!encoder) return
    for (const bundle of sequence) {
      const summary = bundles.get(bundle)
      if (!summary) continue
      encoder.state.totalDraws += summary.totalDraws
      encoder.state.draws.push(...summary.draws.slice(0, maxRecordedDraws - encoder.state.draws.length))
      if (summary.fullDraw) encoder.fullDraw = true
    }
  }

  const onDone = GPUQueue.prototype.onSubmittedWorkDone
  const submit = GPUQueue.prototype.submit
  const latestDrawSubmission = new WeakMap()
  GPUQueue.prototype.submit = function (commands) {
    const sequence = Array.from(commands)
    submit.call(this, sequence)
    for (const buffer of sequence) {
      const encoder = fullDrawBuffers.get(buffer)
      fullDrawBuffers.delete(buffer)
      if (encoder?.queue === this) latestDrawSubmission.set(this, { state: encoder.state, counted: false })
    }
  }
  GPUQueue.prototype.onSubmittedWorkDone = async function () {
    // The native wait covers submissions made before it starts.
    const submission = latestDrawSubmission.get(this)
    await onDone.call(this)
    if (submission && !submission.counted) {
      submission.counted = true
      submission.state.completed++
    }
  }
}

const root = resolve(site, 'dist')
for (const chunk of pkg.graphChunks) {
  const body = await readFile(join(root, chunk))
  assert.equal(createHash('sha256').update(body).digest('hex'), pkg.graphChunkSha256[chunk], `Graph bundle changed after replay build: ${chunk}`)
}
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    const path = resolve(root, '.' + decodeURIComponent(url.pathname), url.pathname.endsWith('/') ? 'index.html' : '')
    if (!path.startsWith(root + sep)) return res.writeHead(403).end()
    const body = await readFile(path)
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body)
  } catch { res.writeHead(req.url === '/favicon.ico' ? 204 : 404).end() }
})
await mkdir(output)
let browser
try {
  await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready))
  browser = await chromium.launch({ channel: process.env.LAB_CHROMIUM_CHANNEL || 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] })
  report.browser = browser.version()
  const system = await browser.newBrowserCDPSession()
  report.browserDevices = (await system.send('SystemInfo.getInfo')).gpu.devices.map(device => device.deviceString)
  await system.detach()
  const page = await browser.newPage({ viewport: { width: 900, height: 1100 }, deviceScaleFactor: 1 })
  page.on('pageerror', error => report.errors.push(String(error)))
  page.on('console', message => { if (message.type() === 'error') report.errors.push(message.text()) })
  const responses = new Set()
  page.on('response', response => { if (response.ok()) responses.add(new URL(response.url()).pathname) })
  await page.addInitScript(observeGpu, { backend: pkg.backend, points, links, limit })
  if (fixture) await page.route('**/dimacs-cal.cgd.gz', route => {
    report.fixtureFetches++
    return route.fulfill({ body: fixture, contentType: 'application/gzip' })
  })
  await page.goto(`http://127.0.0.1:${server.address().port}/examples/${isRoads ? 'western-roads' : 'ten-million'}/`)
  if (!isRoads) assert.equal(await page.locator('#benchmark-count').inputValue(), String(points))
  await page.waitForFunction(({ isRoads }) => isRoads
    ? document.querySelector('#example-viewer')?.dataset.ready === 'true' || document.body.textContent.includes('Could not load this study.')
    : /points verified|Try again with/.test(document.querySelector('.benchmark-status')?.textContent ?? ''), { isRoads }, { timeout: 100_000 })
  if (!isRoads && !expectLimit) {
    await page.waitForFunction(() => Number(document.querySelector('.benchmark-surface')?.dataset.completedDraws) >= 2)
  }
  report.graphChunksLoaded = pkg.graphChunks.filter(chunk => responses.has('/' + chunk))
  assert.ok(report.graphChunksLoaded.length > 0, 'The installed Graph bundle was not fetched')
  const surface = page.locator(isRoads ? '#example-viewer' : '.benchmark-surface')
  const canvas = surface.locator('canvas').first()
  report.native = await page.evaluate(() => window.websiteReplayProbe())
  report.status = await page.locator(isRoads ? '#example-viewer' : '.benchmark-status').innerText()
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.native.errors, [])
  if (limit) assert.equal(report.native.device.granted, limit)

  if (expectLimit) {
    assert.match(report.status, /positions need 160,000,000 bytes.*134,217,728 per storage binding/)
    assert.equal(report.native.workers, 0, 'The page generated positions before checking capacity')
    assert.equal(report.native.totalDraws, 0, 'The benchmark device drew before checking capacity')
    assert.equal(await canvas.count(), 0, 'The rejected graph did not release its canvas')
  } else {
    if (isRoads) assert.equal(await surface.getAttribute('data-ready'), 'true', report.status)
    else assert.match(report.status, /points verified/, report.status)
    const counts = isRoads ? page.locator('[data-points]') : surface
    report.counts = await counts.evaluate(element => ({ ...element.dataset }))
    report.canvas = await canvas.evaluate(element => window.websiteReplayCanvasInfo(element))
    const kind = pkg.backend === 'webgl' ? 'webgl2' : 'webgpu'
    const gpu = kind === 'webgpu'
    assert.equal(report.counts.backend, pkg.backend)
    assert.equal(report.canvas.kind, kind)
    const minimumCompletedDraws = isRoads ? 1 : 2
    assert.ok(Number(report.counts.completedDraws) >= minimumCompletedDraws, 'The scene did not confirm GPU completion')
    assert.ok(report.native.completed >= minimumCompletedDraws, 'The browser did not confirm GPU completion')
    assert.equal(Number(isRoads ? report.counts.points : report.counts.verifiedPoints), points)
    const pointDraw = { kind, mode: gpu ? null : 0, vertices: gpu ? 4 : points, instances: gpu ? points : 1, elements: points }
    assert.ok(report.native.draws.some(draw => Object.keys(pointDraw).every(key => draw[key] === pointDraw[key])), 'Missing a full native draw of points')
    if (isRoads) {
      assert.equal(report.fixtureFetches, 1)
      assert.equal(Number(report.counts.links), links)
      assert.ok(report.native.draws.some(draw => draw.kind === kind && draw.instances === links), 'Missing a full native draw of links')
    } else {
      assert.equal(Number(report.counts.drawCalls), 1)
      assert.equal(Number(report.counts.verifiedVertices), pointDraw.vertices * pointDraw.instances)
      if (gpu) {
        assert.equal(Number(report.counts.positionBytes), 16 * points)
        assert.equal(Number(report.counts.storageLimit), report.native.device.granted)
      }
      await page.getByRole('button', { name: 'Release data' }).click()
      await canvas.waitFor({ state: 'detached' })
      report.released = true
    }
  }
  report.passed = true
} catch (error) {
  report.passed = false
  report.failure = String(error.stack || error)
  process.exitCode = 1
} finally {
  await browser?.close()
  await new Promise(ready => server.close(ready))
  await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify({ passed: report.passed, scene, points, links, backend: pkg.backend, failure: report.failure }))
}
