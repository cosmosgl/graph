import { Framebuffer, Buffer, Texture, UniformStore, RenderPass, type RenderPipelineParameters } from '@luma.gl/core'
import { Model } from '@luma.gl/engine'
import { CoreModule, BASE_PIPELINE_PARAMETERS } from '@/graph/modules/core-module'
import type { Mat4Array } from '@/graph/modules/Store'
import { conicParametricCurveModule } from '@/graph/modules/Lines/conic-curve-module'
import { pickingColorModule } from '@/graph/modules/Shared/picking-color-module'
import drawLineFrag from '@/graph/modules/Lines/draw-curve-line.frag?raw'
import drawLineVert from '@/graph/modules/Lines/draw-curve-line.vert?raw'
import fillGridWithSampledLinksFrag from '@/graph/modules/Lines/fill-sampled-links.frag?raw'
import fillGridWithSampledLinksVert from '@/graph/modules/Lines/fill-sampled-links.vert?raw'
import type { Points } from '@/graph/modules/Points'
import { PickingReadback } from '@/graph/modules/Points/picking-readback'
import { resolvePickedLinkIndex } from '@/graph/modules/Points/picking-utils'
import { pointSizeModule } from '@/graph/modules/Points/point-size-module'
import { exitRampModule } from '@/graph/modules/Points/exit-ramp-module'
import { LinkArrowPosition } from '@/graph/modules/GraphData'
import { defaultConfigValues, EXIT_DEFAULT_COLOR_CHANNEL, EXIT_DEFAULT_SIZE, EDGE_RAMP_PX } from '@/graph/variables'
import { getCurveLineGeometry } from '@/graph/modules/Lines/geometry'
import { updateAttributeBuffer, updateAttributeBuffers } from '@/graph/modules/Shared/buffer'
import { getBytesPerRow } from '@/graph/modules/Shared/texture-utils'
import { ensureVec2, ensureVec4, glslFloatLiteral } from '@/graph/modules/Shared/uniform-utils'
import { readPixels, getRgbaColor } from '@/graph/helper'

type DrawCurveCommandAttributes = {
  position?: Buffer;
  pointA?: Buffer;
  pointB?: Buffer;
  sourceColor?: Buffer;
  targetColor?: Buffer;
  sourceWidth?: Buffer;
  targetWidth?: Buffer;
  arrow?: Buffer;
  linkIndices?: Buffer;
  linkStyle?: Buffer;
  arrowPosition?: Buffer;
}

export class Lines extends CoreModule {
  /**
   * Screen-space link index buffer: [index, 0, 0, validity] per pixel (alpha
   * 0 = empty), at screen resolution. Filled by `updateLinkIndexBuffer()` only
   * when the scene changed (`isLinkIndexBufferStale`); hover then just reads
   * the pixel under the cursor, so link picking cost is independent of the
   * link count while the scene is static.
   */
  public linkIndexFbo: Framebuffer | undefined
  /**
   * Set when link geometry (point positions, widths, arrows, curvature,
   * status) or the view transform changed since the link index buffer was
   * last filled. Graph marks it from the frame loop; Lines marks it on data
   * updates.
   */
  public isLinkIndexBufferStale = true
  public sampledLinksFbo: Framebuffer | undefined
  public linkStatusTexture: Texture | undefined
  private linkStatusTextureSize = 0
  private drawCurveCommand: Model | undefined
  /** The host picking pass: the draw program over the same attributes, blend off, hard edges. */
  private drawPickingCommand: Model | undefined
  private drawCurvePickingCommand: Model | undefined
  private isLinkBlendingActive: boolean | undefined
  private pickingReadback: PickingReadback | undefined
  private fillSampledLinksFboCommand: Model | undefined
  private pointABuffer: Buffer | undefined
  private pointBBuffer: Buffer | undefined
  private sourceColorBuffer: Buffer | undefined
  private targetColorBuffer: Buffer | undefined
  private previousColorData: Float32Array | undefined
  private sourceWidthBuffer: Buffer | undefined
  private targetWidthBuffer: Buffer | undefined
  private previousWidthData: Float32Array | undefined
  /** CPU copy of `sourceWidthBuffer`, for `getAnimatedWidth`. */
  private sourceWidthData: Float32Array | undefined
  private arrowBuffer: Buffer | undefined
  private linkStyleBuffer: Buffer | undefined
  private arrowPositionBuffer: Buffer | undefined
  /**
   * Whether any link asks for its arrowhead at the target point. Only then does the draw need
   * the per-point size texture, and only then do point sizes move the rasterized links.
   */
  private hasArrowsAtTarget = false
  /** `Points.drawnSizeVersion` as of the last draw, to notice that point sizes changed. */
  private drawnSizeVersion = -1
  private shouldAnimatePointSizes = false
  private curveLineGeometry: number[][] | undefined
  private curveLineBuffer: Buffer | undefined
  private linkIndexBuffer: Buffer | undefined
  private linkIndexTexture: Texture | undefined
  private transitionProgress = 1
  private shouldAnimateLinkColors = false
  private shouldAnimateLinkWidths = false
  private shouldAnimatePositions = false
  private fillSampledLinksUniformStore: UniformStore<{
    fillSampledLinksUniforms: {
      transformationMatrix: Mat4Array;
      worldOrigin: [number, number];
      screenSize: [number, number];
      curvedWeight: number;
      curvedLinkControlPointDistance: number;
      curvedLinkSegments: number;
    };
  }> | undefined

  // Uniform stores for scalar uniforms
  private drawLineUniformStore: UniformStore<{
    drawLineUniforms: {
      transformationMatrix: Mat4Array;
      widthScale: number;
      linkArrowsSizeScale: number;
      worldOrigin: [number, number];
      screenSize: [number, number];
      linkVisibilityDistanceRange: [number, number];
      linkVisibilityMinTransparency: number;
      linkOpacity: number;
      greyoutOpacity: number;
      curvedWeight: number;
      curvedLinkControlPointDistance: number;
      curvedLinkSegments: number;
      scaleLinksOnZoom: number;
      maxPointSize: number;
      renderMode: number;
      hoveredLinkIndex: number;
      hoveredLinkWidthIncrease: number;
      isLinkHighlightingActive: number;
      linkStatusTextureSize: number;
      focusedLinkIndex: number;
      focusedLinkWidthIncrease: number;
      transitionProgress: number;
      animateColors: number;
      animateWidths: number;
      animatePositions: number;
      pointDefaultColor: [number, number, number, number];
      linkDefaultColor: [number, number, number, number];
      linkDefaultWidth: number;
      linkColorInterpolateFromEndpoints: number;
      linkBlending: number;
      pixelRatio: number;
      pointSizeScale: number;
      scalePointsOnZoom: number;
      pointDefaultSize: number;
      animatePointSizes: number;
    };
    drawLineFragmentUniforms: {
      renderMode: number;
      linkDashLength: number;
      linkDashGap: number;
      linkColorInterpolateFromEndpoints: number;
      hoveredLinkIndex: number;
      hoveredLinkColor: [number, number, number, number];
      linkBlending: number;
      pickingAlpha: number;
      pickingIndexOffset: number;
    };
  }> | undefined

  // Track previous screen size to detect changes
  private previousScreenSize: [number, number] | undefined

  private linkStatusState: Float32Array | undefined

  /** Whether an issued async pick is still awaiting its GPU readback. */
  public get hasPendingPickReadback (): boolean {
    return this.pickingReadback?.inFlight ?? false
  }

  /** Whether the GPU has yet to reach the link pick in flight. */
  public get isPickReadbackPending (): boolean {
    return this.pickingReadback?.isPending ?? false
  }

