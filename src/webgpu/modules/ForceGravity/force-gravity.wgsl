@group(0) @binding(0) var<storage, read> positions: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(2) var<uniform> params: vec4f;

@compute @workgroup_size(64) fn gravity(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = id.x + id.y * groups.x * 64u;
  if (index >= arrayLength(&positions)) { return; }
  let delta = params.xy - positions[index].xy;
  let velocity = delta * (params.z * params.w * 0.1);
  output[index] = vec4f(velocity, 0., 0.);
}
