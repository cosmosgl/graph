import { Buffer, type Device, luma } from '@luma.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { Kernel } from '@luma.gl/graph/api'
import { describe, expect, it, vi } from 'vitest'
import { Graph, LinkStyle, PointShape, TransitionEasing, type GraphConfig } from '@cosmos.gl/graph'
import { GraphSimulation } from '@/graph/webgpu'
import { Lines } from '@/graph/webgpu/modules/Lines'
import { Points, pointStride } from '@/graph/webgpu/modules/Points'
import { AreaSelection } from '@/graph/webgpu/modules/Points/area-selection'
import { GraphRenderer } from '@/graph/webgpu/renderer'
import { StyleTransition } from '@/graph/webgpu/style-transition'

const config: GraphConfig = {
  enableRenderLoop: false,
  fitViewOnInit: false,
  rescalePositions: false,
  pixelRatio: 1,
  simulationGravity: 0.5,
  simulationCenter: 0,
  simulationLinkSpring: 0,
  simulationRepulsion: 0,
  transitionDuration: 0,
  pointDefaultSize: 12,
}
const positions = (): Float32Array => new Float32Array([2000, 2048, 2096, 2048, NaN, NaN])
const pointStyleEditHeaderFields = 6

function coolingConfig (events: string[]): GraphConfig {
  return {
    ...config,
    simulationGravity: 0,
    simulationCollision: 1,
    simulationCollisionRadius: 12,
    simulationDecay: 10,
    onSimulationTick: () => events.push('tick'),
    onSimulationEnd: () => events.push('end'),
  }
}

function mountedGraph (overrides?: GraphConfig): { host: HTMLDivElement; graph: Graph<true>; cleanup: () => void } {
  const host = document.createElement('div')
  host.style.cssText = 'width:320px;height:200px'
  document.body.append(host)
  const graph = new Graph(host, { ...config, ...overrides, webgpu: true })
  graph.setPointPositions(positions())
  graph.setLinks(new Float32Array([0, 1]))
  graph.setPinnedPoints([0])
  graph.render(1, 0)
  graph.pause()
  return { host, graph, cleanup: (): void => { graph.destroy(); host.remove() } }
}

async function expectBorrowedDeviceUsable (device: Device): Promise<void> {
  const buffer = device.createBuffer({ byteLength: 4, usage: Buffer.COPY_DST | Buffer.COPY_SRC })
  try {
    const bytes = new Uint8Array([1, 2, 3, 4])
    buffer.write(bytes)
    expect(await buffer.readAsync()).toEqual(bytes)
  } finally { buffer.destroy() }
}

function canvasPixelReader (host: HTMLDivElement): (x: number, y: number) => number[] {
  const canvas = host.querySelector('canvas')!
  const copy = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
  return (x, y) => {
    copy.clearRect(0, 0, 1, 1)
    copy.drawImage(canvas, Math.floor(x), Math.floor(y), 1, 1, 0, 0, 1, 1)
    return Array.from(copy.getImageData(0, 0, 1, 1).data)
  }
}

function observeBufferUploads (graph: Graph<true>): {
  bytes: (id: string) => number;
  clear: () => void;
  restore: () => void;
} {
  const allocations = vi.spyOn(graph.simulation.device!, 'createBuffer')
  const prototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
  const writes = vi.spyOn(prototype, 'write')
  return {
    bytes (id): number {
      let bytes = 0
      for (const [props] of allocations.mock.calls) {
        if ('id' in props && props.id === id) bytes += props.data?.byteLength ?? 0
      }
      for (const [i, [data]] of writes.mock.calls.entries()) {
        const buffer = writes.mock.contexts[i]
        if (buffer instanceof Buffer && buffer.id === id) bytes += data.byteLength
      }
      return bytes
    },
    clear (): void { allocations.mockClear(); writes.mockClear() },
    restore (): void { allocations.mockRestore(); writes.mockRestore() },
  }
}

function controlAutomaticFrames (): { refresh: () => void; isScheduled: () => boolean } {
  let scheduled: { id: number; callback: FrameRequestCallback } | undefined
  let id = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    scheduled = { id: ++id, callback }
    return id
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    if (scheduled?.id === id) scheduled = undefined
  })
  return {
    refresh: (): void => {
      if (!scheduled) throw new Error('Expected an automatic frame')
      const { callback } = scheduled
      scheduled = undefined
      callback(performance.now())
    },
    isScheduled: (): boolean => !!scheduled,
  }
}

function deferred<T> (): { promise: Promise<T>; release: (value: T) => void } {
  let release!: (value: T) => void
  const promise = new Promise<T>(resolve => { release = resolve })
  return { promise, release }
}

const selectionRect: [[number, number], [number, number]] = [[0, 0], [320, 200]]

