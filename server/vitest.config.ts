// Vitest config for the server suite — Node environment for Node built-ins (fileURLToPath, pg, etc.)
import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        // Dozens of sequential requests to Postgres pass the 5 s default on a loaded
        // host. The pool's own timeouts (src/db.ts) are what end a stuck query.
        testTimeout: 30_000,
        hookTimeout: 30_000,
        // All DB-backed files share the one wander_test DB and truncateAll() in
        // beforeEach, so files must run sequentially — parallel files race on truncate.
        fileParallelism: false,
        // …and every WORKTREE shares that same wander_test, because Helm copies
        // server/.env verbatim into each one. fileParallelism only serializes
        // files within one process, so a second session's suite would truncate this
        // one's rows mid-test. global-setup.ts holds a Postgres
        // advisory lock on the resolved test database for the length of the run.
        globalSetup: './tests/global-setup.ts',
        // Enforced by `pnpm test:coverage`; plain `pnpm test` and path-filtered
        // runs skip it, since a filtered run would always miss the floor.
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts', 'scripts/**/*.ts'],
            // ~1 point under the 2026-12-26 baseline (lines 99.8, functions 97.6,
            // branches 97.3); raise them as coverage grows.
            thresholds: { lines: 98, statements: 98, functions: 96, branches: 96 },
        },
    },
});