  public initPrograms (): void {
    const { device, config, store, data } = this

    this.updateLinkIndexFbo()
    // New programs invalidate whatever the link index buffer currently holds
    this.isLinkIndexBufferStale = true

    // Ensure geometry buffer exists (create empty if needed)
    if (!this.curveLineGeometry) {
      this.updateCurveLineGeometry()
    }

    // Ensure all attribute buffers exist (create empty if needed) so Model has all attributes
    const linksNumber = this.data.linksNumber ?? 0
    this.pointABuffer ||= device.createBuffer({
      data: new Float32Array(linksNumber * 2),
      usage: Buffer.VERTEX | Buffer.COPY_DST,
    })
    this.pointBBuffer ||= device.createBuffer({
      data: new Float32Array(linksNumber * 2),
      usage: Buffer.VERTEX | Buffer.COPY_DST,
    })
    this.arrowBuffer ||= device.createBuffer({
      data: new Float32Array(linksNumber),
      usage: Buffer.VERTEX | Buffer.COPY_DST,
    })
    this.linkStyleBuffer ||= device.createBuffer({
      data: new Float32Array(linksNumber),
      usage: Buffer.VERTEX | Buffer.COPY_DST,
    })
    this.arrowPositionBuffer ||= device.createBuffer({
      data: new Float32Array(linksNumber),
      usage: Buffer.VERTEX | Buffer.COPY_DST,
    })
    this.linkIndexBuffer ||= device.createBuffer({
      data: new Float32Array(linksNumber),
      usage: Buffer.VERTEX | Buffer.COPY_DST,
    })

    // Create UniformStore for drawLine uniforms
    this.drawLineUniformStore ||= new UniformStore(device, {
      drawLineUniforms: {
        uniformTypes: {
          transformationMatrix: 'mat4x4<f32>',
          widthScale: 'f32',
          linkArrowsSizeScale: 'f32',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          linkVisibilityDistanceRange: 'vec2<f32>',
          linkVisibilityMinTransparency: 'f32',
          linkOpacity: 'f32',
          greyoutOpacity: 'f32',
          curvedWeight: 'f32',
          curvedLinkControlPointDistance: 'f32',
          curvedLinkSegments: 'f32',
          scaleLinksOnZoom: 'f32',
          maxPointSize: 'f32',
          renderMode: 'f32',
          hoveredLinkIndex: 'f32',
          hoveredLinkWidthIncrease: 'f32',
          isLinkHighlightingActive: 'f32',
          linkStatusTextureSize: 'f32',
          focusedLinkIndex: 'f32',
          focusedLinkWidthIncrease: 'f32',
          transitionProgress: 'f32',
          animateColors: 'f32',
          animateWidths: 'f32',
          animatePositions: 'f32',
          pointDefaultColor: 'vec4<f32>',
          linkDefaultColor: 'vec4<f32>',
          linkDefaultWidth: 'f32',
          linkColorInterpolateFromEndpoints: 'f32',
          linkBlending: 'f32',
          pixelRatio: 'f32',
          pointSizeScale: 'f32',
          scalePointsOnZoom: 'f32',
          pointDefaultSize: 'f32',
          animatePointSizes: 'f32',
        },
        defaultUniforms: {
          transformationMatrix: store.transformationMatrix4x4,
          widthScale: config.linkWidthScale,
          linkArrowsSizeScale: config.linkArrowsSizeScale,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          linkVisibilityDistanceRange: ensureVec2(config.linkVisibilityDistanceRange, [0, 0]),
          linkVisibilityMinTransparency: config.linkVisibilityMinTransparency,
          linkOpacity: config.linkOpacity,
          greyoutOpacity: config.linkGreyoutOpacity,
          curvedWeight: config.curvedLinkWeight,
          curvedLinkControlPointDistance: config.curvedLinkControlPointDistance,
          curvedLinkSegments: config.curvedLinks ? config.curvedLinkSegments : 1,
          scaleLinksOnZoom: config.scaleLinksOnZoom ? 1 : 0,
          maxPointSize: store.maxPointSize,
          renderMode: 0.0,
          hoveredLinkIndex: store.hoveredLinkIndex ?? -1,
          hoveredLinkWidthIncrease: config.hoveredLinkWidthIncrease,
          isLinkHighlightingActive: 0,
          linkStatusTextureSize: 0,
          focusedLinkIndex: config.focusedLinkIndex ?? -1,
          focusedLinkWidthIncrease: config.focusedLinkWidthIncrease,
          transitionProgress: 1,
          animateColors: 0,
          animateWidths: 0,
          animatePositions: 0,
          pointDefaultColor: ensureVec4(getRgbaColor(config.pointDefaultColor), [0, 0, 0, 1]),
          linkDefaultColor: ensureVec4(this.data.linkDefaultRgba, [0, 0, 0, 1]),
          linkDefaultWidth: config.linkDefaultWidth,
          linkColorInterpolateFromEndpoints: config.linkColorInterpolateFromEndpoints ? 1 : 0,
          linkBlending: config.linkBlending ? 1 : 0,
          pixelRatio: config.pixelRatio,
          ...this.getPointSizeUniforms(),
        },
      },
      drawLineFragmentUniforms: {
        uniformTypes: {
          renderMode: 'f32',
          linkDashLength: 'f32',
          linkDashGap: 'f32',
          linkColorInterpolateFromEndpoints: 'f32',
          hoveredLinkIndex: 'f32',
          hoveredLinkColor: 'vec4<f32>',
          linkBlending: 'f32',
          pickingAlpha: 'f32',
          pickingIndexOffset: 'f32',
        },
        defaultUniforms: {
          pickingAlpha: 1,
          pickingIndexOffset: 0,
          renderMode: 0.0,
          linkDashLength: config.linkDashLength,
          linkDashGap: config.linkDashGap,
          linkColorInterpolateFromEndpoints: config.linkColorInterpolateFromEndpoints ? 1 : 0,
          hoveredLinkIndex: store.hoveredLinkIndex ?? -1,
          hoveredLinkColor: ensureVec4(store.hoveredLinkColor, [-1, -1, -1, -1]),
          linkBlending: config.linkBlending ? 1 : 0,
        },
      },
    })

    this.drawCurveCommand ||= this.createDrawCurveCommand(this.getLinkBlendParameters(this.config.linkBlending))

    this.isLinkBlendingActive = this.config.linkBlending

    // Sampled links (for getSampledLinks / getSampledLinkPositionsMap)
    this.fillSampledLinksUniformStore ||= new UniformStore(device, {
      fillSampledLinksUniforms: {
        uniformTypes: {
          transformationMatrix: 'mat4x4<f32>',
          worldOrigin: 'vec2<f32>',
          screenSize: 'vec2<f32>',
          curvedWeight: 'f32',
          curvedLinkControlPointDistance: 'f32',
          curvedLinkSegments: 'f32',
        },
        defaultUniforms: {
          transformationMatrix: store.transformationMatrix4x4,
          worldOrigin: store.worldOrigin,
          screenSize: ensureVec2(store.screenSize, [0, 0]),
          curvedWeight: config.curvedLinkWeight,
          curvedLinkControlPointDistance: config.curvedLinkControlPointDistance,
          curvedLinkSegments: config.curvedLinks ? config.curvedLinkSegments : 1,
        },
      },
    })

    this.fillSampledLinksFboCommand ||= new Model(device, {
      fs: fillGridWithSampledLinksFrag,
      vs: fillGridWithSampledLinksVert,
      modules: [conicParametricCurveModule],
      topology: 'point-list',
      vertexCount: data.linksNumber ?? 0,
      attributes: {
        ...(this.pointABuffer && { pointA: this.pointABuffer }),
        ...(this.pointBBuffer && { pointB: this.pointBBuffer }),
        ...(this.linkIndexBuffer && { linkIndices: this.linkIndexBuffer }),
      },
      bufferLayout: [
        { name: 'pointA', format: 'float32x2' },
        { name: 'pointB', format: 'float32x2' },
        { name: 'linkIndices', format: 'float32' },
      ],
      defines: {
        USE_UNIFORM_BUFFERS: true,
      },
      bindings: {
        fillSampledLinksUniforms: this.fillSampledLinksUniformStore.getManagedUniformBuffer('fillSampledLinksUniforms'),
      },
      parameters: BASE_PIPELINE_PARAMETERS,
    })

    this.updateSampledLinksGrid()
    this.updateLinkStatus()
  }

