# AGENTS.md — agent/contributor guide for cosmos.gl

`@cosmos.gl/graph` (cosmos.gl) is a GPU-accelerated force-graph **layout and rendering engine** for the
browser: WebGL 2 (via luma.gl), with the force simulation and the drawing both running in GLSL shaders,
built to render hundreds of thousands of points and links interactively. It renders node–link graphs
(points + links) and pure point/scatter layouts (points, no links). TypeScript + GLSL; no backend.

This file orients an AI agent (or a new contributor) to the codebase. For project governance and the
contribution process, see `CONTRIBUTING.md`, `CHARTER.md`, `CODE_OF_CONDUCT.md`, and `GOVERNANCE.md`.

Follow [Performance and API responsibilities](CONTRIBUTING.md#performance-and-api-responsibilities)
across all features, backends, and integrations. Document caller responsibilities and preserve
supported behavior. In reviews, ask which guarantee justifies extra work and which users pay for it.

## Codebase map (`src/`)

- `index.ts` — public API: the `Graph` class and its data-ingest methods (`setPointPositions`,
  `setLinks`, `setPointColors` / `setPointSizes` / `setPointShapes`, `setLinkColors` / `setLinkWidths`,
  `setConfig`, …). JSDoc documents the exact typed-array layout each method expects.
- `config.ts` — `GraphConfigInterface`: every configuration option (point/link styling, the
  `simulation*` forces, zoom/interaction, sampling distances). `GraphConfig` is its `Partial`.
- `variables.ts` — `defaultConfigValues`: the default value for every config key (typed to stay
  exhaustive against `GraphConfigInterface`); the single source for defaults.
- `modules/GraphData/` — the data model: the `PointShape` enum and the `GraphData` class, whose
  `inputPoint*` / `inputLink*` fields enumerate every per-element channel the engine consumes, plus
  validation and default-fill.
- `modules/` — per-force and per-render modules (ForceManyBody, ForceLink, ForceGravity, ForceCenter,
  ForceMouse, Clusters, Points, Lines, Zoom, Drag, Store), each with its GLSL shaders.
  In those shaders **every data-texture read uses `texelFetch`** — `texelFetch(tex, ivec2(index), 0)`
  where an index is at hand, `texelFetch(tex, ivec2(gl_FragCoord.xy), 0)` in a full-screen pass that
  writes one output per element. Never address a data texture with a normalized coordinate:
  `index / textureSize` lands on a texel *boundary*, where the sampler's floor can fall to the previous
  texel and silently return another element's data, and the `(index + 0.5) / textureSize` centre form
  only hides that behind a half-texel margin. `texture()` is reserved for genuine UV sampling, where a
  continuous coordinate and filtering are the point — in this codebase, only the image atlas.
- `stories/` — Storybook examples plus the `configuration.mdx` / `api-reference.mdx` docs — the best
  worked examples of building the input arrays. One sidebar section per `*.stories.ts` file, each
  named for the feature area it teaches (get-started, points, links, forces, interaction,
  updating-data, showcase, performance), with the story implementations in the matching subfolder.
  Sections stay flat — a nested section turns its parent into a sidebar folder, which reads as a
  different kind of thing from every other section.
  Audience and intent are story `tags` (`beginner`, `advanced`, `perf`, `interactive`, `large-data`,
  `labels`) rather than sections, so nothing has to be filed twice; `.storybook/preview.ts` holds the
  tag vocabulary and the sidebar order, and both must stay inline literals for Storybook to index them.
  Stories that belong to an integration package live with it (`integrations/*/src/stories/`) and are
  globbed by the same root Storybook into the same flat sidebar.
  Follow the [Storybook example UI guidance](CONTRIBUTING.md#storybook-example-ui) when adding or updating an example.
- `helper.ts` — utilities (e.g. `getRgbaColor`: parse a CSS/hex color into a normalized RGBA tuple).

`integrations/deck-layers/` — the `@cosmos.gl/deck-layers` workspace package: a deck.gl layer that runs
and draws a cosmos.gl graph. `CosmosGraphLayer` (a primitive deck `Layer`: owns a headless `Graph` on
deck's device or draws an app-provided `graph`, steps it from deck's timeline, dual object/binary data
modes with deck accessors converted to cosmos's channels, cosmos's `GraphConfig` as `config`) — its
only layer export. It renders through the engine's host-embedding hooks — `setViewTransform` with
deck's camera, then `drawToRenderPass` into deck's pass — so cosmos's own renderer draws, and no
shader lives in the package. deck picking works the same way: in deck's pick pass the layer calls
`drawToRenderPass` with `picking`, and cosmos draws index colors in deck's encoding. The former
points/links sublayers live on as story code (`src/stories/custom-deck-layers/`), the worked example
of a renderer over `PositionTextureSource`. Versioned in lockstep with the root package
(`pnpm bump <version>` sets both; `scripts/check-lockstep.mjs` guards every publish).

`migration-notes.md` documents **breaking changes only** — data-format and config changes that require
users to update their code (v1→v3: the move to `Float32Array` ingest, the v3 config renames, RGBA
normalized to 0..1). Read it before touching the public API or config keys. Do **not** add an entry here
for non-breaking work (new features, internal rewrites, backward-compatible additions) — that goes in
`history/` instead.

`history/` is the running log of **why** changes happened (intent and tradeoffs; git records the *what*).
Entries live at `history/YYYY/YYYY-MM-DD-topic.md`; see `history/PROMPT.md` for the format, or run the
`history` skill (`/history <why>`), which drafts one.

## Data model in one paragraph

The engine ingests **flat typed arrays**, not objects. `setPointPositions(Float32Array)` is
`[x0, y0, x1, y1, …]` (point count = length / 2) and establishes the index space everything else aligns
to; `setLinks(Float32Array)` is `[src0, tgt0, src1, tgt1, …]` of **point indices**. Per-element visual
channels (colors as RGBA in 0..1, sizes, widths, shapes) are parallel arrays. Presence of links ⇒ a
graph visualization; positions only ⇒ a point/scatter visualization.

## Dev workflow

Requires Node ≥ 22, pnpm ≥ 10 (the repo is a pnpm workspace: the root is the publishable
`@cosmos.gl/graph` package; integration packages live under `integrations/*`).

- `pnpm run storybook` — the primary dev loop (live examples at `:6006`). Per `CONTRIBUTING.md`, add or
  update a Storybook example when you add a feature or change configuration / public methods.
- `pnpm run build` — production build (Vite, ES + UMD).
- `pnpm run watch` — rebuild on change.
- `pnpm run lint` — ESLint over `src` (`lint-staged` runs on commit).
- `pnpm test` — the Graph and Deck browser suite in Playwright Chromium, with WebGL and WebGPU
  configured in `vitest.config.ts`. `pnpm run test:watch` watches both. Put shared public behaviors
  in `test/contracts/`, where they run against both backends. Shared Graph tests use
  `test/graph-contract.ts` to select the backend through the public constructor. Native resource
  and API checks live in `test/webgl/` and `test/webgpu/`. Tests of pure logic in `test/unit/` run
  once. On machines without a WebGPU-capable GPU, use `COSMOS_TEST_SWIFTSHADER=1 pnpm test`, as CI does.
- `pnpm run typecheck` — `tsc --noEmit` over everything we author, stories and `test/` included
  (the base `tsconfig.json` drives declaration emit, so it is scoped to what ships and excludes
  `src/stories`; `tsconfig.typecheck.json` widens the program). **Ensure the project lints,
  typechecks, and builds before opening a PR.**

## Contributing

Per `CONTRIBUTING.md`: fork, branch from `main`, code, make sure lint, typecheck and build pass, add a Storybook
example if you changed behavior/config/public API, then open a PR. Contributions are MIT-licensed.

## Commits

Sign off every commit: `git commit -s` (adds the `Signed-off-by` trailer). When amending or rebasing
existing commits, `git rebase --signoff <base>` adds it to each. The repo enforces **DCO**
(`.github/dco.yml`) and rejects unsigned commits from non-members. AI/tool-assisted commits also
carry a `Co-authored-by:` trailer (see the log).

**Subject** — Conventional Commits, `type(scope): summary`, lowercase, no trailing period. Types in
use: `fix`, `feat`, `docs`, `refactor`, `build`, `chore`, `perf`; scope names the area (`force`,
`points`, `transitions`, `zoom`, `links`, `stories`, `data`, …). An em-dash clause often carries the
key consequence — e.g. `fix(data): resolve NaN channels at read time — caller arrays are never edited`.

**Body** (anything non-trivial) — lead with the *problem and why it mattered*, not the "what"; frame
the fix as an invariant or contract; follow with reasoned bullets that say *why* each change, not just
the mechanic; close with the resulting guarantee. Wrap ~72 columns. The model to imitate:
`fix(data): resolve NaN size/color channels at read time` (`1c00abea`) — find it with
`git log --grep` if the hash has since been rewritten by a rebase/squash-merge.

After a cosmos.gl behavior / config / public-API change, add or update the `history/` entry (`/history`).
Repo tooling (CI, `engines`, build scripts) and small fixes don't warrant one.

For fixes confined to the private WebGPU candidate, record the behavior in the
regression test and the reason in the commit. Choose regressions by the distinct
failures they catch. Document deliberate differences from WebGL beside the feature
comparison. The production PR should include one concise history entry explaining
the switch and its lasting tradeoffs. The usual history guidance applies to changes
that also affect the public Graph or Deck packages before cutover.
