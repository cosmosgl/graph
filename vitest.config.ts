import { resolve } from 'path'
import { defineConfig } from 'vitest/config'
import { playwright } from '@vitest/browser-playwright'
import { swiftShaderArgs } from './scripts/chromium-swiftshader.mjs'

const softwareWebgpu = process.env['COSMOS_TEST_SWIFTSHADER'] === '1'
const sharedContracts = 'test/contracts/**/*.test.ts'

// Both backends run in Chromium with a real graphics context.
// eslint-disable-next-line import/no-default-export
export default defineConfig({
  resolve: {
    alias: {
      '@/graph': resolve(__dirname, 'src/'),
      '@cosmos.gl/graph': resolve(__dirname, 'src/'),
      '@cosmos.gl/deck-layers': resolve(__dirname, 'integrations/deck-layers/src/'),
    },
  },
  test: {
    // Chromium runs WebGL on SwiftShader, so give each browser file the CPU budget.
    maxWorkers: 1,
    projects: [
      {
        extends: true,
        test: {
          name: 'webgl',
          include: ['test/deck-layers.test.ts', 'test/webgl/**/*.test.ts', 'test/unit/**/*.test.ts', sharedContracts],
          provide: { graphBackend: 'webgl' },
          testTimeout: 30000,
          sequence: { groupOrder: 1 },
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
      {
        extends: true,
        cacheDir: 'node_modules/.vite-webgpu',
        define: { 'import.meta.env.COSMOS_TEST_SWIFTSHADER': softwareWebgpu },
        optimizeDeps: {
          include: [
            '@luma.gl/core', '@luma.gl/core/webgl', '@luma.gl/core/webgpu', '@luma.gl/engine', '@luma.gl/graph',
            'd3-selection', 'd3-transition', 'd3-zoom', 'd3-drag', 'd3-scale', 'd3-array',
            'd3-color', 'd3-ease', 'dompurify', 'gl-bench/dist/gl-bench.module.js', 'gl-matrix', 'random',
          ],
        },
        test: {
          name: 'webgpu',
          include: ['test/webgpu/**/*.test.ts', sharedContracts],
          provide: { graphBackend: 'webgpu' },
          sequence: { groupOrder: 2 },
          // The first SwiftShader submission can include shader compilation.
          expect: { poll: { timeout: softwareWebgpu ? 30000 : 8000 } },
          ...(softwareWebgpu ? { testTimeout: 60000 } : {}),
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright({
              launchOptions: {
                channel: 'chromium',
                args: softwareWebgpu ? swiftShaderArgs : ['--enable-unsafe-webgpu'],
              },
            }),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
})
