import { defineConfig } from 'vite'
import { integrationBundles } from './scripts/integration-bundles'
import { performanceChartData } from './scripts/performance-chart-data'

const chartDataId = 'virtual:performance-chart-data'

export default defineConfig({
  appType: 'spa',
  plugins: [integrationBundles(), {
    name: 'performance-chart-data',
    resolveId (id) {
      if (id === chartDataId) return `\0${chartDataId}`
    },
    load (id) {
      if (id === `\0${chartDataId}`) return `export const performanceChartData = ${JSON.stringify(performanceChartData)}`
    },
  }],
  build: { rollupOptions: { input: ['index.html', 'production-viewer.html'] } },
  base: './',
  optimizeDeps: { include: ['d3-scale', 'd3-array'] },
})
