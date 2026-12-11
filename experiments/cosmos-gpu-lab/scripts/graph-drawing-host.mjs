import assert from 'node:assert/strict'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, relative, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { sha256 } from './benchmark-source.mjs'

export async function saveDrawingRecord(output, file, record) {
  const path = join(output, file + '.json')
  await writeFile(path + '.tmp', JSON.stringify(record, null, 2) + '\n')
  await rename(path + '.tmp', path)
}
export async function drawingAssetHashes(site) {
  const paths = await readdir(site, { withFileTypes: true, recursive: true })
  const hashes = {}
  for (const f of paths.filter(f => f.isFile())) {
    const path = join(f.parentPath ?? f.path, f.name)
    hashes[relative(site, path)] = await sha256(path)
  }
  return hashes
}

export async function serveDrawingSite(output, site, pageName = 'graph-drawing-benchmark.html') {
  const server = createServer(async (req, res) => {
    try {
      const name = new URL(req.url, 'http://localhost').pathname
      const path = /^\/poses\/(dense|youtube)-1000000\.f32$/.test(name) ? join(output, name) : resolve(site, '.' + name)
      if (!path.startsWith(site + sep) && !path.startsWith(join(output, 'poses') + sep)) { res.writeHead(403).end(); return }
      const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.html') ? 'text/html' : 'application/octet-stream'
      const bytes = await readFile(path)
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(bytes)
    } catch { if (!res.headersSent) res.writeHead(404); res.end() }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/' + pageName
  return { url, close: async () => new Promise(resolve => server.close(resolve)) }
}

export async function withDrawingBrowser(url, viewport, entry, action, lifecycle = {
  ready: () => typeof window.openDrawing === 'function', dispose: () => window.disposeDrawing(),
}) {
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
    if (lifecycle.init) await lifecycle.init(page)
    await page.bringToFront()
    await page.goto(url)
    await page.waitForFunction(lifecycle.ready)
    await action(page)
    await page.evaluate(lifecycle.dispose)
    assert.deepEqual(entry.errors, [], 'Unexpected browser errors')
  } finally { clearTimeout(timeout); await browser.close() }
}
