import type { GraphPick } from './renderer'

export type PointerAction = 'click' | 'contextmenu'
export type PointerTarget = GraphPick | 'background'

type PendingPointerAction = {
  readonly kind: PointerAction;
  readonly event: MouseEvent;
  revision?: number;
  linkTopologyRevision?: number;
  target?: PointerTarget | 'cancelled';
}

/** Reserve delivery order while WebGPU picks complete independently. */
export class WebGPUPointerActionQueue {
  private readonly pending: PendingPointerAction[] = []

  public enqueue (kind: PointerAction, event: MouseEvent): PendingPointerAction {
    const action = { kind, event }
    this.pending.push(action)
    return action
  }

  public complete (action: PendingPointerAction, target: PointerTarget | 'cancelled'): void {
    action.target = target
  }

  public drain (
    isActive: () => boolean,
    isStale: (action: PendingPointerAction) => boolean,
    deliver: (action: PendingPointerAction, target: PointerTarget) => void
  ): void {
    while (this.pending.length) {
      if (!isActive()) {
        this.clear()
        return
      }
      const action = this.pending[0]!
      const { target } = action
      const stale = isStale(action)
      // A stale layout can release its place before the GPU read completes.
      if (target === undefined && !stale) return
      this.pending.shift()
      if (!stale && target !== undefined && target !== 'cancelled') deliver(action, target)
    }
  }

  public clear (): void {
    this.pending.length = 0
  }
}
