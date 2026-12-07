struct Point {
  color: vec4f,
  metrics: vec4f,          // size, shape ID, stroke width, image size
  stroke: vec4f,
  ring: vec4f,             // negative alpha when there is no outline
  effects: vec4f,           // opacity, greyed flag, brightness of grey mix, default-channel mask (RGBA, size)
  imageIndex: f32,         // index into the currently submitted atlas, -1 for no image
}
struct Link {
  geometry: vec4f,         // point indices, width, pattern + 4 for arrowheads
  color: vec4f,
}

fn imageDiameter(p: Point, imageCount: u32) -> f32 {
  return select(0.0, p.metrics.w, p.imageIndex >= 0.0 && u32(p.imageIndex) < imageCount);
}

const pointColorChannel = 1u;
const pointSizeChannel = 2u;
const pointStrokeChannel = 4u;
const pointOpacityChannel = 8u;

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
  if ((channels & pointStrokeChannel) != 0u) {
    p.metrics.z = mix(previous.metrics.z,next.metrics.z,time);
    if (min(previous.stroke.a,next.stroke.a) >= 0.0) { p.stroke = mix(previous.stroke,next.stroke,time); }
  }
  if ((channels & pointOpacityChannel) != 0u) { p.effects.x = mix(previous.effects.x,next.effects.x,time); }
  return p;
}

fn freezePoint(previous: Point, next: Point, time: f32, channels: u32, size: f32) -> Point {
  var p = interpolatePoint(resolvePointDefaultSize(previous, size), resolvePointDefaultSize(next, size), time, channels);
  // A mix of a default and an explicit value is itself an explicit value. Two
  // default endpoints can still follow the configured default after this freeze.
  let previousDefaults = u32(previous.effects.w);
  let nextDefaults = u32(next.effects.w);
  let animated = select(0u, 15u, (channels & pointColorChannel) != 0u) | select(0u, 16u, (channels & pointSizeChannel) != 0u);
  let mixedDefaults = select(previousDefaults & nextDefaults, previousDefaults, time <= 0.0);
  p.effects.w = f32((nextDefaults & ~animated) | (mixedDefaults & animated));
  return p;
}
fn interpolateLink(previous: Link, next: Link, time: f32, animateWidth: f32) -> Link {
  var edge = next;
  edge.color = mix(previous.color,next.color,time);
  if (animateWidth > 0.0) { edge.geometry.z = mix(previous.geometry.z,next.geometry.z,time); }
  return edge;
}
