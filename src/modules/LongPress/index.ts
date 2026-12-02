const HOLD_DURATION_MS = 500
const MOVE_THRESHOLD_PX = 10

/** Tracks a stationary touch or pen press until the context menu is due. */
export class LongPress {
  private pending?: { event: PointerEvent; timer: number }

  public constructor (private readonly onHold: (event: PointerEvent) => void) {}

  public start (event: PointerEvent): void {
    this.cancel()
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return

    const timer = window.setTimeout(() => {
      this.pending = undefined
      this.onHold(event)
    }, HOLD_DURATION_MS)
    this.pending = { event, timer }
  }

  public move (event: PointerEvent): void {
    const start = this.pending?.event
    if (!start || start.pointerId !== event.pointerId) return
    const dx = Math.abs(event.clientX - start.clientX)
    const dy = Math.abs(event.clientY - start.clientY)
    if (dx > MOVE_THRESHOLD_PX || dy > MOVE_THRESHOLD_PX) this.cancel()
  }

  public cancel (pointerId?: number): void {
    if (!this.pending || (pointerId !== undefined && this.pending.event.pointerId !== pointerId)) return
    window.clearTimeout(this.pending.timer)
    this.pending = undefined
  }
}
