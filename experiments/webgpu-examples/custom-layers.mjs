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

  draw () {
    if (this.state.model) drawPoints(this.state.model, this.props.positionSource, UNIT[this.props.pointSizeUnits], this.context.renderPass)
  }
}

export class LinksLayer extends BaseLinks {
  static layerName = 'LinksLayer'

  getShaders () {
    return Layer.prototype.getShaders.call(this, { ...linksShaders, modules: [project32, picking, linksLayerUniforms] })
  }

  draw () {
    if (this.state.model) drawLinks(this.state.model, this.props.positionSource, UNIT[this.props.linkWidthUnits], this.context.renderPass)
  }
}
