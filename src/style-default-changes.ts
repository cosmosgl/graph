import type { GraphConfigInterface } from '@/graph/config'

export enum StyleDefaultChange {
  PointShape = 1,
  LinkStyle = 2,
  LinkArrows = 4,
}

/** Compare stored defaults so numeric enum strings can activate queued overrides. */
export function getStyleDefaultChanges (
  previous: GraphConfigInterface, current: GraphConfigInterface, arrowOverrides: boolean[] | undefined
): number {
  let changes = 0
  if (previous.pointDefaultShape !== current.pointDefaultShape) changes |= StyleDefaultChange.PointShape
  if (previous.linkDefaultStyle !== current.linkDefaultStyle) changes |= StyleDefaultChange.LinkStyle
  const visibilityChanged = !arrowOverrides && previous.linkDefaultArrows !== current.linkDefaultArrows
  const placementChanged = (arrowOverrides || current.linkDefaultArrows) &&
    previous.linkDefaultArrowPosition !== current.linkDefaultArrowPosition
  if (visibilityChanged || placementChanged) changes |= StyleDefaultChange.LinkArrows
  return changes
}
