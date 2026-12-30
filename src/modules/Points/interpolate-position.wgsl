@group(0) @binding(0) var<storage, read> previous: array<vec4f>;
@group(0) @binding(1) var<storage, read> destinations: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> live: array<vec4f>;
@group(0) @binding(3) var<uniform> progress: f32;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let i = id.x + id.y * groups.x * 64u;
  if (i >= arrayLength(&destinations)) { return; }
  let to = destinations[i];
  var xy = to.xy;
  if (i < arrayLength(&previous)) {
    let start = previous[i];
    let finiteSource = (bitcast<u32>(start.x) & 0x7f800000u) != 0x7f800000u;
    if (to.w != 0.0) {
      xy = start.xy;
    } else if (finiteSource && progress < 1.0) {
      xy = mix(start.xy, to.xy, progress);
    }
  }
  live[i] = vec4f(xy, live[i].z, to.w);
}
