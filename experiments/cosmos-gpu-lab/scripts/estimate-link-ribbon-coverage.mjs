// Continuous on-screen area of straight link strips in the frozen YouTube drawing study.
// Run outside timed browser sessions: node scripts/estimate-link-ribbon-coverage.mjs <drawing-capture> > estimate.json
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Clip a centerline to the viewport. A positive margin insets all four sides.
function visibleLength(x, y, dx, dy, length, width, height, margin) {
  let start = 0
  let end = 1
  if (dx === 0) {
    if (x < margin || x > width - margin) return 0
  } else {
    const a = (margin - x) / dx
    const b = (width - margin - x) / dx
    start = Math.max(start, Math.min(a, b))
    end = Math.min(end, Math.max(a, b))
  }
  if (dy === 0) {
    if (y < margin || y > height - margin) return 0
  } else {
    const a = (margin - y) / dy
    const b = (height - margin - y) / dy
    start = Math.max(start, Math.min(a, b))
    end = Math.min(end, Math.max(a, b))
  }
  return Math.max(0, end - start) * length
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
assert.ok(process.argv[2], 'Supply the verified drawing capture containing the frozen pose and result.json')
const capture = resolve(process.argv[2])
const receipt = JSON.parse(await readFile(join(capture, 'result.json'), 'utf8'))
const workload = 'youtube-1000000'
const pose = receipt.poses[workload]
const { tick, pointCount, linkCount, camera } = pose
const { width, height } = pose.viewport
assert.equal(tick, 16)
assert.equal(camera.zoom, 0.25)
assert.deepEqual(camera.center, [width / 2, height / 2])
const config = pose.config
assert.equal(config.curvedLinks ?? false, false)
assert.equal(config.linkDefaultArrows ?? false, false)
assert.equal(config.scaleLinksOnZoom ?? false, false)
assert.equal(config.linkDefaultWidth ?? 1, 1)
assert.equal(config.linkBlending ?? true, true)
const poseBytes = await readFile(join(capture, pose.file))
const fixture = await readFile(new URL('../captures/fixtures/youtube-million.bin', import.meta.url))
assert.equal(digest(poseBytes), pose.sha256)
assert.equal(digest(fixture), pose.hashes.source)
assert.equal(poseBytes.byteLength, pointCount * 8)
const xy = new Float32Array(poseBytes.buffer, poseBytes.byteOffset, 2 * pointCount)
const input = new Uint32Array(fixture.buffer, fixture.byteOffset, fixture.byteLength / 4)
assert.equal(input[0], pointCount)
assert.equal(input[1], linkCount)
const links = input.subarray(2 + pointCount)
assert.equal(links.length, 2 * linkCount)
// The package ingests these integer source indices as an ordered Float32Array.
assert.equal(digest(Float32Array.from(links)), pose.hashes.links)

const cells = []
for (const dpr of [1, 2]) {
  for (const widthScale of [0.5, 1, 2]) {
    // Both shaders use a one-device-pixel minimum plus one pixel of AA ramp.
    // The base style here is one CSS pixel, unscaled by zoom, solid and blended.
    const ribbonWidthDevicePx = Math.max(widthScale * dpr, 1) + 1
    const thinAlpha = Math.min(widthScale * dpr, 1)
    cells.push({ dpr, widthScale, ribbonWidthDevicePx, thinAlpha })
  }
}
const halfWidths = [...new Set(cells.map(cell => cell.ribbonWidthDevicePx / (2 * cell.dpr)))]
const bounds = halfWidths.map(half => ({ half, inset: 0, outset: 0 }))
let visibleCenterlines = 0
let clippedCenterlineCssPx = 0
const worldCenter = (config.spaceSize ?? 4096) / 2
for (let i = 0; i < links.length; i += 2) {
  const from = 2 * links[i]
  const to = 2 * links[i + 1]
  const dx = (xy[to] - xy[from]) * camera.zoom
  const dy = (xy[from + 1] - xy[to + 1]) * camera.zoom
  const length = Math.sqrt(dx * dx + dy * dy)
  const x = camera.center[0] + (xy[from] - worldCenter) * camera.zoom
  const y = camera.center[1] - (xy[from + 1] - worldCenter) * camera.zoom
  const clipped = visibleLength(x, y, dx, dy, length, width, height, 0)
  if (clipped > 0) visibleCenterlines++
  clippedCenterlineCssPx += clipped
  // A parallel line anywhere across the strip can shift at most half its
  // width in each axis. These inset/outset lengths bound its viewport clip.
  for (const b of bounds) {
    b.inset += visibleLength(x, y, dx, dy, length, width, height, b.half)
    b.outset += visibleLength(x, y, dx, dy, length, width, height, -b.half)
  }
}
for (const cell of cells) {
  const { dpr, ribbonWidthDevicePx } = cell
  const b = bounds.find(row => row.half === ribbonWidthDevicePx / (2 * dpr))
  const areaPerCssLength = dpr * ribbonWidthDevicePx
  cell.estimatedRibbonPixels = clippedCenterlineCssPx * areaPerCssLength
  cell.lowerRibbonPixels = b.inset * areaPerCssLength
  cell.upperRibbonPixels = b.outset * areaPerCssLength
  cell.meanOverdraw = cell.estimatedRibbonPixels / (width * height * dpr * dpr)
  assert.ok(cell.lowerRibbonPixels > 0 && cell.lowerRibbonPixels <= cell.estimatedRibbonPixels &&
    cell.estimatedRibbonPixels <= cell.upperRibbonPixels)
}
console.log(JSON.stringify({
  workload, tick, positionSha256: pose.sha256, linksSha256: pose.hashes.links, sourceSha256: pose.hashes.source,
  camera, viewport: { width, height }, pointCount, linkCount, visibleCenterlines, clippedCenterlineCssPx, cells,
}, null, 2))
