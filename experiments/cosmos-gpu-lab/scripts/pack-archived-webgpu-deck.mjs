import { execFileSync, spawnSync } from 'node:child_process'
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Replay the archived WebGPU-only Deck candidate against the private Graph
// tarball. The ordinary Deck package build uses the current shared layer.
const root = new URL('../../../', import.meta.url)
const repository = fileURLToPath(root)
const archivedRevision = 'daa210f9210e5a8502e8a2857bf82c8e4b4cd66c'
// Deck alpha accepts newer luma.gl patches. Keep both temporary npm installs
// on the same Device implementation as the archived Graph.
const archivedLuma = '10.0.0'
const overrides = Object.fromEntries(['core', 'engine', 'graph', 'shaders'].map(name => [`@luma.gl/${name}`, archivedLuma]))
const archivedSources = {
  'index.ts': 'integrations/deck-layers/src/index.ts',
  'cosmos-graph-layer.ts': 'integrations/deck-layers/src/cosmos-graph-layer.ts',
  'graph-host.ts': 'experiments/graph-webgpu/deck-layers/graph-host.ts',
}
const deckManifestPath = 'integrations/deck-layers/package.json'
const [output = 'dist', prepareInputs] = process.argv.slice(2)
const destination = resolve(output)

if (spawnSync('git', ['cat-file', '-e', `${archivedRevision}^{commit}`], { cwd: repository, stdio: 'ignore' }).status !== 0) {
  throw new Error(`Fetch archived Lab revision ${archivedRevision} to replay the private WebGPU Deck candidate.`)
}

// Pair the archived layer with its original Graph and consumer. The live
// private Graph build now uses the shared constructor and simulation API.
if (prepareInputs === '--prepare-inputs') {
  const snapshot = await mkdtemp(join(tmpdir(), 'cosmos-archived-deck-inputs-'))
  try {
    const archive = join(snapshot, 'source.tar')
    const graphPath = 'experiments/graph-webgpu'
    execFileSync('git', [
      'archive', '--output', archive, archivedRevision, graphPath, 'src', 'LICENCE',
      'CITATION.cff', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.typecheck.json',
    ], { cwd: repository, stdio: 'inherit' })
    execFileSync('tar', ['-xf', archive, '-C', snapshot], { stdio: 'inherit' })
    const graph = join(snapshot, graphPath)
    // The archived source imports the package root removed in later luma.gl 10 patches.
    execFileSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: snapshot, stdio: 'inherit' })
    execFileSync('pnpm', ['run', 'pack:public', destination], { cwd: graph, stdio: 'inherit' })
    await cp(join(graph, 'fixtures/deck-consumer'), destination, { recursive: true })
    const appPath = join(destination, 'package.json')
    const app = JSON.parse(await readFile(appPath, 'utf8'))
    await writeFile(appPath, JSON.stringify({ ...app, overrides }, null, 2) + '\n')
  } finally {
    await rm(snapshot, { recursive: true, force: true })
  }
}

const release = JSON.parse(execFileSync('git', ['show', `${archivedRevision}:${deckManifestPath}`], {
  cwd: repository,
  encoding: 'utf8',
}))
const graphTarball = join(destination, `cosmos.gl-graph-${release.version}.tgz`)
await access(graphTarball)

const peerDependencies = {
  '@cosmos.gl/graph': release.version,
  '@deck.gl/core': '10.0.0-alpha.3',
  '@luma.gl/core': archivedLuma,
}
const manifest = {
  name: release.name,
  version: release.version,
  private: true,
  type: 'module',
  license: release.license,
  sideEffects: false,
  files: ['dist'],
  main: './dist/index.js',
  types: './dist/index.d.ts',
  exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
  peerDependencies,
}

const stage = await mkdtemp(join(tmpdir(), 'cosmos-deck-pack-'))
try {
  console.log(`Staging the archived WebGPU Deck layer from ${archivedRevision}`)
  await mkdir(join(stage, 'src'))
  for (const [fileName, sourcePath] of Object.entries(archivedSources)) {
    const source = execFileSync('git', ['show', `${archivedRevision}:${sourcePath}`], { cwd: repository })
    await writeFile(join(stage, 'src', fileName), source)
  }
  await writeFile(join(stage, 'package.json'), JSON.stringify({ ...manifest, overrides }, null, 2) + '\n')
  // Install the packed candidate explicitly. Its public name and version are
  // shared by the WebGL release on npm during the migration.
  execFileSync('npm', [
    'install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', graphTarball,
  ], { cwd: stage, stdio: 'inherit' })
  await copyFile(new URL('LICENCE', root), join(stage, 'LICENCE'))
  await writeFile(join(stage, 'tsconfig.json'), JSON.stringify({
    extends: fileURLToPath(new URL('tsconfig.json', root)),
    compilerOptions: { baseUrl: '.', paths: {}, rootDir: 'src', outDir: 'dist', noEmitOnError: true },
    include: ['src'],
  }))
  const tsc = createRequire(new URL(deckManifestPath, root)).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '--project', 'tsconfig.json'], { cwd: stage, stdio: 'inherit' })
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', destination], { cwd: stage, stdio: 'inherit' })
} finally {
  await rm(stage, { recursive: true, force: true })
}
