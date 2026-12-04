import { defineConfig } from 'vitest/config'

export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'jsdom',
    include: ['tests-ui/**/*.test.tsx'],
    globals: false,
    maxWorkers: 2,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
})
