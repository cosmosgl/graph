@group(0) @binding(0) var<storage, read> positions: array<vec4f>;
@group(0) @binding(1) var<storage, read> attractors: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> forces: array<vec4f>;
@group(0) @binding(3) var<uniform> params: vec4f;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = id.x + id.y * groups.x * 64u;
  if (index >= arrayLength(&positions)) { return; }
  forces[index] = vec4f(0.);
  let point = positions[index];
  let attractor = attractors[index];
  if (attractor.w <= 0.5 || point.w > 0.5) { return; }
  let delta = attractor.xy - point.xy;
  let velocity = delta * (params.z * params.w * attractor.z);
  forces[index] = vec4f(velocity, 0., 0.);
}
