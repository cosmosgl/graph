type Resource = { destroy(): void }

/** Prepare new force resources while the current simulation can still be read or stepped. */
export class SimulationUpload {
  private readonly staged: Resource[] = []
  private readonly fills: Array<() => void> = []
  private readonly swaps: Array<() => void> = []

  public replace<T extends Resource | undefined> (previous: T, next: T, publish: (value: T) => void): void {
    if (next) this.staged.push(next)
    this.swaps.push(() => { publish(next); previous?.destroy() })
  }

  /** Allocate every destination before consuming the seeded sequence for jitter and spring lengths. */
  public fillAfterAllocation (write: () => void): void { this.fills.push(write) }

  public onCommit (publish: () => void): void { this.swaps.push(publish) }

  public commit (): void {
    for (const write of this.fills) write()
    for (const swap of this.swaps) swap()
    this.staged.length = 0
  }

  public discard (): void {
    for (const resource of this.staged) resource.destroy()
  }
}
