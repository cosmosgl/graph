// WebGL's luma promise checks completion using setTimeout. Poll the same public
// fence at posted tasks to avoid the nested timer clamp in the manual cost.
// Keep the resource alive until luma's own promise has finished polling it.
export function completion(device) {
  const channel = new MessageChannel()
  let poll
  let generation = 0
  channel.port1.onmessage = event => { if (event.data === generation) poll() }
  return {
    async wait() {
      const token = ++generation
      const fence = device.createFence()
      const finished = fence.signaled.finally(() => fence.destroy())
      if (device.info.type === 'webgpu') { await finished; return }
      device.submit()
      const deadline = performance.now() + 20000
      await new Promise((resolve, reject) => {
        finished.then(resolve, reject)
        poll = () => {
          if (fence.destroyed || fence.isSignaled()) resolve()
          else if (device.isLost || performance.now() > deadline) reject(new Error('WebGL completion fence timed out or device lost'))
          else channel.port2.postMessage(token)
        }
        poll()
      })
    },
    close() { channel.port1.close(); channel.port2.close() },
  }
}
