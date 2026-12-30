@group(0) @binding(0) var<storage, read_write> links: array<Link>;
@group(0) @binding(1) var<storage, read> styleFlags: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) invocation: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let i = invocation.x + invocation.y * groups.x * 64u;
  if (i + 1u >= arrayLength(&styleFlags)) { return; }
  let mask = styleFlags[0];
  links[i].flags = (links[i].flags & ~mask) | (styleFlags[i + 1u] & mask);
}
