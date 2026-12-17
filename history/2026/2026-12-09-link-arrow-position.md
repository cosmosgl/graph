# Link arrowheads at the target point

**Date:** 2026-12-09
**PR:** [#314](https://github.com/cosmosgl/graph/pull/314)

## Why

A link's arrowhead was always drawn on the link's midpoint. That reads well in a dense
graph, where the ends of a link are crowded, but a diagram of directed relations expects
the arrowhead at the node it points to. The head could not simply move to the
end of the link, because the link ends at the target point's centre and the point is drawn
over it.

## What changed

`linkDefaultArrowPosition` (`'midpoint'` by default, or `'target'`) says where the
arrowhead sits on every link that has an arrow. `setLinkArrowPositions(Float32Array)`
overrides it per link with `LinkArrowPosition.Midpoint` / `LinkArrowPosition.Target`.
Invalid values fall back to the default. Whether a link has an arrow at all stays with
`linkDefaultArrows` / `setLinkArrows`, so one graph can mix undirected links, midpoint
arrows and target arrows.

```ts
graph.setConfigPartial({ linkDefaultArrows: true, linkDefaultArrowPosition: 'target' })
// or per link
graph.setLinkArrowPositions(new Float32Array([LinkArrowPosition.Midpoint, LinkArrowPosition.Target]))
```

At a square's side the old circular estimate left a gap. At a corner that same
estimate could put the head under the point. Straight links now meet the
shape's edge along the incoming direction, using the same geometry as
the point shader. The visible draw and both picking passes agree.

An inset stroke leaves the shape's outer edge in place. Outline, focus and
hover rings draw over the link. Anchoring to a ring would move every
incoming arrow when the pointer passed over a point, especially at the
deep notches of a star. A ring can therefore cover part of the arrowhead.

## Tradeoffs

- Visibility and placement share one GPU attribute. A disabled arrow keeps
  its configured position. To avoid another copy per link, the graph retains
  the caller's arrays by reference. Replacement arrays stay pending until
  the next data update. In-place edits can be visible sooner, so callers
  who need isolated edits use independent arrays.
- `GraphData.linkArrows` caches numeric flags on first read for existing
  callers. It is no longer assignable. Treat the array as read-only and use
  `setLinkArrows()` to change visibility. Rendering reads the applied boolean
  flags directly, so only readers of the numeric array pay for it.
- Only enabled target arrows need the extra shader code or point-size texture.
  The spare texture channel holds the target shape. Switching
  back releases the texture and keeps the compiled models for reuse.
- The line and its arrow share one segment count, rounded up when the
  geometry is built. Otherwise a fractional count can make the arrow
  search stop before the source and hide the entire link.
- Curves normally use the radius along the final rendered segment. Near
  a corner that estimate can cover the source even though the link is
  visible. In that case the shader checks the edge toward the source.
  If both ends are inside, it checks whether the curve's vertices reach
  outside. The tip and base still take one walk along the curve. Tight
  curves can leave a gap or overlap the point, and a single segment can
  cross a notch between two vertices inside a star or cross.
- The search still runs per vertex. Keeping placement in the vertex shader
  avoids another draw and a separate per-link cache to refresh as points move.

## Example

`src/stories/links/arrow-position` (Examples / Links / Arrow Position) shows
an undirected link, a midpoint arrow and target arrows on a circle and
a diamond. The last two rows compare the same diamond with and without
a stroke and outline ring.
