import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, loadConfigFromFile } from 'vite'

const [websiteArg, graphArg, backend, outputArg, smokeArg, ...extra] = process.argv.slice(2)
if (!websiteArg || !graphArg || !outputArg || !['webgl', 'webgpu'].includes(backend) ||
    (smokeArg !== undefined && smokeArg !== '--smoke') || extra.length) {
  throw new Error('Usage: build-website-replay.mjs <website-dir> <installed-graph-dir> <webgl|webgpu> <fresh-output-dir> [--smoke]')
}

const website = realpathSync(websiteArg)
const graphPackage = realpathSync(graphArg)
const output = join(realpathSync(dirname(resolve(outputArg))), basename(resolve(outputArg)))
const workspace = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
assert.ok(output !== website && !output.startsWith(website + sep), 'Output must be outside the input website')
assert.ok(graphPackage !== workspace && graphPackage !== dirname(website), 'Install a Graph archive outside its source checkout')
const smoke = smokeArg === '--smoke'
const graphName = '@cosmos.gl/graph'
const manifest = JSON.parse(readFileSync(join(graphPackage, 'package.json'), 'utf8'))
assert.equal(manifest.name, graphName)
const entry = realpathSync(resolve(graphPackage, manifest.module ?? manifest.main))
assert.ok(entry.startsWith(graphPackage + sep), 'Graph entry must be inside the installed package')
const hashFile = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const standalone = resolve(graphPackage, manifest.jsdelivr ?? 'dist/index.min.js')
const entrySha256 = hashFile(entry)
const standaloneSha256 = existsSync(standalone) ? hashFile(standalone) : null

// Build from a scratch copy, retaining the public HTML, site config, datasets and worker.
// Refuse a reused output directory so an earlier build or result cannot be overwritten.
mkdirSync(output)
cpSync(website, output, {
  recursive: true,
  filter: source => !['dist', 'node_modules', '.eslintcache'].includes(basename(source)) && !basename(source).startsWith('.env'),
})
// The source tsconfig extends the workspace config. Vite can use the existing
// config without copying a second workspace beside each scratch build.
const tsconfigPath = join(output, 'tsconfig.json')
const tsconfig = JSON.parse(readFileSync(tsconfigPath, 'utf8'))
tsconfig.extends = resolve(website, tsconfig.extends)
writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n')

const overlay = fileURLToPath(new URL('./website-replay.patch', import.meta.url))
execFileSync('git', ['apply', overlay], {
  cwd: output,
  env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(output) },
  stdio: 'inherit',
})

const websiteModules = join(website, 'node_modules')
const modules = join(output, 'node_modules')
mkdirSync(join(modules, '@cosmos.gl'), { recursive: true })
for (const name of readdirSync(websiteModules)) {
  if (!name.startsWith('.') && name !== '@cosmos.gl') symlinkSync(realpathSync(join(websiteModules, name)), join(modules, name))
}
symlinkSync(graphPackage, join(modules, graphName))

const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, join(output, 'vite.config.ts'))
const { alias, ...resolveOptions } = config.resolve
const { '@/graph': workspaceGraph, ...aliases } = alias
let graphChunks = []
await build({
  ...config,
  configFile: false,
  root: output,
  resolve: { ...resolveOptions, alias: { ...aliases, [graphName]: entry } },
  define: {
    ...config.define,
    LAB_WEBSITE_BACKEND: JSON.stringify(backend),
    LAB_WEBSITE_SMOKE: JSON.stringify(smoke),
    'import.meta.env.VITE_ROADS_DATASET_URL': 'undefined',
  },
  plugins: [...(config.plugins ?? []), {
    name: 'identify-installed-graph',
    generateBundle (_options, bundle) {
      graphChunks = Object.values(bundle)
        .filter(chunk => chunk.type === 'chunk' && chunk.modules[entry]?.renderedLength > 0)
        .map(chunk => chunk.fileName)
      assert.ok(graphChunks.length > 0, `The build did not bundle the installed Graph entry ${entry}`)
    },
  }],
})

const packageProof = {
  backend,
  smoke,
  website,
  graphPackage,
  name: manifest.name,
  version: manifest.version,
  entry,
  entrySha256,
  standaloneSha256,
  overlaySha256: hashFile(overlay),
  graphChunks,
  graphChunkSha256: Object.fromEntries(graphChunks.map(file => [file, hashFile(join(output, 'dist', file))])),
}
writeFileSync(join(output, 'replay-package.json'), JSON.stringify(packageProof, null, 2) + '\n')
console.log(JSON.stringify(packageProof, null, 2))
