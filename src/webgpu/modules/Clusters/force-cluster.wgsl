@group(0) @binding(0) var<storage, read> positions: array<vec4f>;
@group(0) @binding(1) var<storage, read> aggregates: array<vec4f>;
@group(0) @binding(2) var<storage, read> membership: array<i32>;
@group(0) @binding(3) var<storage, read> targets: array<vec4f>;
@group(0) @binding(4) var<storage, read> strengths: array<f32>;
@group(0) @binding(5) var<storage, read_write> forces: array<vec4f>;
@group(0) @binding(6) var<uniform> params: vec4f;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let index = id.x + id.y * groups.x * 64u;
  if (index >= arrayLength(&positions)) { return; }
  forces[index] = vec4f(0.);
  let group = membership[index];
  let point = positions[index];
  if (group < 0 || point.w > 0.5) { return; }
  let clusterTarget = targets[u32(group)];
  var destination = clusterTarget.xy;
  if (clusterTarget.z < 0.5) {
    let sum = aggregates[u32(group)];
    if (sum.z == 0.) { return; }
    destination = sum.xy / sum.z;
  }
  let delta = destination - point.xy;
  let velocity = delta * (params.z * params.w * strengths[index]);
  forces[index] = vec4f(velocity, 0., 0.);
}
