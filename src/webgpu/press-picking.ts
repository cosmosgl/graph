import { pointer, select, type Selection } from 'd3-selection'
import { zoomTransform } from 'd3-zoom'
import type { Hovered } from '@/graph/modules/Store'
import { clientToCanvasPosition, getCanvasPointerPosition } from '@/graph/canvas-pointer'

type Node = Selection<HTMLCanvasElement, undefined, null, undefined>
type Press = MouseEvent | TouchEvent
type Listener = (this: HTMLCanvasElement, event: Press, datum: undefined) => void
type GestureKind = 'drag' | 'zoom'
type ActiveTouch = { touches: Map<number, Touch>; end: Listener }
type PressPosition = { position: [number, number]; dragPosition: [number, number] }
type PanAnchor = [screen: [number, number], world: [number, number]]
type ZoomGesture = { mouse?: PanAnchor; touch0?: [...PanAnchor, number]; touch1?: [...PanAnchor, number] }

interface PressOptions<T extends Hovered> {
  signal: AbortSignal;
  canDrag: (event: Press) => boolean;
  onInput: (event: Press) => void;
  getCameraCommandRevision: () => number;
  /** Capture the press now, then sample it once any preceding gesture replays. */
  preparePick: (pointer: PressPosition) => (afterReplay: boolean) => Promise<T | undefined | null>;
  setSubject: (point: T, event: Press) => () => void;
  requestFrame: () => void;
  onIdle: () => void;
  onError: (error: unknown) => void;
}

interface Pending {
  touch: boolean;
  moves: Array<{ event: Press; drawn: boolean; cameraCommandRevision: number }>;
  listeners: AbortController;
  end?: Press;
}

interface PressPicking {
  readonly isPending: boolean;
  readonly canWritePoint: boolean;
  recordFrame: () => void;
  afterRelease: <T>(pick: (afterReplay: boolean) => Promise<T>) => Promise<T | null>;
  cancel: () => void;
}

