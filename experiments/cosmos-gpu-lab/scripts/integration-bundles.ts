import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { PluginOption, UserConfig } from 'vite'

const engines = ['webgl', 'webgpu'] as const

export function integrationBundles (manifestPath = process.env.LAB_INTEGRATION_BUNDLES): PluginOption {
  if (!manifestPath) return false

  const manifest = resolve(manifestPath)
  const declared = JSON.parse(readFileSync(manifest, 'utf8')) as {
    revision?: string;
    bundles?: Partial<Record<typeof engines[number], { path?: string; sha256?: string }>>;
  } | null
  const revision = declared?.revision
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error('LAB_INTEGRATION_BUNDLES needs a full Git commit SHA in revision')
  }
  if (process.env.LAB_SOURCE_REVISION && process.env.LAB_SOURCE_REVISION !== revision) {
    throw new Error('LAB_SOURCE_REVISION must match the integration bundle manifest revision')
  }

  const artifacts = engines.map(engine => {
    const file = declared?.bundles?.[engine]
    if (typeof file?.path !== 'string' || !file.path || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error(`LAB_INTEGRATION_BUNDLES needs a path and SHA-256 for ${engine}`)
    }
    const bytes = readFileSync(resolve(dirname(manifest), file.path))
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== file.sha256) throw new Error(`LAB_INTEGRATION_BUNDLES SHA-256 mismatch for ${engine}`)
    return { engine, bytes, sha256, fileName: `__cosmos_lab_bundles/${engine}-${sha256}.js` }
  })

  return {
    name: 'cosmos-lab-integration-bundles',
    config (_, { command }): UserConfig {
      const prefix = command === 'build' ? './' : '/'
      const urls = Object.fromEntries(artifacts.map(({ engine, fileName }) => [engine, prefix + fileName]))
      return {
        define: {
          // eslint-disable-next-line @typescript-eslint/naming-convention -- Vite replaces the full expression.
          'import.meta.env.LAB_INTEGRATION_BUNDLE_URLS': JSON.stringify(urls),
        },
      }
    },
    configResolved ({ logger }): void {
      const hashes = artifacts.map(({ engine, sha256 }) => `${engine} ${sha256}`)
      logger.info(`Lab integration bundles at ${revision}\n${hashes.join('\n')}`)
    },
    configureServer (server): void {
      for (const { bytes, fileName } of artifacts) {
        server.middlewares.use((request, response, next): void => {
          if (request.url !== `/${fileName}`) {
            next()
            return
          }
          response.setHeader('Content-Type', 'text/javascript; charset=utf-8')
          response.end(bytes)
        })
      }
    },
    generateBundle (): void {
      for (const { bytes, fileName } of artifacts) this.emitFile({ type: 'asset', fileName, source: bytes })
    },
  }
}
