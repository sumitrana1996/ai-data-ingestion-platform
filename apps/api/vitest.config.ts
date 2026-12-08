import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/**
 * Two suites:
 * - unit: src/**\/*.spec.ts, no database, runs in milliseconds.
 * - integration: test/**\/*.test.ts, against a real Postgres with pgvector.
 * Run one with `pnpm test:unit` or `pnpm test:integration`; `pnpm test` runs both.
 */
export default defineConfig({
  // SWC keeps decorator metadata, which NestJS dependency injection needs.
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**', 'src/**/*.spec.ts', 'src/main.ts'],
      reporter: ['text-summary', 'lcov'],
    },
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['src/**/*.spec.ts'] },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          globalSetup: ['test/global-setup.ts'],
          fileParallelism: false,
          testTimeout: 20_000,
        },
      },
    ],
  },
});