/** D3 needs the subject on pointer-down. Collect the gesture while the GPU identifies that subject. */
export function bindPressPicking<T extends Hovered> (node: Node, dragNode: Node, options: PressOptions<T>): PressPicking {
  const canvas = node.node()! as HTMLCanvasElement & { __zooming?: ZoomGesture }
  const win = canvas.ownerDocument.defaultView!
  const windowNode = select(win)
  const mouseDrag: Listener | undefined = dragNode.on('mousedown.drag')
  const mouseZoom: Listener | undefined = node.on('mousedown.zoom')
  const touchDrag: Listener | undefined = dragNode.on('touchstart.drag')
  const touchDragMove: Listener | undefined = dragNode.on('touchmove.drag')
  const touchDragEnd: Listener | undefined = dragNode.on('touchend.drag')
  const touchDragCancel: Listener | undefined = dragNode.on('touchcancel.drag')
  const touchZoom: Listener | undefined = node.on('touchstart.zoom')
  let pending: Pending | undefined
  let lastRelease: Promise<void> | undefined
  const cancelReleaseWaiters = new Set<() => void>()
  let generation = 0
  let canWritePoint = true
  let clickGuard: number | undefined
  let startingGesture = false
  let activeMouseEnd: ((this: typeof win, e: MouseEvent, datum: undefined) => void) | undefined
  const activeTouches = new Map<GestureKind, ActiveTouch>()

  function clearPending (): void {
    pending?.listeners.abort()
    pending = undefined
  }

  function notifyIdle (version: number): void {
    if (options.signal.aborted || version !== generation || startingGesture || pending || lastRelease) return
    try { options.onIdle() } catch (error) { options.onError(error) }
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

  function touchListener (type: 'touchmove' | 'touchend' | 'touchcancel', kind: GestureKind): Listener | undefined {
    return node.on(`${type}.${kind === 'drag' ? 'webgpuDrag' : 'zoom'}`)
  }

  function endTouchGesture (kind: GestureKind): void {
    const gesture = activeTouches.get(kind)
    activeTouches.delete(kind)
    if (!gesture || touchListener('touchcancel', kind) !== gesture.end) return
    // D3 matches the cancellation to its active gesture by touch identifier.
    const event = new TouchEvent('touchcancel', { view: win, changedTouches: Array.from(gesture.touches.values()) })
    gesture.end.call(canvas, event, undefined)
  }

  function cancel (): void {
    invalidate()
    clearClickGuard()
    const mouseEnd = activeMouseEnd
    const touchGestures = Array.from(activeTouches)
    activeMouseEnd = undefined
    // Only end the window gesture this canvas installed. A different canvas can take it over.
    if (mouseEnd && (windowNode.on('mouseup.drag') === mouseEnd || windowNode.on('mouseup.zoom') === mouseEnd)) {
      mouseEnd.call(win, new MouseEvent('mouseup', { view: win }), undefined)
    }
    for (const [kind, gesture] of touchGestures) {
      if (activeTouches.get(kind) === gesture) endTouchGesture(kind)
    }
  }

  function updateTouches (event: TouchEvent, ended: boolean): void {
    for (const [kind, gesture] of activeTouches) {
      for (const touch of event.changedTouches) {
        if (!gesture.touches.has(touch.identifier)) continue
        if (ended) gesture.touches.delete(touch.identifier)
        else gesture.touches.set(touch.identifier, touch)
      }
      if (!gesture.touches.size) activeTouches.delete(kind)
    }
  }

  function rebasePan (event: Press): void {
    // Update D3's live anchor without replaying stale motion or interrupting the newer view.
    const gesture = canvas.__zooming
    if (!gesture) return
    const transform = zoomTransform(canvas)
    if ('touches' in event) {
      updateTouches(event, false)
      for (const anchor of [gesture.touch0, gesture.touch1]) {
        const touch = anchor && Array.from(event.changedTouches).find(contact => contact.identifier === anchor[2])
        if (!anchor || !touch) continue
        anchor[0] = pointer(touch, canvas)
        anchor[1] = transform.invert(anchor[0])
      }
    } else if (gesture.mouse) {
      gesture.mouse[0] = pointer(event)
      gesture.mouse[1] = transform.invert(gesture.mouse[0])
    }
  }

  function startGesture (kind: GestureKind, event: Press, version: number): boolean {
    if ('touches' in event) {
      const start = kind === 'drag' ? touchDrag : touchZoom
      const end = touchListener('touchcancel', kind)
      if (!start || !end) return false
      const touches = activeTouches.get(kind)?.touches ?? new Map<number, Touch>()
      for (const touch of (kind === 'drag' ? event.changedTouches : event.touches)) touches.set(touch.identifier, touch)
      // D3 installs its touch gesture before invoking application start callbacks.
      // Record the contacts now so a callback can cancel them synchronously.
      activeTouches.set(kind, { touches, end })
      start.call(canvas, event, undefined)
      return !options.signal.aborted && version === generation
    }

    const earlier = windowNode.on(`mouseup.${kind}`)
    const start = kind === 'drag' ? mouseDrag : mouseZoom
    start?.call(canvas, event, undefined)
    const end = windowNode.on(`mouseup.${kind}`)
    if (!end || end === earlier) return false
    activeMouseEnd = end
    // The start callback can destroy Graph or replace its layout before D3 returns.
    if (options.signal.aborted || version !== generation) { cancel(); return false }
    return true
  }
  options.signal.addEventListener('abort', cancel, { once: true })
  win.addEventListener('blur', cancel, { signal: options.signal })
  win.addEventListener('mouseup', () => { activeMouseEnd = undefined }, { capture: true, signal: options.signal })
  if (touchDrag || touchZoom) {
    const touchTracking = { capture: true, passive: true, signal: options.signal }
    win.addEventListener('touchmove', event => updateTouches(event, false), touchTracking)
    win.addEventListener('touchend', event => updateTouches(event, true), touchTracking)
    win.addEventListener('touchcancel', event => updateTouches(event, true), touchTracking)
  }
  win.addEventListener('click', event => {
    if (clickGuard === undefined || event.target !== canvas) return
    clearClickGuard()
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true, signal: options.signal })

  function begin (event: Press): void {
    const touch = 'touches' in event
    if (startingGesture) return
    if (touch) {
      if (activeMouseEnd || pending?.touch === false) {
        // Suppress compatibility mouse events from this competing contact.
        if (event.cancelable) event.preventDefault()
        return
      }
      if (event.touches.length === 1 && (activeTouches.size || pending)) return
    } else if (event.button !== 0 || activeMouseEnd || activeTouches.size || pending) return

    const drag = touch ? touchDrag : mouseDrag
    const canPickDrag = !!drag && options.canDrag(event)
    const isPinch = touch && event.touches.length > 1
    clearClickGuard()
    clearPending()
    // Pinch takes over live touch input immediately. A delayed single-contact
    // replay must not start another gesture on top of it.
    if (isPinch && lastRelease) invalidate()
    const version = generation
    if (isPinch || (!canPickDrag && !lastRelease)) {
      startingGesture = true
      try {
        if (isPinch) endTouchGesture('drag')
        if (!options.signal.aborted && version === generation) startGesture('zoom', event, version)
      } finally {
        startingGesture = false
      }
      return
    }
    const location = touch ? event.touches[0] : event
    if (!location) return
    options.onInput(event)
    const pointer: PressPosition = {
      position: getCanvasPointerPosition(canvas, location),
      dragPosition: clientToCanvasPosition(canvas, location),
    }
    const sample = canPickDrag ? options.preparePick(pointer) : undefined
    const touchId = 'identifier' in location ? location.identifier : undefined
    const press: Pending = { touch, moves: [], listeners: new AbortController() }
    const cameraAtPress = options.getCameraCommandRevision()
    let wakePan: (() => void) | undefined
    const wakePendingPan = (): void => {
      wakePan?.()
      wakePan = undefined
    }
    press.listeners.signal.addEventListener('abort', wakePendingPan, { once: true })
    const hasCurrentPanInput = (): boolean => {
      const revision = options.getCameraCommandRevision()
      return (press.moves.at(-1)?.cameraCommandRevision ?? cameraAtPress) === revision
    }
    let moved = false
    pending = press
    const listeners = { capture: true, passive: false, signal: press.listeners.signal }
    const locationOf = (e: Press): MouseEvent | Touch | undefined =>
      'changedTouches' in e ? Array.from(e.changedTouches).find(t => t.identifier === touchId) : e
    const move = (e: Press): void => {
      const p = locationOf(e)
      if (!p) return
      options.onInput(e)
      moved ||= p.clientX !== location.clientX || p.clientY !== location.clientY
      press.moves.push({ event: e, drawn: false, cameraCommandRevision: options.getCameraCommandRevision() })
      wakePendingPan()
      options.requestFrame()
    }
    const release = (e: Press): void => {
      if (!locationOf(e) || ('button' in e && e.button !== 0)) return
      clearPending()
      if (!moved) {
        notifyIdle(version)
        return
      }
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
    const pick = (afterReplay: boolean): Promise<T | undefined | null> | undefined | null => {
      if (version !== generation || (pending !== press && !press.end)) return null
      // undefined means background. null means the press has been invalidated.
      return sample?.(afterReplay)
    }
    const result = lastRelease ? lastRelease.then(() => pick(true)) : pick(false)
    let consumedPending = false
    const consumePending = (): void => {
      if (pending !== press) return
      clearPending()
      consumedPending = true
    }
    const finished = Promise.resolve(result).then(async point => {
      if (point === null) {
        consumePending()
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
      startingGesture = true
      let clearSubject: (() => void) | undefined
      let kind: GestureKind
      try {
        if (point && options.canDrag(event)) clearSubject = options.setSubject(point, event)
        if (options.signal.aborted || version !== generation) return
        kind = point && options.canDrag(event) ? 'drag' : 'zoom'
        let panAnchor: Press | undefined
        if (kind === 'zoom') {
          // A stale D3 start would interrupt a newer camera transition. A held
          // pan can resume when the user moves again against the new camera.
          if (!hasCurrentPanInput()) {
            clearSubject?.()
            clearSubject = undefined
            startingGesture = false
            while (!hasCurrentPanInput()) {
              if (pending !== press) return
              await new Promise<void>(resolve => { wakePan = resolve })
            }
            if (version !== generation) return
            startingGesture = true
          }
          const revision = options.getCameraCommandRevision()
          for (const move of press.moves) {
            if (move.cameraCommandRevision === revision) break
            panAnchor = move.event
          }
        }
        consumePending()
        if (!startGesture(kind, event, version)) return
        // Preserve the original press for D3's input filter and zoom-start callback.
        if (panAnchor) rebasePan(panAnchor)
      } finally {
        startingGesture = false
        clearSubject?.()
      }
      const end = touch ? undefined : activeMouseEnd
      let skippedPanMove: Press | undefined
      try {
        for (const move of press.moves) {
          if (version !== generation) break
          if (kind === 'zoom' && move.cameraCommandRevision !== options.getCameraCommandRevision()) {
            skippedPanMove = move.event
            continue
          }
          skippedPanMove = undefined
          // A completed point drag only wrote positions on frames drawn while held.
          canWritePoint = !press.end || move.drawn
          if ('touches' in move.event) {
            updateTouches(move.event, false)
            touchListener('touchmove', kind)?.call(canvas, move.event, undefined)
          } else if (end) windowNode.on(`mousemove.${kind}`)?.call(win, move.event, undefined)
        }
        if (!press.end && skippedPanMove && version === generation) rebasePan(skippedPanMove)
      } finally {
        canWritePoint = true
        if (press.end) {
          if ('touches' in press.end) {
            if (version === generation) {
              updateTouches(press.end, true)
              touchListener('touchend', kind)?.call(canvas, press.end, undefined)
            }
          } else if (end && windowNode.on(`mouseup.${kind}`) === end) {
            end.call(win, press.end, undefined)
            activeMouseEnd = undefined
            // D3 armed click suppression for a release whose browser click already passed.
            windowNode.on('click.drag', null)
          }
        }
      }
    }).catch(error => {
      consumePending()
      options.onError(error)
    }).finally(() => {
      const completedRelease = lastRelease === finished
      if (completedRelease) lastRelease = undefined
      if (completedRelease || consumedPending) notifyIdle(version)
    })
  }

  node.on('mousedown.zoom', null).on('mousedown.webgpu', begin)
  if (touchDragMove && touchDragEnd && touchDragCancel) {
    // D3 drag consumes only its active contacts. Let it see them before an
    // unrelated D3 zoom can consume the event while a wheel or animation is active.
    const touchDragOptions = { capture: true, passive: false }
    node
      .on('touchmove.webgpuDrag', touchDragMove, touchDragOptions)
      .on('touchend.webgpuDrag', touchDragEnd, touchDragOptions)
      .on('touchcancel.webgpuDrag', touchDragCancel, touchDragOptions)
  }
  if (touchDrag || touchZoom) node.on('touchstart.zoom', null).on('touchstart.webgpu', begin)
  for (const type of ['touchmove.zoom', 'touchend.zoom', 'touchcancel.zoom']) {
    const listener: Listener | undefined = node.on(type)
    if (!listener) continue
    node.on(type, function (event: TouchEvent, datum): void {
      // A buffered or cancelled press can still send native events to the canvas.
      // Only contacts owned by D3's current touch gesture can update or end it.
      const gesture = canvas.__zooming
      if (!gesture) return
      for (const touch of event.changedTouches) {
        if (touch.identifier !== gesture.touch0?.[2] && touch.identifier !== gesture.touch1?.[2]) continue
        listener.call(this, event, datum)
        return
      }
    })
  }
  options.signal.addEventListener('abort', () => { node.on('.webgpu .webgpuDrag', null) }, { once: true })
  return {
    get isPending (): boolean { return startingGesture || !!pending || !!lastRelease },
    get canWritePoint (): boolean { return canWritePoint },
    recordFrame (): void {
      const move = pending?.moves.at(-1)
      if (move) move.drawn = true
    },
    afterRelease<T> (pick: (afterReplay: boolean) => Promise<T>): Promise<T | null> {
      const release = lastRelease
      if (!release) return pick(false)
      return new Promise((resolve, reject) => {
        const cancel = (): void => { resolve(null) }
        cancelReleaseWaiters.add(cancel)
        release.then(() => {
          if (cancelReleaseWaiters.delete(cancel)) resolve(pick(true))
        }).catch(error => {
          cancelReleaseWaiters.delete(cancel)
          reject(error)
        })
      })
    },
    cancel,
  }
}