  /**
   * Draws the links as picking colors for a host's pick pass: every fragment a link covers
   * carries `linkIndex + indexOffset + 1` as RGB bytes and `alpha`, with hard edges and no
   * blending — the sibling of the engine's own index pass, in the encoding deck.gl and most
   * hosts decode. Runs over the visible draw's buffers and textures. @internal
   */
  public drawPicking (renderPass: RenderPass, alpha: number, indexOffset = 0): void {
    const { points } = this
    if (!points) return
    if (!points.currentPositionTexture || points.currentPositionTexture.destroyed) return
    if (!points.exitTexture) points.updateExit()
    if (!points.exitTexture || points.exitTexture.destroyed) return
    if (!this.pointABuffer || !this.pointBBuffer) this.updatePointsBuffer()
    if (!this.targetColorBuffer) this.updateColor()
    if (!this.targetWidthBuffer) this.updateWidth()
    if (!this.arrowBuffer) this.updateArrow()
    if (!this.linkStyleBuffer) this.updateStyle()
    if (!this.arrowPositionBuffer) this.updateArrowPosition()
    if (!this.curveLineGeometry) this.updateCurveLineGeometry()
    if (!this.drawLineUniformStore || !this.linkStatusTexture) return
    if (!this.data.linksNumber) return

    // Its own model, so the visible draw's pipeline is never toggled; the buffers and the
    // curve geometry may have changed since the last pick, so they are bound anew each time
    this.drawPickingCommand ||= this.createDrawCurveCommand(BASE_PIPELINE_PARAMETERS)
    this.drawPickingCommand.setAttributes(this.getDrawCurveCommandAttributes())
    this.drawPickingCommand.setVertexCount(this.curveLineGeometry?.length ?? 0)

    const uniforms = this.getDrawUniforms()
    this.drawLineUniformStore.setUniforms({
      drawLineUniforms: { ...uniforms.drawLineUniforms, renderMode: 3.0 },
      drawLineFragmentUniforms: { ...uniforms.drawLineFragmentUniforms, renderMode: 3.0, pickingAlpha: alpha, pickingIndexOffset: indexOffset },
    })
    this.drawPickingCommand.setBindings(this.getDrawBindings(points))
    this.drawPickingCommand.setInstanceCount(this.data.linksNumber)
    this.drawPickingCommand.draw(renderPass)
  }

  public draw (renderPass: RenderPass): void {
    const { points } = this
    if (!points) return
    if (!points.currentPositionTexture || points.currentPositionTexture.destroyed) return
    if (!points.exitTexture) points.updateExit()
    if (!points.exitTexture || points.exitTexture.destroyed) return
    if (!this.pointABuffer || !this.pointBBuffer) this.updatePointsBuffer()
    if (!this.targetColorBuffer) this.updateColor()
    if (!this.targetWidthBuffer) this.updateWidth()
    if (!this.arrowBuffer) this.updateArrow()
    if (!this.linkStyleBuffer) this.updateStyle()
    if (!this.arrowPositionBuffer) this.updateArrowPosition()
    if (!this.curveLineGeometry) this.updateCurveLineGeometry()
    if (!this.drawCurveCommand || !this.drawLineUniformStore || !this.linkStatusTexture) return

    this.updateLinkBlending()

    this.drawLineUniformStore.setUniforms(this.getDrawUniforms())
    this.drawCurveCommand.setBindings(this.getDrawBindings(points))

    // Update instance count
    this.drawCurveCommand.setInstanceCount(this.data.linksNumber ?? 0)

    // Render normal links
    this.drawCurveCommand.draw(renderPass)
  }

  public updateLinkIndexFbo (): void {
    const { device, store } = this

    // Only create and update the link index FBO if link hovering is enabled
    if (!this.store.isLinkHoveringEnabled) return

    const screenSize = store.screenSize ?? [0, 0]
    const screenWidth = screenSize[0]
    const screenHeight = screenSize[1]

    // Avoid invalid uploads when size is zero
    if (!screenWidth || !screenHeight) return

    // Check if screen size changed
    const screenSizeChanged =
      this.previousScreenSize?.[0] !== screenWidth ||
      this.previousScreenSize?.[1] !== screenHeight

    if (!this.linkIndexTexture || screenSizeChanged) {
      // A read issued against the old framebuffer would return pixels of a
      // destroyed target — drop it.
      this.pickingReadback?.cancel()
      // Destroy old framebuffer and texture if they exist
      if (this.linkIndexFbo && !this.linkIndexFbo.destroyed) {
        this.linkIndexFbo.destroy()
      }
      if (this.linkIndexTexture && !this.linkIndexTexture.destroyed) {
        this.linkIndexTexture.destroy()
      }

      // Create new texture
      this.linkIndexTexture = device.createTexture({
        width: screenWidth,
        height: screenHeight,
        format: 'rgba32float',
        usage: Texture.SAMPLE | Texture.RENDER | Texture.COPY_DST,
      })
      this.linkIndexTexture.copyImageData({
        data: new Float32Array(screenWidth * screenHeight * 4).fill(0),
        bytesPerRow: getBytesPerRow('rgba32float', screenWidth),
        mipLevel: 0,
        x: 0,
        y: 0,
      })

      // Create new framebuffer
      this.linkIndexFbo = device.createFramebuffer({
        width: screenWidth,
        height: screenHeight,
        colorAttachments: [this.linkIndexTexture],
      })

      this.previousScreenSize = [screenWidth, screenHeight]
      this.isLinkIndexBufferStale = true
    }
  }

  public updateSampledLinksGrid (): void {
    const { store: { screenSize }, config: { linkSamplingDistance }, device } = this
    let dist = linkSamplingDistance ?? Math.min(...screenSize) / 2
    if (dist === 0) dist = defaultConfigValues.linkSamplingDistance
    const w = Math.ceil(screenSize[0] / dist)
    const h = Math.ceil(screenSize[1] / dist)
    if (w === 0 || h === 0) return

    if (!this.sampledLinksFbo || this.sampledLinksFbo.width !== w || this.sampledLinksFbo.height !== h) {
      if (this.sampledLinksFbo && !this.sampledLinksFbo.destroyed) {
        this.sampledLinksFbo.destroy()
      }
      this.sampledLinksFbo = device.createFramebuffer({
        width: w,
        height: h,
        colorAttachments: ['rgba32float'],
      })
    }
  }