describe('WebGPU Graph', () => {
  it('forces a cold step with the standalone WebGPU simulation', async () => {
    const events: string[] = []
    const simulation = new GraphSimulation(coolingConfig(events))
    try {
      await simulation.ready
      simulation.setPointPositions(Float32Array.of(80, 100, 90, 100), true)
      simulation.applyData(0)
      simulation.start(0)
      simulation.step()
      expect(events).toEqual(['tick', 'end'])
      expect(await simulation.getPointPositionsAsync()).toEqual(Float32Array.of(73, 100, 97, 100))
      simulation.step()
      expect(events).toEqual(['tick', 'end', 'tick'])
      expect(simulation.isSimulationRunning).toBe(false)
    } finally {
      simulation.destroy()
    }
  })

  it.each([false, true])('bounds selection feedback waits when an area read is present: %s', async areaRequested => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    let finishRead!: (xy: Float32Array) => void
    const positions = new Promise<Float32Array>(resolve => { finishRead = resolve })
    try {
      await graph.ready
      const { refresh } = controlAutomaticFrames()
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      graph.trackPointPositionsByIndices([0])
      vi.spyOn(graph.simulation, 'getPointPositionsByIndicesAsync').mockReturnValue(positions)
      const select = (): Promise<number[] | null> => graph.findPointsInRectAsync([[0, 0], [320, 200]])
      if (!areaRequested) {
        vi.spyOn(AreaSelection.prototype, 'select').mockRejectedValueOnce(new Error('Selection failed'))
        await expect(select()).rejects.toThrow('Selection failed')
      }
      const labels = graph.getTrackedPointPositionsMapAsync()
      if (areaRequested) expect(await select()).toEqual([0, 1])

      refresh()
      expect(onSimulationTick).toHaveBeenCalledTimes(areaRequested ? 0 : 1)
      if (areaRequested) {
        // A caller can still render explicitly. Another query cannot postpone
        // the next automatic step, even if the tracker never settles.
        graph.renderOneFrame()
        expect(onSimulationTick).toHaveBeenCalledTimes(1)
        expect(await select()).toEqual([0, 1])
        refresh()
        expect(onSimulationTick).toHaveBeenCalledTimes(2)
      }
      finishRead(Float32Array.of(2000, 2048))
      expect(await labels).toEqual(new Map([[0, [2000, 2048]]]))
    } finally {
      finishRead(Float32Array.of(2000, 2048))
      cleanup()
      vi.restoreAllMocks()
    }
  })

  it('discards pending feedback and a scheduled frame on destruction', async () => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    let releaseSelection!: (ids: number[]) => void
    const selection = new Promise<number[]>(resolve => { releaseSelection = resolve })
    try {
      await graph.ready
      let scheduled!: FrameRequestCallback
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { scheduled = callback; return 1 })
      vi.spyOn(AreaSelection.prototype, 'select').mockReturnValue(selection)
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      const ids = graph.findPointsInRectAsync([[0, 0], [320, 200]])
      scheduled(performance.now())
      expect(onSimulationTick).not.toHaveBeenCalled()
      graph.destroy()
      scheduled(performance.now())
      releaseSelection([0])
      expect(await ids).toBeNull()
      expect(onSimulationTick).not.toHaveBeenCalled()
    } finally {
      releaseSelection([])
      cleanup()
      vi.restoreAllMocks()
    }
  })

  it('runs the next frame if selection and tracking finish before it', async () => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    try {
      await graph.ready
      const { refresh } = controlAutomaticFrames()
      vi.spyOn(AreaSelection.prototype, 'select').mockResolvedValue([0])
      vi.spyOn(graph.simulation, 'getPointPositionsByIndicesAsync').mockResolvedValue(Float32Array.of(2000, 2048))
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      graph.trackPointPositionsByIndices([0])
      expect(await Promise.all([graph.findPointsInRectAsync(selectionRect), graph.getTrackedPointPositionsMapAsync()])).toEqual([
        [0], new Map([[0, [2000, 2048]]]),
      ])
      refresh()
      expect(onSimulationTick).toHaveBeenCalledOnce()
    } finally { cleanup(); vi.restoreAllMocks() }
  })

  it('waits for the frame fence before allowing one deferral per automatic frame with pending lasso reads', async () => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    const fenceGate = deferred<void>()
    const selection = deferred<number[]>()
    try {
      await graph.ready
      const { refresh } = controlAutomaticFrames()
      const device = graph.simulation.device!
      const createFence = device.createFence.bind(device)
      let completed: Promise<void> | undefined
      vi.spyOn(device, 'createFence').mockImplementation(() => {
        const fence = createFence()
        if (!completed) Object.defineProperty(fence, 'signaled', { value: fence.signaled.then(() => fenceGate.promise) })
        completed = fence.signaled
        return fence
      })
      vi.spyOn(AreaSelection.prototype, 'select').mockReturnValue(selection.promise)
      const select = (): Promise<number[] | null> => graph.findPointsInPolygonAsync([[0, 0], [320, 0], [320, 200], [0, 200]])
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      refresh()
      expect(onSimulationTick).toHaveBeenCalledOnce()

      const pending = [select()]
      refresh()
      refresh()
      expect(onSimulationTick).toHaveBeenCalledOnce()
      fenceGate.release()
      await completed

      for (const ticks of [1, 2]) {
        refresh()
        expect(onSimulationTick).toHaveBeenCalledTimes(ticks)
        pending.push(select())
        refresh()
        expect(onSimulationTick).toHaveBeenCalledTimes(ticks + 1)
        await completed
        pending.push(select())
      }
      selection.release([0])
      expect(await Promise.all(pending)).toEqual(pending.map(() => [0]))
    } finally { fenceGate.release(); selection.release([]); cleanup(); vi.restoreAllMocks() }
  })

  it('keeps replacement layout feedback independent of a read from the previous layout', async () => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    const oldRead = deferred<number[]>()
    const newRead = deferred<number[]>()
    try {
      await graph.ready
      const { refresh } = controlAutomaticFrames()
      const fences = vi.spyOn(graph.simulation.device!, 'createFence')
      vi.spyOn(AreaSelection.prototype, 'select').mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise)
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      const oldSelection = graph.findPointsInRectAsync(selectionRect)
      graph.setPointPositions(Float32Array.of(1990, 2048, 2100, 2048))
      graph.render(1, 0)
      refresh()
      expect(onSimulationTick).toHaveBeenCalledOnce()
      await fences.mock.results[0]?.value.signaled

      const newSelection = graph.findPointsInRectAsync(selectionRect)
      oldRead.release([0])
      expect(await oldSelection).toBeNull()
      refresh()
      expect(onSimulationTick).toHaveBeenCalledOnce()
      refresh()
      expect(onSimulationTick).toHaveBeenCalledTimes(2)
      newRead.release([1])
      expect(await newSelection).toEqual([1])
    } finally { oldRead.release([]); newRead.release([]); cleanup(); vi.restoreAllMocks() }
  })

  it.each([true, false])('resets the selection deferral only if the automatic empty clear submits: %s', async submitted => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    const read = deferred<number[]>()
    try {
      await graph.ready
      const { refresh } = controlAutomaticFrames()
      const fences = vi.spyOn(graph.simulation.device!, 'createFence')
      vi.spyOn(AreaSelection.prototype, 'select').mockReturnValue(read.promise)
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      const beforeClear = graph.findPointsInRectAsync(selectionRect)
      refresh()
      expect(onSimulationTick).not.toHaveBeenCalled()

      graph.setPointPositions(new Float32Array())
      graph.setLinks(new Float32Array())
      graph.render(0, 0)
      if (!submitted) vi.spyOn(GraphRenderer.prototype, 'draw').mockReturnValueOnce(false)
      refresh()
      expect(fences).toHaveBeenCalledTimes(submitted ? 1 : 0)
      if (submitted) await fences.mock.results[0]?.value.signaled

      graph.setPointPositions(positions())
      graph.render(1, 0)
      graph.unpause()
      const afterClear = graph.findPointsInRectAsync(selectionRect)
      refresh()
      expect(onSimulationTick).toHaveBeenCalledTimes(submitted ? 0 : 1)
      if (submitted) {
        refresh()
        expect(onSimulationTick).toHaveBeenCalledOnce()
      }

      read.release([0])
      expect(await Promise.all([beforeClear, afterClear])).toEqual([null, [0]])
    } finally { read.release([]); cleanup(); vi.restoreAllMocks() }
  })

  it('drops a pending selection deferral when the render loop is stopped and restarted', async () => {
    const onSimulationTick = vi.fn()
    const { graph, cleanup } = mountedGraph({ onSimulationTick })
    const read = deferred<number[]>()
    try {
      await graph.ready
      const { refresh, isScheduled } = controlAutomaticFrames()
      vi.spyOn(AreaSelection.prototype, 'select').mockReturnValue(read.promise)
      graph.setConfigPartial({ enableRenderLoop: true })
      graph.unpause()
      const selection = graph.findPointsInRectAsync(selectionRect)
      graph.setConfigPartial({ enableRenderLoop: false })
      expect(isScheduled()).toBe(false)
      graph.setConfigPartial({ enableRenderLoop: true })
      refresh()
      expect(onSimulationTick).toHaveBeenCalledOnce()
      read.release([0])
      expect(await selection).toEqual([0])
    } finally { read.release([]); cleanup(); vi.restoreAllMocks() }
  })

  it('keeps an idle graph idle during a selection read', async () => {
    const { graph, cleanup } = mountedGraph()
    const read = deferred<number[]>()
    try {
      await graph.ready
      const { refresh, isScheduled } = controlAutomaticFrames()
      vi.spyOn(AreaSelection.prototype, 'select').mockReturnValue(read.promise)
      graph.setConfigPartial({ enableRenderLoop: true })
      refresh()
      expect(isScheduled()).toBe(false)
      const selection = graph.findPointsInRectAsync(selectionRect)
      expect(isScheduled()).toBe(false)
      read.release([0])
      expect(await selection).toEqual([0])
      expect(isScheduled()).toBe(false)
    } finally { read.release([]); cleanup(); vi.restoreAllMocks() }
  })

  it('requests a redraw and applies alpha without reprocessing unchanged data', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      const { refresh, isScheduled } = controlAutomaticFrames()
      graph.setConfigPartial({ enableRenderLoop: true })
      refresh()
      expect(isScheduled()).toBe(false)

      const positions = graph.getPointPositionBuffer()!
      const resolve = vi.spyOn(graph.graph, 'update')
      const links = vi.spyOn(Lines.prototype, 'update')
      const invalidate = vi.spyOn(GraphRenderer.prototype, 'invalidateAreaFootprints')
      const uploads = observeBufferUploads(graph)
      graph.render()
      expect(isScheduled()).toBe(true)
      expect(graph.simulation.store.alpha).toBe(1)
      graph.render(0.5)
      expect(graph.simulation.store.alpha).toBe(0.5)
      graph.render(undefined, 0)
      expect(graph.simulation.store.alpha).toBe(0.5)
      graph.render(0)
      graph.render()
      graph.render()
      expect(graph.simulation.store.alpha).toBe(0)
      expect(graph.getPointPositionBuffer()?.version).toBe(positions.version)
      expect(resolve).not.toHaveBeenCalled()
      expect(links).not.toHaveBeenCalled()
      expect(invalidate).not.toHaveBeenCalled()
      expect(graph.simulation.device!.createBuffer).not.toHaveBeenCalled()
      for (const id of [
        positions.buffer.id, 'cosmos-point-style', 'cosmos-point-style-edits', 'cosmos-point-order',
        'cosmos-link-style', 'cosmos-link-colors', 'cosmos-link-widths',
      ]) expect(uploads.bytes(id), id).toBe(0)
    } finally { cleanup(); vi.restoreAllMocks() }
  })

  it('retains the link buffer through color-only, size-only and interrupted point edits', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      const update = vi.spyOn(Lines.prototype, 'update')
      await graph.ready
      const freeze = vi.spyOn(StyleTransition.prototype, 'freeze')
      let clock = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => clock)
      const lines = update.mock.contexts[0] as Lines
      const target = lines.buffer!
      const device = graph.simulation.device!
      const encoderPrototype: typeof device.commandEncoder = Object.getPrototypeOf(device.commandEncoder)
      const copies = vi.spyOn(encoderPrototype, 'copyBufferToBuffer')
      const allocations = vi.spyOn(device, 'createBuffer')
      const writes = vi.spyOn(target, 'write')
      update.mockClear()
      const colors = Float32Array.of(1, 0, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1)
      graph.setPointColors(colors)
      graph.render(undefined, 0)
      expect(graph.getPointColors()).toEqual(colors)
      const sizes = Float32Array.of(8, NaN, NaN)
      graph.setPointSizes(sizes)
      graph.render(undefined, 0)
      expect(graph.getPointSizes()).toEqual(Float32Array.of(8, 12, 0))

      // Reused caller arrays must still be resolved when a setter runs again.
      colors.set([0, 1, 0, 1])
      sizes[0] = 24
      graph.setPointColors(colors)
      graph.setPointSizes(sizes)
      graph.render(undefined, 1000)
      clock += 500
      graph.renderOneFrame()
      expect(graph.getPointRadiusByIndex(0)).toBe(16)
      graph.setConfigPartial({ pointSelectionMode: 'center' })
      expect(graph.getPointRadiusByIndex(0)).toBe(16)
      sizes[0] = 32
      graph.setPointSizes(sizes)
      graph.render(undefined, 1000)
      expect(graph.getPointRadiusByIndex(0)).toBe(16)
      clock += 1000
      graph.renderOneFrame()
      expect(graph.getPointRadiusByIndex(0)).toBe(32)
      expect(graph.getPointColors()).toEqual(colors)
      expect(lines.buffer === target).toBe(true)
      expect(target.destroyed).toBe(false)
      expect(writes).not.toHaveBeenCalled()
      expect(update).not.toHaveBeenCalled()
      expect(allocations.mock.results.some(result => result.type === 'return' && result.value.id === target.id)).toBe(false)
      expect(copies.mock.calls.some(([copy]) => copy.sourceBuffer === target || copy.destinationBuffer === target)).toBe(false)
      expect(freeze.mock.calls.some(([kind]) => kind === 'Link')).toBe(false)

      // A direct simulation edit can change link topology alongside the next point setter.
      graph.simulation.setLinks(Float32Array.of(1, 0, 0, 1))
      graph.setPointColors(colors)
      graph.render(undefined, 0)
      expect(lines.count).toBe(2)
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it('keeps link records resident when point defaults change', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      graph.setPointSizes(Float32Array.of(8, NaN, NaN))
      graph.render(undefined, 0)
      const rebuildLinks = vi.spyOn(Lines.prototype, 'update')
      const colors = Float32Array.of(NaN, 0.25, NaN, 1, 1, 0, 1, 1, NaN, NaN, NaN, NaN)
      graph.setPointColors(colors)
      graph.setConfigPartial({ pointDefaultSize: 18 })
      graph.render(undefined, 0)

      graph.setPointSizes(Float32Array.of(6, NaN, NaN))
      graph.setConfigPartial({ pointDefaultColor: '#00ffff' })
      graph.render(undefined, 0)
      graph.setConfigPartial({ pointDefaultColor: '#ff0000', pointDefaultSize: 22 })
      expect(rebuildLinks).not.toHaveBeenCalled()

      // A full config reset can also change link defaults even if the replacement only names point options.
      graph.setConfigPartial({ linkDefaultWidth: 17 })
      rebuildLinks.mockClear()
      graph.setConfig({ pointDefaultSize: 14, pointDefaultColor: '#00ff00' })
      expect(rebuildLinks).not.toHaveBeenCalled()
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it('updates collision radii through both Graph and simulation size setters', async () => {
    const { graph, cleanup } = mountedGraph({ simulationGravity: 0, simulationFriction: 0, simulationCollision: 1 })
    try {
      await graph.ready
      // Point 0 is pinned at x=2000. At six units of separation, four-unit diameters cannot touch.
      graph.setPointPosition(1, 2006, 2048)
      graph.setPointSizes(Float32Array.of(4, 4, 0))
      graph.render(1, 0)
      graph.step()
      expect((await graph.getPointPositionsAsync())[2]).toBe(2006)

      // Two equal radii split the overlap correction. Only the unpinned point moves.
      graph.setPointSizes(Float32Array.of(NaN, NaN, 0))
      graph.render(1, 0)
      graph.setConfigPartial({ pointDefaultSize: 10 })
      graph.step()
      expect((await graph.getPointPositionsAsync())[2]).toBe(2008)

      graph.simulation.setPointSizes(Float32Array.of(20, 20, 0))
      graph.setPointColors(new Float32Array(12).fill(1))
      graph.render(1, 0)
      expect(graph.getPointRadiusByIndex(1)).toBe(20)
      graph.step()
      expect((await graph.getPointPositionsAsync())[2]).toBe(2014)
    } finally { cleanup() }
  })

  it('retains point records when link topology changes on its own', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      const uploads = observeBufferUploads(graph)
      try {
        for (const links of [Float32Array.of(1, 0, 0, 1), new Float32Array(), Float32Array.of(0, 1)]) {
          uploads.clear()
          graph.setLinks(links)
          graph.render(undefined, 0)
          expect({
            pointStyles: uploads.bytes('cosmos-point-style'),
            pointOrder: uploads.bytes('cosmos-point-order'),
          }).toEqual({ pointStyles: 0, pointOrder: 0 })
          expect(graph.getConnectedPointIndices(0)).toEqual(Array.from(links.slice(0, 2)))
        }
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('retains point records when link topology and widths change together', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      linkBlending: false,
      linkOpacity: 1,
      linkDefaultColor: '#00ff00',
      linkDefaultWidth: 2,
      linkDefaultArrows: false,
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      expect(read(x, y + 3)).toEqual([0, 0, 0, 255])

      const uploads = observeBufferUploads(graph)
      try {
        graph.setLinks(Float32Array.of(1, 0))
        graph.setLinkWidths(Float32Array.of(8))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBe(0)
        expect(uploads.bytes('cosmos-point-order')).toBe(0)
        expect(uploads.bytes('cosmos-link-style')).toBeGreaterThan(0)
        expect(graph.getConnectedPointIndices(0)).toEqual([1, 0])
        expect(graph.getLinkWidths()).toEqual(Float32Array.of(8))
      } finally { uploads.restore() }

      graph.renderOneFrame()
      expect(read(x, y + 3)).toEqual([0, 255, 0, 255])
    } finally { cleanup() }
  })

  it('uploads the submitted width view for headless link-width edits', async () => {
    const graph = new Graph(null, { ...config, webgpu: true, enableSimulation: false })
    const iframe = document.createElement('iframe')
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2048, 2096))
      graph.setLinks(Float32Array.of(0, 1, 1, 2, 2, 0))
      graph.render(undefined, 0)

      document.body.append(iframe)
      const frameWindow = iframe.contentWindow as Window & typeof globalThis
      const inputs = [
        { realm: 'local', widths: new Float32Array([99, 2, NaN, 7, 88]).subarray(1, 4) },
        { realm: 'iframe', widths: new frameWindow.Float32Array([77, 3, NaN, 8, 66]).subarray(1, 4) },
      ]
      const createBuffer = vi.spyOn(graph.simulation.device!, 'createBuffer')
      try {
        for (const { realm, widths } of inputs) {
          createBuffer.mockClear()
          graph.setLinkWidths(widths)
          graph.render(undefined, 0)
          const uploads = createBuffer.mock.calls.flatMap(([props]) =>
            'id' in props && props.id === 'cosmos-link-widths' ? [props.data] : []
          )
          expect(uploads, realm).toHaveLength(1)
          expect(uploads[0], realm).toBe(widths)
        }
      } finally { createBuffer.mockRestore() }
    } finally {
      iframe.remove()
      graph.destroy()
    }
  })

  it('uploads only link widths after changing link blending or greyout opacity', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      graph.setPointSizes(Float32Array.of(18, 10, NaN))
      graph.render(undefined, 0)
      const uploads = observeBufferUploads(graph)
      try {
        const updates = [
          { width: 4, duration: 0 },
          { width: 12, duration: 1000, config: { linkBlending: false } },
          { width: 2, duration: 1000, config: { linkGreyoutOpacity: 0.25 } },
        ]
        for (const { width, duration, config: linkConfig } of updates) {
          uploads.clear()
          if (linkConfig) graph.setConfigPartial(linkConfig)
          graph.setLinkWidths(Float32Array.of(width))
          graph.render(undefined, duration)
          expect({
            pointStyles: uploads.bytes('cosmos-point-style'),
            pointOrder: uploads.bytes('cosmos-point-order'),
            linkData: uploads.bytes('cosmos-link-widths') + uploads.bytes('cosmos-link-style'),
          }).toEqual({ pointStyles: 0, pointOrder: 0, linkData: Float32Array.BYTES_PER_ELEMENT })
          expect(graph.getLinkWidths()).toEqual(Float32Array.of(width))
        }
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('uploads only point size edits after changing link greyout opacity', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      graph.setPointSizes(Float32Array.of(18, 10, NaN))
      graph.render(undefined, 0)
      const uploads = observeBufferUploads(graph)
      try {
        graph.setConfigPartial({ linkGreyoutOpacity: 0.25 })
        graph.setPointSizes(Float32Array.of(26, 14, NaN))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style-edits')).toBeGreaterThan(0)
        expect(uploads.bytes('cosmos-link-style')).toBe(0)
        expect(graph.getPointRadiusByIndex(0)).toBe(26)
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it.each(['compact', 'dense'])('keeps links and draw order resident on explicit %s point shape edits', async table => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultColor: '#f00',
      pointDefaultSize: 64,
      linkDefaultColor: '#0f0',
      linkDefaultWidth: 6,
      linkBlending: false,
    })
    try {
      await graph.ready
      // Four points let the compact table retain one shape exception.
      graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2000, 2120, 2096, 2120))
      const dense = table === 'dense'
      if (dense) graph.setPointSizes(Float32Array.of(64, 24, 16, 12))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      expect(read(x, y)).toEqual([255, 0, 0, 255])
      expect(read(x + 24, y + 24)).toEqual([0, 0, 0, 255])

      const uploads = observeBufferUploads(graph)
      try {
        graph.setPointShapes(Float32Array.of(PointShape.Square, NaN, NaN, NaN))
        graph.render(undefined, 0)
        graph.renderOneFrame()
        expect(read(x + 24, y + 24)).toEqual([255, 0, 0, 255])
        expect(read(...graph.spaceToScreenPosition([2048, 2048]))).toEqual([0, 255, 0, 255])
        for (const id of ['cosmos-link-style', 'cosmos-link-colors', 'cosmos-link-widths', 'cosmos-point-order']) {
          expect.soft(uploads.bytes(id), id).toBe(0)
        }
        const floatBytes = Float32Array.BYTES_PER_ELEMENT
        expect(uploads.bytes('cosmos-point-style')).toBe(dense ? 0 : 2 * pointStride * floatBytes)
        expect(uploads.bytes('cosmos-point-style-edits')).toBe(dense ? (pointStyleEditHeaderFields + 4) * floatBytes : 0)
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it.each(['default-only', 'dense'])('limits %s point shape default refreshes to the point style records', async table => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
      linkDefaultColor: '#00ff00',
    })
    try {
      await graph.ready
      if (table === 'dense') {
        graph.setPointSizes(Float32Array.of(16, 24, NaN))
        graph.render(undefined, 0)
      }
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const point = graph.spaceToScreenPosition([2000, 2048])
      expect(read(...point)).toEqual([255, 0, 0, 255])

      const uploads = observeBufferUploads(graph)
      try {
        graph.setConfigPartial({ pointDefaultShape: PointShape.None })
        graph.renderOneFrame()

        // Sample away from the link so a hidden source point leaves the background.
        expect(read(point[0], point[1] + 4)).toEqual([0, 0, 0, 255])
        const floatBytes = Float32Array.BYTES_PER_ELEMENT
        const dense = table === 'dense'
        expect(uploads.bytes('cosmos-point-style')).toBe(dense ? 0 : pointStride * floatBytes)
        expect(uploads.bytes('cosmos-point-style-edits')).toBe(dense ? (pointStyleEditHeaderFields + 3) * floatBytes : 0)
        for (const id of ['cosmos-point-order', 'cosmos-link-style', 'cosmos-link-colors', 'cosmos-link-widths']) {
          expect(uploads.bytes(id), id).toBe(0)
        }
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('packs one default point style and keeps applied overrides during a default style refresh', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
    })
    try {
      await graph.ready
      const count = 4096
      const layout = new Float32Array(count * 2).fill(NaN)
      layout.set(positions())
      graph.setPointPositions(layout)
      const color = vi.spyOn(graph.simulation.data, 'defaultRgba', 'get')
      const uploads = observeBufferUploads(graph)
      try {
        const recordBytes = pointStride * Float32Array.BYTES_PER_ELEMENT
        // The style writer reads the default for four lanes. Occlusion samples up to 64 points.
        const expectBoundedColorReads = (): void => {
          expect(color.mock.calls.length).toBeLessThanOrEqual(4 + 64)
        }
        const refreshDefaultStyle = (defaults: Pick<GraphConfig, 'pointDefaultColor' | 'pointDefaultSize'>): void => {
          color.mockClear()
          uploads.clear()
          graph.setConfigPartial(defaults)
          expectBoundedColorReads()
          expect(uploads.bytes('cosmos-point-style')).toBeLessThanOrEqual(recordBytes)
          expect(uploads.bytes('cosmos-point-order')).toBe(0)
        }
        graph.render(undefined, 0)
        expectBoundedColorReads()
        expect(uploads.bytes('cosmos-point-style')).toBe(recordBytes)
        refreshDefaultStyle({ pointDefaultColor: '#0000ff' })

        const read = canvasPixelReader(host)
        const first = graph.spaceToScreenPosition([2000, 2048])
        const second = graph.spaceToScreenPosition([2096, 2048])
        graph.renderOneFrame()
        expect(read(...first)).toEqual([0, 0, 255, 255])
        expect(read(...second)).toEqual([0, 0, 255, 255])

        uploads.clear()
        graph.setLinks(Float32Array.of(1, 0))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBe(0)
        refreshDefaultStyle({ pointDefaultColor: '#ffff00' })
        graph.renderOneFrame()
        expect(read(...second)).toEqual([255, 255, 0, 255])

        // Keep point zero on defaults and put the explicit override on a different point.
        const colors = new Float32Array(count * 4).fill(NaN)
        colors.set([0, 1, 0, 1], 4)
        graph.setPointColors(colors)
        graph.render(undefined, 0)
        graph.renderOneFrame()
        expect(read(...first)).toEqual([255, 255, 0, 255])
        expect(read(...second)).toEqual([0, 255, 0, 255])

        graph.setPointColors(new Float32Array(0))
        graph.setConfigPartial({ pointDefaultColor: '#ff0000' })
        graph.renderOneFrame()
        expect(read(...first)).toEqual([255, 0, 0, 255])
        expect(read(...second)).toEqual([0, 255, 0, 255])
        graph.render(undefined, 0)
        graph.renderOneFrame()
        expect(read(...second)).toEqual([255, 0, 0, 255])
        refreshDefaultStyle({ pointDefaultColor: '#0000ff' })
        graph.renderOneFrame()
        expect(read(...first)).toEqual([0, 0, 255, 255])
        expect(read(...second)).toEqual([0, 0, 255, 255])

        const [x, y] = first
        const background = [0, 0, 0, 255]
        expect(read(x + 12, y)).toEqual(background)
        refreshDefaultStyle({ pointDefaultSize: 32 })
        graph.renderOneFrame()
        expect(read(x + 12, y)).toEqual([0, 0, 255, 255])
        expect(read(x + 20, y)).toEqual(background)
        refreshDefaultStyle({ pointDefaultColor: '#00ff00' })
        graph.renderOneFrame()
        expect(read(x + 12, y)).toEqual([0, 255, 0, 255])

        refreshDefaultStyle({ pointDefaultSize: 48, pointDefaultColor: '#ff0000' })
        graph.renderOneFrame()
        expect(read(x + 20, y)).toEqual([255, 0, 0, 255])
        expect(read(x + 28, y)).toEqual(background)
        refreshDefaultStyle({ pointDefaultColor: '#0000ff' })
        graph.renderOneFrame()
        expect(read(x + 20, y)).toEqual([0, 0, 255, 255])
      } finally { uploads.restore(); color.mockRestore() }
    } finally { cleanup() }
  })

  it('preserves point sizes applied through the simulation during a default color refresh', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
    })
    try {
      await graph.ready
      const read = canvasPixelReader(host)
      const [firstX, firstY] = graph.spaceToScreenPosition([2000, 2048])
      const [secondX, secondY] = graph.spaceToScreenPosition([2096, 2048])
      graph.renderOneFrame()
      expect(read(secondX + 12, secondY)).toEqual([0, 0, 0, 255])

      graph.simulation.setPointSizes(Float32Array.of(NaN, 40, NaN))
      graph.simulation.applyData(0)
      graph.setConfigPartial({ pointDefaultColor: '#0000ff' })
      graph.renderOneFrame()
      expect(read(firstX + 12, firstY)).toEqual([0, 0, 0, 255])
      expect(read(secondX + 12, secondY)).toEqual([0, 0, 255, 255])
    } finally { cleanup() }
  })

  it('keeps a resubmitted color override local to its point during a default color refresh', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
    })
    try {
      await graph.ready
      // All supplied colors initially fit in one shared record.
      const colors = new Float32Array(12).fill(NaN)
      graph.setPointColors(colors)
      graph.render(undefined, 0)

      const read = canvasPixelReader(host)
      const first = graph.spaceToScreenPosition([2000, 2048])
      const second = graph.spaceToScreenPosition([2096, 2048])
      colors.set([0, 1, 0, 1])
      graph.setPointColors(colors)
      graph.setConfigPartial({ pointDefaultColor: '#0000ff' })
      graph.renderOneFrame()
      expect(read(...second)).toEqual([0, 0, 255, 255])

      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(read(...first)).toEqual([0, 255, 0, 255])
      expect(read(...second)).toEqual([0, 0, 255, 255])
    } finally { cleanup() }
  })

  it.each([
    { table: 'dense', pointCount: 3, widthRecords: 0, colorRecords: 0 },
    { table: 'compact-to-dense', pointCount: 3, widthRecords: 3, colorRecords: 0 },
    { table: 'stable compact', pointCount: 4, widthRecords: 2, colorRecords: 2 },
  ])('keeps link records when $table point stroke styles change', async ({ table, pointCount, widthRecords, colorRecords }) => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
      pointDefaultSize: 24,
      pointDefaultStrokeColor: '#0000ff',
      pointDefaultStrokeWidth: 0,
    })
    try {
      await graph.ready
      if (table === 'dense') graph.setPointSizes(Float32Array.of(24, 28, NaN))
      // Four points let the shared record retain one style exception.
      if (table === 'stable compact') graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2000, 2100, 2096, 2100))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      expect(read(x + 8, y)).toEqual([255, 0, 0, 255])

      const uploads = observeBufferUploads(graph)
      const expectUploads = (records: number, fieldsPerPoint: number): void => {
        const floatBytes = Float32Array.BYTES_PER_ELEMENT
        const editFields = records ? 0 : pointStyleEditHeaderFields + pointCount * fieldsPerPoint
        expect(uploads.bytes('cosmos-link-style')).toBe(0)
        expect(uploads.bytes('cosmos-point-style')).toBe(records * pointStride * floatBytes)
        expect(uploads.bytes('cosmos-point-style-edits')).toBe(editFields * floatBytes)
      }
      try {
        const widths = new Float32Array(pointCount).fill(NaN)
        widths[0] = 6
        graph.setPointStrokeWidths(widths)
        graph.render(undefined, 0)
        expectUploads(widthRecords, 2)
        graph.renderOneFrame()
        expect(read(x + 8, y)).toEqual([0, 0, 255, 255])

        uploads.clear()
        const colors = new Float32Array(pointCount * 4).fill(NaN)
        colors.set([0, 1, 0, 1])
        graph.setPointStrokeColors(colors)
        graph.render(undefined, 0)
        expectUploads(colorRecords, 5)
        graph.renderOneFrame()
        expect(read(x + 8, y)).toEqual([0, 255, 0, 255])
        expect(read(x, y)).toEqual([255, 0, 0, 255])
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it.each(['collision', 'point style'])('recovers an inherited size on render after a failed %s allocation', async upload => {
    const { graph, host, cleanup } = mountedGraph({ pointDefaultColor: '#f00', backgroundColor: '#000' })
    try {
      await graph.ready
      graph.setPointSizes(Float32Array.of(NaN, 8, 10))
      graph.render()
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      const read = canvasPixelReader(host)
      const failure = new Error('Size upload failed')
      const allocate = vi.spyOn(graph.simulation.device!, 'createBuffer').mockImplementationOnce(() => { throw failure })
      expect(() => graph.setConfigPartial({ pointDefaultSize: 36, simulationCollision: upload === 'collision' ? 1 : 0 })).toThrow(failure)
      allocate.mockRestore()
      graph.renderOneFrame()
      expect(read(x, y - 12)).toEqual([0, 0, 0, 255])
      graph.render()
      graph.renderOneFrame()
      expect(read(x, y - 12)).toEqual([255, 0, 0, 255])
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it('recovers drawing and picking order on render after a failed highlight write', async () => {
    const clicks: number[] = []
    const { graph, host, cleanup } = mountedGraph({ enableSimulation: false, onPointClick: id => { clicks.push(id) } })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2048, 2048, 2048, 2048))
      graph.setPointColors(Float32Array.of(1, 0, 0, 1, 0, 1, 0, 1))
      graph.render()
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const read = canvasPixelReader(host)
      const failure = new Error('Order upload failed')
      const prototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
      const write = vi.spyOn(prototype, 'write').mockImplementationOnce(function (this: Buffer) {
        expect(this.id).toBe('cosmos-point-order')
        throw failure
      })
      expect(() => graph.setConfigPartial({ highlightedPointIndices: [0] })).toThrow(failure)
      write.mockRestore()
      graph.renderOneFrame()
      expect(read(x, y)).toEqual([0, 255, 0, 255])

      graph.render()
      graph.renderOneFrame()
      expect(read(x, y)).toEqual([255, 0, 0, 255])
      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      canvas.dispatchEvent(new MouseEvent('click', { clientX: left + x, clientY: top + y, bubbles: true }))
      await expect.poll(() => clicks).toEqual([0])

      const uploads = observeBufferUploads(graph)
      graph.render()
      expect(uploads.bytes('cosmos-point-order')).toBe(0)
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it.each(['compact', 'dense'])('keeps %s highlights after a reused style write fails following an order write', async table => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      pointDefaultColor: '#ff0000',
      pointGreyoutColor: '#00ff00',
      highlightedPointIndices: [0, 1],
    })
    try {
      await graph.ready
      const layout = Float32Array.of(1988, 2048, 2028, 2048, 2068, 2048, 2108, 2048)
      const setLayout = (count: number): void => {
        graph.setPointPositions(layout.subarray(0, 2 * count))
        if (table === 'dense') graph.setPointSizes(Float32Array.of(20, 22, 24, 26).subarray(0, count))
      }
      const prototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
      const setup = vi.spyOn(prototype, 'write')
      let order: Buffer
      let style: Buffer
      try {
        setLayout(4)
        graph.render(undefined, 0)
        const buffers = setup.mock.contexts.filter((buffer): buffer is Buffer => buffer instanceof Buffer)
        order = buffers.find(buffer => buffer.id === 'cosmos-point-order')!
        style = buffers.find(buffer => buffer.id === 'cosmos-point-style')!
      } finally { setup.mockRestore() }
      const read = canvasPixelReader(host)
      const survivors = (): number[][] => {
        graph.renderOneFrame()
        return [1988, 2028, 2068].map(x => read(...graph.spaceToScreenPosition([x, 2048])))
      }
      const expected = [[255, 0, 0, 255], [255, 0, 0, 255], [0, 255, 0, 255]]
      expect(survivors()).toEqual(expected)

      const failure = new Error('Point style upload failed')
      const orderWrite = vi.spyOn(order, 'write')
      const styleWrite = vi.spyOn(style, 'write').mockImplementationOnce(() => {
        expect(orderWrite.mock.results[0]?.type).toBe('return')
        throw failure
      })
      try {
        setLayout(3)
        expect(() => graph.render(undefined, 0)).toThrow(failure)
      } finally { orderWrite.mockRestore(); styleWrite.mockRestore() }
      expect(survivors()).toEqual(expected)
      graph.render(undefined, 0)
      expect(graph.getPointPositionBuffer()?.count).toBe(3)
      expect(survivors()).toEqual(expected)
      graph.setConfigPartial({ highlightedPointIndices: [2] })
      expect(survivors()).toEqual([expected[2], expected[2], expected[0]])
    } finally { cleanup() }
  })

  it.each(['compact', 'dense'])('updates %s highlights without GPU work when point order stays the same', async table => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false, renderLinks: false, pointDefaultColor: '#ff0000', pointGreyoutColor: '#00ff00',
    })
    try {
      await graph.ready
      const xs = [2000, 2048, 2096]
      graph.setPointPositions(Float32Array.of(2000, 2048, 2048, 2048, 2096, 2048))
      if (table === 'dense') graph.setPointSizes(Float32Array.of(12, 16, 20))
      graph.render(undefined, 0)
      const read = canvasPixelReader(host)
      const colors = (): number[][] => {
        graph.renderOneFrame()
        return xs.map(x => read(...graph.spaceToScreenPosition([x, 2048])))
      }
      const red = [255, 0, 0, 255]
      const greyed = [0, 255, 0, 255]
      expect(colors()).toEqual([red, red, red])

      const uploads = observeBufferUploads(graph)
      const submit = vi.spyOn(graph.simulation.device!, 'submit')
      try {
        const highlight = (highlightedPointIndices?: number[], orderBytes = 0): number[][] => {
          uploads.clear()
          submit.mockClear()
          graph.setConfigPartial({ highlightedPointIndices })
          expect(submit).not.toHaveBeenCalled()
          expect(uploads.bytes('cosmos-point-style')).toBe(0)
          expect(uploads.bytes('cosmos-point-style-edits')).toBe(0)
          expect(uploads.bytes('cosmos-point-order')).toBe(orderBytes)
          return colors()
        }
        expect(highlight([2])).toEqual([greyed, greyed, red])
        expect(highlight([1, 2])).toEqual([greyed, red, red])
        expect(highlight([])).toEqual([greyed, greyed, greyed])
        expect(highlight()).toEqual([red, red, red])
        // Moving point 1 to the front swaps only the last two indices.
        expect(highlight([1], 2 * Uint32Array.BYTES_PER_ELEMENT)).toEqual([greyed, red, greyed])
      } finally { submit.mockRestore(); uploads.restore() }
    } finally { cleanup() }
  })

  it.each([
    { table: 'dense', pointCount: 3, firstRecords: 0, secondRecords: 0 },
    { table: 'compact-to-dense', pointCount: 3, firstRecords: 3, secondRecords: 0 },
    { table: 'stable compact', pointCount: 4, firstRecords: 2, secondRecords: 2 },
  ])('limits $table ring-color uploads to point styles', async ({ table, pointCount, firstRecords, secondRecords }) => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
      pointDefaultSize: 32,
      outlinedPointRingColor: '#00ff00',
    })
    try {
      await graph.ready
      if (table === 'dense') graph.setPointSizes(Float32Array.of(32, 36, NaN))
      if (pointCount === 4) graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2000, 2100, 2096, 2100))
      graph.render(undefined, 0)
      // Every slot inherits the same outline before the first override.
      graph.setConfigPartial({ outlinedPointIndices: Array.from({ length: pointCount }, (_, id) => id) })
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      expect(read(x + 19, y)).toEqual([0, 255, 0, 255])

      const position = graph.getPointPositionBuffer()!
      const uploads = observeBufferUploads(graph)
      try {
        const floatBytes = Float32Array.BYTES_PER_ELEMENT
        const colors = new Float32Array(pointCount * 4).fill(NaN)
        const updates = [
          { rgba: [0, 0, 1, 1], pixel: [0, 0, 255, 255], records: firstRecords },
          { rgba: [1, 0, 1, 1], pixel: [255, 0, 255, 255], records: secondRecords },
        ]
        for (const { rgba, pixel, records } of updates) {
          uploads.clear()
          colors.set(rgba)
          graph.setPointRingColors(colors)
          graph.render(undefined, 0)
          expect(uploads.bytes('cosmos-point-style')).toBe(records * pointStride * floatBytes)
          const editFields = records ? 0 : pointStyleEditHeaderFields + pointCount * 4
          expect(uploads.bytes('cosmos-point-style-edits')).toBe(editFields * floatBytes)
          expect(uploads.bytes('cosmos-point-order')).toBe(0)
          for (const id of ['cosmos-link-style', 'cosmos-link-colors', 'cosmos-link-widths', position.buffer.id]) {
            expect(uploads.bytes(id), id).toBe(0)
          }
          expect(graph.getPointPositionBuffer()?.buffer).toBe(position.buffer)
          expect(graph.getPointPositionBuffer()?.version).toBe(position.version)
          graph.renderOneFrame()
          expect(read(x + 19, y)).toEqual(pixel)
          expect(read(x, y)).toEqual([255, 0, 0, 255])
        }
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('keeps the applied ring color after a rejected upload and retries the queued color', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultSize: 32,
      outlinedPointIndices: [0],
    })
    try {
      await graph.ready
      graph.setPointSizes(Float32Array.of(32, 36, NaN))
      const colors = new Float32Array(12).fill(NaN)
      colors.set([0, 0, 1, 1])
      graph.setPointRingColors(colors)
      graph.render(undefined, 0)
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      expect(read(x + 19, y)).toEqual([0, 0, 255, 255])

      const device = graph.simulation.device!
      const createBuffer = device.createBuffer.bind(device)
      const failAllocation = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
        if ('id' in props && props.id === 'cosmos-point-style-edits') throw new Error('Ring edit allocation failed')
        return createBuffer(props)
      })
      try {
        colors.set([1, 0, 1, 1])
        graph.setPointRingColors(colors)
        expect(() => graph.render(undefined, 0)).toThrow('Ring edit allocation failed')
      } finally { failAllocation.mockRestore() }

      // Refreshing outline membership reuses the applied colors even after the failed upload.
      graph.setConfigPartial({ outlinedPointIndices: [0, 1] })
      graph.renderOneFrame()
      expect(read(x + 19, y)).toEqual([0, 0, 255, 255])

      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(read(x + 19, y)).toEqual([255, 0, 255, 255])
    } finally { cleanup() }
  })

  it('draws link default changes without uploading link records', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      linkBlending: true,
      linkDefaultColor: '#ff0000',
      linkDefaultWidth: 4,
      linkDefaultArrows: false,
      linkOpacity: 1,
      linkVisibilityMinTransparency: 1,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2020, 2096, 2020, 2000, 2076, 2096, 2076))
      graph.setLinks(Float32Array.of(0, 1, 2, 3))
      graph.setLinkColors(Float32Array.of(NaN, NaN, NaN, NaN, 1, 0, 0, 1))
      graph.setLinkWidths(Float32Array.of(NaN, 4))
      graph.render(undefined, 0)
      graph.renderOneFrame()

      const read = canvasPixelReader(host)
      const [x, firstY] = graph.spaceToScreenPosition([2048, 2020])
      const [, secondY] = graph.spaceToScreenPosition([2048, 2076])
      const red = [255, 0, 0, 255]
      const green = [0, 255, 0, 255]
      const blue = [0, 0, 255, 255]
      const black = [0, 0, 0, 255]
      const expectLinks = (first: number[], firstEdge: number[]): void => {
        expect(read(x, firstY)).toEqual(first)
        expect(read(x, firstY + 4)).toEqual(firstEdge)
        expect(read(x, secondY)).toEqual(red)
        expect(read(x, secondY + 4)).toEqual(black)
      }

      expectLinks(red, black)
      const uploads = observeBufferUploads(graph)
      try {
        const refresh = (defaults: GraphConfig): void => {
          uploads.clear()
          graph.setConfigPartial(defaults)
          graph.renderOneFrame()
          for (const id of ['cosmos-link-style', 'cosmos-link-widths', 'cosmos-link-colors']) {
            expect(uploads.bytes(id), id).toBe(0)
          }
        }

        refresh({ linkDefaultWidth: 12 })
        expectLinks(red, red)
        refresh({ linkDefaultColor: '#00ff00' })
        expectLinks(green, green)
        refresh({ linkDefaultColor: '#0000ff', linkDefaultWidth: 4 })
        expectLinks(blue, black)
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('rebuilds link records once for pattern and arrow defaults and retains the next width patch', async () => {
    const { graph, cleanup } = mountedGraph({ enableSimulation: false, linkDefaultArrows: false })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2020, 2096, 2020, 2000, 2076, 2096, 2076))
      graph.setLinks(Float32Array.of(0, 1, 2, 3))
      graph.render(undefined, 0)
      graph.renderOneFrame()

      graph.setPointShapes(Float32Array.of(PointShape.Square, NaN, NaN, NaN))
      graph.setConfigPartial({ pointDefaultShape: PointShape.None })

      const uploads = observeBufferUploads(graph)
      const expectUploads = (records: number, widths: number): void => {
        expect(uploads.bytes('cosmos-link-style')).toBe(records)
        expect(uploads.bytes('cosmos-link-widths')).toBe(widths)
        for (const id of ['cosmos-point-style', 'cosmos-point-style-edits', 'cosmos-point-order', 'cosmos-link-colors']) {
          expect(uploads.bytes(id), id).toBe(0)
        }
      }
      try {
        graph.setLinkStyles(Float32Array.of(LinkStyle.Dotted, NaN))
        graph.setLinkArrows([false, true])
        graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Dashed, linkDefaultArrows: true })
        graph.renderOneFrame()
        expect(graph.graph.linkStyles).toEqual(Float32Array.of(LinkStyle.Dotted, LinkStyle.Dashed))
        expect(graph.graph.linkArrows).toEqual([0, 1])
        expectUploads(32 * 2, 0)

        uploads.clear()
        graph.setLinkWidths(Float32Array.of(4, 8))
        graph.render(undefined, 0)
        graph.renderOneFrame()
        expectUploads(0, 2 * Float32Array.BYTES_PER_ELEMENT)
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('refreshes point shapes on the first draw when only the applied link count changes', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000',
      pointDefaultColor: '#f00',
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const center = graph.spaceToScreenPosition([2000, 2048])
      expect(read(...center)).toEqual([255, 0, 0, 255])

      const uploadLinks = vi.spyOn(Lines.prototype, 'update')
      try {
        graph.simulation.setLinks(Float32Array.of(0, 1, 1, 0))
        graph.simulation.applyData(0)
        expect(graph.graph.linksNumber).toBe(2)

        graph.setConfigPartial({ pointDefaultShape: PointShape.None })
        graph.renderOneFrame()
        expect(read(...center)).toEqual([0, 0, 0, 255])
        expect(uploadLinks).not.toHaveBeenCalled()
      } finally { uploadLinks.mockRestore() }
    } finally { cleanup() }
  })

  it('retries rejected link defaults while keeping a successful shape refresh', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultColor: '#f00',
      pointDefaultSize: 64,
      linkDefaultStyle: LinkStyle.Solid,
      linkDefaultArrows: false,
    })
    try {
      await graph.ready
      const defaults = { pointDefaultShape: PointShape.None, linkDefaultStyle: LinkStyle.Dashed, linkDefaultArrows: true }
      const update = vi.spyOn(Lines.prototype, 'update').mockImplementationOnce(() => {
        throw new Error('Rejected link records')
      })
      const resolveLayout = vi.spyOn(graph.graph, 'update')
      const uploads = observeBufferUploads(graph)
      try {
        graph.setPointShapes(Float32Array.of(PointShape.Square, NaN, NaN))
        expect(() => graph.setConfigPartial(defaults)).toThrow('Rejected link records')
        expect(graph.graph.pointShapes).toEqual(Float32Array.of(PointShape.Square, PointShape.None, PointShape.None))
        expect(graph.graph.linkStyles).toEqual(Float32Array.of(LinkStyle.Solid))
        expect(graph.graph.linkArrows).toEqual([0])

        graph.renderOneFrame()
        const read = canvasPixelReader(host)
        const [x0, y] = graph.spaceToScreenPosition([2000, 2048])
        const [x1] = graph.spaceToScreenPosition([2096, 2048])
        expect(read(x0 + 24, y + 24)).toEqual([255, 0, 0, 255])
        expect(read(x1, y + 10)).toEqual([0, 0, 0, 255])

        uploads.clear()
        graph.setConfigPartial(defaults)
        graph.renderOneFrame()
        expect(graph.graph.linkStyles).toEqual(Float32Array.of(LinkStyle.Dashed))
        expect(graph.graph.linkArrows).toEqual([1])
        expect(uploads.bytes('cosmos-link-style')).toBe(32)
        expect(uploads.bytes('cosmos-point-style')).toBe(0)
        expect(uploads.bytes('cosmos-point-style-edits')).toBe(0)

        uploads.clear()
        resolveLayout.mockClear()
        graph.setLinkWidths(Float32Array.of(8))
        graph.render(undefined, 0)
        graph.renderOneFrame()
        expect(graph.getLinkWidthByIndex(0)).toBe(8)
        expect(resolveLayout).not.toHaveBeenCalled()
        expect(uploads.bytes('cosmos-link-widths')).toBe(Float32Array.BYTES_PER_ELEMENT)
        for (const id of ['cosmos-link-style', 'cosmos-point-style', 'cosmos-point-style-edits', 'cosmos-point-order']) {
          expect(uploads.bytes(id), id).toBe(0)
        }

        // Retrying the same defaults must not lose a simultaneous background change.
        const next = { linkDefaultArrows: false, backgroundColor: '#fff' }
        update.mockImplementationOnce(() => { throw new Error('Rejected link records') })
        expect(() => graph.setConfigPartial(next)).toThrow('Rejected link records')
        graph.setConfigPartial(next)
        graph.render()
        graph.renderOneFrame()
        expect(read(0, 0)).toEqual([255, 255, 255, 255])
      } finally {
        uploads.restore()
        resolveLayout.mockRestore()
        update.mockRestore()
      }
    } finally { cleanup() }
  })

  it('patches only link RGBA and refreshes uniform RGB when the colors diverge', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      linkBlending: true,
      linkDefaultColor: '#ff0000',
      linkDefaultWidth: 6,
      linkDefaultArrows: false,
      linkOpacity: 1,
      linkVisibilityMinTransparency: 1,
      transitionEasing: TransitionEasing.Linear,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2020, 2096, 2020, 2000, 2076, 2096, 2076))
      graph.setLinks(Float32Array.of(0, 1, 2, 3))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const first = graph.spaceToScreenPosition([2048, 2020])
      const second = graph.spaceToScreenPosition([2048, 2076])
      expect(read(...first)).toEqual([255, 0, 0, 255])
      expect(read(...second)).toEqual([255, 0, 0, 255])

      const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
      const uploads = observeBufferUploads(graph)
      try {
        graph.setLinkColors(Float32Array.of(NaN, NaN, NaN, NaN, 0, 0, 1, 1))
        graph.render(undefined, 1000)
        expect(uploads.bytes('cosmos-link-colors')).toBe(8 * Float32Array.BYTES_PER_ELEMENT)
        for (const id of ['cosmos-point-style', 'cosmos-point-order', 'cosmos-link-style', 'cosmos-link-widths']) {
          expect(uploads.bytes(id), id).toBe(0)
        }
        clock.mockReturnValue(1500)
        graph.renderOneFrame()
        expect(read(...second)).toEqual([128, 0, 128, 255])
        clock.mockReturnValue(2000)
        graph.renderOneFrame()
        expect(read(...first)).toEqual([255, 0, 0, 255])
        expect(read(...second)).toEqual([0, 0, 255, 255])
      } finally {
        uploads.restore()
        clock.mockRestore()
      }
    } finally { cleanup() }
  })

  it('rebuilds only link records when link colors and widths change together', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      linkBlending: true,
      linkDefaultArrows: false,
      linkOpacity: 1,
      linkVisibilityMinTransparency: 1,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2020, 2096, 2020, 2000, 2076, 2096, 2076))
      graph.setLinks(Float32Array.of(0, 1, 2, 3))
      graph.setLinkColors(Float32Array.of(0, 1, 0, 1, 0, 1, 0, 1))
      graph.setLinkWidths(Float32Array.of(4, 4))
      graph.render(undefined, 0)
      graph.renderOneFrame()

      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2020])
      expect(read(x, y)).toEqual([0, 255, 0, 255])
      expect(read(x, y + 4)).toEqual([0, 0, 0, 255])

      const uploads = observeBufferUploads(graph)
      const resolveModel = vi.spyOn(graph.simulation.data, 'update')
      try {
        graph.setLinkColors(Float32Array.of(1, 0, 1, 1, 0, 0, 1, 1))
        graph.setLinkWidths(Float32Array.of(12, 8))
        graph.render(undefined, 0)
        graph.renderOneFrame()

        expect(read(x, y + 4)).toEqual([255, 0, 255, 255])
        expect({
          pointStyles: uploads.bytes('cosmos-point-style'),
          pointOrder: uploads.bytes('cosmos-point-order'),
          linkStyles: uploads.bytes('cosmos-link-style'),
          linkColors: uploads.bytes('cosmos-link-colors'),
          linkWidths: uploads.bytes('cosmos-link-widths'),
          fullUpdates: resolveModel.mock.calls.length,
        }).toEqual({ pointStyles: 0, pointOrder: 0, linkStyles: 32 * 2, linkColors: 0, linkWidths: 0, fullUpdates: 0 })
      } finally {
        resolveModel.mockRestore()
        uploads.restore()
      }
    } finally { cleanup() }
  })

  it('keeps position interpolation on the GPU through link-only renders', async () => {
    const ended = vi.fn()
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      transitionEasing: TransitionEasing.Linear,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      const uploads = observeBufferUploads(graph)
      const bufferPrototype: Buffer = Object.getPrototypeOf(graph.getPointPositionBuffer()!.buffer)
      const reads = vi.spyOn(bufferPrototype, 'readAsync')
      const styleUploads = (): number[] => [
        uploads.bytes('cosmos-point-style'), uploads.bytes('cosmos-point-order'),
        uploads.bytes('cosmos-link-style'), uploads.bytes('cosmos-link-widths'),
      ]
      const frame = (elapsed: number, versionChange: number): void => {
        const before = graph.getPointPositionBuffer()!
        uploads.clear()
        reads.mockClear()
        time += elapsed
        graph.renderOneFrame()
        const after = graph.getPointPositionBuffer()!
        expect(after.buffer).toBe(before.buffer)
        expect(after.version).toBe(before.version + versionChange)
        expect(reads).not.toHaveBeenCalled()
        expect(styleUploads()).toEqual([0, 0, 0, 0])
      }
      try {
        const target = Float32Array.of(2040, 2048, 2136, 2048, NaN, NaN)
        graph.setPointPositions(target)
        const before = graph.getPointPositionBuffer()!.version
        graph.render(undefined, 1000)
        // The layout upload and the progress-zero write each publish a version.
        expect(graph.getPointPositionBuffer()!.version).toBe(before + 2)
        expect(reads).not.toHaveBeenCalled()
        expect(await graph.getPointPositionsAsync()).toEqual(positions())

        frame(250, 1)
        expect((await graph.getPointPositionsAsync())[0]).toBe(2010)
        uploads.clear()
        graph.setLinkWidths(Float32Array.of(5))
        graph.render(undefined, 0)
        expect(styleUploads()).toEqual([0, 0, 0, Float32Array.BYTES_PER_ELEMENT])
        expect(graph.getLinkWidthByIndex(0)).toBe(5)

        frame(250, 1)
        expect((await graph.getPointPositionsAsync())[0]).toBe(2020)
        uploads.clear()
        graph.setLinks(Float32Array.of(1, 0, 0, 1))
        graph.render(undefined, 0)
        expect(styleUploads().slice(0, 2)).toEqual([0, 0])
        expect(uploads.bytes('cosmos-link-style')).toBeGreaterThan(0)
        expect(graph.getConnectedPointIndices(0)).toEqual([1, 0])
        expect(ended).not.toHaveBeenCalled()

        frame(500, 1)
        expect(await graph.getPointPositionsAsync()).toEqual(target)
        expect(ended.mock.calls).toEqual([[false]])
        frame(16, 0)
      } finally {
        reads.mockRestore()
        uploads.restore()
        clock.mockRestore()
      }
    } finally { cleanup() }
  })

  it('keeps the live position and version on a failed transition submission, then publishes the retry once', async () => {
    const ended = vi.fn()
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000',
      pointDefaultColor: '#f00',
      transitionEasing: TransitionEasing.Linear,
      onTransitionEnd: ended,
    })
    try {
      await graph.ready
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        const target = Float32Array.of(2080, 2048, 2176, 2048, NaN, NaN)
        const midpoint = Float32Array.of(2040, 2048, 2136, 2048, NaN, NaN)
        graph.setPointPositions(target)
        graph.render(undefined, 1000)
        time += 500
        graph.renderOneFrame()

        // Sample the displayed frame before an asynchronous read can yield to composition.
        const read = canvasPixelReader(host)
        const from = graph.spaceToScreenPosition([2040, 2048])
        const to = graph.spaceToScreenPosition([2080, 2048])
        expect(read(...from)).toEqual([255, 0, 0, 255])
        expect(read(...to)).toEqual([0, 0, 0, 255])

        time += 500
        const before = graph.getPointPositionBuffer()!.version
        const submit = vi.spyOn(graph.simulation.device!, 'submit').mockImplementationOnce(command => {
          command?.destroy()
          throw new Error('Position interpolation submission failed')
        })
        try {
          expect(() => graph.renderOneFrame()).toThrow('Position interpolation submission failed')
          expect(submit).toHaveBeenCalledExactlyOnceWith(expect.anything())
        } finally { submit.mockRestore() }
        expect(graph.getPointPositionBuffer()!.version).toBe(before)
        expect(ended).not.toHaveBeenCalled()
        expect(read(...from)).toEqual([255, 0, 0, 255])
        expect(read(...to)).toEqual([0, 0, 0, 255])
        expect(await graph.getPointPositionsAsync()).toEqual(midpoint)

        graph.renderOneFrame()
        expect(graph.getPointPositionBuffer()!.version).toBe(before + 1)
        expect(read(...from)).toEqual([0, 0, 0, 255])
        expect(read(...to)).toEqual([255, 0, 0, 255])
        expect(await graph.getPointPositionsAsync()).toEqual(target)
        expect(ended).toHaveBeenCalledExactlyOnceWith(false)

        graph.renderOneFrame()
        expect(graph.getPointPositionBuffer()!.version).toBe(before + 1)
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('uploads point edits queued alongside a link topology change', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      const uploads = observeBufferUploads(graph)
      try {
        const colors = Float32Array.of(1, 0, 0, 1, 0, 0, 1, 1, 1, 1, 1, 1)
        graph.setPointColors(colors)
        graph.setLinks(Float32Array.of(1, 0, 0, 1))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBeGreaterThan(0)
        expect(graph.getPointColors()).toEqual(colors)

        // A setter on the composed simulation can change a point without going through Graph.
        uploads.clear()
        graph.simulation.setPointSizes(Float32Array.of(18, 10, NaN))
        graph.setLinks(Float32Array.of(1, 0))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBeGreaterThan(0)
        expect(graph.getPointRadiusByIndex(0)).toBe(18)
        expect(graph.getConnectedPointIndices(0)).toEqual([1, 0])

        uploads.clear()
        graph.setPointRenderOrder([0])
        graph.setLinks(Float32Array.of(0, 1))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-order')).toBeGreaterThan(0)
        expect(graph.graph.pointRenderOrder).toEqual(Uint32Array.of(1, 2, 0))
      } finally { uploads.restore() }
    } finally { cleanup() }
  })

  it('applies queued point and simulation edits alongside link-style setters', async () => {
    const onLinkClick = vi.fn()
    const onBackgroundClick = vi.fn()
    const { host, graph, cleanup } = mountedGraph({ onLinkClick, onBackgroundClick })
    try {
      await graph.ready
      const shapes = Float32Array.of(0, 0, 0)
      graph.setPointShapes(shapes)
      graph.render(undefined, 0)
      const uploads = observeBufferUploads(graph)
      try {
        shapes[0] = 1
        graph.setLinkWidths(Float32Array.of(4))
        graph.setPointShapes(shapes)
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBeGreaterThan(0)
        expect(graph.graph.pointShapes?.[0]).toBe(1)
        expect(graph.getLinkWidthByIndex(0)).toBe(4)

        uploads.clear()
        graph.simulation.setPointSizes(Float32Array.of(18, 10, NaN))
        const colors = Float32Array.of(1, 0, 1, 1)
        graph.setLinkColors(colors)
        graph.setLinkWidths(Float32Array.of(6))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBeGreaterThan(0)
        expect(graph.getPointRadiusByIndex(0)).toBe(18)
        expect(graph.getLinkWidthByIndex(0)).toBe(6)
        expect(graph.getLinkColors()).toEqual(colors)
      } finally { uploads.restore() }

      // The composed simulation can stage topology without going through Graph.setLinks.
      graph.simulation.setLinks(Float32Array.of(0, 1, 1, 0))
      graph.setLinkWidths(Float32Array.of(8, 16))
      graph.render(undefined, 0)
      expect(graph.getLinkWidths()).toEqual(Float32Array.of(8, 16))
      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const clickMidpoint = (): void => {
        canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: left + x, clientY: top + y }))
      }
      clickMidpoint()
      await expect.poll(() => onLinkClick).toHaveBeenCalledOnce()

      // Direct applyData clears the simulation's pending flags. Its new endpoints must still reach the drawing buffers.
      graph.simulation.setLinks(Float32Array.of(0, 0, 1, 1))
      graph.simulation.applyData()
      graph.setLinkWidths(Float32Array.of(16, 8))
      graph.render(undefined, 0)
      clickMidpoint()
      await expect.poll(() => onBackgroundClick).toHaveBeenCalledOnce()
    } finally { cleanup() }
  })

  it.each(['topology', 'width', 'color and width'])('refreshes point records after a config change and a link %s edit', async linkEdit => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
      linkDefaultColor: '#00ff00',
      linkDefaultWidth: 3,
      linkBlending: false,
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2096, 2112))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      // Probe the new vertical link or the widened edge of the horizontal link.
      const linkPixel = graph.spaceToScreenPosition(linkEdit === 'topology' ? [2096, 2080] : [2048, 2051])
      expect(read(x - 3, y)).toEqual([255, 0, 0, 255])
      expect(read(...linkPixel)).toEqual([0, 0, 0, 255])

      graph.setConfigPartial({ pointDefaultShape: PointShape.None })
      if (linkEdit === 'topology') graph.setLinks(Float32Array.of(1, 2))
      else graph.setLinkWidths(Float32Array.of(8))
      if (linkEdit === 'color and width') graph.setLinkColors(Float32Array.of(1, 0, 1, 1))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(read(x - 3, y)).toEqual([0, 0, 0, 255])
      expect(read(...linkPixel)).toEqual(linkEdit === 'color and width' ? [255, 0, 255, 255] : [0, 255, 0, 255])
    } finally { cleanup() }
  })

  it('uploads the new stroke style alongside a link width edit', async () => {
    const { graph, host, cleanup } = mountedGraph({
      enableSimulation: false,
      backgroundColor: '#000000',
      linkBlending: false,
      linkOpacity: 1,
      linkDefaultColor: '#00ff00',
      linkDefaultWidth: 3,
      linkDefaultArrows: false,
      linkDefaultStyle: LinkStyle.Solid,
      linkDashLength: 8,
      linkDashGap: 8,
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2048, 2048])
      const readStroke = (): number[] => Array.from({ length: 32 }, (_, i) => read(x - 16 + i, y)[1]!)
      expect(readStroke().every(green => green === 255)).toBe(true)
      expect(read(x + 4, y + 3)[1]).toBe(0)

      graph.setConfigPartial({ linkDefaultStyle: LinkStyle.Dashed })
      graph.setLinkWidths(Float32Array.of(8))
      graph.render(undefined, 0)
      graph.renderOneFrame()
      expect(graph.getLinkWidths()).toEqual(Float32Array.of(8))
      expect(readStroke()).toEqual(expect.arrayContaining([0, 255]))
      expect(read(x + 4, y + 3)[1]).toBe(255)
      expect(read(x - 4, y + 3)[1]).toBe(0)
    } finally { cleanup() }
  })

  it.each(['point sizes', 'link topology'])('applies simulation %s queued during the preceding layout upload', async channel => {
    const onZoomEnd = vi.fn<NonNullable<GraphConfig['onZoomEnd']>>((_event, user): void => {
      if (!user) return
      if (channel === 'point sizes') graph.simulation.setPointSizes(Float32Array.of(32, 10, NaN))
      else graph.simulation.setLinks(Float32Array.of(0, 1, 1, 0))
    })
    const { graph, host, cleanup } = mountedGraph({ enableDrag: false, enableSimulation: false, onZoomEnd })
    try {
      await graph.ready
      graph.renderOneFrame()
      onZoomEnd.mockClear()

      // Publishing a topology edit cancels the active pan. Its end callback queues the next edit.
      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      const press = { bubbles: true, cancelable: true, view: window, buttons: 1, clientY: top + 30 }
      canvas.dispatchEvent(new MouseEvent('mousedown', { ...press, clientX: left + 10 }))
      window.dispatchEvent(new MouseEvent('mousemove', { ...press, clientX: left + 20 }))
      graph.setLinks(Float32Array.of(1, 0))
      graph.render(undefined, 0)
      expect(onZoomEnd).toHaveBeenCalledOnce()
      expect(graph.getPointRadiusByIndex(0)).toBe(12)
      expect(graph.getConnectedPointIndices(0)).toEqual([1, 0])

      graph.setLinkWidths(channel === 'point sizes' ? Float32Array.of(9) : Float32Array.of(9, 5))
      graph.render(undefined, 0)
      if (channel === 'point sizes') expect(graph.getPointRadiusByIndex(0)).toBe(32)
      else expect(graph.getConnectedPointIndices(0)).toEqual([0, 1])
    } finally { cleanup() }
  })

  it('refreshes point records immediately for a config update during a layout upload', async () => {
    const onZoomEnd = vi.fn<NonNullable<GraphConfig['onZoomEnd']>>((_event, user): void => {
      if (user) graph.setConfigPartial({ pointDefaultShape: PointShape.None })
    })
    const { graph, host, cleanup } = mountedGraph({
      enableDrag: false,
      enableSimulation: false,
      renderLinks: false,
      backgroundColor: '#000000',
      pointDefaultColor: '#ff0000',
      onZoomEnd,
    })
    try {
      await graph.ready
      graph.renderOneFrame()
      const read = canvasPixelReader(host)
      const readPoint = (): number[] => {
        const [x, y] = graph.spaceToScreenPosition([2000, 2048])
        return read(x, y)
      }
      expect(readPoint()).toEqual([255, 0, 0, 255])
      onZoomEnd.mockClear()

      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      const press = { bubbles: true, cancelable: true, view: window, buttons: 1, clientY: top + 30 }
      canvas.dispatchEvent(new MouseEvent('mousedown', { ...press, clientX: left + 10 }))
      window.dispatchEvent(new MouseEvent('mousemove', { ...press, clientX: left + 20 }))
      graph.setLinks(Float32Array.of(1, 0))
      graph.render(undefined, 0)
      expect(onZoomEnd).toHaveBeenCalledOnce()
      graph.renderOneFrame()
      expect(readPoint()).toEqual([0, 0, 0, 255])

      const uploads = observeBufferUploads(graph)
      try {
        graph.setLinkWidths(Float32Array.of(8))
        graph.render(undefined, 0)
        expect(uploads.bytes('cosmos-point-style')).toBe(0)
        expect(uploads.bytes('cosmos-point-style-edits')).toBe(0)
        expect(uploads.bytes('cosmos-link-widths')).toBe(Float32Array.BYTES_PER_ELEMENT)
        expect(graph.getLinkWidthByIndex(0)).toBe(8)
      } finally { uploads.restore() }
      graph.renderOneFrame()
      expect(readPoint()).toEqual([0, 0, 0, 255])
    } finally { cleanup() }
  })

  it('honors queued public calls, steps resident positions, snaps sparse edits and preserves the point index space', async () => {
    const { host, graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      expect(graph.simulation.device?.info.type).toBe('webgpu')
      expect(graph.isSimulationRunning).toBe(false)
      expect(await graph.getPointPositionsAsync()).toEqual(positions())
      const before = graph.getPointPositionBuffer()!
      graph.step()
      const after = await graph.getPointPositionsAsync()
      expect(after[0]).toBe(2000)
      expect(after[2]).toBeLessThan(2096)
      expect(after[2]).toBeGreaterThan(2048)
      expect(after[4]).toBeNaN()
      expect(graph.getPointPositionBuffer()!.version).toBeGreaterThan(before.version)
      graph.setPointPositionsByIndices([0, 1], new Float32Array([2010, 2048, 2100, 2058]))
      expect(Array.from((await graph.getPointPositionsAsync()).slice(0, 4))).toEqual([2010, 2048, 2100, 2058])
      expect(graph.getNeighboringPointIndices(0)).toEqual([1])
      graph.setPointPositions(new Float32Array())
      graph.setLinks(new Float32Array())
      graph.render()
      expect(await graph.getPointPositionsAsync()).toHaveLength(0)
    } finally { cleanup() }
    expect(host.childElementCount).toBe(0)
  })

  it('invalidates area reads when direct simulation edits change the point list or its footprints', async () => {
    const { graph, cleanup } = mountedGraph()
    const all = (): Promise<number[] | null> => graph.findPointsInRectAsync([[0, 0], [320, 200]])
    const edge = (): Promise<number[] | null> => graph.findPointsInRectAsync([[128, 99], [129, 101]])
    try {
      await graph.ready
      expect(await all()).toEqual([0, 1])
      expect(await edge()).toEqual([])

      const beforeRemoval = all()
      graph.simulation.setPointPositions(Float32Array.of(2000, 2048, NaN, NaN, NaN, NaN), true)
      graph.simulation.applyData()
      expect(await beforeRemoval).toBeNull()
      expect(await all()).toEqual([0])

      const beforeShrink = all()
      graph.simulation.setPointPositions(Float32Array.of(2000, 2048), true)
      graph.render(0, 0)
      expect(await beforeShrink).toBeNull()

      expect(await edge()).toEqual([])
      graph.simulation.setPointSizes(Float32Array.of(40))
      graph.simulation.applyData()
      expect(await edge()).toEqual([0])

      const beforeStep = all()
      graph.step()
      expect(await beforeStep).toEqual([0])
    } finally { cleanup() }
  })

  it('invalidates a pending area read when the simulation reapplies edited endpoints in place', async () => {
    const { graph, cleanup } = mountedGraph({ enableSimulation: false })
    const links = Float32Array.of(0, 1)
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048, 2048, 2090))
      graph.simulation.setLinks(links)
      graph.render(undefined, 0)
      expect(graph.getNeighboringPointIndices(0)).toEqual([1])
      expect(await graph.findPointsInRectAsync(selectionRect)).toEqual([0, 1, 2])

      const beforeEndpoints = graph.findPointsInRectAsync(selectionRect)
      links[1] = 2
      graph.simulation.setLinks(links)
      graph.simulation.applyData()
      expect(await beforeEndpoints).toBeNull()
      expect(graph.getNeighboringPointIndices(0)).toEqual([2])
    } finally { cleanup() }
  })

  it('creates area footprints on demand and releases them on a borrowed device', async () => {
    const host = document.createElement('div')
    host.style.cssText = 'width:320px;height:200px'
    const canvas = document.createElement('canvas')
    host.append(canvas)
    const device = await luma.createDevice({
      type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false, createCanvasContext: { canvas, autoResize: false },
    })
    document.body.append(host)
    const allocations = vi.spyOn(device, 'createBuffer')
    const dispatch = vi.spyOn(Kernel.prototype, 'dispatch')
    const footprintAllocations = (): Buffer[] => allocations.mock.results.flatMap(result =>
      result.type === 'return' && result.value.id === 'cosmos-selection-footprints' ? [result.value] : [])
    const graph = new Graph(host, {
      ...config, webgpu: true, enableSimulation: false, pointDefaultColor: '#f00', pointSelectionMode: 'touch',
    }, Promise.resolve(device))
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2048, 2048, 2108, 2048))
      graph.render(0, 0)
      graph.renderOneFrame()
      expect(canvasPixelReader(host)(160, 100)).toEqual([255, 0, 0, 255])
      expect(footprintAllocations()).toHaveLength(0)

      // The area misses a diameter of 12 and touches a diameter of 40.
      const rect: [[number, number], [number, number]] = [[176, 99], [177, 101]]
      expect(await graph.findPointsInRectAsync(rect)).toEqual([])
      const [original] = footprintAllocations()
      expect(original?.destroyed).toBe(false)
      expect(await graph.findPointsInPolygonAsync([[176, 99], [177, 99], [177, 101], [176, 101]])).toEqual([])
      expect(footprintAllocations()).toEqual([original])

      graph.setLinks(Float32Array.of(0, 1))
      graph.render(0, 0)
      expect(graph.getConnectedPointIndices(0)).toEqual([0, 1])
      expect(original?.destroyed).toBe(false)
      expect(await graph.findPointsInRectAsync(rect)).toEqual([])
      expect(footprintAllocations()).toEqual([original])

      graph.setPointSizes(Float32Array.of(40, 12))
      graph.render(0, 0)
      expect(original?.destroyed).toBe(true)
      expect(footprintAllocations()).toEqual([original])
      expect(await graph.findPointsInRectAsync(rect)).toEqual([0])
      const updatedFootprints = footprintAllocations()
      expect(updatedFootprints).toHaveLength(2)
      const [, replacement] = updatedFootprints
      expect(replacement?.destroyed).toBe(false)

      const selections = dispatch.mock.calls.flatMap(([, { bindings }]) => {
        if (!bindings) return []
        const { footprints } = bindings
        return footprints ? [{ footprints, bindings }] : []
      })
      expect(selections.map(({ footprints }) => footprints)).toEqual([original, original, original, replacement])
      for (const { bindings } of selections) {
        for (const name of ['path', 'mask', 'view']) {
          expect(bindings[name]).toBeInstanceOf(Buffer)
          expect(bindings[name]).toMatchObject({ destroyed: true })
        }
      }

      graph.destroy()
      expect(replacement?.destroyed).toBe(true)
      expect(canvas.parentElement).toBe(host)
      await expectBorrowedDeviceUsable(device)
    } finally {
      graph.destroy()
      dispatch.mockRestore()
      allocations.mockRestore()
      device.destroy()
      host.remove()
    }
  })

  it.each([1, 2])('draws and picks a focused point at its tracked screen position at high zoom, DPR %i', async pixelRatio => {
    const origin = 1048576
    const clicks: number[] = []
    const { graph, host, cleanup } = mountedGraph({
      spaceSize: 2 * origin,
      pixelRatio,
      enableSimulation: false,
      backgroundColor: '#000',
      pointDefaultSize: 4,
      pointDefaultColor: '#f00',
      linkDefaultColor: '#00f',
      linkDefaultWidth: 2,
      linkVisibilityMinTransparency: 1,
      focusedPointIndex: 0,
      focusedPointRingColor: '#0f0',
      onPointClick: id => { clicks.push(id) },
    })
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(origin, origin, origin - 256, origin), true)
      graph.setLinks(Float32Array.of(1, 0))
      graph.render(0, 0)
      graph.trackPointPositionsByIndices([0])
      const position = (await graph.getTrackedPointPositionsMapAsync())!.get(0)!
      const zoom = 1024
      graph.setViewTransform({ k: zoom, x: 163 - 160 * zoom, y: 103 - 100 * zoom }, [320, 200])
      const [x, y] = graph.spaceToScreenPosition(position)
      expect([x, y]).toEqual([163, 103])

      graph.renderOneFrame()
      const pixel = canvasPixelReader(host)
      const cx = x * pixelRatio
      const cy = y * pixelRatio
      expect(pixel(cx, cy)).toEqual([255, 0, 0, 255])
      // At this zoom the point is 20 CSS pixels wide. Sample the green
      // focus ring 12 CSS pixels from the center on both axes.
      const radius = 12 * pixelRatio
      for (const [dx, dy] of [[radius, 0], [-radius - 1, 0], [0, radius], [0, -radius - 1]] as const) {
        expect(pixel(cx + dx, cy + dy)[1]).toBeGreaterThan(50)
      }
      // The thin blue link arrives from the left and ends under the red point.
      expect(pixel(cx - 16 * pixelRatio, cy)).toEqual([0, 0, 255, 255])
      expect(pixel(cx + 16 * pixelRatio, cy)).toEqual([0, 0, 0, 255])
      const green = pixel(cx + radius, cy)[1]
      graph.setConfigPartial({ focusedPointRingColor: '#f0f' })
      graph.renderOneFrame()
      expect(pixel(cx + radius, cy)).toEqual([green, 0, green, 255])

      const canvas = host.querySelector('canvas')!
      const { left, top } = canvas.getBoundingClientRect()
      canvas.dispatchEvent(new MouseEvent('click', { clientX: left + x, clientY: top + y, bubbles: true }))
      await expect.poll(() => clicks).toEqual([0])
    } finally { cleanup() }
  })

  it('selects and tracks the points in the captured view, discarding requests invalidated by replacement', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      expect(graph.spaceToScreenPosition([2000, 2048])).toEqual([112, 100])
      expect(await graph.findPointsInRectAsync([[114, 94], [118, 105]])).toEqual([0])
      expect(await graph.findPointsInPolygonAsync([[100, 90], [130, 90], [112, 125]])).toEqual([0])
      graph.setImageData([new ImageData(1, 1)])
      graph.setPointImageIndices(Float32Array.of(0, -1, -1))
      graph.setPointImageSizes(Float32Array.of(96, 0, 0))
      graph.render(1, 0)
      expect(graph.spaceToScreenRadius(graph.getPointRadiusByIndex(0)! / 2)).toBe(48)
      expect(await graph.findPointsInRectAsync([[158, 99], [159, 101]])).toEqual([0])
      expect(await graph.findPointsInRectAsync([[161, 99], [162, 101]])).toEqual([])
      graph.trackPointPositionsByIndices([1, 2, 0])
      expect([...(await graph.getTrackedPointPositionsMapAsync())!]).toEqual([[1, [2096, 2048]], [0, [2000, 2048]]])
      const oldSelection = graph.findPointsInRectAsync([[0, 0], [320, 200]])
      const oldTrack = graph.getTrackedPointPositionsMapAsync()
      graph.setPointPositions(new Float32Array([2048, 2048]))
      graph.setLinks(new Float32Array())
      graph.render()
      expect(await oldSelection).toBeNull()
      expect(await oldTrack).toBeNull()
      graph.setViewTransform({ k: 2, x: -160, y: -100 })
      expect(await graph.findPointsInRectAsync([[165, 105], [155, 95]])).toEqual([0])
    } finally { cleanup() }
  })

  it('uses applied membership for sparse writes during an animation when the input array is reused', async () => {
    const { graph, cleanup } = mountedGraph({ enableSimulation: false, transitionEasing: TransitionEasing.Linear })
    try {
      await graph.ready
      let now = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        const input = Float32Array.of(2040, 2048, 2136, 2048, NaN, NaN)
        graph.setPointPositions(input, true)
        graph.render(undefined, 1000)
        now += 500
        graph.renderOneFrame()

        // Queue the inverse membership on the same array. The current animation still owns the applied slots.
        input.set([NaN, NaN], 0)
        input.set([2180, 2048], 4)
        graph.setPointPositions(input, true)
        graph.setPointPositionsByIndices([0, 2], Float32Array.of(2070, 2052, 2190, 2052))
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2070, 2052, 2116, 2048, NaN, NaN))

        now += 500
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2070, 2052, 2136, 2048, NaN, NaN))
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('excludes a fading point from selection, tracking and collision until its slot is restored', async () => {
    const { graph, cleanup } = mountedGraph({ simulationGravity: 0, simulationCollision: 1 })
    try {
      await graph.ready
      const present = Float32Array.of(2000, 2048, 2004, 2048, 2140, 2048)
      graph.setPinnedPoints([])
      graph.setPointPositions(present)
      graph.render(1, 0)
      graph.trackPointPositionsByIndices([0, 1, 2])
      const select = (): Promise<number[] | null> => graph.findPointsInRectAsync([[0, 0], [320, 200]])
      expect(await select()).toEqual([0, 1, 2])
      let now = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        const missing = present.slice()
        missing[3] = NaN // Either missing coordinate removes the whole slot.
        graph.setPointPositions(missing)
        graph.render(1, 1000)
        now += 500
        graph.renderOneFrame()
        expect(await select()).toEqual([0, 2])
        expect([...(await graph.getTrackedPointPositionsMapAsync())!]).toEqual([[0, [2000, 2048]], [2, [2140, 2048]]])
        const removed = Float32Array.of(2000, 2048, NaN, NaN, 2140, 2048)
        expect(await graph.getPointPositionsAsync()).toEqual(removed)

        now += 500
        graph.renderOneFrame()
        graph.step()
        expect(await graph.getPointPositionsAsync()).toEqual(removed)

        graph.setPointPositions(present)
        graph.render(1, 1000)
        expect(await select()).toEqual([0, 1, 2])
        expect((await graph.getTrackedPointPositionsMapAsync())?.get(1)).toEqual([2004, 2048])
        now += 1000
        graph.renderOneFrame()
        graph.step()
        // The same two overlapping slots collide as soon as both are live again.
        const after = await graph.getPointPositionsAsync()
        expect(after[0]).toBeLessThan(present[0]!)
        expect(after[2]).toBeGreaterThan(present[2]!)
        expect(after.slice(4)).toEqual(present.slice(4))
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  describe('interrupting compact point styles', () => {
    const black = [0, 0, 0, 255]
    const purple = [128, 0, 128, 255]
    const green = [0, 255, 0, 255]
    const blue = [0, 0, 255, 255]
    const colors = (count: number, rgba: number[]): Float32Array => Float32Array.from({ length: 4 * count }, (_, i) => rgba[i % 4]! / 255)
    const xy = new Float32Array(16 * 2)
    for (let i = 0; i < 16; i++) xy.set([1952 + 64 * (i % 4), 1976 + 48 * Math.floor(i / 4)], i * 2)

    type Pixel = (id: number, dx?: number, dy?: number) => number[]
    async function withScene (
      records: number, check: (graph: Graph<true>, frame: (time: number) => void, pixel: Pixel, ended: boolean[]) => void
    ): Promise<void> {
      const ended: boolean[] = []
      const { graph, host, cleanup } = mountedGraph({
        enableSimulation: false,
        renderLinks: false,
        backgroundColor: '#000',
        pointDefaultColor: '#f00',
        pointDefaultSize: 48,
        transitionEasing: TransitionEasing.Linear,
        onTransitionEnd: interrupted => ended.push(interrupted),
      })
      try {
        await graph.ready
        const limits = graph.simulation.device!.limits
        const original = limits.maxStorageBufferBindingSize
        const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
        try {
          Object.defineProperty(limits, 'maxStorageBufferBindingSize', { configurable: true, value: records * pointStride * 4 })
          graph.renderOneFrame()
          const read = canvasPixelReader(host)
          const pixel: Pixel = (id, dx = 0, dy = 0) => {
            const [x, y] = graph.spaceToScreenPosition([xy[2 * id]!, xy[2 * id + 1]!])
            return read(x + dx, y + dy)
          }
          check(graph, time => { clock.mockReturnValue(time); graph.renderOneFrame() }, pixel, ended)
        } finally {
          clock.mockRestore()
          Object.defineProperty(limits, 'maxStorageBufferBindingSize', { configurable: true, value: original })
        }
      } finally { cleanup() }
    }

    it.each([
      { channels: 'colors', sizes: false },
      { channels: 'colors and sizes', sizes: true },
    ])('moves square overrides while animating $channels', async ({ sizes }) => {
      await withScene(4, (graph, frame, pixel, ended) => {
        graph.setPointPositions(xy, true)
        graph.setPointShapes(new Float32Array(16).fill(NaN).fill(PointShape.Square, 1, 4))
        if (sizes) graph.setPointSizes(new Float32Array(16).fill(NaN).fill(72, 1, 2))
        graph.render(0, 0)
        frame(1000)
        expect(pixel(2, 18, 18)).toEqual([255, 0, 0, 255])
        expect(pixel(5, 18, 18)).toEqual(black)

        graph.setPointShapes(new Float32Array(16).fill(NaN).fill(PointShape.Square, 4, 7))
        if (sizes) graph.setPointSizes(new Float32Array(16).fill(NaN).fill(80, 4, 5))
        graph.setPointColors(colors(16, blue))
        graph.render(0, 1000)
        frame(1500)
        // Probe the old and new square corners and the edges that only the larger sizes cover.
        const checkMidpoint = (): void => {
          expect(pixel(2, 18, 18)).toEqual(black)
          expect(pixel(5, 18, 18)).toEqual(purple)
          expect(pixel(1, 26)).toEqual(sizes ? purple : black)
          expect(pixel(4, 22, 22)).toEqual(sizes ? purple : black)
          if (sizes) expect([graph.getPointRadiusByIndex(1), graph.getPointRadiusByIndex(4)]).toEqual([60, 64])
        }
        checkMidpoint()
        graph.setPointColors(colors(16, green))
        if (sizes) graph.setPointSizes(new Float32Array(16).fill(32))
        graph.render(0, 1000)
        frame(1500)
        checkMidpoint()
        expect(ended).toEqual([true])
        frame(2500)
        expect(pixel(1)).toEqual(green)
        expect(pixel(4)).toEqual(green)
        if (sizes) expect([graph.getPointRadiusByIndex(1), graph.getPointRadiusByIndex(4)]).toEqual([32, 32])
        expect(ended).toEqual([true, false])
      })
    })

    it('keeps added points at their target when a compact source grows beyond dense capacity', async () => {
      await withScene(8, (graph, frame, pixel, ended) => {
        graph.setPointPositions(xy.slice(0, 8 * 2), true)
        graph.render(0, 0) // Start compact even though all eight records would fit.
        graph.setPointShapes(new Float32Array(8).fill(NaN).fill(PointShape.Square, 1, 3))
        graph.render(0, 0)
        frame(1000)
        expect(pixel(1, 18, 18)).toEqual([255, 0, 0, 255])

        graph.setPointPositions(xy.slice(0, 14 * 2), true)
        graph.setPointShapes(new Float32Array(14).fill(NaN))
        graph.setPointColors(colors(14, blue))
        graph.render(0, 1000)
        frame(1500)
        const displayed = [pixel(1), pixel(1, 18, 18), pixel(8)]
        expect(displayed).toEqual([purple, black, blue])
        graph.setPointColors(colors(14, green))
        graph.render(0, 1000)
        frame(1500)
        expect([pixel(1), pixel(1, 18, 18), pixel(8)]).toEqual(displayed)
        frame(2500)
        expect([pixel(1), pixel(8)]).toEqual([green, green])
        expect(ended).toEqual([true, false])
      })
    })
  })

  it('keeps the prior draw, footprint and GPU positions after a compact style replacement exceeds the grant', async () => {
    const { graph, host, cleanup } = mountedGraph({ enableSimulation: false, backgroundColor: '#000', pointDefaultColor: '#f00' })
    try {
      await graph.ready
      const count = 16
      const xy = new Float32Array(count * 2)
      for (let i = 0; i < count; i++) xy.set([i ? 2096 : 2000, 2048], i * 2)
      graph.setPointPositions(xy)
      graph.setLinks(new Float32Array())
      const device = graph.getPointPositionBuffer()!.device
      Object.defineProperty(device.limits, 'maxStorageBufferBindingSize', { configurable: true, value: 4 * 96 })
      graph.render(undefined, 0)
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      const pixel = (delta: number): number[] => {
        graph.renderOneFrame()
        return read(x + delta, y)
      }
      const edge = (delta: number): Promise<number[] | null> => graph.findPointsInRectAsync([[x + delta, y], [x + delta + 1, y + 1]])
      graph.setPointSizes(Float32Array.from({ length: count }, (_, i) => i + 1))
      expect(() => graph.render(undefined, 0)).toThrow(/storage binding/)
      // No area query before the failure: the footprints must be populated from the last good model.
      expect(graph.getPointRadiusByIndex(0)).toBe(12)
      expect(graph.getPointSizes()[0]).toBe(12)
      expect(await edge(4)).toEqual([0])
      expect(pixel(4)).toEqual([255, 0, 0, 255])

      const replacement = xy.slice()
      replacement[2] = 2100
      graph.setPointPositions(replacement)
      expect(() => graph.render(undefined, 0)).toThrow(/storage binding/)
      expect(await graph.getPointPositionsAsync()).toEqual(xy)
      expect(graph.getPointSizes()[0]).toBe(12)
      expect(pixel(12)).toEqual([0, 0, 0, 255])
      expect(await edge(12)).toEqual([])

      const valid = new Float32Array(count).fill(NaN)
      valid[0] = 32
      graph.setPointSizes(valid)
      graph.render(undefined, 0)
      expect(await graph.getPointPositionsAsync()).toEqual(replacement)
      expect(graph.getPointRadiusByIndex(0)).toBe(32)
      expect(pixel(12)).toEqual([255, 0, 0, 255])
      expect(await edge(12)).toEqual([0])

      // Each endpoint fits, but freezing both disjoint override sets would take seven records.
      const old = new Float32Array(count).fill(NaN)
      old.fill(20, 0, 3)
      graph.setPointSizes(old)
      graph.render(undefined, 0)
      const next = new Float32Array(count).fill(NaN)
      next.fill(28, 3, 6)
      graph.setPointSizes(next)
      graph.render(undefined, 60_000)
      graph.setPointSizes(new Float32Array(count).fill(NaN))
      expect(() => graph.render(undefined, 60_000)).toThrow(/interrupted point styles/)
      expect(graph.getPointSizes()[3]).toBe(28)
      graph.render(undefined, 0)
      expect(graph.getPointSizes()[3]).toBe(12)
    } finally { cleanup() }
  })

  it.each([
    { change: 'pixels', addImage: false },
    { change: 'coordinates', addImage: true },
  ])('updates atlas $change without repacking or uploading point and link records', async ({ addImage }) => {
    const { host, graph, cleanup } = mountedGraph({
      enableSimulation: false, backgroundColor: '#000', pointDefaultColor: '#000', linkDefaultColor: '#000',
    })
    try {
      await graph.ready
      const image = new ImageData(Uint8ClampedArray.of(255, 0, 0, 255), 1, 1)
      const images = [image]
      const replace = vi.spyOn(Points.prototype, 'replaceAtlas')
      graph.setImageData(images)
      graph.setPointImageIndices(Float32Array.of(0, 1, -1))
      graph.setPointImageSizes(Float32Array.of(32, 32, 0))
      graph.render(0, 0)
      graph.renderOneFrame()

      const pixel = canvasPixelReader(host)
      const first = graph.spaceToScreenPosition([2000, 2048])
      const second = graph.spaceToScreenPosition([2096, 2048])
      expect(pixel(...first)).toEqual([255, 0, 0, 255])
      expect(pixel(...second)).toEqual([0, 0, 0, 255])

      const points = replace.mock.contexts[0] as Points
      const coordinates = points.atlasCoordsTexture!
      const writeCoordinates = vi.spyOn(coordinates, 'copyImageData')
      const pack = vi.spyOn(Points.prototype, 'pack')
      const links = vi.spyOn(Lines.prototype, 'update')
      const uploads = observeBufferUploads(graph)
      const appliedColors = graph.getPointColors()
      const pendingColors = Float32Array.of(0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1)
      graph.setPointColors(pendingColors)
      if (addImage) {
        images.push(new ImageData(Uint8ClampedArray.of(0, 255, 0, 255, 0, 255, 0, 255), 2, 1))
      } else {
        image.data.set([0, 255, 0, 255])
      }
      graph.setImageData(images)
      graph.renderOneFrame()

      if (addImage) {
        expect(pixel(...first)).toEqual([255, 0, 0, 255])
        expect(pixel(...second)).toEqual([0, 255, 0, 255])
        expect(points.atlasCoordsTexture !== coordinates || writeCoordinates.mock.calls.length > 0).toBe(true)
      } else {
        expect(pixel(...first)).toEqual([0, 255, 0, 255])
        expect(pixel(...second)).toEqual([0, 0, 0, 255])
        expect(points.atlasCoordsTexture).toBe(coordinates)
        expect(writeCoordinates).not.toHaveBeenCalled()
      }
      expect(graph.getPointColors()).toEqual(appliedColors)
      expect(pack).not.toHaveBeenCalled()
      expect(links).not.toHaveBeenCalled()
      for (const id of [
        'cosmos-point-style', 'cosmos-point-style-edits', 'cosmos-point-order',
        'cosmos-link-style', 'cosmos-link-colors', 'cosmos-link-widths',
      ]) {
        expect(uploads.bytes(id), id).toBe(0)
      }
      graph.render(0, 0)
      expect(graph.getPointColors()).toEqual(pendingColors)
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it('keeps explicit size and color channels while fading default color channels in a sparse slot', async () => {
    const { host, graph, cleanup } = mountedGraph({ backgroundColor: '#000', pointDefaultColor: '#f00', enableSimulation: false })
    try {
      await graph.ready
      graph.setLinks(new Float32Array())
      graph.setPointSizes(Float32Array.of(24, NaN, NaN))
      graph.setPointColors(Float32Array.of(NaN, 0.25, 0, 1, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN))
      graph.render(undefined, 0)
      const read = canvasPixelReader(host)
      const [x, y] = graph.spaceToScreenPosition([2000, 2048])
      // Eight pixels from the center is inside the explicit size and outside a half-sized point.
      const sample = (): number[] => {
        graph.renderOneFrame()
        return read(x + 8, y)
      }
      let now = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        expect(sample()).toEqual([255, 64, 0, 255])
        const missing = positions()
        missing[0] = NaN
        graph.setPointPositions(missing)
        graph.render(undefined, 1000)
        now += 500
        expect(sample()).toEqual([128, 64, 0, 255])
        now += 500
        expect(sample()).toEqual([0, 0, 0, 255])
      } finally { clock.mockRestore() }
    } finally { cleanup() }
  })

  it('runs standalone on a borrowed device and leaves the host usable', async () => {
    const host = new GraphSimulation(config)
    let simulation: GraphSimulation | undefined
    try {
      await host.ready
      simulation = new GraphSimulation(config, Promise.resolve(host.device!))
      simulation.setPointPositions(positions(), true)
      simulation.setPinnedPoints([0])
      simulation.applyData(1)
      await simulation.ready
      simulation.step()
      const xy = await simulation.getPointPositionsAsync()
      expect(xy[0]).toBe(2000)
      expect(xy[2]).toBeLessThan(2096)
      simulation.destroy()
      host.setPointPositions(positions(), true)
      host.applyData(1)
      expect(await host.getPointPositionsAsync()).toEqual(positions())
    } finally { simulation?.destroy(); host.destroy() }
  })

  it('replaces a resized transition and leaves the borrowed device usable on destroy', async () => {
    const host = document.createElement('div')
    host.style.cssText = 'width:320px;height:200px'
    const canvas = document.createElement('canvas')
    host.append(canvas)
    const device = await luma.createDevice({
      type: 'webgpu', adapters: [webgpuAdapter], waitForPageLoad: false, createCanvasContext: { canvas, autoResize: false },
    })
    document.body.append(host)
    const ended = vi.fn()
    const graph = new Graph(host, {
      ...config, webgpu: true, enableSimulation: false, transitionEasing: TransitionEasing.Linear, onTransitionEnd: ended,
    }, Promise.resolve(device))
    try {
      await graph.ready
      graph.setPointPositions(Float32Array.of(2000, 2048, 2096, 2048))
      graph.render(undefined, 0)
      let time = performance.now()
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      try {
        graph.setPointPositions(Float32Array.of(2040, 2048, 2136, 2048, 2120, 2060))
        graph.render(undefined, 1000)
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2000, 2048, 2096, 2048, 2120, 2060))
        time += 500
        graph.renderOneFrame()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2020, 2048, 2116, 2048, 2120, 2060))

        graph.setPointPositions(Float32Array.of(1980, 2048, 2076, 2048))
        graph.render(undefined, 1000)
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(2020, 2048, 2116, 2048))
        expect(ended.mock.calls).toEqual([[true]])

        graph.destroy()
        expect(ended.mock.calls).toEqual([[true]])
        expect(canvas.parentElement).toBe(host)
        await expectBorrowedDeviceUsable(device)
      } finally { clock.mockRestore() }
    } finally { graph.destroy(); device.destroy(); host.remove() }
  })

  it('keeps a simulation tracker independent of Graph tracking', async () => {
    const { graph, cleanup } = mountedGraph()
    try {
      await graph.ready
      const independent = graph.simulation.trackPoints([1])
      graph.trackPointPositionsByIndices([1, 2])
      await expect.poll(() => [...graph.getTrackedPointPositionsMap()]).toEqual([[1, [2096, 2048]]])
      graph.setPointPosition(1, 2100, 2050)
      await expect.poll(() => graph.getTrackedPointPositionsMap().get(1)).toEqual([2100, 2050])
      graph.trackPointPositionsByIndices([0])
      expect((await independent.positionsAsync())?.get(1)).toEqual([2100, 2050])
      independent.destroy()
      expect([...(await graph.getTrackedPointPositionsMapAsync())!]).toEqual([[0, [2000, 2048]]])
    } finally { cleanup() }
  })

  it('selects points and samples point and link labels beyond the first dispatch row', async () => {
    const { graph, cleanup } = mountedGraph({ enableSimulation: false, pointSamplingDistance: 20, linkSamplingDistance: 20 })
    try {
      await graph.ready
      const last = 190
      const xy = new Float32Array((last + 1) * 2).fill(NaN)
      xy.set([2000, 2128])
      xy.set([2096, 2128], last * 2)
      const links = new Float32Array(xy.length)
      for (let i = 0; i <= last; i++) links[2 * i + 1] = last
      graph.setPointPositions(xy, true)
      graph.setLinks(links)
      graph.render(undefined, 0)
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [320, 200])

      // Two groups per axis exercises the ten-million-point dispatch pattern
      // with 191 slots and a 16 × 10 label grid on a real device.
      const device = graph.simulation.device!
      const limits = device.limits
      const smallGrid = Object.create(limits, { maxComputeWorkgroupsPerDimension: { value: 2 } })
      Object.defineProperty(device, 'limits', { value: smallGrid })
      const dispatch = vi.spyOn(Kernel.prototype, 'dispatch')
      try {
        expect(await graph.findPointsInRectAsync([[205, 17], [211, 23]])).toEqual([last])
        expect(await graph.findPointsInPolygonAsync([[100, 10], [220, 10], [220, 30], [100, 30]])).toEqual([0, last])
        await expect.poll(() => [...graph.getSampledPointPositionsMap()]).toEqual([[0, [2000, 2128]], [last, [2096, 2128]]])
        await expect.poll(() => graph.getSampledLinks().indices).toEqual([last])
        expect(graph.getSampledLinks().positions).toEqual([2048, 2128])
        expect(dispatch.mock.calls.some(([, grid]) => grid.x === 2 && grid.y === 2)).toBe(true)
        expect(dispatch.mock.calls.every(([, { x, y = 1 }]) => x <= 2 && y <= 2)).toBe(true)
      } finally {
        dispatch.mockRestore()
        Object.defineProperty(device, 'limits', { value: limits })
      }
    } finally { cleanup() }
  })

  it('keeps active fit destinations when a reused input array changes and publishes newly present slots', async () => {
    let didFit: (() => void) | undefined
    const { graph, cleanup } = mountedGraph({
      enableSimulation: false,
      rescalePositions: true,
      spaceSize: 2560,
      transitionEasing: TransitionEasing.Linear,
      onZoomEnd: (): void => didFit?.(),
    })
    const subset = [2, 3, 4, 8, 0] // Slot 3 is absent and slot 8 is out of range.
    async function expectFit (zoom: number, centerX: number, centerY: number, ids?: number[]): Promise<void> {
      const finished = new Promise<void>(resolve => { didFit = resolve })
      if (ids) graph.fitViewByPointIndices(ids, 0, 0.1)
      else graph.fitView(0, 0.1)
      await finished
      expect(graph.getZoomLevel()).toBeCloseTo(zoom, 8)
      const [x, y] = graph.screenToSpacePosition([160, 100])
      expect(x).toBeCloseTo(centerX, 8)
      expect(y).toBeCloseTo(centerY, 8)
    }

    try {
      await graph.ready
      const initial = Float32Array.of(2040, 2040, 2064, 2064, 2056, 2056, NaN, NaN, NaN, NaN)
      const first = Float32Array.of(8, 4, 136, 68, 40, 20, NaN, NaN, NaN, NaN)
      // A sparse layout's longest axis spans 10% of spaceSize, centered at (1280, 1280).
      const rescaled = Float32Array.of(1152, 1216, 1408, 1344, 1216, 1248, NaN, NaN, NaN, NaN)
      const second = Float32Array.of(2032, 2000, 2104, 1940, 2064, 2020, NaN, NaN, Infinity, 2048)
      const halfway = initial.map((value, i) => (value + rescaled[i]!) / 2)
      graph.setPointPositions(initial, true)
      graph.render(undefined, 0)
      let now = performance.now()
      vi.spyOn(performance, 'now').mockImplementation(() => now)
      graph.setPointPositions(first)
      graph.render(undefined, 1000)
      expect(await graph.getPointPositionsAsync()).toEqual(initial)
      // The 320 × 200 viewport has 256 × 160 pixels available after padding.
      await expectFit(1, 1280, 1280)
      await expectFit(4, 1184, 1232, subset)

      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(halfway)
      graph.setPointPosition(2, 3300, 3100)
      halfway.set([3300, 3100], 4)
      expect(await graph.getPointPositionsAsync()).toEqual(halfway)
      // Reusing the caller's array for a pending upload must leave the active fit intact.
      first.set(second)
      graph.setPointPositions(first, true)
      await expectFit(1, 1280, 1280)
      await expectFit(4, 1184, 1232, subset)

      graph.render(undefined, 1000)
      expect(graph.getScaleX()?.(8)).toBe(1152) // dontRescale preserves the previous public scale.
      // Infinity uploads to the world edge; the active fit skips its nonfinite bulk pair.
      halfway.set([2560, 2048], 8)
      expect(await graph.getPointPositionsAsync()).toEqual(halfway)
      await expectFit(2, 2068, 1980)
      await expectFit(8, 2048, 2010, subset)

      now += 1000
      graph.renderOneFrame()
      const completed = second.slice()
      completed[8] = 2560
      expect(await graph.getPointPositionsAsync()).toEqual(completed)
      graph.setPointPosition(2, 2160, 2100)
      await expectFit(256 / 528, 2296, 2020)
      await expectFit(1.6, 2096, 2050, [0, 2])
    } finally { vi.restoreAllMocks(); cleanup() }
  })

  it('rejects queued work when the browser cannot provide a WebGPU adapter', async () => {
    const { gpu } = navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }
    const request = vi.spyOn(gpu, 'requestAdapter').mockResolvedValueOnce(null)
    const host = document.createElement('div')
    const tick = vi.fn()
    const graph = new Graph(host, { ...config, onSimulationTick: tick, webgpu: true })
    try {
      graph.setPointPositions(positions())
      graph.render(1, 0)
      graph.step()
      await expect(graph.ready).rejects.toThrow(/webgpu adapter/i)
      expect(request).toHaveBeenCalledOnce()
      expect(graph.isReady).toBe(false)
      expect(graph.getPointPositionBuffer()).toBeUndefined()
      expect(tick).not.toHaveBeenCalled()
      expect(host.childElementCount).toBe(0)
    } finally { request.mockRestore(); graph.destroy() }
  })

  it('releases simulation resources when a mounted Graph rejects a borrowed device without a canvas', async () => {
    const device = await luma.createDevice({
      type: 'webgpu',
      adapters: [webgpuAdapter],
      waitForPageLoad: false,
      createCanvasContext: undefined,
      // Make the final release of each cached resource observable.
      _destroyShaders: true,
      _destroyPipelines: true,
    })
    const allocations = [vi.spyOn(device, 'createShader'), vi.spyOn(device, 'createComputePipeline')]
    const host = document.createElement('div')
    const graph = new Graph(host, { ...config, webgpu: true }, Promise.resolve(device))
    try {
      graph.setPointPositions(positions())
      graph.render()
      await expect(graph.ready).rejects.toThrow(/HTMLCanvasElement/)
      expect(host.childElementCount).toBe(0)
      expect(graph.simulation.isReady).toBe(false)
      expect(graph.isSimulationRunning).toBe(false)
      expect(graph.getPointPositionBuffer()).toBeUndefined()
      for (const created of allocations) {
        expect(created).toHaveBeenCalled()
        for (const result of created.mock.results) expect(result.value.destroyed).toBe(true)
      }
      await expectBorrowedDeviceUsable(device)
    } finally {
      for (const created of allocations) created.mockRestore()
      graph.destroy()
      device.destroy()
    }
  })
})
