// Shape dimensions in units of the point radius. Sprite Y points down.
const squareHalfSize = 0.8;
const triangleHalfEdge = 0.9;
const triangleBase = 0.55;
const diamondHalfSize = vec2f(0.8, 0.8 * 1.2);
const pentagonNormal = vec2f(0.809016994, 0.587785252);
const pentagonApothem = 0.726542528;
const hexagonNormal = vec2f(0.866025404, 0.5);
const hexagonApothem = 0.8;
const starRadius = 0.9;
const starInnerRatio = 0.45;
const starEdge = starInnerRatio * pentagonNormal.yx - vec2f(0, 1);
const crossArm = vec2f(0.8, 0.3);

// Point coverage and ray intersections use the same folded polygon sectors.
fn foldPentagon(d: vec2f) -> vec2f {
  var p = vec2f(abs(d.x), d.y);
  let mirror = vec2f(-pentagonNormal.x, pentagonNormal.y);
  p -= 2.0 * min(dot(mirror, p), 0.0) * mirror;
  return p - 2.0 * min(dot(pentagonNormal, p), 0.0) * pentagonNormal;
}

fn foldStar(d: vec2f) -> vec2f {
  var p = vec2f(abs(d.x), d.y);
  let k = vec2f(pentagonNormal.x, -pentagonNormal.y);
  let mirror = -pentagonNormal;
  p -= 2.0 * max(dot(k, p), 0.0) * k;
  p -= 2.0 * max(dot(mirror, p), 0.0) * mirror;
  return vec2f(abs(p.x), p.y);
}
