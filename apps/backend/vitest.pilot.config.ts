import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

// The private web pilot with its real storage. The other tests run against the native proxy's
// config, which has none of it. Set here instead of read from wrangler.pilot.toml, because that
// needs a built web app.
export default defineWorkersConfig({
  test: {
    include: ['test-pilot/**/*.test.ts'],
    poolOptions: {
      workers: {
        main: './src/pilot.ts',
        // This version can't undo changes to SQLite storage. Each test clears it instead.
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: '2026-04-01',
          compatibilityFlags: ['nodejs_compat'],
          bindings: { PILOT_PASSWORD: 'x'.repeat(24), OPENROUTER_API_KEY: 'disabled' },
          durableObjects: {
            PILOT_LIMITS: { className: 'PilotLimits', useSQLite: true },
            GARDEN: { className: 'Garden', useSQLite: true },
          },
        },
      },
    },
  },
});
