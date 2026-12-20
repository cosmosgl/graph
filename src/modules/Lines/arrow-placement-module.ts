import type { ShaderModule } from '@luma.gl/shadertools'
import { conicParametricCurveModule } from '@/graph/modules/Lines/conic-curve-module'
import { shapeGeometryModule } from '@/graph/modules/Shared/shape-geometry-module'
import arrowPlacementGlsl from '@/graph/modules/Lines/arrow-placement.glsl?raw'

/**
 * Target arrow placement on straight and curved links. The draw shader supplies
 * the resolved target radius and arrow length as fractions of the chord length.
 */
export const arrowPlacementModule: ShaderModule = {
  name: 'arrowPlacement',
  dependencies: [conicParametricCurveModule, shapeGeometryModule],
  vs: arrowPlacementGlsl,
}
