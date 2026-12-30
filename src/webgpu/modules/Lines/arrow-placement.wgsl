// As in Lines/arrow-placement.glsl, a ratio of one is the shape boundary.
fn shapeRatio(shape: u32, d: vec2f) -> f32 {
  let p = abs(d);
  switch shape {
    case 1u: { return max(p.x, p.y) / squareHalfSize; }
    case 2u: {
      let height = sqrt(3.0) * triangleHalfEdge - triangleBase;
      return max(p.y, max(-d.y / triangleBase, (sqrt(3.0) * p.x + d.y) / height));
    }
    case 3u: { return p.x / diamondHalfSize.x + p.y / diamondHalfSize.y; }
    case 4u: { return foldPentagon(d).y / pentagonApothem; }
    case 5u: { return max(p.y, dot(p, hexagonNormal)) / hexagonApothem; }
    case 6u: {
      let q = foldStar(d);
      return (q.y - q.x * starEdge.y / starEdge.x) / starRadius;
    }
    case 7u: { return max(max(p.x, p.y) / crossArm.x, min(p.x, p.y) / crossArm.y); }
    default: { return length(d); }
  }
}

// Fraction of an inside-to-outside segment at the circle boundary.
// Avoid subtracting two nearly equal terms near a tangent.
fn exitFraction(a: vec2f, b: vec2f, radiusSquared: f32) -> f32 {
  let v = b - a;
  let vv = dot(v, v);
  let av = dot(a, v);
  let remaining = max(radiusSquared - dot(a, a), 0.0);
  let root = sqrt(av * av + vv * remaining);
  if (av > 0.0) { return clamp(remaining / (root + av), 0.0, 1.0); }
  return clamp((root - av) / vv, 0.0, 1.0);
}

// Return (1 - tTip, tTip - tBase). Work from the target toward the source
// in chord units to keep the tip precise at high zoom.
fn arrowExtent(shape: u32, radius: f32, direction: vec2f, head: f32) -> vec2f {
  let steps = params.curve.x;
  let weight = params.curve.y;
  let bend = params.curve.z;
  let circle = shape == 0u;
  if (steps <= 1.0) {
    if (circle) { return vec2f(radius, head); }
    return vec2f(radius / shapeRatio(shape, direction), head);
  }

  let inner = select(radius * (starRadius * starInnerRatio), radius, circle);
  if (weight >= 0.0 && inner * inner >= max(1.0, 0.25 + bend * bend)) { return vec2f(1, 0); }

  // Walk the rendered segments once. Reuse the tip segment for the base.
  var r = radius;
  let control = 0.5 * direction + bend * vec2f(-direction.y, direction.x);
  var tip = vec2f(0);
  var tipQ = 0.0;
  var found = r <= 0.0;
  var a = vec2f(0);
  var qa = 0.0;
  for (var i = 1u; i <= u32(steps); i++) {
    let qb = curveParameter(i, steps);
    let b = conic(vec2f(0), direction, control, qb, weight);
    if (!found) {
      let bSquared = dot(b, b);
      var f = -1.0;
      // Estimate the radius on the final segment. Near corners, check the
      // source direction before hiding a short link or a visible arch.
      if (!circle && (i == 1u || (r >= 1.0 && bSquared > inner * inner))) {
        let ratio = shapeRatio(shape, b);
        if (ratio > radius) {
          var start = 0.0;
          if (i > 1u) { start = shapeRatio(shape, a); }
          f = (radius - start) / (ratio - start);
        } else if (i == 1u && ratio > 0.0) {
          r *= length(b) / ratio;
          if (r >= 1.0) { r = max(length(b), radius / shapeRatio(shape, direction)); }
        }
      } else if (bSquared > r * r) {
        if (i == 1u) { f = r / length(b); }
        else { f = exitFraction(a, b, r * r); }
      }
      if (f < 0.0) {
        a = b;
        qa = qb;
        continue;
      }
      tipQ = mix(qa, qb, f);
      tip = mix(a, b, f);
      qa = tipQ;
      a = tip;
      found = true;
    }
    if (head <= 0.0) { return vec2f(tipQ, 0); }
    let end = b - tip;
    if (dot(end, end) > head * head) {
      var f = head / length(end);
      if (qa != tipQ) { f = exitFraction(a - tip, end, head * head); }
      return vec2f(tipQ, mix(qa, qb, f) - tipQ);
    }
    a = b;
    qa = qb;
  }
  return select(vec2f(1, 0), vec2f(tipQ, 1.0 - tipQ), found);
}
