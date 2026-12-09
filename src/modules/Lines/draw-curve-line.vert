#version 300 es
#ifdef GL_ES
precision highp float;
#endif

in vec2 position, pointA, pointB;
in vec4 sourceColor;
in vec4 targetColor;
in float sourceWidth;
in float targetWidth;
in float arrow;
in float linkIndices;
in float linkStyle;
in float arrowPosition;

uniform highp sampler2D positionsTexture;
uniform highp sampler2D linkStatus;
uniform highp sampler2D exitTexture;
uniform highp sampler2D pointColorsTexture;
uniform highp sampler2D pointSizesTexture;

#ifdef USE_UNIFORM_BUFFERS
layout(std140) uniform drawLineUniforms {
  mat4 transformationMatrix;
  float widthScale;
  float linkArrowsSizeScale;
  vec2 worldOrigin;
  vec2 screenSize;
  vec2 linkVisibilityDistanceRange;
  float linkVisibilityMinTransparency;
  float linkOpacity;
  float greyoutOpacity;
  float curvedWeight;
  float curvedLinkControlPointDistance;
  float curvedLinkSegments;
  float scaleLinksOnZoom;
  float maxPointSize;
  float renderMode;
  float hoveredLinkIndex;
  float hoveredLinkWidthIncrease;
  float isLinkHighlightingActive;
  float linkStatusTextureSize;
  float focusedLinkIndex;
  float focusedLinkWidthIncrease;
  float transitionProgress;
  float animateColors;
  float animateWidths;
  float animatePositions;
  vec4 pointDefaultColor;
  vec4 linkDefaultColor;
  float linkDefaultWidth;
  float linkColorInterpolateFromEndpoints;
  float linkBlending;
  float pixelRatio;
  float pointSizeScale;
  float scalePointsOnZoom;
  float pointDefaultSize;
  float animatePointSizes;
} drawLine;

#define transformationMatrix drawLine.transformationMatrix
#define widthScale drawLine.widthScale
#define linkArrowsSizeScale drawLine.linkArrowsSizeScale
#define worldOrigin drawLine.worldOrigin
#define screenSize drawLine.screenSize
#define linkVisibilityDistanceRange drawLine.linkVisibilityDistanceRange
#define linkVisibilityMinTransparency drawLine.linkVisibilityMinTransparency
#define linkOpacity drawLine.linkOpacity
#define greyoutOpacity drawLine.greyoutOpacity
#define curvedWeight drawLine.curvedWeight
#define curvedLinkControlPointDistance drawLine.curvedLinkControlPointDistance
#define curvedLinkSegments drawLine.curvedLinkSegments
#define scaleLinksOnZoom drawLine.scaleLinksOnZoom
#define maxPointSize drawLine.maxPointSize
#define renderMode drawLine.renderMode
#define hoveredLinkIndex drawLine.hoveredLinkIndex
#define hoveredLinkWidthIncrease drawLine.hoveredLinkWidthIncrease
#define isLinkHighlightingActive drawLine.isLinkHighlightingActive
#define linkStatusTextureSize drawLine.linkStatusTextureSize
#define focusedLinkIndex drawLine.focusedLinkIndex
#define focusedLinkWidthIncrease drawLine.focusedLinkWidthIncrease
#define transitionProgress drawLine.transitionProgress
#define animateColors drawLine.animateColors
#define animateWidths drawLine.animateWidths
#define animatePositions drawLine.animatePositions
#define pointDefaultColor drawLine.pointDefaultColor
#define linkDefaultColor drawLine.linkDefaultColor
#define linkDefaultWidth drawLine.linkDefaultWidth
#define linkColorInterpolateFromEndpoints drawLine.linkColorInterpolateFromEndpoints
#define linkBlending drawLine.linkBlending
#define pixelRatio drawLine.pixelRatio
#define pointSizeScale drawLine.pointSizeScale
#define scalePointsOnZoom drawLine.scalePointsOnZoom
#define pointDefaultSize drawLine.pointDefaultSize
#define animatePointSizes drawLine.animatePointSizes
#else
uniform mat3 transformationMatrix;
uniform float widthScale;
uniform float linkArrowsSizeScale;
uniform vec2 worldOrigin;
uniform vec2 screenSize;
uniform vec2 linkVisibilityDistanceRange;
uniform float linkVisibilityMinTransparency;
uniform float linkOpacity;
uniform float greyoutOpacity;
uniform float curvedWeight;
uniform float curvedLinkControlPointDistance;
uniform float curvedLinkSegments;
uniform bool scaleLinksOnZoom;
uniform float maxPointSize;
// renderMode: 0.0 = normal rendering, 1.0 = index buffer rendering for picking
uniform float renderMode;
uniform float hoveredLinkIndex;
uniform float hoveredLinkWidthIncrease;
uniform float isLinkHighlightingActive;
uniform float linkStatusTextureSize;
uniform float focusedLinkIndex;
uniform float focusedLinkWidthIncrease;
uniform float transitionProgress;
uniform float animateColors;
uniform float animateWidths;
uniform float animatePositions;
uniform vec4 pointDefaultColor;
uniform vec4 linkDefaultColor;
uniform float linkDefaultWidth;
uniform float linkColorInterpolateFromEndpoints;
uniform float linkBlending;
uniform float pixelRatio;
uniform float pointSizeScale;
uniform float scalePointsOnZoom;
uniform float pointDefaultSize;
uniform float animatePointSizes;
#endif

