import { defineConfig } from 'vitest/config'
import base from './vitest.config'

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['src/remote/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/remote/**/*.ts', 'src/tauri/remote.ts', 'src/tauri/remote-titles.ts', 'remote/web/drafts.ts'],
      exclude: ['**/*.test.ts'],
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: 'test-results/remote-coverage',
    },
  },
})
