import { defineConfig } from 'vitest/config';

// Workspace packages export TypeScript sources under the `autopilot-source` condition,
// so tests run against src without a build step. The rest are Vite's server defaults; the
// condition is not passed to externalized dependencies, which Node resolves natively.
const conditions = ['autopilot-source', 'module', 'node', 'development|production'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['{apps,packages}/*/test/**/*.test.ts'],
          exclude: ['**/*.int.test.ts', '**/node_modules/**', '**/dist/**'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['{apps,packages}/*/test/**/*.int.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
