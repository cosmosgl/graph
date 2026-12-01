import { Graph } from '@cosmos.gl/graph'
import { testPublicGeometry } from './public-geometry'

testPublicGeometry('webgl2', (container, config) => new Graph(container, config))
