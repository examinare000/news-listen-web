import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'
import { configDefaults } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    // 全テストの並走では、単独で 1 秒前後の描画の test も 5 秒（既定）を超える（同時に 2 本流すと描画の test で 9 秒台、全体の最大は 15.1 秒まで実測）。
    // 時間切れの test の本体は走り続けて次の test を壊すので、負荷では切れない値にする。ハングは 30 秒で落ちる。
    testTimeout: 30_000,
    exclude: [...configDefaults.exclude, 'e2e/**'],
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, '.'),
    },
  },
})
