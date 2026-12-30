const HOLD_DURATION_MS = 500
const MOVE_THRESHOLD_PX = 10

interface Press {
  event: PointerEvent;
  position?: [number, number];
  timer?: number;
  hasOpenedMenu: boolean;
}

/** Tracks the fallback timer and menu delivery for a touch or pen press. */
export class LongPress {
  private press?: Press

  public constructor (
    private readonly onHold: (event: PointerEvent, position?: [number, number]) => void,
    private readonly getPosition: (event: PointerEvent) => [number, number] | undefined
  ) {}

  public pointerDown (event: PointerEvent): void {
    if (!event.isPrimary) {
      if (event.pointerType === 'touch' && this.press?.event.pointerType === 'touch') this.cancel()
      return
    }

    this.cancel()
    this.press = undefined
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return

    const press: Press = { event, position: this.getPosition(event), hasOpenedMenu: false }
    press.timer = window.setTimeout(() => {
      press.timer = undefined
      press.hasOpenedMenu = true
      this.onHold(event, press.position)
    }, HOLD_DURATION_MS)
    this.press = press
  }

  public move (event: PointerEvent): void {
    const press = this.press
    if (press?.timer === undefined || press.event.pointerId !== event.pointerId) return
    const dx = Math.abs(event.clientX - press.event.clientX)
    const dy = Math.abs(event.clientY - press.event.clientY)
    if (dx > MOVE_THRESHOLD_PX || dy > MOVE_THRESHOLD_PX) this.cancel()
    else press.position = this.getPosition(event)
  }

  /** A native menu can arrive after the fallback, including after pointerup. */
  public acceptContextMenu (event: MouseEvent): boolean {
    this.cancel()
    const press = this.press
    if (!press || !('pointerId' in event) || !('pointerType' in event) ||
      event.pointerId !== press.event.pointerId || event.pointerType !== press.event.pointerType) return true
    if (press.hasOpenedMenu) return false
    press.hasOpenedMenu = true
    return true
  }

  public cancel (pointerId?: number): void {
    const press = this.press
    if (press?.timer === undefined || (pointerId !== undefined && press.event.pointerId !== pointerId)) return
    window.clearTimeout(press.timer)
    press.timer = undefined
  }
}
