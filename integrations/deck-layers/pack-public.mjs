import { execFileSync, spawnSync } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Replay the archived WebGPU-only Deck candidate against the private Graph
// tarball. The ordinary Deck package build uses the current shared layer.
const root = new URL('../../', import.meta.url)
const repository = fileURLToPath(root)
const archivedRevision = 'daa210f9210e5a8502e8a2857bf82c8e4b4cd66c'
const archivedSources = {
  'index.ts': 'integrations/deck-layers/src/index.ts',
  'cosmos-graph-layer.ts': 'integrations/deck-layers/src/cosmos-graph-layer.ts',
  'graph-host.ts': 'experiments/graph-webgpu/deck-layers/graph-host.ts',
}
const release = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'))
const destination = resolve(process.argv[2] ?? 'dist')
const graphTarball = join(destination, `cosmos.gl-graph-${release.version}.tgz`)
await access(graphTarball)

if (spawnSync('git', ['cat-file', '-e', `${archivedRevision}^{commit}`], { cwd: repository, stdio: 'ignore' }).status !== 0) {
  throw new Error(`Fetch archived Lab revision ${archivedRevision} to replay the private WebGPU Deck candidate.`)
}

const peerDependencies = {
  '@cosmos.gl/graph': release.version,
  '@deck.gl/core': '10.0.0-alpha.3',
  '@luma.gl/core': '10.0.0',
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
  await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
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
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '--project', 'tsconfig.json'], { cwd: stage, stdio: 'inherit' })
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', destination], { cwd: stage, stdio: 'inherit' })
} finally {
  await rm(stage, { recursive: true, force: true })
}
