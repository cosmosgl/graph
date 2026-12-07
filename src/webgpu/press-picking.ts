import { select, type Selection } from 'd3-selection'
import type { Hovered } from '@/graph/modules/Store'
import { getCanvasPointerPosition } from '@/graph/canvas-pointer'

type Node = Selection<HTMLCanvasElement, undefined, null, undefined>
type Press = MouseEvent | TouchEvent
type Listener = (this: HTMLCanvasElement, event: Press, datum: undefined) => void

interface PressOptions {
  signal: AbortSignal;
  canDrag: (event: Press) => boolean;
  /** undefined means background. null means the device or dataset changed while resolving. */
  pick: (position: [number, number]) => Promise<Hovered | undefined | null>;
  setSubject: (point: Hovered) => void;
  requestFrame: () => void;
  onError: (error: unknown) => void;
}

interface Pending {
  moves: Array<{ event: Press; drawn: boolean }>;
  listeners: AbortController;
  end?: Press;
}

interface PressPicking {
  readonly isPending: boolean;
  readonly canWritePoint: boolean;
  recordFrame: () => void;
  afterRelease: <T>(pick: () => Promise<T>) => Promise<T | null>;
  invalidate: () => void;
}

/** D3 needs the subject on pointer-down. Collect the gesture while the GPU identifies that subject. */
export function bindPressPicking (node: Node, options: PressOptions): PressPicking {
  const canvas = node.node()!
  const win = canvas.ownerDocument.defaultView!
  const windowNode = select(win)
  const mouseDrag: Listener | undefined = node.on('mousedown.drag')
  const mouseZoom: Listener | undefined = node.on('mousedown.zoom')
  const touchDrag: Listener | undefined = node.on('touchstart.drag')
  const touchZoom: Listener | undefined = node.on('touchstart.zoom')
  let pending: Pending | undefined
  let lastRelease: Promise<void> | undefined
  const cancelReleaseWaiters = new Set<() => void>()
  let generation = 0
  let canWritePoint = true
  let clickGuard: number | undefined
  let activeMouseEnd: ((this: typeof win, e: MouseEvent, datum: undefined) => void) | undefined

  function clearPending (): void {
    pending?.listeners.abort()
    pending = undefined
  }

  function clearClickGuard (): void {
    win.clearTimeout(clickGuard)
    clickGuard = undefined
  }

  function invalidate (): void {
    generation++
    lastRelease = undefined
    for (const cancel of cancelReleaseWaiters) cancel()
    cancelReleaseWaiters.clear()
    clearPending()
  }

  function cancel (): void {
    invalidate()
    clearClickGuard()
    if (!activeMouseEnd) return
    // Only end the window gesture this canvas installed. A different canvas can take it over.
    if (windowNode.on('mouseup.drag') === activeMouseEnd || windowNode.on('mouseup.zoom') === activeMouseEnd) {
      activeMouseEnd.call(win, new MouseEvent('mouseup', { view: win }), undefined)
    }
    activeMouseEnd = undefined
  }
  options.signal.addEventListener('abort', cancel, { once: true })
  win.addEventListener('blur', cancel, { signal: options.signal })
  win.addEventListener('mouseup', () => { activeMouseEnd = undefined }, { capture: true, signal: options.signal })
  win.addEventListener('click', event => {
    if (clickGuard === undefined || event.target !== canvas) return
    clearClickGuard()
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true, signal: options.signal })

  function begin (event: Press): void {
    const touch = 'touches' in event
    const drag = touch ? touchDrag : mouseDrag
    const zoom = touch ? touchZoom : mouseZoom
    clearClickGuard()
    clearPending()
    if (!drag || !options.canDrag(event) || (touch && event.touches.length !== 1)) {
      const earlier = windowNode.on('mouseup.zoom')
      zoom?.call(canvas, event, undefined)
      const end = windowNode.on('mouseup.zoom')
      if (!touch && end !== earlier) activeMouseEnd = end
      return
    }
    const location = touch ? event.touches[0] : event
    if (!location) return
    const position = getCanvasPointerPosition(canvas, location)
    const touchId = 'identifier' in location ? location.identifier : undefined
    const press: Pending = { moves: [], listeners: new AbortController() }
    const version = generation
    let moved = false
    pending = press
    const listeners = { capture: true, passive: false, signal: press.listeners.signal }
    const locationOf = (e: Press): MouseEvent | Touch | undefined =>
      'changedTouches' in e ? Array.from(e.changedTouches).find(t => t.identifier === touchId) : e
    const move = (e: Press): void => {
      const p = locationOf(e)
      if (!p) return
      moved ||= p.clientX !== location.clientX || p.clientY !== location.clientY
      press.moves.push({ event: e, drawn: false })
      options.requestFrame()
    }
    const release = (e: Press): void => {
      if (!locationOf(e) || ('button' in e && e.button !== 0)) return
      clearPending()
      if (!moved) return
      press.end = e
      lastRelease = finished
      // The browser dispatches click at physical release, before D3 can see its mouseup.
      if (!touch) clickGuard = win.setTimeout(clearClickGuard, 0)
      else if (e.cancelable) e.preventDefault()
    }
    if (touch) {
      win.addEventListener('touchmove', move, listeners)
      win.addEventListener('touchend', release, listeners)
      win.addEventListener('touchcancel', e => { if (locationOf(e)) clearPending() }, listeners)
    } else {
      win.addEventListener('mousemove', move, listeners)
      win.addEventListener('mouseup', release, listeners)
    }

    // A second press can arrive before the first drag moves the camera or point.
    const pick = (): Promise<Hovered | undefined | null> | null =>
      version === generation && (pending === press || press.end) ? options.pick(position) : null
    const result = lastRelease ? lastRelease.then(pick) : pick()
    const finished = Promise.resolve(result).then(async point => {
      if (point === null) {
        if (pending === press) clearPending()
        return
      }
      // D3 shares its mouse listeners across every canvas in a window. Another
      // canvas may already own them when this completed press finally resolves.
      if (!touch && press.end) {
        while (windowNode.on('mouseup.drag') || windowNode.on('mouseup.zoom')) {
          if (version !== generation) return
          await new Promise(resolve => win.requestAnimationFrame(resolve))
        }
      }
      if (version !== generation || (pending !== press && !press.end)) return
      if (pending === press) clearPending()
      const kind = point ? 'drag' : 'zoom'
      if (point) options.setSubject(point)
      const start = point ? drag : zoom
      const earlier = windowNode.on(`mouseup.${kind}`)
      start?.call(canvas, event, undefined)
      const end = touch ? undefined : windowNode.on(`mouseup.${kind}`)
      if (!touch) {
        if (!end || end === earlier) return
        activeMouseEnd = end
        if (options.signal.aborted) { cancel(); return }
      }
      try {
        for (const move of press.moves) {
          if (version !== generation) break
          // A completed point drag only wrote positions on frames drawn while held.
          canWritePoint = !press.end || move.drawn
          if (touch) node.on(`touchmove.${kind}`)?.call(canvas, move.event, undefined)
          else if (end) windowNode.on(`mousemove.${kind}`)?.call(win, move.event, undefined)
        }
      } finally {
        canWritePoint = true
        if (press.end) {
          if ('touches' in press.end) node.on(`touchend.${kind}`)?.call(canvas, press.end, undefined)
          else if (end && windowNode.on(`mouseup.${kind}`) === end) {
            end.call(win, press.end, undefined)
            activeMouseEnd = undefined
            // D3 armed click suppression for a release whose browser click already passed.
            windowNode.on('click.drag', null)
          }
        }
      }
    }).catch(error => {
      if (pending === press) clearPending()
      options.onError(error)
    }).finally(() => {
      if (lastRelease === finished) lastRelease = undefined
    })
  }

  node.on('mousedown.drag mousedown.zoom', null).on('mousedown.webgpu', begin)
  if (touchDrag || touchZoom) node.on('touchstart.drag touchstart.zoom', null).on('touchstart.webgpu', begin)
  options.signal.addEventListener('abort', () => { node.on('.webgpu', null) }, { once: true })
  return {
    get isPending (): boolean { return !!pending || !!lastRelease },
    get canWritePoint (): boolean { return canWritePoint },
    recordFrame (): void {
      const move = pending?.moves.at(-1)
      if (move) move.drawn = true
    },
    afterRelease<T> (pick: () => Promise<T>): Promise<T | null> {
      const release = lastRelease
      if (!release) return pick()
      return new Promise((resolve, reject) => {
        const cancel = (): void => { resolve(null) }
        cancelReleaseWaiters.add(cancel)
        release.then(() => {
          if (cancelReleaseWaiters.delete(cancel)) resolve(pick())
        }).catch(error => {
          cancelReleaseWaiters.delete(cancel)
          reject(error)
        })
      })
    },
    invalidate,
  }
}
