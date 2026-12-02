import { describe, expect, it, vi } from 'vitest'
import { TransitionEasing } from '@cosmos.gl/graph'
import { createContractGraph } from '../graph-contract'
import { createRenderTarget } from '../graph-render-target'
import { createContractDevice } from '../host-target'

describe('resolving link defaults', () => {
  it('preserves caller NaNs and resolves updated defaults in getters and rendering', async () => {
    const { device, destroy: destroyDevice } = await createContractDevice({
      createCanvasContext: { canvas: document.createElement('canvas') },
    })
    const graph = createContractGraph(null, {
      spaceSize: 2048,
      pixelRatio: 1,
      enableSimulation: false,
      rescalePositions: false,
      pointDefaultSize: 0,
      linkDefaultColor: '#ff0000',
      linkDefaultWidth: 8,
      scaleLinksOnZoom: false,
      linkOpacity: 1,
    }, Promise.resolve(device))
    // Defaults resolve per channel: explicit channels must survive alongside NaN sentinels.
    const colors = new Float32Array([NaN, 0.25, NaN, 1])
    const widths = new Float32Array([NaN])
    const target = createRenderTarget(device, 200)
    try {
      graph.setPointPositions(new Float32Array([900, 1000, 1100, 1000]))
      graph.setLinks(new Float32Array([0, 1]))
      graph.setLinkColors(colors)
      graph.setLinkWidths(widths)
      graph.render()
      await graph.ready
      graph.setViewTransform({ k: 1, x: 100 - (1000 + (200 - 2048) / 2), y: 100 - ((2048 - 1000) + (200 - 2048) / 2) }, [200, 200])
      const pixel = async (x = 100, y = 100): Promise<number[]> => {
        await target.draw(graph)
        return target.pixel(x, y)
      }
      expect(Array.from(graph.getLinkColors())).toEqual([1, 0.25, 0, 1])
      expect(Array.from(graph.getLinkWidths())).toEqual([8])
      const red = await pixel()
      expect(red[0]).toBeGreaterThan(0)
      expect(red[0]).toBeGreaterThan(red[1] as number)
      expect((await pixel(100, 103))[3]).toBeGreaterThan(0)
      graph.setConfigPartial({ linkDefaultColor: '#00ff00', linkDefaultWidth: 4 })
      graph.render()
      expect(Array.from(graph.getLinkColors())).toEqual([0, 0.25, 0, 1])
      expect(Array.from(graph.getLinkWidths())).toEqual([4])
      expect(graph.getLinkWidthByIndex(0)).toBe(4)
      const green = await pixel()
      expect(green[0]).toBe(0)
      expect(green[1]).toBeGreaterThan(0)
      expect((await pixel(100, 103))[3]).toBe(0)
      const tuple: [number, number, number, number] = [1, 0, 0, 1]
      graph.setConfigPartial({ linkDefaultColor: tuple })
      expect(Array.from(graph.getLinkColors())).toEqual([1, 0.25, 0, 1])
      tuple[0] = 0
      tuple[2] = 1
      graph.setConfigPartial({ linkDefaultColor: tuple })
      expect(Array.from(graph.getLinkColors())).toEqual([0, 0.25, 1, 1])
      expect((await pixel())[2]).toBeGreaterThan(0)
      expect(Number.isNaN(colors[0])).toBe(true)
      expect(Number.isNaN(widths[0])).toBe(true)
      widths[0] = 6
      graph.setLinks(new Float32Array([0, 1]))
      graph.render()
      expect(Array.from(graph.getLinkWidths())).toEqual([6])
    } finally {
      graph.destroy()
      target.destroy()
      destroyDevice()
    }
  })

  it('resolves NaN on both sides of an active color and width transition', async () => {
    const { device, destroy: destroyDevice } = await createContractDevice({
      createCanvasContext: { canvas: document.createElement('canvas') },
    })
    const container = document.createElement('div')
    container.style.width = '200px'
    container.style.height = '200px'
    document.body.appendChild(container)
    const graph = createContractGraph(container, {
      pixelRatio: 1,
      enableSimulation: false,
      enableRenderLoop: false,
      fitViewOnInit: false,
      rescalePositions: false,
      pointDefaultSize: 0,
      linkDefaultColor: '#ff0000',
      linkDefaultWidth: 8,
      scaleLinksOnZoom: false,
      linkOpacity: 1,
      transitionEasing: TransitionEasing.Linear,
    }, Promise.resolve(device))
    const target = createRenderTarget(device, 200)
    let now: ReturnType<typeof vi.spyOn> | undefined
    try {
      graph.setPointPositions(new Float32Array([1948, 2048, 2148, 2048]))
      graph.setLinks(new Float32Array([0, 1]))
      graph.setLinkColors(new Float32Array([NaN, NaN, NaN, NaN]))
      graph.setLinkWidths(new Float32Array([NaN]))
      graph.render(undefined, 0)
      await graph.ready
      graph.setViewTransform({ k: 1, x: 0, y: 0 }, [200, 200])

      const pixel = async (): Promise<number[]> => {
        await target.draw(graph)
        return target.pixel(100, 100)
      }
      const expectPurple = (rgba: number[]): void => {
        expect(rgba[0]).toBeGreaterThan(0)
        expect(rgba[1]).toBe(0)
        expect(rgba[2]).toBeGreaterThan(0)
        expect(Math.abs((rgba[0] as number) - (rgba[2] as number))).toBeLessThanOrEqual(1)
        expect(rgba[3]).toBeGreaterThan(0)
      }

      // Default source -> explicit target. Freeze the host-driven transition exactly halfway.
      now = vi.spyOn(performance, 'now').mockReturnValue(1000)
      graph.setLinkColors(new Float32Array([0, 0, 1, 1]))
      graph.setLinkWidths(new Float32Array([4]))
      graph.render(undefined, 1000)
      now.mockReturnValue(1500)
      graph.renderOneFrame()
      expect(graph.getLinkWidthByIndex(0)).toBe(6)
      expectPurple(await pixel())

      // Finish at the explicit values, then run the reverse direction halfway.
      now.mockReturnValue(2000)
      graph.renderOneFrame()
      expect(graph.getLinkWidthByIndex(0)).toBe(4)
      graph.setLinkColors(new Float32Array([NaN, NaN, NaN, NaN]))
      graph.setLinkWidths(new Float32Array([NaN]))
      now.mockReturnValue(3000)
      graph.render(undefined, 1000)
      now.mockReturnValue(3500)
      graph.renderOneFrame()
      expect(graph.getLinkWidthByIndex(0)).toBe(6)
      expectPurple(await pixel())
    } finally {
      now?.mockRestore()
      graph.destroy()
      container.remove()
      target.destroy()
      destroyDevice()
    }
  })
})
