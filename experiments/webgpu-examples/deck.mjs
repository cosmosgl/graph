import { Deck as BaseDeck } from '@deck.gl/core'
import { webgpuAdapter } from '@luma.gl/core/webgpu'
import { thumbnailBackground } from '../graph-webgpu/deck-layers/thumbnail-background'

export { Layer, MapView, OrthographicView, picking, project32, UNIT } from '@deck.gl/core'

export class Deck extends BaseDeck {
  constructor ({ views, ...props }) {
    // Mini graphs clears each thumbnail. Deck's per-view clear opens a nested render
    // pass, so draw the same background inside the active WebGPU pass instead.
    const backgrounds = []
    if (Array.isArray(views)) {
      views = views.map(view => {
        if (!view.props.clear) return view
        backgrounds.push(thumbnailBackground(view.id + '-background'))
        return view.clone({ clear: false })
      })
    }
    super({ ...props, views, deviceProps: { type: 'webgpu', adapters: [webgpuAdapter] } })
    this.backgrounds = backgrounds
  }

  setProps (props) {
    if (this.backgrounds?.length && props.layers) {
      props = { ...props, layers: [...this.backgrounds, ...props.layers] }
    }
    super.setProps(props)
  }
}
