// Use Chrome's real pointer input for the moving-style check. Coordinates
// are canvas-local CSS pixels in the test iframe.
export async function composedInput ({ page, iframe }, action, from) {
  const canvas = iframe.locator('[data-composed-study] canvas')
  if (action === 'layout') await canvas.scrollIntoViewIfNeeded()
  const bounds = await canvas.boundingBox()
  const viewport = page.viewportSize()
  if (!bounds || !viewport || bounds.x < 0 || bounds.y < 0 ||
    bounds.x + bounds.width > viewport.width || bounds.y + bounds.height > viewport.height) {
    throw new Error('The entire study canvas must be visible in the browser')
  }
  if (action === 'layout') return { bounds, viewport }

  if (action !== 'pick') throw new Error('Unknown moving-style input')
  const [x, y] = from
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= bounds.width || y >= bounds.height) {
    throw new Error('Study pointer is outside the canvas')
  }
  await page.mouse.click(bounds.x + x, bounds.y + y)
}
