import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { expectedLassoMeshHash, lassoMeshSeed } from './lasso-story-fixture.mjs'

const repo = new URL('../../../', import.meta.url)
const src = fileURLToPath(new URL('src', repo))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// Prepare once in Node. The timed page loads only its chosen standalone Graph,
// and the ordinary story keeps using its unseeded mesh generator.
export async function prepareLassoBenchmarkFixture() {
  const server = await createServer({
    root: fileURLToPath(repo),
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { '@cosmos.gl/graph': src, '@/graph': src } },
  })
  try {
    const { generateMeshData } = await server.ssrLoadModule('/src/stories/generate-mesh-data.ts')
    const originalRandom = Math.random
    let state = lassoMeshSeed
    let mesh
    try {
      Math.random = () => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0
        return state / 4294967296
      }
      mesh = generateMeshData(150, 150, 25, 0)
    } finally {
      Math.random = originalRandom
    }
    assert.equal(mesh.links.length, 0)
    const arrays = [mesh.pointPositions, mesh.pointColors, Uint32Array.from(mesh.pointClusters)]
    const sections = arrays.map(array => Buffer.from(array.buffer, array.byteOffset, array.byteLength))
    assert.deepEqual(sections.map(sha256), [
      expectedLassoMeshHash,
      'b16d6e50ddd4a9e91de081b2ab668845cd26f31a0d330317551ff35f60ca71dc',
      'd48c883cde8793d01c6936f7b7a14e4c1a22bd41a180e51ca6560bef53f22e3f',
    ])
    return Buffer.concat(sections)
  } finally {
    await server.close()
  }
}
