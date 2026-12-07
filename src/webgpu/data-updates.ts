import { PositionTransition, type PreparedPositionTransition } from '@/graph/webgpu/position-transition'
import type { AnimatedLinkChannels, AnimatedPointChannels, GraphRenderer } from '@/graph/webgpu/renderer'
import type { GraphSimulation } from '@/graph/webgpu/simulation'

export type WebGPUDataChanges = {
  pointColors: boolean;
  pointSizes: boolean;
  pointStrokeColors: boolean;
  pointStrokeWidths: boolean;
  pointRingColors: boolean;
  pointShapes: boolean;
  pointImageIndices: boolean;
  pointImageSizes: boolean;
  pointRenderOrder: boolean;
  linkColors: boolean;
  linkWidths: boolean;
  linkArrows: boolean;
  linkStyles: boolean;
}

export type WebGPUStyleAnimation = {
  animatePointChannels?: AnimatedPointChannels;
  animateLinkChannels?: AnimatedLinkChannels;
  previousProgress: number;
  continueTransition: boolean;
  dropPointTransition: boolean;
  dropLinkTransition: boolean;
}

type DataUpdateOptions = {
  simulation: GraphSimulation;
  renderer: GraphRenderer;
  changes: WebGPUDataChanges;
  styleAnimation: WebGPUStyleAnimation;
  animatePositions: boolean;
  positionTransition?: PositionTransition;
  alpha?: number;
  isRender: boolean;
  onStylesPrepared: (source: object | undefined) => void;
}

/** Resolve the pending model and prepare the renderer before the simulation publishes it. */
export function applyWebGPUDataUpdates ({
  simulation, renderer, changes, styleAnimation, animatePositions, positionTransition, alpha, isRender, onStylesPrepared,
}: DataUpdateOptions): { position?: PreparedPositionTransition; pointSizesUpdated: boolean } {
  const invalidation = renderer.takePackedStyleInvalidation()
  const canUpdateChannels = isRender && !invalidation.points && !changes.pointRenderOrder
  const pointChannels = {
    colors: changes.pointColors,
    sizes: changes.pointSizes,
    strokeColors: changes.pointStrokeColors,
    strokeWidths: changes.pointStrokeWidths,
    ringColors: changes.pointRingColors,
  }
  const pointStyleChanged = pointChannels.colors || pointChannels.sizes || pointChannels.strokeColors || pointChannels.strokeWidths || pointChannels.ringColors
  const otherPointEdits = changes.pointShapes || changes.pointImageIndices
  const otherLinkEdits = changes.linkArrows || changes.linkStyles || invalidation.links
  const canUpdateLinksOnly = canUpdateChannels && !pointStyleChanged && !otherPointEdits && !changes.pointImageSizes
  const linkTopologyOnly = canUpdateLinksOnly && simulation.hasOnlyLinkTopologyUpdate
  let linkChannel: 'colors' | 'widths' | undefined
  if (canUpdateLinksOnly && !linkTopologyOnly && !otherLinkEdits && changes.linkColors !== changes.linkWidths) {
    linkChannel = changes.linkWidths ? 'widths' : 'colors'
  }
  const pointStylesOnly = canUpdateChannels && pointStyleChanged && !otherPointEdits &&
    (!changes.pointImageSizes || pointChannels.sizes) && !otherLinkEdits && !changes.linkColors && !changes.linkWidths

  const { data } = simulation
  const pointCount = Math.floor((data.inputPointPositions?.length ?? 0) / 2)
  const linkCount = Math.floor((data.inputLinks?.length ?? 0) / 2)
  const from = animatePositions ? simulation.getPointPositionBuffer() : undefined
  const { animatePointChannels, animateLinkChannels, previousProgress } = styleAnimation
  const animate = !!(animatePointChannels || animateLinkChannels)
  let position: PreparedPositionTransition | undefined
  let pointSizesUpdated = false
  try {
    renderer.withStyleCapacityCheck(pointCount, linkCount, !!animatePointChannels && previousProgress < 1, prepare => {
      const uploadStyles = (pointsOnly: boolean, linkStyle?: 'colors' | 'widths'): void => {
        renderer.update({
          ...styleAnimation,
          linkTopologyOnly,
          linkWidthsOnly: linkStyle === 'widths',
          linkColorsOnly: linkStyle === 'colors',
          pointChannels: pointsOnly ? pointChannels : undefined,
          animate,
        }, linkTopologyOnly || linkStyle ? undefined : prepare?.(pointsOnly))
        // The simulation may synchronously cancel a pan and reenter Graph after publishing.
        if (animate) onStylesPrepared(renderer.styleTransitionSource)
      }
      if (linkChannel) {
        const uploadLinkStyles = (): void => { if (data.linksNumber) uploadStyles(false, linkChannel) }
        const applied = linkChannel === 'widths'
          ? simulation.applyLinkWidthUpdate(alpha, uploadLinkStyles)
          : simulation.applyLinkColorUpdate(alpha, uploadLinkStyles)
        if (applied) return
      }
      if (pointStylesOnly && simulation.applyPointStyleChannels(pointChannels, alpha, () => uploadStyles(true))) {
        pointSizesUpdated = pointChannels.sizes
        return
      }
      simulation.applyValidatedData(alpha, (scales, packedPositions) => {
        if (from && packedPositions && data.pointPositions) {
          position = PositionTransition.prepare(positionTransition, from, packedPositions, data.pointPositions, scales)
        }
        uploadStyles(false)
      })
    })
    return { position, pointSizesUpdated }
  } catch (error) {
    position?.discard()
    renderer.invalidatePackedPointStyles()
    throw error
  }
}
