import { resolve } from 'path'
import { defineConfig } from 'vitest/config'
import { playwright } from '@vitest/browser-playwright'
import { swiftShaderArgs } from './scripts/chromium-swiftshader.mjs'

const software = process.env['COSMOS_TEST_SWIFTSHADER'] === '1'

// eslint-disable-next-line import/no-default-export
export default defineConfig({
  cacheDir: 'node_modules/.vite-webgpu',
  resolve: {
    alias: {
      '@/graph': resolve(__dirname, 'src/'),
      '@cosmos.gl/graph': resolve(__dirname, 'src/'),
      '@cosmos.gl/deck-layers': resolve(__dirname, 'integrations/deck-layers/src/'),
    },
  },
  define: { 'import.meta.env.COSMOS_TEST_SWIFTSHADER': software },
  optimizeDeps: {
    include: [
      '@luma.gl/core', '@luma.gl/core/webgl', '@luma.gl/core/webgpu', '@luma.gl/engine', '@luma.gl/graph',
      'd3-selection', 'd3-transition', 'd3-zoom', 'd3-drag', 'd3-scale', 'd3-array',
      '@deck.gl/core', 'd3-color', 'd3-ease', 'dompurify', 'gl-bench/dist/gl-bench.module.js', 'gl-matrix', 'random',
    ],
  },
  test: {
    include: ['test/webgpu/**/*.test.ts'],
    // The first SwiftShader submission can include shader compilation.
    expect: { poll: { timeout: software ? 30000 : 8000 } },
    ...(software ? { testTimeout: 60000, maxWorkers: 1 } : {}),
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright({
        launchOptions: software
          ? { channel: 'chromium', args: swiftShaderArgs }
          : { channel: 'chrome', args: ['--enable-unsafe-webgpu'] },
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
})
