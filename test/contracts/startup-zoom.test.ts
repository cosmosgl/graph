import type { GraphConfig } from '@cosmos.gl/graph'
import { expect, it } from 'vitest'
import { createContractGraph } from '../graph-contract'

type ZoomCallbackName = 'onZoomStart' | 'onZoom' | 'onZoomEnd'
type ZoomCallback = NonNullable<GraphConfig['onZoom']>
type ZoomCall = [name: ZoomCallbackName, scale: number, userDriven: boolean]

function recordZoomCallbacks (calls: ZoomCall[]): Pick<GraphConfig, ZoomCallbackName> {
  const record = (name: ZoomCallbackName): ZoomCallback => (event, userDriven) => {
    calls.push([name, event.transform.k, userDriven])
  }
  return {
    onZoomStart: record('onZoomStart'),
    onZoom: record('onZoom'),
    onZoomEnd: record('onZoomEnd'),
  }
}

it.each([
  { name: 'default', config: {}, scale: 1 },
  { name: 'explicit', config: { initialZoomLevel: 2.5 }, scale: 2.5 },
])('emits one programmatic zoom sequence at the $name initial zoom', async ({ config, scale }) => {
  const host = document.createElement('div')
  host.style.cssText = 'width:200px;height:120px'
  document.body.append(host)
  const calls: ZoomCall[] = []
  const graph = createContractGraph(host, {
    enableRenderLoop: false,
    fitViewOnInit: false,
    ...recordZoomCallbacks(calls),
    ...config,
  })
  try {
    await graph.ready
    expect(graph.getZoomLevel()).toBe(scale)
    expect(calls).toEqual([
      ['onZoomStart', 1, false],
      ['onZoom', scale, false],
      ['onZoomEnd', scale, false],
    ])
  } finally {
    graph.destroy()
    host.remove()
  }
})

it('keeps headless startup at zoom 1 without emitting zoom callbacks', async () => {
  const calls: ZoomCall[] = []
  const graph = createContractGraph(null, { initialZoomLevel: 2.5, ...recordZoomCallbacks(calls) })
  try {
    await graph.ready
    expect(graph.getZoomLevel()).toBe(1)
    expect(calls).toEqual([])
  } finally {
    graph.destroy()
  }
})
