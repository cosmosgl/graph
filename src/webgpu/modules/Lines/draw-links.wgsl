struct Ribbon {
  @builtin(position) position: vec4f,
  @location(0) coord: vec2f,      // curve parameter, signed fraction across the strip
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) geometry: vec4f, // ramp/strip, body width fraction, arrow length, dash width
  @location(3) @interpolate(flat) span: f32,
  @location(4) @interpolate(flat) style: u32, // pattern and arrow flags
  @location(5) @interpolate(flat) index: u32,
  @location(6) @interpolate(flat) sourceColor: vec3f,
  @location(7) @interpolate(flat) targetColor: vec3f,
  @location(8) @interpolate(flat) arrowTip: f32,
}

// The strip and arrow search use WebGL's signed-square vertex spacing.
fn curveParameter(i: u32, steps: f32) -> f32 {
  let signedStep = 2.0 * f32(i) - steps;
  let stepsSquared = steps * steps;
  return (stepsSquared + signedStep * abs(signedStep)) / (2.0 * stepsSquared);
}

fn conic(a: vec2f, b: vec2f, control: vec2f, t: f32, weight: f32) -> vec2f {
  let u = 1.0 - t;
  let w = 2.0 * u * t * weight;
  return (u*u*a + w*control + t*t*b) / (u*u + w + t*t);
}

fn swiftWindowRow(worldY: f32, targetRatio: f32) -> f32 {
  let screenY = -(worldY - params.pointViewport.y) * params.camera.z + params.camera.y;
  return round(((params.pointViewport.w - screenY) * targetRatio - 0.5) * 16.0);
}

