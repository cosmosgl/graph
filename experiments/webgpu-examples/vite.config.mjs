import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const path = relative => fileURLToPath(new URL(relative, import.meta.url))

export default defineConfig({
  base: './',
  resolve: {
    alias: {
      '@/graph': path('../../src'),
      '@cosmos.gl/graph': path('./graph.mjs'),
      '@cosmos.gl/deck-layers': path('../../integrations/deck-layers/src'),
    },
  },
  plugins: [{
    name: 'webgpu-examples',
    enforce: 'pre',
    resolveId (source, importer) {
      if (!importer?.includes('/deck-layers/src/stories/')) return
      if (source === '@deck.gl/core') return path('./deck.mjs')
      if (source === './custom-deck-layers/points-layer' || source === './custom-deck-layers/links-layer') {
        return path('./custom-layers.mjs')
      }
    },
    transform (code, id) {
      // Only change the comparison's opening choice. Its four timed passes select their own backends.
      if (id.endsWith('/performance/backend-comparison.ts')) {
        return code.replace("let selected: Renderer = 'WebGL2'", "let selected: Renderer = 'WebGPU'")
      }
    },
  }],
})
