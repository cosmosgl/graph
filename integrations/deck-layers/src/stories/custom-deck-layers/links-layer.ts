import { Layer, project32, picking, UNIT } from '@deck.gl/core'
import type { Accessor, Color, DefaultProps, LayerDataSource, LayerDrawOptions, LayerProps, Unit, UpdateParameters } from '@deck.gl/core'
import { Model, Geometry } from '@luma.gl/engine'
import type { PositionTextureSource } from '@cosmos.gl/graph'

import { BLEND_PARAMETERS } from './blend-parameters'
import { linksLayerUniforms } from './links-layer-uniforms'
import type { LinksLayerModuleProps } from './links-layer-uniforms'

const DEFAULT_LINK_COLOR: [number, number, number, number] = [94, 115, 194, 64]

const vs = /* glsl */ `\
#version 300 es
#define SHADER_NAME links-layer-vertex-shader

in vec3 positions;

in float instanceSourceIndices;
in float instanceTargetIndices;
in vec4 instanceColors;
in float instanceWidths;

uniform sampler2D positionsTexture;

out vec4 vColor;
out vec2 uv;

// Offset the vertex by half the link width, perpendicular to the link, in
// screen space. offsetDirection is -1 (left) or 1 (right).
vec2 getExtrusionOffset(vec2 lineClipspace, float offsetDirection, float width) {
  vec2 dirScreenspace = normalize(lineClipspace * project.viewportSize);
  dirScreenspace = vec2(-dirScreenspace.y, dirScreenspace.x);
  return dirScreenspace * offsetDirection * width / 2.0;
}

// The engine's isPointIndex: an integer in [0, pointCount). A fraction would
// truncate to a neighbour, NaN would make int() undefined.
bool namesPoint(float index, float pointCount) {
  return index >= 0.0 && index < pointCount && index == floor(index);
}

vec4 fetchPointPosition(float index, int textureSize) {
  int pointIndex = int(index);
  // Point i lives at texel (i % size, i / size) as [x, y, i, unused] in space coordinates
  return texelFetch(positionsTexture, ivec2(pointIndex % textureSize, pointIndex / textureSize), 0);
}

void main(void) {
  // An endpoint that names no point (an index outside the point count) is
  // skipped, never dropped, so the instance index stays the link index — the
  // rule the engine applies to the same pair in its link grouping. Its texel
  // would be outside the live data.
  float pointCount = linksLayer.pointCount;
  bool namesNoPoint = !namesPoint(instanceSourceIndices, pointCount) || !namesPoint(instanceTargetIndices, pointCount);

  int textureSize = int(linksLayer.pointsTextureSize);
  vec4 sourcePosition = namesNoPoint ? vec4(0.0) : fetchPointPosition(instanceSourceIndices, textureSize);
  vec4 targetPosition = namesNoPoint ? vec4(0.0) : fetchPointPosition(instanceTargetIndices, textureSize);

  // A removed (absent) endpoint's texel is NaN — see PointPositionTexture;
  // collapse the quad, as for an endpoint that names no point, so it clips away
  if (namesNoPoint || isnan(sourcePosition.x) || isnan(targetPosition.x)) {
    gl_Position = vec4(0.0);
    vColor = vec4(0.0);
    uv = vec2(0.0);
    return;
  }

  vec3 sourceWorld = vec3(sourcePosition.xy, 0.0);
  vec3 targetWorld = vec3(targetPosition.xy, 0.0);
  geometry.worldPosition = sourceWorld;
  geometry.worldPositionAlt = targetWorld;

  vec4 sourceCommonspace;
  vec4 targetCommonspace;
  vec4 source = project_position_to_clipspace(sourceWorld, vec3(0.0), vec3(0.0), sourceCommonspace);
  vec4 target = project_position_to_clipspace(targetWorld, vec3(0.0), vec3(0.0), targetCommonspace);

  // positions.x selects the endpoint, positions.y the extrusion side
  float segmentIndex = positions.x;
  vec4 p = mix(source, target, segmentIndex);
  geometry.position = mix(sourceCommonspace, targetCommonspace, segmentIndex);
  uv = positions.xy;
  geometry.uv = uv;
  geometry.pickingColor = picking_getPickingColorFromInstanceID();

  float widthPixels = project_size_to_pixel(instanceWidths, linksLayer.widthUnits);

  // The link's direction on screen: each end divided by its own w, which differs
  // between the two under a pitched view
  vec3 offset = vec3(getExtrusionOffset(target.xy / target.w - source.xy / source.w, positions.y, widthPixels), 0.0);
  DECKGL_FILTER_SIZE(offset, geometry);
  DECKGL_FILTER_GL_POSITION(p, geometry);
  gl_Position = p + vec4(project_pixel_size_to_clipspace(offset.xy), 0.0, 0.0);

  vColor = vec4(instanceColors.rgb, instanceColors.a * layer.opacity);
  DECKGL_FILTER_COLOR(vColor, geometry);
}
`

const fs = /* glsl */ `\
#version 300 es
#define SHADER_NAME links-layer-fragment-shader

precision highp float;

in vec4 vColor;
in vec2 uv;

out vec4 fragColor;

void main(void) {
  geometry.uv = uv;

  fragColor = vColor;
  DECKGL_FILTER_COLOR(fragColor, geometry);
}
`

