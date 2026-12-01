import { Graph } from '../../src/webgpu'
import { testPublicGeometry } from '../public-geometry'

testPublicGeometry('webgpu', (container, config) => new Graph(container, config))
