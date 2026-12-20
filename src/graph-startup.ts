/** Calls made before Graph has finished setting up its device and renderer. */
export class GraphStartupQueue {
  private readonly operations: Array<() => void> = []
  private readsReady?: Promise<void>
  private resumeReads?: () => void

  /** Share the wait, but let each caller capture its own snapshot after replay. */
  public waitForReady (ready: Promise<void>): Promise<void> {
    this.readsReady ??= new Promise<void>((resolve, reject) => {
      this.resumeReads = resolve
      // Forward setup errors and avoid an unhandled rejection on graph.ready
      // when the caller only awaits the read.
      ready.catch(reject)
    })
    return this.readsReady
  }

  public enqueue (operation: () => void): void {
    this.operations.push(operation)
  }

  public replay (): void {
    // A callback can destroy the Graph and clear the live queue during replay.
    for (const operation of this.operations) {
      try {
        operation()
      } catch (error) {
        console.error('Queued Graph operation failed:', error)
      }
    }
    // Start snapshots before a ready observer can change the layout.
    this.clear()
  }

  /** Also release reads on destruction, even if a host device never arrives. */
  public clear (): void {
    this.operations.length = 0
    this.resumeReads?.()
  }
}
