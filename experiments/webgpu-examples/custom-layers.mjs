import { Layer, picking, project32, UNIT } from '@deck.gl/core'
import { PointsLayer as BasePoints } from '../../integrations/deck-layers/src/stories/custom-deck-layers/points-layer'
import { LinksLayer as BaseLinks } from '../../integrations/deck-layers/src/stories/custom-deck-layers/links-layer'
import { drawPoints, pointsLayerUniforms, pointsShaders } from '../graph-webgpu/deck-layers/custom-story/points-layer-uniforms'
import { drawLinks, linksLayerUniforms, linksShaders } from '../graph-webgpu/deck-layers/custom-story/links-layer-uniforms'

// Keep the example's geometry, attributes and gestures. Bind the live position buffer with WGSL.
export class PointsLayer extends BasePoints {
  static layerName = 'PointsLayer'

  getShaders () {
    return Layer.prototype.getShaders.call(this, { ...pointsShaders, modules: [project32, picking, pointsLayerUniforms] })
  }

  draw (opts) {
    const { model } = this.state
    if (!model) return
    drawPoints(model, this.props.positionSource, UNIT[this.props.pointSizeUnits], opts.renderPass, this.getModelDrawOptions(model, opts))
  }

  initializeState () {
    super.initializeState()
    // Deck waits for the pointer-down pick before dispatching drag callbacks.
    // Remember which pan is still live and handle pancancel, which Deck skips.
    const { state } = this
    state.panEvents = {
      panstart: event => { state.panStart = event.srcEvent },
      panend: () => { state.panStart = null },
      pancancel: event => {
        state.panStart = null
        if (state.drag) this.onDragEnd(state.drag.info, event)
      },
    }
    this.context.deck.getEventManager().on(state.panEvents)
  }

  finalizeState (context) {
    context.deck.getEventManager().off(this.state.panEvents)
    this.state.panStart = null
    this.state.drag = null
    super.finalizeState(context)
  }

  onDragStart (info, event) {
    if (event.srcEvent !== this.state.panStart || event.maxPointers !== 1) return false
    if (!this.props.onDragStart(info, event)) return false
    const { deck } = this.context
    const { controller } = deck.props
    this.state.drag = { info, controller }
    deck.setProps({ controller: { ...controller, dragPan: false } })
    return true
  }

  onDrag (info, event) {
    if (this.state.drag?.info !== info) return false
    const { x, y } = event.offsetCenter
    // The camera may have panned while the pick was pending.
    const [viewport] = this.context.deck.getViewports()
    const coordinate = viewport.unproject([x - viewport.x, y - viewport.y])
    return this.props.onDrag({ ...info, coordinate }, event)
  }

  onDragEnd (info, event) {
    const { drag } = this.state
    if (drag?.info !== info) return false
    this.state.drag = null
    this.context.deck.setProps({ controller: drag.controller })
    return this.props.onDragEnd(info, event)
  }
}

export class LinksLayer extends BaseLinks {
  static layerName = 'LinksLayer'

  getShaders () {
    return Layer.prototype.getShaders.call(this, { ...linksShaders, modules: [project32, picking, linksLayerUniforms] })
  }

  draw (opts) {
    const { model } = this.state
    if (!model) return
    drawLinks(model, this.props.positionSource, UNIT[this.props.linkWidthUnits], opts.renderPass, this.getModelDrawOptions(model, opts))
  }
}
