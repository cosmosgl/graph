import type { Graph, GraphSimulation, GraphSimulationConfig } from '../../../../../dist/index.js'
import { dependencies } from '../../../package.json'

type CosmosPackage = Pick<typeof import('../../../../../dist/index.js'), 'Graph' | 'GraphSimulation'>
type StandaloneWindow = Window & Partial<Record<'Cosmos', CosmosPackage>> & { luma?: { VERSION: string } }
type BundleOptions = { url?: string; replay?: boolean }
type PackageSimulation = Pick<GraphSimulation,
  'ready' | 'getClusterPositions' | 'getPointPositionsAsync' | 'trackPoints' | 'step' |
  'setPointPositions' | 'setPointPosition' | 'setPointClusters' | 'applyData'> & { readonly device?: GraphSimulation['device'] }

const workspaceLumaVersion = dependencies['@luma.gl/core']
const integrationBundleUrls = import.meta.env.LAB_INTEGRATION_BUNDLE_URLS as Record<'webgl' | 'webgpu', string> | undefined

const publicBundle = '../../../../../dist/index.min.js'

// Optional at Lab build time: shader experiments can run before Graph has been built.
const bundles = import.meta.glob<string>('../../../../../dist/index.min.js', { query: '?url', eager: true, import: 'default' })

async function loadPackage (engine: 'webgl' | 'webgpu', frame: Document, { url: bundleUrl, replay }: BundleOptions = {}): Promise<CosmosPackage> {
  const liveIntegrationUrl = replay ? undefined : integrationBundleUrls?.[engine]
  const url = bundleUrl ?? liveIntegrationUrl ?? bundles[publicBundle]
  const command = 'pnpm run build'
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

function supportsBackendSelection (cosmos: CosmosPackage): boolean {
  return cosmos.Graph?.prototype.backend === 'webgl'
}

export async function loadGraphPackage (engine: 'webgl' | 'webgpu', frame: Document = document, bundle?: BundleOptions): Promise<typeof Graph> {
  const cosmos = await loadPackage(engine, frame, bundle)
  if (!cosmos.Graph) throw new Error(`The ${engine} package did not expose a Graph constructor`)
  if (engine === 'webgpu' && supportsBackendSelection(cosmos)) {
    return new Proxy(cosmos.Graph, {
      construct (_, [container, config, device]: ConstructorParameters<typeof Graph>): Graph<true> {
        return new cosmos.Graph(container, { ...config, webgpu: true }, device)
      },
    })
  }
  return cosmos.Graph
}

export async function createPackageSimulation (engine: 'webgl' | 'webgpu', frame: Document, config: GraphSimulationConfig): Promise<{
  simulation: PackageSimulation;
  destroy: () => void;
}> {
  const cosmos = await loadPackage(engine, frame)
  if (engine === 'webgpu' && supportsBackendSelection(cosmos)) {
    const graph = new cosmos.Graph(null, { ...config, webgpu: true })
    return { simulation: graph.simulation, destroy: () => graph.destroy() }
  }
  if (!cosmos.GraphSimulation) throw new Error(`The ${engine} package did not expose a GraphSimulation constructor`)
  const simulation = new cosmos.GraphSimulation(config)
  return { simulation, destroy: () => simulation.destroy() }
}

// Each standalone bundle keeps its own luma runtime in its viewer frame.
export const loadProductionBundle = (): Promise<typeof Graph> => loadGraphPackage('webgl')