fn linkRibbon(vertex: u32, index: u32) -> Ribbon {
  var out: Ribbon;
  out.position = vec4f(2,2,2,1);
  let edge = currentLink(index);
  if (any(edge.endpoints >= vec2u(arrayLength(&positions)))) { return out; }
  let source = edge.endpoints.x;
  let targetIndex = edge.endpoints.y;
  let a = positions[source];
  let b = positions[targetIndex];
  if (params.modes.x > 0.0 && (a.w > 0.5 || b.w > 0.5)) { return out; }
  let sourcePresence = visualPresence(source, a.w);
  let targetPresence = visualPresence(targetIndex, b.w);
  let presence = sourcePresence * targetPresence;
  if (presence <= 0.0) { return out; }
  let delta = b.xy - a.xy;
  let lengthWorld = length(delta);
  let baseWidth = edge.width * params.link.x;
  if (lengthWorld <= 0.0 || baseWidth <= 0.0 || edge.color.a <= 0.0) { return out; }

  let zoom = params.camera.z;
  let ratio = params.camera.w;
  let steps = params.curve.x;
  let t = curveParameter(vertex / 2u, steps);
  let across = select(0.5, -0.5, vertex % 2u > 0u);
  var point = mix(a.xy,b.xy,t);
  var tangent = delta;
  if (steps > 1.0) {
    let perp = normalize(vec2f(-delta.y,delta.x));
    let control = (a.xy + b.xy) * 0.5 + perp * lengthWorld * params.curve.z;
    point = conic(a.xy,b.xy,control,t,params.curve.y);
    tangent = conic(a.xy,b.xy,control,min(1.0,t + 1.0 / steps),params.curve.y)
            - conic(a.xy,b.xy,control,max(0.0,t - 1.0 / steps),params.curve.y);
  }

  let arrow = (edge.flags & linkArrowFlag) != 0u;
  let arrowWidth = baseWidth * 2.0 * params.modes.y;
  let width = select(baseWidth, max(baseWidth,arrowWidth), arrow);
  let arrowFraction = max(0.0,arrowWidth - baseWidth) / width;
  let fixedScale = clamp(zoom * 0.01, 1.0, 5.0);
  let scalesWithZoom = params.link.y > 0.0;
  let scaled = select(width / zoom * fixedScale, width, scalesWithZoom);
  var widthWorld = min(scaled, params.modes.z * select(1.0,2.0,arrow) / zoom);
  if (params.modes.x > 0.0) { widthWorld += params.curve.w / zoom; }
  if (index == params.selected.z) { widthWorld += params.widths.x / zoom; }
  if (index == params.selected.w) { widthWorld += params.widths.y / zoom; }

  let ramp = (1.0 / ratio) / zoom;
  let blended = params.link.w > 0.0;
  let bodyShare = select(1.0,1.0 - arrowFraction,arrow);
  let minWidth = select(ramp / bodyShare,ramp,blended);
  let carrier = max(widthWorld,minWidth) + ramp;
  let unit = select(zoom,1.0,scalesWithZoom);
  let scaledArrow = select(arrowWidth / zoom * fixedScale,arrowWidth,scalesWithZoom);
  var head = min(0.3, (0.866 * scaledArrow * 2.0) / lengthWorld);
  if (targetArrows && (edge.flags & linkTargetFlag) != 0u) {
    // Use the displayed point size. Strokes are inset and rings cover the link.
    let p = currentPoint(targetIndex, targetPresence);
    let diameter = max(p.metrics.x, p.metrics.w) * params.point.x * ratio * sizeZoom(params.point.y);
    let radius = select(0.0, max(1.0, diameter) * 0.5 / (ratio * zoom * lengthWorld), diameter > 0.0);
    let shape = select(u32(p.metrics.y), 0u, drawsImage(p, params.imageCount) || p.metrics.y == 8.0);
    let direction = vec2f(-delta.x, delta.y) / lengthWorld;
    let extent = arrowExtent(shape, radius, direction, head);
    out.arrowTip = 1.0 - extent.x;
    if (out.arrowTip <= 0.0) { return out; }
    head = min(extent.y, out.arrowTip);
  }
  out.geometry = vec4f(ramp / carrier, bodyShare, head, carrier * unit);
  out.span = lengthWorld * unit;
  out.coord = vec2f(t,across);
  out.style = edge.flags;
  out.index = index;

  let normal = normalize(vec2f(-tangent.y,tangent.x));
  // A thin ribbon can be narrower than the float spacing at its world position.
  let normalized = (point - params.pointViewport.xy) * (2.0 / params.pointViewport.zw);
  let centerNdc = normalized * params.pointProjection.xy + params.pointProjection.zw;
  let widthNdc = carrier * (2.0 * params.pointProjection.xy / params.pointViewport.zw);
  var ndc = centerNdc + normal * across * widthNdc;
  if (swiftShaderQuad && steps == 1.0 && delta.x == 0.0) {
    // Vertical strokes have horizontal caps. On a sample-center tie WebGL
    // includes the bottom row, while WebGPU includes the top. Move that cap
    // one raster subpixel down, preserving the original gradient/dash slope.
    let targetRatio = select(ratio, 1.0, params.modes.x == 2.0);
    let row = swiftWindowRow(point.y, targetRatio);
    if ((i32(row) & 15) == 0) {
      let otherY = select(a.y, b.y, t == 0.0);
      let otherRow = swiftWindowRow(otherY, targetRatio);
      let span = select(row - otherRow, otherRow - row, t == 0.0);
      if (span != 0.0) {
        let subpixelScale = params.pointViewport.w * targetRatio * 8.0;
        ndc.y = (row - 1.0 - (subpixelScale - 8.0)) / subpixelScale;
        out.coord.x -= 1.0 / span;
      }
    }
  }
  out.position = vec4f(ndc,0,1);
  if (params.modes.x == 2.0) {
    // WebGL's pointer index target has one texel per CSS pixel at every DPR.
    // The pointer pass reserves a single texel for the link below its point-picking window.
    let pixel = (ndc * vec2f(0.5,-0.5) + 0.5) * params.pointViewport.zw - params.linkPickPixel;
    out.position = vec4f(pixel * vec2f(2,-2) + vec2f(-1,1),0,1);
  }

  let lengthCss = lengthWorld * zoom;
  let fade = max(params.visibility.z, (lengthCss - params.visibility.y) / (params.visibility.x - params.visibility.y));
  let thin = select(1.0, min(widthWorld / ramp,1.0), blended);
  out.color = vec4f(edge.color.rgb,edge.color.a * params.link.z * fade * thin * presence);
  if (params.visibility.w > 0.0) {
    // Like the WebGL endpoint color texture, gradients read the current data.
    // Only default channels follow the endpoint's presence.
    out.sourceColor = applyPresence(readCurrentPoint(source, params.pointRecords.x), sourcePresence).color.rgb;
    out.targetColor = applyPresence(readCurrentPoint(targetIndex, params.pointRecords.x), targetPresence).color.rgb;
  }
  return out;
}

