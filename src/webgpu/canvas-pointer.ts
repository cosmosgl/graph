type ClientPosition = { clientX: number; clientY: number }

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
  if ('offsetX' in event && event.target === canvas && event.currentTarget) return [event.offsetX, event.offsetY]
  return clientToCanvasPosition(canvas, event)
}
