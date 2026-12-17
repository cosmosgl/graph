struct ArrowTarget {
  float shape;
  float radius;
};

// Distance from the centre divided by the distance to the edge on the
// same ray. Each folded polygon sector is linear, including concave shapes.
float shapeRatio(float shape, vec2 d) {
  vec2 p = abs(d);
  if (shape == SQUARE) return max(p.x, p.y) / SQUARE_HALF_SIZE;
  if (shape == TRIANGLE) {
    const float height = sqrt(3.0) * TRIANGLE_HALF_EDGE - TRIANGLE_BASE;
    // The sprite clips the very tip of the triangle.
    return max(p.y, max(-d.y / TRIANGLE_BASE, (sqrt(3.0) * p.x + d.y) / height));
  }
  if (shape == DIAMOND) return (p.x + p.y / DIAMOND_ASPECT) / DIAMOND_HALF_WIDTH;
  if (shape == PENTAGON) return foldPentagon(d).y / PENTAGON_APOTHEM;
  if (shape == HEXAGON) return max(p.y, dot(p, HEXAGON_NORMAL)) / HEXAGON_APOTHEM;
  if (shape == STAR) {
    vec2 q = foldStar(d);
    return (q.y - q.x * STAR_EDGE.y / STAR_EDGE.x) / STAR_OUTER_RADIUS;
  }
  if (shape == CROSS) {
    return max(max(p.x, p.y) / CROSS_HALF_LENGTH, min(p.x, p.y) / CROSS_HALF_THICKNESS);
  }
  return length(d);
}

// Fraction of a segment from inside to outside a circle at the origin.
// Rationalize the positive root when it would subtract two nearly equal terms.
float exitFraction(vec2 a, vec2 b, float radiusSquared) {
  vec2 v = b - a;
  float vv = dot(v, v);
  float av = dot(a, v);
  float remaining = max(radiusSquared - dot(a, a), 0.0);
  float root = sqrt(av * av + vv * remaining);
  return clamp(av > 0.0 ? remaining / (root + av) : (root - av) / vv, 0.0, 1.0);
}

// The direction points from target to source in screen space (Y down).
// The target radius and requested head length are in units of the chord length.
// Returns (1 - tTip, tTip - tBase) in curve parameters. On a straight link
// these are the normalized tip distance from the target and the requested
// head length, before the caller clamps it to the available length.
vec2 arrowExtent(ArrowTarget target, vec2 direction, float head, float segmentCount, float weight, float bend) {
  bool circle = target.shape == CIRCLE;
  if (segmentCount <= 1.0) {
    float ratio = circle ? 1.0 : shapeRatio(target.shape, direction);
    return vec2(target.radius / ratio, head);
  }

  // Only cull early on a circle that fits inside the target. Every polygon
  // reaches at least as far as a star's inner vertices. Non-negative weights
  // keep the curve inside the triangle of its endpoints and control point.
  float inner = circle ? target.radius : target.radius * (STAR_OUTER_RADIUS * STAR_INNER_RATIO);
  if (weight >= 0.0 && inner * inner >= max(1.0, 0.25 + bend * bend)) return vec2(1.0, 0.0);

  // Walk the rendered segments from the target. Keep the crossing piece
  // for the base search, which measures a straight distance from the tip.
  // q = 1 - t avoids subtracting large world coordinates near the target.
  float r = target.radius;
  vec2 control = 0.5 * direction + bend * vec2(-direction.y, direction.x);
  vec2 tip = vec2(0.0);
  float tipQ = 0.0;
  bool found = r <= 0.0;
  vec2 a = vec2(0.0);
  float qa = 0.0;
  for (int i = 1; i <= int(segmentCount); ++i) {
    // Same signed-square spacing as getCurveLineGeometry, reversed.
    float u = 2.0 * float(i) / segmentCount - 1.0;
    float qb = 0.5 * (1.0 + u * abs(u));
    vec2 b = conicParametricCurve(vec2(0.0), direction, control, qb, weight);
    if (!found) {
      float bSquared = dot(b, b);
      // A radius estimated near a corner can hide the whole link. If it
      // reaches the source, check the edge toward the source. Only check
      // later vertices against the shape when both ends are inside.
      float f = -1.0;
      if (!circle && (i == 1 || (r >= 1.0 && bSquared > inner * inner))) {
        float ratio = shapeRatio(target.shape, b);
        if (ratio > target.radius) {
          // Linear interpolation is exact when both vertices face the same edge.
          float start = i == 1 ? 0.0 : shapeRatio(target.shape, a);
          f = (target.radius - start) / (ratio - start);
        } else if (i == 1 && ratio > 0.0) {
          r *= length(b) / ratio;
          // Keep the first vertex inside the adjusted circle.
          if (r >= 1.0) r = max(length(b), target.radius / shapeRatio(target.shape, direction));
        }
      } else if (bSquared > r * r) {
        f = i == 1 ? r / length(b) : exitFraction(a, b, r * r);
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
    if (head <= 0.0) return vec2(tipQ, 0.0);
    vec2 end = b - tip;
    if (dot(end, end) > head * head) {
      float f = qa == tipQ ? head / length(end) : exitFraction(a - tip, end, head * head);
      return vec2(tipQ, mix(qa, qb, f) - tipQ);
    }
    a = b;
    qa = qb;
  }
  return found ? vec2(tipQ, 1.0 - tipQ) : vec2(1.0, 0.0);
}
