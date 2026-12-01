import type { Graph, GraphSimulation } from '../../../../../dist/index.js'
import { dependencies } from '../../../package.json'

type CosmosPackage = Pick<typeof import('../../../../../dist/index.js'), 'Graph' | 'GraphSimulation'>
type StandaloneWindow = Window & Partial<Record<'Cosmos', CosmosPackage>> & { luma?: { VERSION: string } }
type BundleOptions = { url?: string; replay?: boolean }

const workspaceLumaVersion = dependencies['@luma.gl/core']
const integrationBundleUrls = import.meta.env.LAB_INTEGRATION_BUNDLE_URLS as Record<'webgl' | 'webgpu', string> | undefined

// Optional at Lab build time: other experiments can run before either package has been built.
const bundles = import.meta.glob<string>([
  '../../../../../dist/index.min.js',
  '../../../../graph-webgpu/dist/index.min.js',
], { query: '?url', eager: true, import: 'default' })

async function loadPackage (engine: 'webgl' | 'webgpu', frame: Document, { url: bundleUrl, replay }: BundleOptions = {}): Promise<CosmosPackage> {
  const production = engine === 'webgl'
  const liveIntegrationUrl = replay ? undefined : integrationBundleUrls?.[engine]
  const url = bundleUrl ?? liveIntegrationUrl ?? bundles[production ? '../../../../../dist/index.min.js' : '../../../../graph-webgpu/dist/index.min.js']
  const command = production ? 'pnpm run build' : 'pnpm --filter @cosmos.gl/graph-webgpu build'
  if (!url) throw new Error(`Build the ${engine} package with ${command}, then restart or rebuild the Lab.`)
  await new Promise<void>((resolve, reject) => {
    const script = frame.createElement('script')
    script.src = new URL(url, document.baseURI).href
    script.onload = (): void => resolve()
    script.onerror = (): void => reject(new Error(`Could not load the ${engine} package from ${url}`))
    frame.head.append(script)
  })
  const { Cosmos: cosmos, luma } = frame.defaultView as StandaloneWindow
  if (!cosmos) throw new Error(`The ${engine} package did not expose Cosmos`)
  if (!replay && luma?.VERSION !== workspaceLumaVersion) {
    throw new Error(
      `The workspace ${engine} bundle reports luma ${luma?.VERSION ?? 'unknown'}. Expected ${workspaceLumaVersion}. ` +
      `Run ${command}, then restart or rebuild the Lab.`
    )
  }
  return cosmos
}

export async function loadGraphPackage (engine: 'webgl' | 'webgpu', frame: Document = document, bundle?: BundleOptions): Promise<typeof Graph> {
  const cosmos = await loadPackage(engine, frame, bundle)
  if (!cosmos.Graph) throw new Error(`The ${engine} package did not expose a Graph constructor`)
  return cosmos.Graph
}

export async function loadGraphSimulationPackage (engine: 'webgl' | 'webgpu', frame: Document): Promise<typeof GraphSimulation> {
  const cosmos = await loadPackage(engine, frame)
  if (!cosmos.GraphSimulation) throw new Error(`The ${engine} package did not expose a GraphSimulation constructor`)
  return cosmos.GraphSimulation
}

// Each standalone bundle keeps its own luma runtime in its viewer frame.
export const loadProductionBundle = (): Promise<typeof Graph> => loadGraphPackage('webgl')
