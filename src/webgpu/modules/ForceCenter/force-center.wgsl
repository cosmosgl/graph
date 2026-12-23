@group(0) @binding(0) var<storage, read> positions: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(2) var<uniform> params: vec4f;
@group(0) @binding(3) var<storage, read> centroid: array<vec4f>;

@compute @workgroup_size(64) fn center(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = id.x + id.y * groups.x * 64u;
  if (index >= arrayLength(&positions)) { return; }
  let positionSum = centroid[0];
  let delta = positionSum.xy / max(positionSum.z, 1.) - positions[index].xy;
  let velocity = delta * (params.z * params.w * 0.01);
  output[index] = vec4f(velocity, 0., 0.);
}
