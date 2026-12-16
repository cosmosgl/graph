import type { Buffer } from '@luma.gl/core'
import { Graph, TransitionEasing } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'
import { GraphRenderer } from '../../src/webgpu/renderer'

it.each(['target allocation', 'renderer preparation'])('releases staged positions when %s fails and can retry', async failure => {
  const host = document.createElement('div')
  host.style.cssText = 'width:320px;height:200px'
  document.body.append(host)
  const ended = vi.fn()
  const graph = new Graph(host, {
    webgpu: true,
    enableSimulation: false,
    enableRenderLoop: false,
    fitViewOnInit: false,
    rescalePositions: false,
    transitionEasing: TransitionEasing.Linear,
    onTransitionEnd: ended,
  })
  try {
    await graph.ready
    graph.setPointPositions(Float32Array.of(80, 100))
    graph.render(undefined, 0)
    let now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      graph.setPointPositions(Float32Array.of(120, 100))
      graph.render(undefined, 1000)
      now += 250
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(90, 100))

      const device = graph.simulation.device!
      const createBuffer = device.createBuffer.bind(device)
      let rejectedSource: Buffer | undefined
      let rejectedTarget: Buffer | undefined
      const failAllocation = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
        const id = 'id' in props ? props.id : undefined
        if (failure === 'target allocation' && id === 'cosmos-position-transition-target') throw Error(`${failure} failed`)
        const buffer = createBuffer(props)
        if (id === 'cosmos-position-transition-source') rejectedSource = buffer
        if (id === 'cosmos-position-transition-target') rejectedTarget = buffer
        return buffer
      })
      const failPreparation = failure === 'renderer preparation'
        ? vi.spyOn(GraphRenderer.prototype, 'update').mockImplementationOnce(() => { throw Error(`${failure} failed`) })
        : undefined
      try {
        graph.setPointPositions(Float32Array.of(160, 100))
        expect(() => graph.render(undefined, 1000)).toThrow(`${failure} failed`)
        expect(rejectedSource?.destroyed).toBe(true)
        expect(rejectedTarget?.destroyed).toBe(failure === 'renderer preparation' ? true : undefined)
        expect(ended).not.toHaveBeenCalled()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(90, 100))
      } finally {
        failPreparation?.mockRestore()
        failAllocation.mockRestore()
      }

      now += 250
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(100, 100))
      graph.render(undefined, 500)
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(100, 100))
      now += 500
      graph.renderOneFrame()
      expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(160, 100))
      expect(ended.mock.calls).toEqual([[true], [false]])
    } finally { clock.mockRestore() }
  } finally { graph.destroy(); host.remove() }
})
