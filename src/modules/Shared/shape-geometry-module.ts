import type { ShaderModule } from '@luma.gl/shadertools'

/**
 * Shared GLSL for the point shapes' geometry: the sizes each shape is drawn at in the sprite's
 * -1..1 core, and `shapeInradius(shape)`, the depth of a shape's deepest interior point as a
 * fraction of the sprite radius. The fragment stage's distance functions draw with these
 * constants. The point vertex shader caps the stroke by the inradius and the link vertex
 * shader intersects a ray with the same edges to place target arrowheads.
 * Attach via a Model's `modules`; the code is valid in both stages.
 */
const shapeGeometryGLSL = /* glsl */ `
// PointShape ids, shared by the point draw and link endpoint shaders.
const float CIRCLE = 0.0;
const float SQUARE = 1.0;
const float TRIANGLE = 2.0;
const float DIAMOND = 3.0;
const float PENTAGON = 4.0;
const float HEXAGON = 5.0;
const float STAR = 6.0;
const float CROSS = 7.0;
const float NONE = 8.0;

const float SQUARE_HALF_SIZE = 0.8;
const float TRIANGLE_HALF_EDGE = 0.9;
const float TRIANGLE_BASE = 0.55;
const float DIAMOND_HALF_WIDTH = 0.8;
const float DIAMOND_ASPECT = 1.2;        // > 1: taller than wide
const float PENTAGON_APOTHEM = 0.726542528;
const float HEXAGON_APOTHEM = 0.8;
const float STAR_OUTER_RADIUS = 0.9;
const float STAR_INNER_RATIO = 0.45;     // inner / outer radius
const float CROSS_HALF_LENGTH = 0.8;
const float CROSS_HALF_THICKNESS = 0.3;

// The same folds put every ray in one sector for both the point's signed
// distance and the intersection of an incoming link with its edge.
const vec2 PENTAGON_NORMAL = vec2(0.809016994, 0.587785252); // cos and sin of 36°
const float PENTAGON_TAN = 0.726542528;
const vec2 HEXAGON_NORMAL = vec2(0.866025404, 0.5);
const vec2 STAR_EDGE = STAR_INNER_RATIO * PENTAGON_NORMAL.yx - vec2(0.0, 1.0);

vec2 foldPentagon(vec2 p) {
  const vec2 k = PENTAGON_NORMAL;
  const vec2 mirror = vec2(-k.x, k.y);
  p.x = abs(p.x);
  p -= 2.0 * min(dot(mirror, p), 0.0) * mirror;
  p -= 2.0 * min(dot(k, p), 0.0) * k;
  return p;
}

vec2 foldStar(vec2 p) {
  const vec2 k = vec2(PENTAGON_NORMAL.x, -PENTAGON_NORMAL.y);
  const vec2 mirror = vec2(-k.x, k.y);
  p.x = abs(p.x);
  p -= 2.0 * max(dot(k, p), 0.0) * k;
  p -= 2.0 * max(dot(mirror, p), 0.0) * mirror;
  return vec2(abs(p.x), p.y);
}

// The stroke band takes at most this fraction of a shape's depth, so a point is never more
// than half stroke: a small point keeps a narrower band and its fill rather than losing the
// stroke, and nothing switches on or off while zooming.
const float STROKE_MAX_DEPTH = 0.5;

// Depth of a shape's deepest interior point, as a fraction of the sprite radius: how far the
// centre of the fill sits from the nearest edge (a circle's centre is a full radius in; a cross
// arm is only its half-thickness). Shape ids as in the PointShape enum.
float shapeInradius(float shape) {
  if (shape == SQUARE) return SQUARE_HALF_SIZE;
  else if (shape == TRIANGLE) return TRIANGLE_HALF_EDGE / sqrt(3.0);     // equilateral: inradius = edge / (2 sqrt 3)
  else if (shape == DIAMOND) return DIAMOND_HALF_WIDTH * DIAMOND_ASPECT / sqrt(DIAMOND_ASPECT * DIAMOND_ASPECT + 1.0);
  else if (shape == PENTAGON) return PENTAGON_APOTHEM;
  else if (shape == HEXAGON) return HEXAGON_APOTHEM;
  else if (shape == STAR) return STAR_OUTER_RADIUS * STAR_INNER_RATIO;   // the inner vertices
  else if (shape == CROSS) return CROSS_HALF_THICKNESS;
  else return 1.0;                                                        // circle
}
`

export const shapeGeometryModule: ShaderModule = {
  name: 'shapeGeometry',
  vs: shapeGeometryGLSL,
  fs: shapeGeometryGLSL,
}