@vertex fn linkVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) index: u32) -> Ribbon {
  return linkRibbon(vertex, index);
}

// A solid blended stroke needs only the signed distance across the same strip,
// its antialiasing width and its color. Keep this interface small on tile GPUs.
struct SolidRibbon {
  @builtin(position) position: vec4f,
  @location(0) across: f32,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) smoothing: f32,
}

@vertex fn solidLinkVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) index: u32) -> SolidRibbon {
  let ribbon = linkRibbon(vertex, index);
  return SolidRibbon(ribbon.position, ribbon.coord.y, ribbon.color, ribbon.geometry.x);
}

fn dotDistance(coord: vec2f, span: f32, width: f32, period: f32) -> f32 {
  let phase = clamp(coord.x, 0.0, 1.0) * span;
  let along = phase - floor(phase / period) * period - period * 0.5;
  return length(vec2f(along, coord.y * width));
}

// WGSL smoothstep requires increasing bounds. Keep the WebGL edge's order
// of operations so half-coverage decisions and blending agree at float32 ties.
fn fallingRamp(high: f32, low: f32, sample: f32) -> f32 {
  if (low >= high) { return select(0.0, 1.0, sample <= high); }
  let t = clamp((sample - high) / (low - high), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

@fragment fn solidLinkFragment(input: SolidRibbon) -> @location(0) vec4f {
  let coverage = fallingRamp(0.5, 0.5 - input.smoothing, abs(input.across));
  return vec4f(input.color.rgb, input.color.a * coverage);
}

// Keep the same vertex and interpolants as the general solid pass. A draw-wide
// color needs only the per-link faded alpha in the fragment shader.
@fragment fn uniformRgbLinkFragment(input: SolidRibbon) -> @location(0) vec4f {
  let coverage = fallingRamp(0.5, 0.5 - input.smoothing, abs(input.across));
  return vec4f(params.uniformLinkRgb, input.color.a * coverage);
}

// Compute derivatives before branching on per-link style. Helper lanes must
// participate even when adjacent fragments will use a different mask.
fn linkPatternMask(input: Ribbon) -> f32 {
  let phase = clamp(input.coord.x, 0.0, 1.0) * input.span;
  var phaseDx = dpdx(phase);
  let phaseDy = dpdy(phase);
  var left: vec2f;
  var right: vec2f;
  if (swiftShaderQuad) {
    // Reconstruct the bottom row used by the WebGL SwiftShader quad.
    let dx = dpdx(input.coord);
    let dy = dpdy(input.coord);
    let lane = vec2f(vec2u(input.position.xy) % 2u);
    left = input.coord - lane.x * dx + (1.0 - lane.y) * dy;
    right = left + dx;
    phaseDx = (clamp(right.x, 0.0, 1.0) * input.span) - (clamp(left.x, 0.0, 1.0) * input.span);
  }
  var diameter = input.geometry.w * input.geometry.y * (1.0 - input.geometry.x);
  if (params.link.w <= 0.0) {
    diameter = max(diameter, 1.4142136 * max(length(vec2f(phaseDx, phaseDy)), 1e-4));
  }
  let period = max(diameter + params.widths.w, 0.001);
  let radial = dotDistance(input.coord, input.span, input.geometry.w, period);
  var radialDx = dpdx(radial);
  if (swiftShaderQuad) {
    radialDx = dotDistance(right, input.span, input.geometry.w, period)
             - dotDistance(left, input.span, input.geometry.w, period);
  }
  let radialDy = dpdy(radial);
  let pattern = input.style % 4u;
  if (pattern == 2u) {
    let aa = max(abs(radialDx) + abs(radialDy), 1e-4) * 0.5;
    return 1.0 - smoothstep(diameter * 0.5 - aa, diameter * 0.5 + aa, radial);
  }
  if (pattern == 1u) {
    let aa = max(abs(phaseDx) + abs(phaseDy), 1e-4) * 0.5;
    let dashPeriod = max(params.widths.z + params.widths.w, 0.001);
    let m = phase - floor(phase / dashPeriod) * dashPeriod;
    return smoothstep(-aa, aa, m) * (1.0 - smoothstep(params.widths.z - aa, params.widths.z + aa, m));
  }
  return 1.0;
}

@fragment fn linkFragment(input: Ribbon) -> @location(0) vec4f {
  let t = input.coord.x;
  let side = abs(input.coord.y);
  let smoothing = input.geometry.x;
  let arrowLength = input.geometry.z;
  let atTarget = targetArrows && (input.style & linkTargetFlag) != 0u;
  let arrowEnd = select(0.5 + arrowLength * 0.5, input.arrowTip, atTarget);
  let arrowStart = arrowEnd - arrowLength;
  let arrow = (input.style & linkArrowFlag) != 0u;
  let inHead = arrow && t > arrowStart && t < arrowEnd;
  var mask = 1.0;
  if (params.modes.x == 0.0) { mask = linkPatternMask(input); }
  var coverage = fallingRamp(0.5, 0.5 - smoothing, side);
  if (arrow) {
    let bodyEdge = 0.5 * input.geometry.y * (1.0 - smoothing);
    let halfRamp = smoothing * 0.5;
    coverage = fallingRamp(bodyEdge + halfRamp, bodyEdge - halfRamp, side);
    if (inHead) {
      let taper = 0.5 * (1.0 - smoothing) * (1.0 - (t - arrowStart) / (arrowEnd - arrowStart));
      let head = 1.0 - smoothstep(taper-halfRamp,taper+halfRamp,side);
      // Overlay the head on the dots, so a solid shaft cannot hide the tip.
      // The mask stays 1 for picking, keeping the gaps clickable.
      if (!atTarget && (input.style % 4u) == 2u) { coverage *= mask; }
      coverage = select(max(coverage, head), head, atTarget);
    }
    if (atTarget && t >= arrowEnd) { coverage = 0.0; }
  }
  let hovered = input.index == params.selected.z && params.hoverColor.a >= 0.0;
  if (params.modes.x > 0.0) {
    if (params.modes.x == 2.0) {
      // The engine's pointer index pass includes the antialiased fringe and dash gaps.
      if (input.color.a * coverage <= 0.0 || (hovered && params.hoverColor.a == 0.0)) { discard; }
      return pointerSample(input.index, vec2f(0.0));
    }
    if (coverage < 0.5 || input.color.a <= 0.0) { discard; }
    return encodedId(input.index + u32(params.point.w),params.modes.w);
  }

  if (!inHead) { coverage *= mask; }

  var color = input.color.rgb;
  if (params.visibility.w > 0.0) { color = mix(input.sourceColor,input.targetColor,clamp(t,0.0,1.0)); }
  var alpha = input.color.a * coverage;
  if (hovered) { color = params.hoverColor.rgb; alpha *= params.hoverColor.a; }
  if (params.link.w <= 0.0) {
    if (coverage < 0.5 || alpha <= 0.0) { discard; }
    return vec4f(color,1.0);
  }
  return vec4f(color,alpha);
}

@group(0) @binding(10) var<storage,read> pickOrder: array<u32>;

@vertex fn compactLinkVertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> Ribbon {
  return linkRibbon(vertex, pickOrder[instance]);
}
