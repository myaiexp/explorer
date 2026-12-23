// The `pnpm db:migrate` sequence — inspect, decide, and only then launch drizzle-kit.
import { decideMigrate, renderRefusal } from './migrate-guard.js';
import { readPendingMigrations } from './pending-migrations.js';

export interface GuardedMigrateDeps {
  /** drizzle's `out` directory. */
  migrationsDir: string;
  /** isMainCheckout()'s answer for the tree being migrated from. */
  mainCheckout: boolean | null;
  readLastApplied: () => Promise<number | null>;
  /** Runs `drizzle-kit migrate` with these extra arguments; returns its exit status. */
  launch: (args: string[]) => number;
  printError: (text: string) => void;
}

/** Returns the exit status for the process. `argv` is what followed `pnpm db:migrate`. */
export async function guardedMigrate(argv: string[], deps: GuardedMigrateDeps): Promise<number> {
  const { migrationsDir, mainCheckout, readLastApplied, launch, printError } = deps;
  const force = argv.includes('--force');

  let applied: number | null;
  try {
    applied = await readLastApplied();
  } catch (err) {
    printError(`✖  Could not read drizzle.__drizzle_migrations: ${(err as Error).message}`);
    if (!force) {
      printError('   drizzle-kit would fail on the same connection. Fix it, or bypass with --force.');
      return 1;
    }
    applied = null;
  }

  const pending = readPendingMigrations(migrationsDir, applied);
  const verdict = decideMigrate({ mainCheckout, pending, force });
  if (verdict.action === 'refuse') {
    printError(renderRefusal(verdict.offenders, { mainCheckout }));
    return 1;
  }

  return launch(argv.filter((a) => a !== '--force'));
}
