# Link arrowheads at the target point

**Date:** 2026-12-09
**PR:** [#314](https://github.com/cosmosgl/graph/pull/314)

## Why

A link's arrowhead was always drawn on the link's midpoint. That reads well in a dense
graph, where the ends of a link are crowded, but a diagram of directed relations expects
the usual arrow: the head at the node it points to. The head could not simply move to the
end of the link, because the link ends at the target point's centre and the point is drawn
over it.

## What changed

`linkDefaultArrowPosition` (`'midpoint'` by default, or `'target'`) says where the
arrowhead sits on every link that has an arrow. `setLinkArrowPositions(Float32Array)`
overrides it per link with `LinkArrowPosition.Midpoint` / `LinkArrowPosition.Target`,
the same default-plus-per-link pattern as `linkDefaultStyle` / `setLinkStyles`; invalid
values fall back to the default. Whether a link has an arrow at all stays with
`linkDefaultArrows` / `setLinkArrows`, so one graph can mix undirected links, midpoint
arrows and target arrows.

```ts
graph.setConfigPartial({ linkDefaultArrows: true, linkDefaultArrowPosition: 'target' })
// or per link
graph.setLinkArrowPositions(new Float32Array([LinkArrowPosition.Midpoint, LinkArrowPosition.Target]))
```

With `Target`, the tip of the arrowhead lies on the edge of the target point's circle and
the link ends there. The link vertex shader works out the radius by the point draw's own
rule (the shared `pointSize` and `exitRamp` shader modules): per-point size, `pointSizeScale`,
`scalePointsOnZoom`, the hardware cap, a size transition and the enter/exit fade. The tip
therefore stays on the edge at every zoom level and while sizes animate. On a curved link
the tip is where the straight pieces the curve is drawn with last enter the circle, so it
touches the edge at every `curvedLinkSegments`; a straight link uses the closed form. The index pass and the host picking pass
draw the same geometry.

## Tradeoffs

- The link shader has no per-point size attribute, so `Points` mirrors the sizes into a
  texture (source size, target size, image size). It is built only while some link asks
  for an arrowhead at its target; a graph without one allocates nothing and its shader
  takes the old path.
- The circle is the one a point of that size fills. Shapes other than the circle are
  drawn inside it, so the tip can stand slightly off a square's side or a star's notch.
  A point with an image uses the larger of the point and the image. The outline ring of
  `outlinedPointIndices` is drawn outside the circle and can cover the tip.
- A curved arrowhead costs a few curve evaluations per vertex, at most two per segment,
  paid only by links with an arrowhead at their target.

## Example

`src/stories/links/arrow-position` (Storybook: Examples / Links / Arrow Position) — three
links side by side: no arrow, the arrowhead on the midpoint, the arrowhead at the target
point.
