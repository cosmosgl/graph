import type { Buffer } from '@luma.gl/core'
import { Graph, TransitionEasing } from '@cosmos.gl/graph'
import { expect, it, vi } from 'vitest'

it('releases a rejected position snapshot and keeps the current animation available for retry', async () => {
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
      const failAllocation = vi.spyOn(device, 'createBuffer').mockImplementation(props => {
        const id = 'id' in props ? props.id : undefined
        if (id === 'cosmos-position-transition-target') throw Error('target allocation failed')
        const buffer = createBuffer(props)
        if (id === 'cosmos-position-transition-source') rejectedSource = buffer
        return buffer
      })
      try {
        graph.setPointPositions(Float32Array.of(160, 100))
        expect(() => graph.render(undefined, 1000)).toThrow('target allocation failed')
        expect(rejectedSource?.destroyed).toBe(true)
        expect(ended).not.toHaveBeenCalled()
        expect(await graph.getPointPositionsAsync()).toEqual(Float32Array.of(90, 100))
      } finally { failAllocation.mockRestore() }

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