out vec4 rgbaColor;
out vec2 pos;
out float arrowLength;
out float useArrow;
out float smoothing;
out float arrowWidthFactor;
out float linkIndex;
// Per-instance constants (no per-vertex variation), so `flat` skips interpolation.
flat out float vLinkStyle;
flat out float vLinkDashSpan;
flat out float vLinkDashWidth;
flat out vec4 vEndpointColorA;
flat out vec4 vEndpointColorB;
// 1.0 when the arrowhead ends on the edge of the target point, 0.0 when it sits on the midpoint.
flat out float vArrowAtTarget;
// Where the tip of such an arrowhead is, as the curve parameter (pos.x). The link ends there.
flat out float vArrowTip;

// LinkArrowPosition enum value (must match `LinkArrowPosition` in modules/GraphData). Compared
// with exact equality: the CPU sanitizer guarantees exact integers.
const float LINK_ARROW_POSITION_TARGET = 1.0;

float map(float value, float min1, float max1, float min2, float max2) {
  return min2 + (value - min1) * (max2 - min2) / (max1 - min1);
}

// Resolves NaN color channels the way the point draw shader does: NaN means "use the
// default" — the config default, blended toward the exit default as the endpoint fades
// out. Mirrors resolveColor in draw-points.vert.
vec4 resolveColor(vec4 color, float exit) {
  vec4 defaultColor = mix(pointDefaultColor, vec4(EXIT_DEFAULT_COLOR_CHANNEL), exit);
  return mix(color, defaultColor, isnan(color));
}

float calculateLinkWidth(float width) {
  float linkWidth;
  if (scaleLinksOnZoom > 0.0) {
    // Use original width if links should scale with zoom
    linkWidth = width;
  } else {
    // Adjust width based on zoom level to maintain visual size
    linkWidth = width / transformationMatrix[0][0];
    // Apply a non-linear scaling to avoid extreme widths
    linkWidth *= min(5.0, max(1.0, transformationMatrix[0][0] * 0.01));
  }
  // Limit link width based on whether it has an arrow
  if (useArrow > 0.5) {
    return min(linkWidth, (maxPointSize * 2.0) / transformationMatrix[0][0]);
  } else {
    return min(linkWidth, maxPointSize / transformationMatrix[0][0]);
  }
}

float calculateArrowWidth(float arrowWidth) {
  if (scaleLinksOnZoom > 0.0) {
    return arrowWidth;
  } else {
    // Apply the same scaling logic as calculateLinkWidth to maintain proportionality
    arrowWidth = arrowWidth / transformationMatrix[0][0];
    // Apply the same non-linear scaling to avoid extreme widths
    arrowWidth *= min(5.0, max(1.0, transformationMatrix[0][0] * 0.01));
    return arrowWidth;
  }
}