  public updatePointsBuffer (): void {
    const { device, data, store } = this
    if (!data.linksNumber || !data.pointsNumber) this.releaseStatusState()
    if (data.linksNumber === undefined || data.links === undefined) return
    if (!store.pointsTextureSize) return // Guard against 0/undefined
    // New link endpoints invalidate the rasterized link index buffer —
    // including a pick already in flight, whose index belongs to the old set
    this.isLinkIndexBufferStale = true
    this.discardPendingPick()

    // Create separate buffers for pointA and pointB
    const pointAData = new Float32Array(data.linksNumber * 2)
    const pointBData = new Float32Array(data.linksNumber * 2)

    for (let i = 0; i < data.linksNumber; i++) {
      const rawFrom = data.links[i * 2] as number
      const rawTo = data.links[i * 2 + 1] as number
      // An endpoint that is not a real point would address a texel outside the
      // position texture and draw a link to wherever that reads. Collapse the
      // link onto one texel instead — zero length renders nothing — keeping the
      // instance, so every link index still means what the caller passed.
      const isValid = data.isPointIndex(rawFrom) && data.isPointIndex(rawTo)
      const fromIndex = isValid ? rawFrom : 0
      const toIndex = isValid ? rawTo : 0
      const fromX = fromIndex % store.pointsTextureSize
      const fromY = Math.floor(fromIndex / store.pointsTextureSize)
      const toX = toIndex % store.pointsTextureSize
      const toY = Math.floor(toIndex / store.pointsTextureSize)

      pointAData[i * 2] = fromX
      pointAData[i * 2 + 1] = fromY
      pointBData[i * 2] = toX
      pointBData[i * 2 + 1] = toY
    }

    // Check if buffer needs to be resized (buffers can't be resized, need to recreate)
    const currentSize = (this.pointABuffer?.byteLength ?? 0) / (Float32Array.BYTES_PER_ELEMENT * 2)
    if (!this.pointABuffer || currentSize !== data.linksNumber) {
      if (this.pointABuffer && !this.pointABuffer.destroyed) {
        this.pointABuffer.destroy()
      }
      this.pointABuffer = device.createBuffer({
        data: pointAData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
      // Note: Model attributes are set at creation time, so if Model exists and buffer is recreated,
      // the Model will need to be recreated too. For now, we ensure buffers exist before initPrograms.
    } else {
      this.pointABuffer.write(pointAData)
    }

    if (!this.pointBBuffer || currentSize !== data.linksNumber) {
      if (this.pointBBuffer && !this.pointBBuffer.destroyed) {
        this.pointBBuffer.destroy()
      }
      this.pointBBuffer = device.createBuffer({
        data: pointBData,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.pointBBuffer.write(pointBData)
    }

    const linkIndices = new Float32Array(data.linksNumber)
    for (let i = 0; i < data.linksNumber; i++) {
      linkIndices[i] = i
    }
    if (!this.linkIndexBuffer || currentSize !== data.linksNumber) {
      if (this.linkIndexBuffer && !this.linkIndexBuffer.destroyed) {
        this.linkIndexBuffer.destroy()
      }
      this.linkIndexBuffer = device.createBuffer({
        data: linkIndices,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.linkIndexBuffer.write(linkIndices)
    }
    this.setDrawCurveCommandAttributes({
      pointA: this.pointABuffer,
      pointB: this.pointBBuffer,
      linkIndices: this.linkIndexBuffer,
    })
    if (this.fillSampledLinksFboCommand) {
      this.fillSampledLinksFboCommand.setAttributes({
        pointA: this.pointABuffer,
        pointB: this.pointBBuffer,
        linkIndices: this.linkIndexBuffer,
      })
    }

    this.updateSampledLinksGrid()
    if (this.config.highlightedLinkIndices !== undefined) this.updateLinkStatus()
  }

  public updateColor (): void {
    const { data } = this
    const linksNumber = data.linksNumber ?? 0
    // The index pass discards fully transparent fragments, so a link's color
    // alpha gates its pickability
    this.isLinkIndexBufferStale = true
    const colorData = data.linkColors ?? new Float32Array(linksNumber * 4).fill(0)
    const { source, target, previous } = updateAttributeBuffers(
      this.device,
      colorData,
      this.sourceColorBuffer,
      this.targetColorBuffer,
      this.previousColorData,
      4
    )
    this.sourceColorBuffer = source
    this.targetColorBuffer = target
    this.previousColorData = previous

    this.setDrawCurveCommandAttributes({
      ...(this.sourceColorBuffer && { sourceColor: this.sourceColorBuffer }),
      ...(this.targetColorBuffer && { targetColor: this.targetColorBuffer }),
    })
  }

  public updateWidth (): void {
    const { data } = this
    const linksNumber = data.linksNumber ?? 0
    // Link widths define the pickable footprints
    this.isLinkIndexBufferStale = true
    const widthData = data.linkWidths ?? new Float32Array(linksNumber).fill(0)
    const { source, target, previous, sourceData } = updateAttributeBuffers(
      this.device,
      widthData,
      this.sourceWidthBuffer,
      this.targetWidthBuffer,
      this.previousWidthData,
      1
    )
    this.sourceWidthBuffer = source
    this.targetWidthBuffer = target
    this.previousWidthData = previous
    this.sourceWidthData = sourceData

    this.setDrawCurveCommandAttributes({
      ...(this.sourceWidthBuffer && { sourceWidth: this.sourceWidthBuffer }),
      ...(this.targetWidthBuffer && { targetWidth: this.targetWidthBuffer }),
    })
  }

  public updateArrow (): void {
    const { device, data } = this
    // Arrow heads are part of the rasterized link footprint
    this.isLinkIndexBufferStale = true
    // linkArrows is number[] not Float32Array, so we need to convert it
    // Ensure we have the right size even if linkArrows is undefined
    const linksNumber = data.linksNumber ?? 0
    const arrowData = data.linkArrows
      ? new Float32Array(data.linkArrows)
      : new Float32Array(linksNumber)

    this.arrowBuffer = updateAttributeBuffer(device, this.arrowBuffer, arrowData)
    this.setDrawCurveCommandAttributes({ arrow: this.arrowBuffer })
  }

  public updateStyle (): void {
    const { device, data } = this
    // linkStyles is undefined only when there are no links; the initial buffer
    // from initPrograms keeps the attribute bound, so there is nothing to refresh.
    if (data.linksNumber === undefined || data.linkStyles === undefined) return

    this.linkStyleBuffer = updateAttributeBuffer(device, this.linkStyleBuffer, data.linkStyles)
    this.setDrawCurveCommandAttributes({ linkStyle: this.linkStyleBuffer })
  }

  public updateArrowPosition (): void {
    const { device, data } = this
    // linkArrowPositions is undefined only when there are no links; the initial buffer
    // from initPrograms keeps the attribute bound, so there is nothing to refresh.
    if (data.linksNumber === undefined || data.linkArrowPositions === undefined) return
    // Where the arrowhead sits is part of the rasterized link footprint
    this.isLinkIndexBufferStale = true
    this.hasArrowsAtTarget = data.linkArrowPositions.includes(LinkArrowPosition.Target)

    this.arrowPositionBuffer = updateAttributeBuffer(device, this.arrowPositionBuffer, data.linkArrowPositions)
    this.setDrawCurveCommandAttributes({ arrowPosition: this.arrowPositionBuffer })
  }

  public releaseStatusState (): void {
    this.linkStatusState = undefined
  }

  public updateLinkStatus (): void {
    const { device, config, data } = this
    const linksNumber = data.linksNumber ?? 0
    // Highlight status feeds the index pass
    this.isLinkIndexBufferStale = true

    // No drawable links yet — ensure a placeholder texture exists so luma.gl always has
    // a valid binding for the linkStatus sampler (it silently skips the draw
    // call if any declared sampler is unbound).
    if (!linksNumber || !data.pointsNumber) {
      this.releaseStatusState()
      if (!this.linkStatusTexture) this.ensureLinkStatusPlaceholder()
      return
    }

    const { highlightedLinkIndices } = config

    // Highlighting cleared — keep the existing texture to avoid GPU alloc churn,
    // but set the size to 0 so the shader knows not to sample it
    // (the isLinkHighlightingActive uniform is set to 0 when highlighting is off).
    // If no texture exists yet (first call), create a 1×1 placeholder.
    if (highlightedLinkIndices === undefined) {
      this.releaseStatusState()
      if (!this.linkStatusTexture) this.ensureLinkStatusPlaceholder()
      this.linkStatusTextureSize = 0
      return
    }

    // Calculate texture size (square texture large enough for all links)
    const textureSize = Math.ceil(Math.sqrt(linksNumber))
    this.linkStatusTextureSize = textureSize

    const length = textureSize * textureSize * 4
    if (this.linkStatusState?.length !== length) this.linkStatusState = new Float32Array(length)
    const state = this.linkStatusState

    // Mark all links as greyed out (R=1)
    for (let i = 0; i < linksNumber; i++) {
      state[i * 4] = 1
    }
    // Un-grey highlighted links
    for (const idx of highlightedLinkIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < linksNumber) {
        state[idx * 4] = 0
      }
    }

    const copyData = {
      data: state,
      bytesPerRow: getBytesPerRow('rgba32float', textureSize),
      mipLevel: 0,
      x: 0,
      y: 0,
    }

    if (!this.linkStatusTexture || this.linkStatusTexture.width !== textureSize || this.linkStatusTexture.height !== textureSize) {
      if (this.linkStatusTexture && !this.linkStatusTexture.destroyed) {
        this.linkStatusTexture.destroy()
      }
      this.linkStatusTexture = device.createTexture({
        width: textureSize,
        height: textureSize,
        format: 'rgba32float',
        usage: Texture.SAMPLE | Texture.RENDER | Texture.COPY_DST,
      })
      this.linkStatusTexture.copyImageData(copyData)
    } else {
      this.linkStatusTexture.copyImageData(copyData)
    }
  }

  public updateCurveLineGeometry (): void {
    const { device, config: { curvedLinks, curvedLinkSegments } } = this
    // Curvature changes the rasterized link shapes
    this.isLinkIndexBufferStale = true
    this.curveLineGeometry = getCurveLineGeometry(curvedLinks ? curvedLinkSegments : 1)

    // Flatten the 2D array to 1D
    const flatGeometry = new Float32Array(this.curveLineGeometry.length * 2)
    for (let i = 0; i < this.curveLineGeometry.length; i++) {
      flatGeometry[i * 2] = this.curveLineGeometry[i]![0]!
      flatGeometry[i * 2 + 1] = this.curveLineGeometry[i]![1]!
    }

    if (!this.curveLineBuffer || this.curveLineBuffer.byteLength !== flatGeometry.byteLength) {
      if (this.curveLineBuffer && !this.curveLineBuffer.destroyed) {
        this.curveLineBuffer.destroy()
      }
      this.curveLineBuffer = device.createBuffer({
        data: flatGeometry,
        usage: Buffer.VERTEX | Buffer.COPY_DST,
      })
    } else {
      this.curveLineBuffer.write(flatGeometry)
    }

    this.setDrawCurveCommandAttributes({ position: this.curveLineBuffer })
    this.drawCurveCommand?.setVertexCount(this.curveLineGeometry.length)
    this.drawCurvePickingCommand?.setVertexCount(this.curveLineGeometry.length)
  }

  /**
   * Re-applies the blend state to the link pipeline when `linkBlending` changes.
   * `setParameters` can trigger a pipeline rebuild, so this only runs on an actual change.
   */
  public updateLinkBlending (): void {
    const blend = this.config.linkBlending
    if (blend === this.isLinkBlendingActive) return
    this.drawCurveCommand?.setParameters(this.getLinkBlendParameters(blend))
    this.isLinkBlendingActive = blend
    // The pickable set follows the visible mode: unblended rendering hides greyed
    // links, so the index buffer must be re-rendered with the new mode.
    this.isLinkIndexBufferStale = true
  }

  public getSampledLinkPositionsMap (): Map<number, [number, number, number]> {
    const positions = new Map<number, [number, number, number]>()
    if (!this.sampledLinksFbo || this.sampledLinksFbo.destroyed) return positions
    const points = this.points
    if (!points?.currentPositionTexture || points.currentPositionTexture.destroyed) return positions
    if (!points.exitTexture || points.exitTexture.destroyed) return positions

    if (this.fillSampledLinksFboCommand && this.fillSampledLinksUniformStore && this.sampledLinksFbo) {
      this.fillSampledLinksFboCommand.setVertexCount(this.data.linksNumber ?? 0)
      this.fillSampledLinksUniformStore.setUniforms({
        fillSampledLinksUniforms: {
          transformationMatrix: this.store.transformationMatrix4x4,
          worldOrigin: this.store.worldOrigin,
          screenSize: ensureVec2(this.store.screenSize, [0, 0]),
          curvedWeight: this.config.curvedLinkWeight,
          curvedLinkControlPointDistance: this.config.curvedLinkControlPointDistance,
          curvedLinkSegments: this.config.curvedLinks ? this.config.curvedLinkSegments : 1,
        },
      })
      this.fillSampledLinksFboCommand.setBindings({
        positionsTexture: points.currentPositionTexture,
        exitTexture: points.exitTexture,
      })

      const fillPass = this.device.beginRenderPass({
        framebuffer: this.sampledLinksFbo,
        clearColor: [-1, -1, -1, -1],
      })
      this.fillSampledLinksFboCommand.draw(fillPass)
      fillPass.end()
    }

    const pixels = readPixels(this.device, this.sampledLinksFbo)
    for (let i = 0; i < pixels.length / 4; i++) {
      const index = pixels[i * 4]
      const x = pixels[i * 4 + 1]
      const y = pixels[i * 4 + 2]
      const angle = pixels[i * 4 + 3]

      if (index !== undefined && index >= 0 && x !== undefined && y !== undefined && angle !== undefined) {
        positions.set(Math.round(index), [x, y, angle])
      }
    }
    return positions
  }

  public getSampledLinks (): { indices: number[]; positions: number[]; angles: number[] } {
    const indices: number[] = []
    const positions: number[] = []
    const angles: number[] = []
    if (!this.sampledLinksFbo || this.sampledLinksFbo.destroyed) return { indices, positions, angles }
    const points = this.points
    if (!points?.currentPositionTexture || points.currentPositionTexture.destroyed) return { indices, positions, angles }
    if (!points.exitTexture || points.exitTexture.destroyed) return { indices, positions, angles }

    if (this.fillSampledLinksFboCommand && this.fillSampledLinksUniformStore && this.sampledLinksFbo) {
      this.fillSampledLinksFboCommand.setVertexCount(this.data.linksNumber ?? 0)
      this.fillSampledLinksUniformStore.setUniforms({
        fillSampledLinksUniforms: {
          transformationMatrix: this.store.transformationMatrix4x4,
          worldOrigin: this.store.worldOrigin,
          screenSize: ensureVec2(this.store.screenSize, [0, 0]),
          curvedWeight: this.config.curvedLinkWeight,
          curvedLinkControlPointDistance: this.config.curvedLinkControlPointDistance,
          curvedLinkSegments: this.config.curvedLinks ? this.config.curvedLinkSegments : 1,
        },
      })
      this.fillSampledLinksFboCommand.setBindings({
        positionsTexture: points.currentPositionTexture,
        exitTexture: points.exitTexture,
      })

      const fillPass = this.device.beginRenderPass({
        framebuffer: this.sampledLinksFbo,
        clearColor: [-1, -1, -1, -1],
      })
      this.fillSampledLinksFboCommand.draw(fillPass)
      fillPass.end()
    }

    const pixels = readPixels(this.device, this.sampledLinksFbo)
    for (let i = 0; i < pixels.length / 4; i++) {
      const index = pixels[i * 4]
      const x = pixels[i * 4 + 1]
      const y = pixels[i * 4 + 2]
      const angle = pixels[i * 4 + 3]

      if (index !== undefined && index >= 0 && x !== undefined && y !== undefined && angle !== undefined) {
        indices.push(Math.round(index))
        positions.push(x, y)
        angles.push(angle)
      }
    }
    return { indices, positions, angles }
  }

  /**
   * Re-renders the screen-space link index buffer ([index, 0, 0, validity] per
   * pixel). Runs only when `isLinkIndexBufferStale` — while the scene is
   * static, hover detection re-reads the existing buffer and never touches the
   * link set.
   */
  public updateLinkIndexBuffer (): void {
    // Before the guard: a footprint change (an image set arriving) reaches here before a draw
    if (this.points) this.getPointSizesTexture(this.points)
    if (!this.isLinkIndexBufferStale) return
    // Self-healing: (re)creates the buffer when missing or the screen resized
    // (no-op unless hovering is enabled).
    this.updateLinkIndexFbo()

    const { config, points, store } = this
    if (!points) return
    if (!points.currentPositionTexture || points.currentPositionTexture.destroyed) return
    if (!points.exitTexture) points.updateExit()
    if (!points.exitTexture || points.exitTexture.destroyed) return
    if (!this.data.linksNumber || !this.store.isLinkHoveringEnabled) return
    if (!this.linkIndexFbo || !this.drawLineUniformStore || !this.linkStatusTexture) return
    if (!this.linkIndexTexture || this.linkIndexTexture.destroyed) return

    // Lazily create the picking command (only needed once hovering is in use). It is always
    // unblended so the index pass writes exact link index values without blending corrupting them.
    this.drawCurvePickingCommand ||= this.createDrawCurveCommand(this.getLinkBlendParameters(false))

    const hasHighlighting = config.highlightedLinkIndices !== undefined

    // Update uniforms for index rendering
    this.drawLineUniformStore.setUniforms({
      drawLineUniforms: {
        transformationMatrix: store.transformationMatrix4x4,
        widthScale: config.linkWidthScale,
        linkArrowsSizeScale: config.linkArrowsSizeScale,
        worldOrigin: store.worldOrigin,
        screenSize: ensureVec2(store.screenSize, [0, 0]),
        linkVisibilityDistanceRange: ensureVec2(config.linkVisibilityDistanceRange, [0, 0]),
        linkVisibilityMinTransparency: config.linkVisibilityMinTransparency,
        linkOpacity: config.linkOpacity,
        greyoutOpacity: config.linkGreyoutOpacity,
        curvedWeight: config.curvedLinkWeight,
        curvedLinkControlPointDistance: config.curvedLinkControlPointDistance,
        curvedLinkSegments: config.curvedLinks ? config.curvedLinkSegments : 1,
        scaleLinksOnZoom: config.scaleLinksOnZoom ? 1 : 0,
        maxPointSize: store.maxPointSize,
        renderMode: 1.0, // Index rendering for picking
        hoveredLinkIndex: store.hoveredLinkIndex ?? -1,
        hoveredLinkWidthIncrease: config.hoveredLinkWidthIncrease,
        isLinkHighlightingActive: hasHighlighting ? 1 : 0,
        linkStatusTextureSize: this.linkStatusTextureSize,
        focusedLinkIndex: config.focusedLinkIndex ?? -1,
        focusedLinkWidthIncrease: config.focusedLinkWidthIncrease,
        transitionProgress: this.transitionProgress,
        animateColors: this.shouldAnimateLinkColors ? 1 : 0,
        animateWidths: this.shouldAnimateLinkWidths ? 1 : 0,
        animatePositions: this.shouldAnimatePositions ? 1 : 0,
        pointDefaultColor: ensureVec4(this.data.defaultRgba, [0, 0, 0, 1]),
        linkDefaultColor: ensureVec4(this.data.linkDefaultRgba, [0, 0, 0, 1]),
        linkDefaultWidth: config.linkDefaultWidth,
        linkColorInterpolateFromEndpoints: config.linkColorInterpolateFromEndpoints ? 1 : 0,
        // Mirrors the visible mode (not this pipeline's own blend state, which is
        // always off): greyed links hidden by unblended rendering must also be
        // absent from the index buffer, and links visible in blended mode pickable.
        linkBlending: config.linkBlending ? 1 : 0,
        pixelRatio: config.pixelRatio,
        ...this.getPointSizeUniforms(),
      },
      drawLineFragmentUniforms: {
        renderMode: 1.0, // Index rendering for picking
        linkDashLength: config.linkDashLength,
        linkDashGap: config.linkDashGap,
        linkColorInterpolateFromEndpoints: config.linkColorInterpolateFromEndpoints ? 1 : 0,
        hoveredLinkIndex: store.hoveredLinkIndex ?? -1,
        hoveredLinkColor: ensureVec4(store.hoveredLinkColor, [-1, -1, -1, -1]),
        // Keep the UBO complete; picking ignores this when renderMode > 0.
        linkBlending: config.linkBlending ? 1 : 0,
      },
    })

    // Update texture bindings dynamically
    this.drawCurvePickingCommand.setBindings(this.getDrawBindings(points))

    // Update instance count
    this.drawCurvePickingCommand.setInstanceCount(this.data.linksNumber ?? 0)

    // Render to index buffer for picking/hover detection
    const indexPass = this.device.beginRenderPass({
      framebuffer: this.linkIndexFbo,
      // Clear framebuffer to transparent black (luma.gl default would be opaque black)
      clearColor: [0, 0, 0, 0],
    })
    this.drawCurvePickingCommand.draw(indexPass)
    indexPass.end()
    this.isLinkIndexBufferStale = false
  }

  /**
   * Synchronous link pick at the current cursor position: refreshes the link
   * index buffer if stale and reads the cursor pixel with a blocking
   * `readPixels`. Reserved for interactions that need the result in the same
   * event (clicks, long-presses) — frame-loop hover uses the async path.
   */
  public pickLinkSync (): number | undefined {
    this.updateLinkIndexBuffer()
    const pixel = this.getCursorPickingPixel()
    if (!pixel || !this.linkIndexFbo || this.linkIndexFbo.destroyed) return undefined
    const pixels = readPixels(this.device, this.linkIndexFbo, pixel.x, pixel.y, 1, 1)
    return resolvePickedLinkIndex(pixels)
  }

  /**
   * Starts an asynchronous link pick at the current cursor position. The
   * result is collected one or more frames later via `takePickLinkResult()` —
   * no GPU→CPU stall. Returns whether the detection was issued (or is
   * structurally impossible): `false` only for the retryable case — the
   * readback slot still occupied — so the caller keeps its trigger armed.
   */
  public requestPickLink (): boolean {
    // Slot still draining a previous pick — retryable; checked before the
    // buffer update so a colliding attempt doesn't pay a full index pass.
    if (this.pickingReadback?.inFlight) return false
    this.updateLinkIndexBuffer()
    if (!this.linkIndexFbo || this.linkIndexFbo.destroyed) return true
    const gl = (this.device as unknown as { gl?: WebGL2RenderingContext }).gl
    const handle = (this.linkIndexFbo as unknown as { handle?: WebGLFramebuffer }).handle
    if (!gl || !handle) return true // non-WebGL backend: the sync path still works

    this.pickingReadback ||= new PickingReadback(gl, 4)
    const pixel = this.getCursorPickingPixel()
    if (!pixel) return true
    return this.pickingReadback.issue(handle, pixel.x, pixel.y, 1, 1)
  }

  /**
   * Drops an in-flight async link pick. Called when the pending result can no
   * longer be trusted: a synchronous pick superseded it, or the link data it
   * was rasterized from was replaced.
   */
  public discardPendingPick (): void {
    this.pickingReadback?.cancel()
  }

  /**
   * Collects the result of a `requestPickLink()` once the GPU finished the
   * copy. Returns `undefined` while nothing is ready, `null` for "no link
   * under the cursor", or the picked link index.
   */
  public takePickLinkResult (): number | null | undefined {
    if (!this.pickingReadback) return undefined
    const pixels = this.pickingReadback.poll()
    if (!pixels) return undefined
    return resolvePickedLinkIndex(pixels) ?? null
  }

  /**
   * A link's width as `draw-curve-line.vert` mixes it at `progress` of a width
   * transition, for consumers outside the GPU (`getLinkWidthByIndex`). Raw source
   * and target widths may both hold NaN ("use the default"), so resolve each before
   * mixing, just as the draw shader does.
   */
  public getAnimatedWidth (index: number, progress: number): number {
    const width = this.data.getResolvedLinkWidth(index)
    const rawSource = this.sourceWidthData?.[index]
    const source = rawSource === undefined || Number.isNaN(rawSource) ? this.config.linkDefaultWidth : rawSource
    return rawSource === undefined ? width : source + (width - source) * progress
  }

  public setTransitionProgress (
    progress: number, animateColors = false, animateWidths = false, animatePositions = false,
    animatePointSizes = false
  ): void {
    // An animating transition changes the rasterized links each frame: widths
    // and positions move the footprints, and color alpha gates pickability
    // (the index pass discards fully transparent fragments). Point sizes move
    // the arrowheads that end on the edge of their target point.
    const movesArrows = animatePointSizes && this.hasArrowsAtTarget
    if (progress !== this.transitionProgress && (animateColors || animateWidths || animatePositions || movesArrows)) {
      this.isLinkIndexBufferStale = true
    }
    this.shouldAnimatePointSizes = animatePointSizes
    this.transitionProgress = progress
    this.shouldAnimateLinkColors = animateColors
    this.shouldAnimateLinkWidths = animateWidths
    this.shouldAnimatePositions = animatePositions
  }

  /**
   * Destruction order matters
   * Models -> Framebuffers -> Textures -> UniformStores -> Buffers
   */
  public destroy (): void {
    // 1. Destroy Models FIRST (they destroy _gpuGeometry if exists, and _uniformStore)
    this.drawCurveCommand?.destroy()
    this.drawCurveCommand = undefined
    this.drawPickingCommand?.destroy()
    this.drawPickingCommand = undefined
    this.drawCurvePickingCommand?.destroy()
    this.drawCurvePickingCommand = undefined
    this.isLinkBlendingActive = undefined
    this.fillSampledLinksFboCommand?.destroy()
    this.fillSampledLinksFboCommand = undefined
    this.pickingReadback?.destroy()
    this.pickingReadback = undefined

    // 2. Destroy Framebuffers (before textures they reference)
    if (this.linkIndexFbo && !this.linkIndexFbo.destroyed) {
      this.linkIndexFbo.destroy()
    }
    this.linkIndexFbo = undefined
    if (this.sampledLinksFbo && !this.sampledLinksFbo.destroyed) {
      this.sampledLinksFbo.destroy()
    }
    this.sampledLinksFbo = undefined

    // 3. Destroy Textures
    if (this.linkIndexTexture && !this.linkIndexTexture.destroyed) {
      this.linkIndexTexture.destroy()
    }
    this.linkIndexTexture = undefined
    if (this.linkStatusTexture && !this.linkStatusTexture.destroyed) {
      this.linkStatusTexture.destroy()
    }
    this.linkStatusTexture = undefined
    this.linkStatusState = undefined
    this.linkStatusTextureSize = 0

    // 4. Destroy UniformStores (Models already destroyed their managed uniform buffers)
    this.drawLineUniformStore?.destroy()
    this.drawLineUniformStore = undefined
    this.fillSampledLinksUniformStore?.destroy()
    this.fillSampledLinksUniformStore = undefined

    // 5. Destroy Buffers (passed via attributes - NOT owned by Models, must destroy manually)
    if (this.pointABuffer && !this.pointABuffer.destroyed) {
      this.pointABuffer.destroy()
    }
    this.pointABuffer = undefined
    if (this.pointBBuffer && !this.pointBBuffer.destroyed) {
      this.pointBBuffer.destroy()
    }
    this.pointBBuffer = undefined
    if (this.sourceColorBuffer && !this.sourceColorBuffer.destroyed) {
      this.sourceColorBuffer.destroy()
    }
    this.sourceColorBuffer = undefined
    if (this.targetColorBuffer && !this.targetColorBuffer.destroyed) {
      this.targetColorBuffer.destroy()
    }
    this.targetColorBuffer = undefined
    this.previousColorData = undefined
    if (this.sourceWidthBuffer && !this.sourceWidthBuffer.destroyed) {
      this.sourceWidthBuffer.destroy()
    }
    this.sourceWidthBuffer = undefined
    if (this.targetWidthBuffer && !this.targetWidthBuffer.destroyed) {
      this.targetWidthBuffer.destroy()
    }
    this.targetWidthBuffer = undefined
    this.previousWidthData = undefined
    this.sourceWidthData = undefined
    if (this.arrowBuffer && !this.arrowBuffer.destroyed) {
      this.arrowBuffer.destroy()
    }
    this.arrowBuffer = undefined
    if (this.linkStyleBuffer && !this.linkStyleBuffer.destroyed) {
      this.linkStyleBuffer.destroy()
    }
    this.linkStyleBuffer = undefined
    if (this.arrowPositionBuffer && !this.arrowPositionBuffer.destroyed) {
      this.arrowPositionBuffer.destroy()
    }
    this.arrowPositionBuffer = undefined
    if (this.curveLineBuffer && !this.curveLineBuffer.destroyed) {
      this.curveLineBuffer.destroy()
    }
    this.curveLineBuffer = undefined
    if (this.linkIndexBuffer && !this.linkIndexBuffer.destroyed) {
      this.linkIndexBuffer.destroy()
    }
    this.linkIndexBuffer = undefined
  }

  /**
   * The cursor pixel in the link index buffer (1:1 with the screen in CSS px;
   * `screenMousePosition` is already bottom-left-origin, matching the
   * framebuffer orientation), or `undefined` while the buffer or screen size
   * is unknown. Matches the old lookup shader: `floor(mouse / screen * size)`.
   */
  private getCursorPickingPixel (): { x: number; y: number } | undefined {
    if (!this.linkIndexFbo || this.linkIndexFbo.destroyed) return undefined
    const [screenWidth, screenHeight] = this.store.screenSize
    if (!screenWidth || !screenHeight) return undefined
    const x = Math.floor(this.store.screenMousePosition[0]! * (this.linkIndexFbo.width / screenWidth))
    const y = Math.floor(this.store.screenMousePosition[1]! * (this.linkIndexFbo.height / screenHeight))
    return {
      x: Math.min(Math.max(x, 0), this.linkIndexFbo.width - 1),
      y: Math.min(Math.max(y, 0), this.linkIndexFbo.height - 1),
    }
  }

  private createDrawCurveCommand (parameters: RenderPipelineParameters): Model {
    if (!this.drawLineUniformStore) {
      throw new Error('Draw line uniforms must be initialized before creating link draw commands')
    }
    return new Model(this.device, {
      vs: drawLineVert,
      fs: drawLineFrag,
      modules: [conicParametricCurveModule, pickingColorModule, pointSizeModule, exitRampModule],
      topology: 'triangle-strip',
      vertexCount: this.curveLineGeometry?.length ?? 0,
      attributes: this.getDrawCurveCommandAttributes(),
      bufferLayout: [
        { name: 'position', format: 'float32x2' },
        { name: 'pointA', format: 'float32x2', stepMode: 'instance' },
        { name: 'pointB', format: 'float32x2', stepMode: 'instance' },
        { name: 'sourceColor', format: 'float32x4', stepMode: 'instance' },
        { name: 'targetColor', format: 'float32x4', stepMode: 'instance' },
        { name: 'sourceWidth', format: 'float32', stepMode: 'instance' },
        { name: 'targetWidth', format: 'float32', stepMode: 'instance' },
        { name: 'arrow', format: 'float32', stepMode: 'instance' },
        { name: 'linkIndices', format: 'float32', stepMode: 'instance' },
        { name: 'linkStyle', format: 'float32', stepMode: 'instance' },
        { name: 'arrowPosition', format: 'float32', stepMode: 'instance' },
      ],
      // The exit-default color channel (variables.ts) reaches the shader as a #define,
      // like in the Points draw command.
      defines: {
        USE_UNIFORM_BUFFERS: true,
        EXIT_DEFAULT_COLOR_CHANNEL: glslFloatLiteral(EXIT_DEFAULT_COLOR_CHANNEL),
        EXIT_DEFAULT_SIZE: glslFloatLiteral(EXIT_DEFAULT_SIZE),
        EDGE_RAMP_PX: glslFloatLiteral(EDGE_RAMP_PX),
      } as unknown as Record<string, boolean>,
      bindings: {
        drawLineUniforms: this.drawLineUniformStore.getManagedUniformBuffer('drawLineUniforms'),
        drawLineFragmentUniforms: this.drawLineUniformStore.getManagedUniformBuffer('drawLineFragmentUniforms'),
      },
      parameters,
    })
  }

  private getDrawCurveCommandAttributes (): DrawCurveCommandAttributes {
    const attributes: DrawCurveCommandAttributes = {}
    if (this.curveLineBuffer) attributes.position = this.curveLineBuffer
    if (this.pointABuffer) attributes.pointA = this.pointABuffer
    if (this.pointBBuffer) attributes.pointB = this.pointBBuffer
    if (this.sourceColorBuffer) attributes.sourceColor = this.sourceColorBuffer
    if (this.targetColorBuffer) attributes.targetColor = this.targetColorBuffer
    if (this.sourceWidthBuffer) attributes.sourceWidth = this.sourceWidthBuffer
    if (this.targetWidthBuffer) attributes.targetWidth = this.targetWidthBuffer
    if (this.arrowBuffer) attributes.arrow = this.arrowBuffer
    if (this.linkIndexBuffer) attributes.linkIndices = this.linkIndexBuffer
    if (this.linkStyleBuffer) attributes.linkStyle = this.linkStyleBuffer
    if (this.arrowPositionBuffer) attributes.arrowPosition = this.arrowPositionBuffer
    return attributes
  }

  private setDrawCurveCommandAttributes (attributes: DrawCurveCommandAttributes): void {
    this.drawCurveCommand?.setAttributes(attributes)
    this.drawCurvePickingCommand?.setAttributes(attributes)
  }

  /**
   * Builds the render pipeline parameters for the link draw commands.
   * Visible rendering follows `linkBlending`; picking passes `false`.
   * With `blend` enabled, uses standard source-over alpha blending; with it disabled,
   * fragments overwrite the framebuffer directly (no read-modify-write of the
   * destination pixel): links render opaque, the shaders hide greyed-out links and
   * discard fully transparent fragments (dash gaps), keyed on the `linkBlending`
   * uniform — which is why the picking command, unblended by construction, still
   * receives the visible mode's flag value.
   */
  private getLinkBlendParameters (blend: boolean): RenderPipelineParameters {
    const base: RenderPipelineParameters = {
      ...BASE_PIPELINE_PARAMETERS,
      cullMode: 'back',
    }
    if (!blend) return { ...base, blend: false }
    return {
      ...base,
      blend: true,
      blendColorOperation: 'add',
      blendColorSrcFactor: 'src-alpha',
      blendColorDstFactor: 'one-minus-src-alpha',
      blendAlphaOperation: 'add',
      blendAlphaSrcFactor: 'one',
      blendAlphaDstFactor: 'one-minus-src-alpha',
    }
  }

  // Creates a 1×1 placeholder texture for the linkStatus sampler if none exists.
  // luma.gl silently skips the draw call when any declared sampler is unbound,
  // so this ensures a valid binding is always available. The shader won't sample
  // the placeholder — the isLinkHighlightingActive uniform guards that branch.
  private ensureLinkStatusPlaceholder (): void {
    if (this.linkStatusTexture && !this.linkStatusTexture.destroyed) return
    this.linkStatusTexture = this.device.createTexture({
      width: 1,
      height: 1,
      format: 'rgba32float',
      usage: Texture.SAMPLE | Texture.RENDER | Texture.COPY_DST,
      data: new Float32Array(4).fill(0),
    })
    this.linkStatusTextureSize = 0
  }

  /** The uniforms every links draw shares — the visible pass and the host picking pass. */
  private getDrawUniforms (): Parameters<NonNullable<typeof this.drawLineUniformStore>['setUniforms']>[0] {
    const { config, store } = this
    const hasHighlighting = config.highlightedLinkIndices !== undefined
    // One hovered link is drawn: a host's, when it set one, else the pointer's
    const hoveredLinkIndex = store.hostHoveredLinkIndex ?? store.hoveredLinkIndex ?? -1
    return {
      drawLineUniforms: {
        transformationMatrix: store.transformationMatrix4x4,
        widthScale: config.linkWidthScale,
        linkArrowsSizeScale: config.linkArrowsSizeScale,
        worldOrigin: store.worldOrigin,
        screenSize: ensureVec2(store.screenSize, [0, 0]),
        linkVisibilityDistanceRange: ensureVec2(config.linkVisibilityDistanceRange, [0, 0]),
        linkVisibilityMinTransparency: config.linkVisibilityMinTransparency,
        linkOpacity: config.linkOpacity,
        greyoutOpacity: config.linkGreyoutOpacity,
        curvedWeight: config.curvedLinkWeight,
        curvedLinkControlPointDistance: config.curvedLinkControlPointDistance,
        curvedLinkSegments: config.curvedLinks ? config.curvedLinkSegments : 1,
        scaleLinksOnZoom: config.scaleLinksOnZoom ? 1 : 0,
        maxPointSize: store.maxPointSize,
        renderMode: 0.0, // Normal rendering
        hoveredLinkIndex,
        hoveredLinkWidthIncrease: config.hoveredLinkWidthIncrease,
        isLinkHighlightingActive: hasHighlighting ? 1 : 0,
        linkStatusTextureSize: this.linkStatusTextureSize,
        focusedLinkIndex: config.focusedLinkIndex ?? -1,
        focusedLinkWidthIncrease: config.focusedLinkWidthIncrease,
        transitionProgress: this.transitionProgress,
        animateColors: this.shouldAnimateLinkColors ? 1 : 0,
        animateWidths: this.shouldAnimateLinkWidths ? 1 : 0,
        animatePositions: this.shouldAnimatePositions ? 1 : 0,
        // Cached parse — draw() runs per frame, so no color-string parsing here.
        pointDefaultColor: ensureVec4(this.data.defaultRgba, [0, 0, 0, 1]),
        linkDefaultColor: ensureVec4(this.data.linkDefaultRgba, [0, 0, 0, 1]),
        linkDefaultWidth: config.linkDefaultWidth,
        linkColorInterpolateFromEndpoints: config.linkColorInterpolateFromEndpoints ? 1 : 0,
        linkBlending: config.linkBlending ? 1 : 0,
        pixelRatio: config.pixelRatio,
        ...this.getPointSizeUniforms(),
      },
      drawLineFragmentUniforms: {
        renderMode: 0.0, // Normal rendering
        linkDashLength: config.linkDashLength,
        linkDashGap: config.linkDashGap,
        linkColorInterpolateFromEndpoints: config.linkColorInterpolateFromEndpoints ? 1 : 0,
        hoveredLinkIndex,
        hoveredLinkColor: ensureVec4(store.hoveredLinkColor, [-1, -1, -1, -1]),
        linkBlending: config.linkBlending ? 1 : 0,
      },
    }
  }

  /** The textures every links draw samples. */
  /**
   * What the vertex shader needs to work out the size a point is drawn at, for the
   * arrowheads that end on the edge of their target point.
   */
  private getPointSizeUniforms (): { pointSizeScale: number; scalePointsOnZoom: number; pointDefaultSize: number; animatePointSizes: number } {
    const { config } = this
    return {
      pointSizeScale: config.pointSizeScale,
      scalePointsOnZoom: config.scalePointsOnZoom ? 1 : 0,
      pointDefaultSize: config.pointDefaultSize,
      animatePointSizes: this.shouldAnimatePointSizes ? 1 : 0,
    }
  }

  /**
   * Per-point sizes, only while some link has its arrowhead at the target point. Marks the
   * link index buffer stale when the sizes changed, and with them where those arrowheads end.
   */
  private getPointSizesTexture (points: Points): Texture | undefined {
    if (!this.hasArrowsAtTarget) return undefined
    const texture = points.getDrawnSizeTexture()
    if (points.drawnSizeVersion !== this.drawnSizeVersion) {
      this.drawnSizeVersion = points.drawnSizeVersion
      this.isLinkIndexBufferStale = true
    }
    return texture
  }

  private getDrawBindings (points: Points): Record<string, Texture> {
    return {
      // Otherwise a stand-in the shader never samples: it reads the texture only for a link
      // with an arrowhead at its target point.
      pointSizesTexture: this.getPointSizesTexture(points) ?? points.currentPositionTexture,
      positionsTexture: points.currentPositionTexture,
      linkStatus: this.linkStatusTexture,
      exitTexture: points.exitTexture,
      // Endpoint colors for gradient links. The sampler must always have a valid texture
      // bound, but the stand-in is never sampled: with the gradient off the vertex shader
      // skips the fetches, and with it on Points.updateColor() has built the real texture
      // (initial create runs it before the first draw; runtime toggles go through
      // updateStateFromConfig, which re-runs it on the flag change).
      pointColorsTexture: points.pointColorsTexture ?? points.currentPositionTexture,
    } as Record<string, Texture>
  }
}
