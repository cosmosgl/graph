type ClientPosition = { clientX: number; clientY: number }
export type CanvasPointer = ClientPosition & { offsetX: number; offsetY: number }

/** Convert a browser position to canvas CSS pixels under axis-aligned scaling. */
export function clientToCanvasPosition (canvas: HTMLCanvasElement, position: ClientPosition): [number, number] {
  const bounds = canvas.getBoundingClientRect()
  const scaleX = bounds.width ? canvas.offsetWidth / bounds.width : 1
  const scaleY = bounds.height ? canvas.offsetHeight / bounds.height : 1
  return [
    (position.clientX - bounds.left) * scaleX - canvas.clientLeft,
    (position.clientY - bounds.top) * scaleY - canvas.clientTop,
  ]
}

export function getCanvasPointerPosition (canvas: HTMLCanvasElement, event: MouseEvent | Touch): [number, number] {
  // The browser only provides target-local offsets while dispatching the event.
  if ('offsetX' in event && event.target === canvas && event.currentTarget) {
    // Chromium includes CSS zoom in native offsets. The canvas view uses unzoomed CSS pixels.
    const zoom = canvas.currentCSSZoom || 1
    return [event.offsetX / zoom, event.offsetY / zoom]
  }
  return clientToCanvasPosition(canvas, event)
}

/** Retain the native local offset while tracking the pointer in client coordinates. */
export function trackCanvasPointer (
  canvas: HTMLCanvasElement, event: MouseEvent, position = getCanvasPointerPosition(canvas, event)
): CanvasPointer {
  const [x, y] = clientToCanvasPosition(canvas, event)
  return { clientX: event.clientX, clientY: event.clientY, offsetX: position[0] - x, offsetY: position[1] - y }
}

export function getTrackedCanvasPointerPosition (canvas: HTMLCanvasElement, pointer: CanvasPointer): [number, number] {
  const [x, y] = clientToCanvasPosition(canvas, pointer)
  return [x + pointer.offsetX, y + pointer.offsetY]
}

function fittedBitmapSize (fit: string, width: number, height: number, contentWidth: number, contentHeight: number): [number, number] {
  if (fit === 'fill') return [contentWidth, contentHeight]
  if (fit === 'none') return [width, height]

  const scaleX = contentWidth / width
  const scaleY = contentHeight / height
  const scale = fit === 'cover' ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY)
  const fittedScale = fit === 'scale-down' ? Math.min(1, scale) : scale
  return [width * fittedScale, height * fittedScale]
}

function resolvePositionLength (position: string, freeSpace: number): string {
  const edge = /^(left|right|top|bottom|center)(?:\s+(.+))?$/.exec(position)
  if (edge) {
    const [, alignment, offset] = edge
    if (alignment === 'center') return `${freeSpace / 2}px`
    if (alignment === 'right' || alignment === 'bottom') position = offset ? `calc(100% - (${offset}))` : '100%'
    else position = offset ?? '0px'
  }
  // Percentages refer to the remaining space, which can be negative when the bitmap is clipped.
  return position.replace(/([+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?)%/gi, (_, percent: string) =>
    `calc(${Number(percent) * freeSpace / 100}px)`)
}

function objectPositionOffset (document: Document, position: string, freeWidth: number, freeHeight: number): [number, number] {
  if (position === '50% 50%') return [freeWidth / 2, freeHeight / 2]

  // background-position has the same position syntax and exposes the two axes independently.
  const axes = document.createElement('div').style
  axes.backgroundPosition = position
  const x = resolvePositionLength(axes.backgroundPositionX, freeWidth)
  const y = resolvePositionLength(axes.backgroundPositionY, freeHeight)
  // Let the CSS parser evaluate the absolute lengths, including calc(), min(), and max().
  const translation = new DOMMatrix(`translate(${x}, ${y})`)
  return [translation.e, translation.f]
}

/** Map padding-edge coordinates into the view, clipping to the bitmap by default. */
export function mapCanvasBitmapPosition (
  canvas: HTMLCanvasElement, [canvasX, canvasY]: [number, number], view: { width: number; height: number },
  clip = true, bitmapSize?: readonly [number, number]
): [number, number] | null {
  const style = getComputedStyle(canvas)
  const paddingLeft = parseFloat(style.paddingLeft)
  const paddingTop = parseFloat(style.paddingTop)
  let contentWidth = parseFloat(style.width)
  let contentHeight = parseFloat(style.height)
  if (style.boxSizing === 'border-box') {
    contentWidth -= paddingLeft + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)
    contentHeight -= paddingTop + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
  }
  const x = canvasX - paddingLeft
  const y = canvasY - paddingTop
  const bitmapWidth = bitmapSize?.[0] ?? canvas.width
  const bitmapHeight = bitmapSize?.[1] ?? canvas.height
  if (!(contentWidth > 0 && contentHeight > 0 && bitmapWidth > 0 && bitmapHeight > 0)) return null
  if (clip && !(x >= 0 && x < contentWidth && y >= 0 && y < contentHeight)) return null

  const [width, height] = fittedBitmapSize(style.objectFit, bitmapWidth, bitmapHeight, contentWidth, contentHeight)
  const [left, top] = objectPositionOffset(canvas.ownerDocument, style.objectPosition, contentWidth - width, contentHeight - height)
  const bitmapX = x - left
  const bitmapY = y - top
  if (clip && !(bitmapX >= 0 && bitmapX < width && bitmapY >= 0 && bitmapY < height)) return null
  return [bitmapX * view.width / width, bitmapY * view.height / height]
}