// The radius, in world units, of the circle the draw shader gives a point: the same size
// rule as draw-points.vert (source and target size mixed along a size transition, NaN resolved
// along the exit ramp, the shared zoom and hardware-cap rule, the one-pixel floor), with the
// image size where the point draws an image and that is larger.
float pointRadius(ivec2 pointTexel, float exit) {
  // R = source size, G = target size, B = image size (0 without an image)
  vec4 sizes = texelFetch(pointSizesTexture, pointTexel, 0);
  float size = transitionedSize(sizes.r, sizes.g, animatePointSizes, transitionProgress, exit, pointDefaultSize);
  float pxPerUnit = transformationMatrix[0][0];
  float shapePx = pointSizePx(size * pointSizeScale, pixelRatio, pxPerUnit, scalePointsOnZoom, maxPointSize);
  float imagePx = pointSizePx(sizes.b * pointSizeScale, pixelRatio, pxPerUnit, scalePointsOnZoom, maxPointSize);
  // A size of 0 draws nothing; anything else is never smaller than a pixel.
  if (max(shapePx, imagePx) <= 0.0) return 0.0;
  float diameterPx = min(max(max(shapePx, 1.0), imagePx), maxPointSize * pixelRatio);
  // Device px → CSS px → world, the same chain as the edge ramp below.
  return 0.5 * diameterPx / pixelRatio / pxPerUnit;
}

// The curve parameter where straight piece `index` of the drawn link starts: the link is drawn
// as straight pieces between the curve points at the parameters of getCurveLineGeometry.
float curveKnot(float index) {
  float u = 2.0 * index / curvedLinkSegments - 1.0;
  return 0.5 * (u * abs(u) + 1.0);
}

// Where the drawn link is at curve parameter t. Between the ends of a straight piece it lies
// inside the curve: the fewer the pieces, the further.
vec2 drawnCurvePoint(vec2 a, vec2 b, vec2 controlPoint, float t, float w) {
  float s = 2.0 * t - 1.0;
  float u = sign(s) * sqrt(abs(s));
  float index = clamp(floor(0.5 * (u + 1.0) * curvedLinkSegments), 0.0, curvedLinkSegments - 1.0);
  float t0 = curveKnot(index);
  float t1 = curveKnot(index + 1.0);
  return mix(
    conicParametricCurve(a, b, controlPoint, t0, w),
    conicParametricCurve(a, b, controlPoint, t1, w),
    (t - t0) / (t1 - t0)
  );
}

// The last curve parameter in [0, tMax] where the drawn link is `radius` away from `center`,
// for a `center` that lies on the link at tMax or after it. Searched back from tMax, because a
// strongly curved link can leave that circle and enter it again: the part before its last
// entry is outside. Checked at the ends of the straight pieces: a piece with both ends inside
// the circle is inside as a whole. 0.0 when the circle covers the link up to tMax.
float curveParameterAtDistance(vec2 a, vec2 b, vec2 controlPoint, float w, vec2 center, float radius, float tMax) {
  float hi = tMax;
  vec2 pointHi = drawnCurvePoint(a, b, controlPoint, tMax, w);
  if (length(pointHi - center) >= radius) return tMax;
  float s = 2.0 * tMax - 1.0;
  float u = sign(s) * sqrt(abs(s));
  int last = int(clamp(floor(0.5 * (u + 1.0) * curvedLinkSegments), 0.0, curvedLinkSegments - 1.0));
  for (int i = last; i >= 0; i--) {
    float lo = curveKnot(float(i));
    vec2 pointLo = conicParametricCurve(a, b, controlPoint, lo, w);
    if (length(pointLo - center) > radius) {
      // Where the straight piece from pointLo (outside) to pointHi (inside) crosses the circle
      vec2 piece = pointHi - pointLo;
      vec2 fromCenter = pointLo - center;
      float pieceSq = max(dot(piece, piece), 1e-12);
      float along = dot(fromCenter, piece);
      vec2 toHi = pointHi - center;
      float cross2 = fromCenter.x * toHi.y - fromCenter.y * toHi.x;
      float discriminant = max(pieceSq * radius * radius - cross2 * cross2, 0.0);
      return mix(lo, hi, clamp((-along - sqrt(discriminant)) / pieceSq, 0.0, 1.0));
    }
    hi = lo;
    pointHi = pointLo;
  }
  return 0.0;
}

