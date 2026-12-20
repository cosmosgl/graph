struct Point {
  color: vec4f,
  metrics: vec4f,          // size, shape ID, stroke width, image size
  stroke: vec4f,
  ring: vec4f,             // explicit RGBA, alpha -1 disables the ring, alpha -2 inherits
  effects: vec4f,          // draw-time opacity, greyed flag, compact exception ID, default-channel mask (RGBA, size)
  imageIndex: f32,         // index into the currently submitted atlas, -1 for no image
  strokeDefaultColorWeight: f32,
  strokeDefaultWidthWeight: f32,
}
struct Link {
  endpoints: vec2u,
  width: f32,
  flags: u32,              // pattern + arrow/greyed flags
  color: vec4f,
}

fn drawsImage(p: Point, imageCount: u32) -> bool {
  return p.imageIndex >= 0.0 && u32(p.imageIndex) < imageCount;
}

fn imageDiameter(p: Point, imageCount: u32) -> f32 {
  return select(0.0, p.metrics.w, drawsImage(p, imageCount));
}

const pointColorChannel = 1u;
const pointSizeChannel = 2u;
const pointStrokeColorChannel = 4u;
const pointOpacityChannel = 8u;
const pointStrokeWidthChannel = 16u;
const linkColorChannel = 1u;
const linkWidthChannel = 2u;
const linkArrowFlag = 4u;
const linkGreyedFlag = 8u;
const linkTargetFlag = 16u;

fn resolvePointDefaultSize(point: Point, size: f32) -> Point {
  var p = point;
  p.metrics.x = select(p.metrics.x, size, (u32(p.effects.w) & 16u) != 0u);
  return p;
}

// Interpolate the queued channels. Other records switch to their target immediately.
fn interpolatePoint(previous: Point, next: Point, time: f32, channels: u32) -> Point {
  var p = next;
  if ((channels & pointColorChannel) != 0u) { p.color = mix(previous.color,next.color,time); }
  if ((channels & pointSizeChannel) != 0u) { p.metrics.x = mix(previous.metrics.x,next.metrics.x,time); }
  if ((channels & pointStrokeWidthChannel) != 0u) {
    p.metrics.z = mix(previous.metrics.z,next.metrics.z,time);
    p.strokeDefaultWidthWeight = mix(previous.strokeDefaultWidthWeight,next.strokeDefaultWidthWeight,time);
  }
  if ((channels & pointOpacityChannel) != 0u) { p.effects.x = mix(previous.effects.x,next.effects.x,time); }
  return p;
}

struct StrokeStyle {
  color: vec4f,
  defaultWeight: f32,
}

fn interpolateStrokeStyle(previous: Point, next: Point, time: f32) -> StrokeStyle {
  return StrokeStyle(mix(previous.stroke, next.stroke, time), mix(previous.strokeDefaultColorWeight, next.strokeDefaultColorWeight, time));
}

fn freezePoint(previous: Point, next: Point, time: f32, channels: u32, size: f32) -> Point {
  var p = interpolatePoint(resolvePointDefaultSize(previous, size), resolvePointDefaultSize(next, size), time, channels);
  if ((channels & pointStrokeColorChannel) != 0u) {
    // Preserve the live default's contribution when a new animation interrupts this one.
    let stroke = interpolateStrokeStyle(previous, next, time);
    p.stroke = stroke.color;
    p.strokeDefaultColorWeight = stroke.defaultWeight;
  }
  // A mix of a default and an explicit value is itself an explicit value. Two
  // default endpoints can still follow the configured default after this freeze.
  let previousDefaults = u32(previous.effects.w);
  let nextDefaults = u32(next.effects.w);
  let animated = select(0u, 15u, (channels & pointColorChannel) != 0u) | select(0u, 16u, (channels & pointSizeChannel) != 0u);
  let mixedDefaults = select(previousDefaults & nextDefaults, previousDefaults, time <= 0.0);
  p.effects.w = f32((nextDefaults & ~animated) | (mixedDefaults & animated));
  return p;
}
fn inheritsLinkDefault(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7fffffffu) > 0x7f800000u;
}

fn resolveLinkValue(value: f32, fallback: f32) -> f32 {
  return select(value, fallback, inheritsLinkDefault(value));
}

fn resolveLink(edge: Link, defaultWidth: f32, defaultColor: vec4f) -> Link {
  var resolved = edge;
  resolved.width = resolveLinkValue(edge.width, defaultWidth);
  let colorDefaults = (bitcast<vec4u>(edge.color) & vec4u(0x7fffffffu)) > vec4u(0x7f800000u);
  resolved.color = select(edge.color, defaultColor, colorDefaults);
  return resolved;
}

fn interpolateLink(previous: Link, next: Link, time: f32, channels: u32) -> Link {
  var edge = next;
  if ((channels & linkColorChannel) != 0u) { edge.color = mix(previous.color, next.color, time); }
  if ((channels & linkWidthChannel) != 0u) { edge.width = mix(previous.width, next.width, time); }
  return edge;
}

fn freezeLinkValue(previous: f32, next: f32, time: f32, fallback: f32) -> f32 {
  if (time <= 0.0) { return previous; }
  // Two default endpoints can still follow the configured default after this freeze.
  if (time >= 1.0 || (inheritsLinkDefault(previous) && inheritsLinkDefault(next))) { return next; }
  return mix(resolveLinkValue(previous, fallback), resolveLinkValue(next, fallback), time);
}

fn freezeLink(previous: Link, next: Link, time: f32, channels: u32, defaultWidth: f32, defaultColor: vec4f) -> Link {
  var edge = next;
  if ((channels & linkColorChannel) != 0u) {
    for (var channel = 0u; channel < 4u; channel++) {
      edge.color[channel] = freezeLinkValue(previous.color[channel], next.color[channel], time, defaultColor[channel]);
    }
  }
  if ((channels & linkWidthChannel) != 0u) {
    edge.width = freezeLinkValue(previous.width, next.width, time, defaultWidth);
  }
  return edge;
}
