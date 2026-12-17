import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/**/*.{test,spec}.ts'],
    // Integration tests touch a real database, so they must not run in
    // parallel against the same schema.
    fileParallelism: false,
    setupFiles: ['tests/setup.ts'],
    // Integration beforeAll hooks cold-import the whole app and seed a real
    // database; on a heavily loaded machine (load avg ~50) that alone can pass
    // the 10s default. This is load headroom only — the flaky "socket hang up"
    // failures had a real cause, fixed in tests/support/loopback.ts.
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/types/**', 'src/server.ts'],
    },
  },
});
