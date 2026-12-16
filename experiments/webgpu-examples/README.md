# WebGPU examples

From the repository root, run `pnpm exec vite experiments/webgpu-examples`
and open the local URL in a WebGPU browser. Pick an example from the menu
or use the arrows. **Open example** runs just that example in a new tab.

For a static build, run `pnpm exec vite build experiments/webgpu-examples`.
Serve `experiments/webgpu-examples/dist/` on localhost or HTTPS. Examples
that fetch remote data still need network access.

The gallery calls the original examples and their loaders directly, without
running Storybook. The local Vite configuration selects WebGPU for Graph and
Deck. The comparison opens on WebGPU and keeps both benchmark backends.
Custom deck layers and Mini graphs reuse the Lab's WebGPU shaders and
thumbnail background.
