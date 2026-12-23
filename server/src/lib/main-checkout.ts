// Is a directory in its repository's main checkout, or in a linked worktree?
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

/**
 * GIT_DIR / GIT_WORK_TREE outrank `-C`, so an inherited one would answer about a
 * DIFFERENT repository — and a worktree's destructive migration would read as the main
 * checkout's. Dropped rather than trusted; nothing here needs them.
 */
export function gitSafeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
}

/**
 * Is `dir` in its repo's main checkout? In a linked worktree git-dir points into
 * `.git/worktrees/<name>` while git-common-dir stays at the main `.git`; in the main
 * checkout they are the same path. `null` when git cannot answer at all.
 */
export function isMainCheckout(dir: string): boolean | null {
  try {
    const ask = (flag: string): string =>
      execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', flag], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: gitSafeEnv(),
      }).trim();
    return realpathSync(ask('--git-dir')) === realpathSync(ask('--git-common-dir'));
  } catch {
    return null;
  }
}
