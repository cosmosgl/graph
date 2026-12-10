# Contributing to _Cosmos_
We want to make contributing to this project as easy and transparent as possible.

## Code of Conduct
cosmos.gl has a Code of Conduct that we expect project participants to adhere
to. Please read [the full text](https://github.com/cosmos.gl/graph/CODE_OF_CONDUCT.md) so that you can understand
what actions will and will not be tolerated.

## Performance and API responsibilities

Apply the charter’s [Performance First](CHARTER.md#section-0-guiding-principles-optional) principle
across Cosmos, including all backends and integrations. **Keep the common case efficient by making
application responsibilities explicit.**

- Document what callers must provide, how long inputs must stay valid, and when changes take effect.
  Where misuse is easy, show the correct sequence and explain what can go wrong in the API reference.
- Cosmos owns correctness for supported calls, including validation the API promises, resource cleanup,
  and the ordering of asynchronous results. Preserve existing guarantees when optimizing.
- Before adding a defensive copy, full scan, GPU readback, or extra state, identify the guarantee it
  protects and who pays for it. Avoid adding work for every graph solely to recover from misuse.
  When extra work is necessary, limit it to the operations that need it and explain the tradeoff.

For example, copying one million links just to guard against unexpected edits to a caller’s
`Float32Array` costs 8 MB per copy. Document how to [update data arrays](src/stories/api-reference.mdx#data_arrays)
and let applications that need two versions keep a separate array.

## Our Development Process
We use Storybook to simplify the development process. You can start it by running `pnpm run storybook` in the root directory.

For the WebGPU migration, run `pnpm run storybook:webgpu` in a second terminal. The WebGL preview uses port 6006 and the WebGPU preview uses 6007. Each preview compiles the same story files against its own Graph entry. With both running, `node scripts/check-storybook-pair.mjs` checks that **Examples → Get Started → Quick Start** paints points with each engine in Chrome. The WebGPU static preview builds with `pnpm run build:storybook:webgpu`.

To compare a single gravity step and endpoint picking in both built packages, open **Run the same Graph application** in the GPU Lab. [Lab setup and comparison](experiments/cosmos-gpu-lab/src/experiments/production-graph-api/method.md)
If you've added a new feature, changed the configuration or public methods, please add a new example with its source code to Storybook if applicable and suggest changes to the docs.
For non-trivial changes, consider adding a short note in `history/` to capture **why** the change happened.
Use `history/README.md` for guidance, `history/PROMPT.md` to draft it with any LLM, or run the repo's `/history <why>` skill in Codex/Claude Code to let it gather context and write the file automatically. For follow-up commits that extend a topic that already has an entry, use `/history --update` to revise the latest entry in place.

### Storybook example UI

- Match the typography, spacing, and controls of a related story.
- Keep text that helps readers choose an action, understand its state, or interpret a result.
  Put longer explanations in the story’s opening source comment.
- If readers need guidance, give it once in plain language.
- Check narrow and wide previews for misaligned elements, uneven spacing, and awkward wrapping.

## Pull Requests
We actively welcome pull requests. If you want to submit one, please follow the following process:

1. Fork the repo and create your branch from `main`;
2. Code;
3. Make sure the project lints, typechecks, and builds after your changes;
4. Submit your PR!

## License
By contributing to _Cosmos_, you agree that your contributions will be licensed its MIT license.
