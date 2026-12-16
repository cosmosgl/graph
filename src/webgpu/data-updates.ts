import { PositionTransition, type PreparedPositionTransition } from './position-transition'
import type { GraphRenderer, WebGPUStyleAnimation } from './renderer'
import type { GraphSimulation, LinkStyleUpdate } from './simulation'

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
}: DataUpdateOptions): PreparedPositionTransition | undefined {
  const invalidation = renderer.takePackedStyleInvalidation()
  const canUpdateChannels = isRender && !invalidation.points && !changes.pointRenderOrder && !changes.pointImageIndices
  const pointChannels = {
    colors: changes.pointColors,
    sizes: changes.pointSizes,
    strokeColors: changes.pointStrokeColors,
    strokeWidths: changes.pointStrokeWidths,
    ringColors: changes.pointRingColors,
    shapes: changes.pointShapes,
  }
  const pointStyleChanged = pointChannels.colors || pointChannels.sizes || pointChannels.strokeColors ||
    pointChannels.strokeWidths || pointChannels.ringColors || pointChannels.shapes
  const otherLinkEdits = changes.linkArrows || changes.linkStyles || invalidation.links
  const canReusePoints = canUpdateChannels && !pointStyleChanged && !changes.pointImageSizes
  const linkTopologyOnly = canReusePoints && simulation.hasOnlyLinkTopologyUpdate
  let linkStyle: LinkStyleUpdate | undefined
  if (canReusePoints && !linkTopologyOnly && !otherLinkEdits) {
    if (changes.linkColors) linkStyle = changes.linkWidths ? 'both' : 'colors'
    else if (changes.linkWidths) linkStyle = 'widths'
    else if (!simulation.hasPendingData) {
      if (alpha !== undefined) simulation.store.alpha = alpha
      return undefined
    }
  }
  const pointStylesOnly = canUpdateChannels && pointStyleChanged &&
    (!changes.pointImageSizes || pointChannels.sizes) && !otherLinkEdits && !changes.linkColors && !changes.linkWidths

  const { data } = simulation
  const pointCount = Math.floor((data.inputPointPositions?.length ?? 0) / 2)
  const linkCount = Math.floor((data.inputLinks?.length ?? 0) / 2)
  const from = animatePositions ? simulation.getPointPositionBuffer() : undefined
  const { animatePointChannels, animateLinkChannels, previousProgress } = styleAnimation
  let position: PreparedPositionTransition | undefined
  try {
    renderer.withStyleCapacityCheck(pointCount, linkCount, !!animatePointChannels && previousProgress < 1, prepare => {
      const uploadStyles = (pointsOnly: boolean, channel?: LinkStyleUpdate): void => {
        const linkUpdate = linkTopologyOnly || channel === 'both' ? 'records' : channel
        renderer.update({
          ...styleAnimation,
          linkUpdate,
          pointChannels: pointsOnly ? pointChannels : undefined,
        }, linkUpdate ? undefined : prepare?.(pointsOnly))
        // The simulation may synchronously cancel a pan and reenter Graph after publishing.
        if (animatePointChannels || animateLinkChannels) onStylesPrepared(renderer.styleTransitionSource)
      }
      if (linkStyle) {
        const uploadLinkStyles = (): void => { if (data.linksNumber) uploadStyles(false, linkStyle) }
        if (simulation.applyLinkStyleUpdate(linkStyle, alpha, uploadLinkStyles)) return
      }
      if (pointStylesOnly && simulation.applyPointStyleChannels(pointChannels, alpha, () => uploadStyles(true))) {
        if (pointChannels.sizes || pointChannels.shapes) renderer.invalidateAreaFootprints()
        return
      }
      simulation.applyValidatedData(alpha, (scales, packedPositions) => {
        if (from && packedPositions && data.pointPositions) {
          position = PositionTransition.prepare(positionTransition, from, packedPositions, data.pointPositions, scales)
        }
        uploadStyles(false)
      }, linkTopologyOnly)
    })
    return position
  } catch (error) {
    position?.discard()
    renderer.restorePackedStyleInvalidation(invalidation.defaults)
    throw error
  }
}
