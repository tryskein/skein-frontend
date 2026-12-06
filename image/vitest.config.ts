/**
 * Vitest config of the image tests (progon kind `image`): they build the
 * image of this repository and run it through Docker, so they stay out of the
 * unit config (vitest.config.ts) and run only with this one:
 *   npx vitest run --config image/vitest.config.ts
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('..', import.meta.url)),
    environment: 'node',
    include: ['image/**/*.test.ts'],
    globalSetup: ['./image/global-setup.ts'],
    // The files share the fixed network aliases skein-api and skein-web.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
