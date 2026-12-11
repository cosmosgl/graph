struct ChangedWord { index: u32, changed: u32, grey: u32 }
@group(0) @binding(0) var<storage, read_write> links: array<Link>;
@group(0) @binding(1) var<storage, read> highlights: array<ChangedWord>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) invocation: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let lane = invocation.x + invocation.y * groups.x * 64u;
  if (lane / 32u >= arrayLength(&highlights)) { return; }
  let word = highlights[lane / 32u];
  let bit = 1u << (lane % 32u);
  if ((word.changed & bit) == 0u) { return; }
  let id = word.index * 32u + lane % 32u;
  let flags = u32(links[id].geometry.w) & ~linkGreyedFlag;
  links[id].geometry.w = f32(flags | select(0u, linkGreyedFlag, (word.grey & bit) != 0u));
}
