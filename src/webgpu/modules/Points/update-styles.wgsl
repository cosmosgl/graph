struct Edits {
  stride: f32,
  colorFields: f32,
  sizeFields: f32,
  strokeColorFields: f32,
  strokeWidthFields: f32,
  ringFields: f32,
  fields: array<f32>,
}
@group(0) @binding(0) var<storage, read_write> points: array<Point>;
@group(0) @binding(1) var<storage, read> edits: Edits;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) invocation: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let i = invocation.x + invocation.y * groups.x * 64u;
  let stride = u32(edits.stride);
  let at = i * stride;
  if (at >= arrayLength(&edits.fields)) { return; }

  let colorFields = u32(edits.colorFields);
  let sizeFields = u32(edits.sizeFields);
  let strokeColorFields = u32(edits.strokeColorFields);
  let strokeWidthFields = u32(edits.strokeWidthFields);
  var defaults = u32(points[i].effects.w);
  if (colorFields > 0u) {
    points[i].color = vec4f(edits.fields[at], edits.fields[at + 1u], edits.fields[at + 2u], edits.fields[at + 3u]);
    defaults = (defaults & 16u) | u32(edits.fields[at + 4u]);
  }
  if (sizeFields > 0u) {
    let size = at + colorFields;
    points[i].metrics.x = edits.fields[size];
    points[i].metrics.w = edits.fields[size + 1u];
    defaults = (defaults & 15u) | u32(edits.fields[size + 2u]);
  }
  if (colorFields + sizeFields > 0u) { points[i].effects.w = f32(defaults); }

  if (strokeColorFields > 0u) {
    let color = at + colorFields + sizeFields;
    points[i].stroke = vec4f(edits.fields[color], edits.fields[color + 1u], edits.fields[color + 2u], edits.fields[color + 3u]);
    points[i].strokeDefaultColorWeight = edits.fields[color + 4u];
  }
  let strokeWidthOffset = colorFields + sizeFields + strokeColorFields;
  if (strokeWidthFields > 0u) {
    points[i].metrics.z = edits.fields[at + strokeWidthOffset];
    points[i].strokeDefaultWidthWeight = edits.fields[at + strokeWidthOffset + 1u];
  }
  let ringFields = u32(edits.ringFields);
  let ringOffset = strokeWidthOffset + strokeWidthFields;
  if (ringFields > 0u) {
    let ring = at + ringOffset;
    points[i].ring = vec4f(edits.fields[ring], edits.fields[ring + 1u], edits.fields[ring + 2u], edits.fields[ring + 3u]);
  }
  // An optional trailing field carries the resolved point shape.
  let shapeOffset = ringOffset + ringFields;
  if (shapeOffset < stride) { points[i].metrics.y = edits.fields[at + shapeOffset]; }
}
