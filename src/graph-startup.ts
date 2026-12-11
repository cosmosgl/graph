/** Calls made before Graph has finished setting up its device and renderer. */
export class GraphStartupQueue {
  private readonly operations: Array<() => void> = []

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
    this.clear()
  }

  public clear (): void {
    this.operations.length = 0
  }
}
