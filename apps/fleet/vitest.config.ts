import { defineConfig } from 'vitest/config';

// testDb() starts PGlite and runs every migration, which takes several seconds on CI runners.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