export type LinksLayerProps<DataT = unknown> = LinksLayerOwnProps<DataT> & LayerProps

type LinksLayerOwnProps<DataT> = {
  /**
   * One entry per link, in link-index order: an array to run accessors over,
   * or binary form. The cosmos links array `[src0, tgt0, src1, tgt1, …]` maps
   * without a copy as two interleaved attributes over the same buffer:
   * `{ length, attributes: { getLinkSource: { value, size: 1, stride: 8 },
   * getLinkTarget: { value, size: 1, offset: 4, stride: 8 } } }`.
   */
  data: LayerDataSource<DataT>;
  /**
   * Where point positions come from: a `GraphSimulation` or a `Graph`.
   * The layer reads them from its live position texture on every draw.
   */
  positionSource: PositionTextureSource;
  /**
   * Source point index accessor.
   * @default l => l.source
   */
  getLinkSource?: Accessor<DataT, number>;
  /**
   * Target point index accessor.
   * @default l => l.target
   */
  getLinkTarget?: Accessor<DataT, number>;
  /**
   * Link RGBA color accessor, channels in 0..255.
   * @default [94, 115, 194, 64]
   */
  getLinkColor?: Accessor<DataT, Color>;
  /**
   * Link width accessor, in `linkWidthUnits`.
   * @default 1
   */
  getLinkWidth?: Accessor<DataT, number>;
  /**
   * The units of the link width, one of `'meters'`, `'common'`, `'pixels'`.
   * @default 'pixels'
   */
  linkWidthUnits?: Unit;
}

const defaultProps: DefaultProps<LinksLayerProps> = {
  getLinkSource: { type: 'accessor', value: (l: unknown) => (l as { source: number }).source },
  getLinkTarget: { type: 'accessor', value: (l: unknown) => (l as { target: number }).target },
  getLinkColor: { type: 'accessor', value: DEFAULT_LINK_COLOR },
  getLinkWidth: { type: 'accessor', value: 1 },
  linkWidthUnits: 'pixels',
  parameters: { type: 'object', value: BLEND_PARAMETERS, optional: true, compare: 2 },
}

/**
 * Renders every cosmos.gl link as an instanced quad stretched between its two
 * endpoints: the vertex shader `texelFetch`es both point positions from the
 * simulation's live GPU texture and extrudes the quad by half the link width
 * in screen space — no position attribute, no CPU copy, no per-frame attribute
 * updates. Endpoint indices, color and width are ordinary deck instanced
 * attributes, and picking works out of the box: the instance index is the
 * link index.
 *
 * Story code, not a package export: an example of a renderer of your own over
 * cosmos.gl's positions. A pair that names no point collapses in the shader,
 * keeping its index.
 */
export class LinksLayer<DataT = unknown> extends Layer<Required<LinksLayerOwnProps<DataT>>> {
  public static layerName = 'LinksLayer'
  public static defaultProps = defaultProps

  declare public state: { model?: Model }

  public getShaders (): ReturnType<Layer['getShaders']> {
    return super.getShaders({ vs, fs, modules: [project32, picking, linksLayerUniforms] })
  }

  public initializeState (): void {
    this.getAttributeManager()!.addInstanced({
      instanceSourceIndices: {
        size: 1,
        accessor: 'getLinkSource',
      },
      instanceTargetIndices: {
        size: 1,
        accessor: 'getLinkTarget',
      },
      instanceColors: {
        size: 4,
        transition: true,
        type: 'unorm8',
        accessor: 'getLinkColor',
        defaultValue: [...DEFAULT_LINK_COLOR],
      },
      instanceWidths: {
        size: 1,
        transition: true,
        accessor: 'getLinkWidth',
        defaultValue: 1,
      },
    })
  }

  public updateState (params: UpdateParameters<this>): void {
    super.updateState(params)

    if (params.changeFlags.extensionsChanged) {
      this.state.model?.destroy()
      this.state.model = this._getModel()
      // The new model has none of the instanced buffers yet
      this.getAttributeManager()!.invalidateAll()
    }
  }

  public draw (opts: LayerDrawOptions): void {
    const positionInfo = this.props.positionSource.getPointPositionTexture()
    const { model } = this.state
    if (!positionInfo || !model || positionInfo.pointCount === 0) return

    const moduleProps: LinksLayerModuleProps = {
      pointsTextureSize: positionInfo.textureSize,
      widthUnits: UNIT[this.props.linkWidthUnits],
      pointCount: positionInfo.pointCount,
      positionsTexture: positionInfo.texture,
    }
    model.shaderInputs.setProps({ linksLayer: moduleProps })
    model.draw(opts.renderPass, this.getModelDrawOptions(model, opts))
  }

  private _getModel (): Model {
    // positions.x selects source/target, positions.y the extrusion side
    return new Model(this.context.device, {
      ...this.getShaders(),
      id: this.props.id,
      bufferLayout: this.getAttributeManager()!.getBufferLayouts(),
      geometry: new Geometry({
        topology: 'triangle-strip',
        attributes: {
          positions: { size: 3, value: new Float32Array([0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0]) },
        },
      }),
      isInstanced: true,
    })
  }
}