void main() {
  pos = position;
  linkIndex = linkIndices;
  vLinkStyle = linkStyle;

  ivec2 pointTexelA = ivec2(pointA);
  ivec2 pointTexelB = ivec2(pointB);

  vec4 pointPositionA = texelFetch(positionsTexture, pointTexelA, 0);
  vec4 pointPositionB = texelFetch(positionsTexture, pointTexelB, 0);
  vec2 a = pointPositionA.xy;
  vec2 b = pointPositionB.xy;

  // Skip links touching an absent (NaN position) point — interpolating from a NaN
  // endpoint would produce garbage geometry. Collapse the link off-screen. This only
  // catches snap removals: an animated removal freezes the endpoint at its last real
  // position, so absence must be read from the exit texture below.
  if (isnan(a.x) || isnan(a.y) || isnan(b.x) || isnan(b.y)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  // Exit status of both endpoints (R = previous absence, G = current absence). A link
  // is only as present as its endpoints.
  vec4 exitStatusA = texelFetch(exitTexture, pointTexelA, 0);
  vec4 exitStatusB = texelFetch(exitTexture, pointTexelB, 0);

  // Picking must not report a link to a removed point even mid-fade — same rule as
  // point picking, which excludes on current absence.
  if (renderMode > 0.0 && (exitStatusA.g > 0.5 || exitStatusB.g > 0.5)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  // Visible pass: fade the link with the same animated exit ramp the point fade uses
  // (blend R→G during a position transition, settled G otherwise), so a removed
  // point's links fade out in sync with it instead of dangling at full opacity.
  float exitA = animatePositions > 0.0 ? mix(exitStatusA.r, exitStatusA.g, transitionProgress) : exitStatusA.g;
  float exitB = animatePositions > 0.0 ? mix(exitStatusB.r, exitStatusB.g, transitionProgress) : exitStatusB.g;
  float exitPresence = (1.0 - exitA) * (1.0 - exitB);
  if (exitPresence <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  // Sample the source/target point colors so the fragment shader can build a gradient
  // along the link. Skipped entirely when the gradient is off — the fragment shader
  // only reads these varyings inside its own gradient branch, keyed on the same flag.
  // The texture mirrors GraphData.pointColors, so channels may be NaN ("use the
  // default") — resolve them with the endpoint's exit ramp, like the point draw.
  if (linkColorInterpolateFromEndpoints > 0.5) {
    vEndpointColorA = resolveColor(texelFetch(pointColorsTexture, pointTexelA, 0), exitA);
    vEndpointColorB = resolveColor(texelFetch(pointColorsTexture, pointTexelB, 0), exitB);
  }

  // Calculate direction vector and its perpendicular
  vec2 xBasis = b - a;
  vec2 yBasis = normalize(vec2(-xBasis.y, xBasis.x));

  // Calculate link distance and control point for curved link
  float linkDist = length(xBasis);
  float h = curvedLinkControlPointDistance;
  vec2 controlPoint = (a + b) / 2.0 + yBasis * linkDist * h;

  // Convert link distance to screen pixels
  float linkDistPx = linkDist * transformationMatrix[0][0];

  // Dash/dot pattern space. When links keep a constant on-screen size (scaleLinksOnZoom = false)
  // the pattern is measured in screen pixels (fixed dash size, but it slides as the link's
  // on-screen length changes with zoom). When links scale with zoom it is measured in world units,
  // which locks the pattern to the link so it scales with zoom instead of crawling.
  float dashUnitScale = scaleLinksOnZoom > 0.0 ? 1.0 : transformationMatrix[0][0];
  vLinkDashSpan = linkDist * dashUnitScale;

  // Defaults stay live during a data transition, matching point fill, size, and stroke
  // channels: a config change applies immediately rather than becoming part of the queued
  // data transition. Capturing only the source default here would still let a NaN target
  // move, and would make links disagree with points.
  float lineWidthBase = animateWidths > 0.0
    ? mix(isnan(sourceWidth) ? linkDefaultWidth : sourceWidth, isnan(targetWidth) ? linkDefaultWidth : targetWidth, transitionProgress)
    : (isnan(targetWidth) ? linkDefaultWidth : targetWidth);
  vec4 lineColor = animateColors > 0.0
    ? mix(mix(sourceColor, linkDefaultColor, isnan(sourceColor)), mix(targetColor, linkDefaultColor, isnan(targetColor)), transitionProgress)
    : mix(targetColor, linkDefaultColor, isnan(targetColor));
  
  // Calculate line width using the width scale
  float linkWidth = lineWidthBase * widthScale;
  // A width of 0 draws nothing, as a point of size 0 does: culled here, before the hover and
  // focus increases and the one-pixel floor could widen an absent link. Not pickable either.
  if (linkWidth <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float k = 2.0;
  // Arrow width is proportionally larger than the line width
  float arrowWidth = linkWidth * k;
  arrowWidth *= linkArrowsSizeScale;

  // Ensure arrow width difference is non-negative to prevent unwanted changes to link width
  float arrowWidthDifference = max(0.0, arrowWidth - linkWidth);

  // Calculate arrow width in pixels
  float arrowWidthPx = calculateArrowWidth(arrowWidth);

  // Calculate arrow length proportional to its width
  // 0.866 is approximately sqrt(3)/2 - related to equilateral triangle geometry
  // Cap the length to avoid overly long arrows on short links
  arrowLength = min(0.3, (0.866 * arrowWidthPx * 2.0) / linkDist);

  // The tip, and the base one arrow length before it, as curve parameters.
  vArrowAtTarget = 0.0;
  vArrowTip = 1.0;
  if (arrow > 0.5 && arrowPosition == LINK_ARROW_POSITION_TARGET) {
    vArrowAtTarget = 1.0;
    float targetRadius = pointRadius(pointTexelB, exitB);
    if (curvedLinkSegments > 1.0) {
      vArrowTip = curveParameterAtDistance(a, b, controlPoint, curvedWeight, b, targetRadius, 1.0);
      vec2 tip = drawnCurvePoint(a, b, controlPoint, vArrowTip, curvedWeight);
      float arrowBase = curveParameterAtDistance(a, b, controlPoint, curvedWeight, tip, arrowLength * linkDist, vArrowTip);
      arrowLength = vArrowTip - arrowBase;
    } else {
      // A straight link: the curve parameter is the fraction of the link's length.
      vArrowTip = clamp(1.0 - targetRadius / linkDist, 0.0, 1.0);
      arrowLength = min(arrowLength, vArrowTip);
    }
  }

  useArrow = arrow;
  if (useArrow > 0.5) {
    linkWidth += arrowWidthDifference;
  }

  arrowWidthFactor = arrowWidthDifference / linkWidth;

  // Calculate final link width in pixels with smoothing
  float linkWidthPx = calculateLinkWidth(linkWidth);
    
  if (renderMode > 0.0) {
    // Add 5 pixels padding for better hover detection
    linkWidthPx += 5.0 / transformationMatrix[0][0];
    // Match the visible-pass width increases so the pickable area covers the full rendered link
    if (hoveredLinkIndex == linkIndex) {
      linkWidthPx += hoveredLinkWidthIncrease / transformationMatrix[0][0];
    }
    if (focusedLinkIndex == linkIndex) {
      linkWidthPx += focusedLinkWidthIncrease / transformationMatrix[0][0];
    }
  } else {
    // Add pixel increase if this is the hovered link
    if (hoveredLinkIndex == linkIndex) {
      linkWidthPx += hoveredLinkWidthIncrease / transformationMatrix[0][0];
    }
    // Add pixel increase if this is the focused link
    if (focusedLinkIndex == linkIndex) {
      linkWidthPx += focusedLinkWidthIncrease / transformationMatrix[0][0];
    }
  }
  // Center a one-ramp-wide fade on each stroke edge.
  // Strokes thinner than the ramp use the ramp width with reduced alpha.
  // Units: EDGE_RAMP_PX is device px; / pixelRatio → CSS px; / k → world, k = transformationMatrix[0][0]
  // (the matrix carries no DPR). Widths are extruded in world space, so unlike gl_PointSize they
  // never multiply by pixelRatio. The *Px values below are world units.
  float smoothingPx = (EDGE_RAMP_PX / pixelRatio) / transformationMatrix[0][0];
  float thinAlpha = min(linkWidthPx / smoothingPx, 1.0);
  float minWidthPx = smoothingPx;
  if (linkBlending < 0.5) {
    // Unblended strokes cannot be dimmed: the fragment cuts them at the edge instead, and a
    // stroke under a device pixel is drawn one pixel wide (its body, when it has an arrowhead).
    thinAlpha = 1.0;
    float bodyShare = useArrow > 0.5 ? 1.0 - arrowWidthFactor : 1.0;
    // One device px → world, the same chain as the ramp.
    minWidthPx = (1.0 / pixelRatio) / transformationMatrix[0][0] / bodyShare;
  }
  linkWidthPx = max(linkWidthPx, minWidthPx) + smoothingPx;
  smoothing = smoothingPx / linkWidthPx;

  // Quad width (stroke + ramp) in vLinkDashSpan's pattern-space units; the fragment takes the ramp back off.
  vLinkDashWidth = linkWidthPx * dashUnitScale;



  // Calculate final color with opacity based on link distance
  vec3 rgbColor = lineColor.rgb;
  // Adjust opacity based on link distance
  float opacity = lineColor.a * linkOpacity * max(linkVisibilityMinTransparency, map(linkDistPx, linkVisibilityDistanceRange.g, linkVisibilityDistanceRange.r, 0.0, 1.0));
  // Fade with the exit ramp of the endpoints (1 = both fully present).
  opacity *= exitPresence;
  // A stroke drawn at ramp width: alpha scales it back to its true width.
  opacity *= thinAlpha;

  // Apply greyed-out status from the link status texture. Blended rendering dims
  // greyed links by greyoutOpacity. Unblended rendering hides them instead: alpha is
  // ignored at write time, links render opaque and can only overwrite each other, so a
  // dimmed link drawn later would cut into highlighted links; collapsing the instance
  // also skips its fill cost. Runs in the picking pass too — a hidden link is not
  // hoverable, matching what is on screen.
  if (isLinkHighlightingActive > 0.0 && linkStatusTextureSize > 0.0) {
    int statusTexSize = int(linkStatusTextureSize);
    int statusIndex = int(linkIndices);
    ivec2 statusTexel = ivec2(statusIndex % statusTexSize, statusIndex / statusTexSize);
    vec4 linkStatusValue = texelFetch(linkStatus, statusTexel, 0);
    if (linkStatusValue.r > 0.0) {
      if (linkBlending < 0.5) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
      opacity *= greyoutOpacity;
    }
  }

  // Pass final color to fragment shader. Hover color is applied in the fragment
  // shader, after the endpoint gradient, so it wins for gradient links too.
  rgbaColor = vec4(rgbColor, opacity);

  // Calculate position on the curved path
  float t = position.x;
  float w = curvedWeight;
  
  float tPrev = t - 1.0 / curvedLinkSegments;
  float tNext = t + 1.0 / curvedLinkSegments;
  
  vec2 pointCurr = conicParametricCurve(a, b, controlPoint, t, w);
  
  vec2 pointPrev = conicParametricCurve(a, b, controlPoint, max(0.0, tPrev), w);
  vec2 pointNext = conicParametricCurve(a, b, controlPoint, min(tNext, 1.0), w);
  
  vec2 xBasisCurved = pointNext - pointPrev;
  vec2 yBasisCurved = normalize(vec2(-xBasisCurved.y, xBasisCurved.x));
  
  pointCurr += yBasisCurved * linkWidthPx * position.y;
  
  // World space to normalized device coordinates (worldOrigin at the screen centre)
  vec2 p = (pointCurr - worldOrigin) * (2.0 / screenSize);
  
  #ifdef USE_UNIFORM_BUFFERS
  mat3 transformMat3 = mat3(transformationMatrix);
  vec3 final = transformMat3 * vec3(p, 1);
  #else
  vec3 final = transformationMatrix * vec3(p, 1);
  #endif
  
  gl_Position = vec4(final.rg, 0, 1);
}
