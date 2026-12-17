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
vec2 arrowExtent(float radius, vec2 direction, float head, float segmentCount, float weight, float bend) {
  if (segmentCount <= 1.0) return vec2(radius, head);

  // Walk the rendered segments from the target. Keep the crossing piece
  // for the base search, which measures a straight distance from the tip.
  // q = 1 - t avoids subtracting large world coordinates near the target.
  float r = radius;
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
      if (i == 1 && bSquared > 0.0) {
        // Non-negative weights keep the curve in its control triangle.
        // Checking only the endpoints would erase arches outside the circle.
        float hull = max(1.0, 0.25 + bend * bend);
        if (weight >= 0.0 && r * r >= hull) return vec2(1.0, 0.0);
      }
      if (bSquared <= r * r) {
        a = b;
        qa = qb;
        continue;
      }
      float f = i == 1 ? r / length(b) : exitFraction(a, b, r * r);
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
