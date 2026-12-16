import { resolve } from 'path'
import { defineConfig } from 'vitest/config'
import { playwright } from '@vitest/browser-playwright'
import type { BrowserCommandContext } from 'vitest/node'
import { swiftShaderArgs } from './scripts/chromium-swiftshader.mjs'

// This exercise crashes the GPU process in the isolated, visible Chrome test runner.
const nativeDeckGpuLoss = process.env['COSMOS_TEST_NATIVE_DECK_GPU_LOSS'] === '1'
const softwareWebgpu = process.env['COSMOS_TEST_SWIFTSHADER'] === '1'
const sharedContracts = 'test/contracts/**/*.test.ts'

async function crashIsolatedGpu ({ page }: BrowserCommandContext): Promise<void> {
  if (!nativeDeckGpuLoss) throw new Error('GPU process loss requires the isolated visible Chrome runner')
  const browser = page.context().browser()
  if (!browser) throw new Error('Expected the runner-owned Chrome browser')
  const session = await browser.newBrowserCDPSession()
  try {
    await session.send('Browser.crashGpuProcess')
  } finally {
    await session.detach()
  }
}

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
          include: ['test/webgl/**/*.test.ts', 'test/unit/**/*.test.ts', sharedContracts],
          provide: { graphBackend: 'webgl', nativeDeckGpuLoss },
          testTimeout: 30000,
          sequence: { groupOrder: 1 },
          browser: {
            enabled: true,
            headless: !nativeDeckGpuLoss,
            screenshotFailures: false,
            provider: playwright(nativeDeckGpuLoss ? { launchOptions: { channel: 'chrome' } } : undefined),
            ...(nativeDeckGpuLoss ? { commands: { crashIsolatedGpu } } : {}),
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
            '@luma.gl/core', '@luma.gl/core/webgl', '@luma.gl/core/webgpu', '@luma.gl/engine', '@luma.gl/graph/api',
            'd3-selection', 'd3-transition', 'd3-zoom', 'd3-drag', 'd3-scale', 'd3-array',
            '@deck.gl/core', 'd3-color', 'd3-ease', 'dompurify', 'gl-bench/dist/gl-bench.module.js', 'gl-matrix', 'random',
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
