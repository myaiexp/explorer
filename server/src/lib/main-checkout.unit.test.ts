// isMainCheckout against real git repositories — the guard's "which tree am I in" input.
//
// A wrong `true` lets destructive DDL reach production from a worktree, so these use
// a temporary repo plus `git worktree add` rather than a faked git.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSafeEnv, isMainCheckout } from './main-checkout.js';

let root: string;
let main: string;
let worktree: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'wander-main-checkout-'));
  main = join(root, 'main');
  worktree = join(root, 'worktree');
  outside = join(root, 'outside');
  mkdirSync(main);
  mkdirSync(outside);
  // gitSafeEnv here too: under an inherited GIT_DIR the setup itself would otherwise
  // commit into, and add a worktree to, whatever repository that names.
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', main, ...args], { env: gitSafeEnv(), stdio: 'pipe' });
  git('init', '--quiet');
  git(
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--allow-empty', '-m', 'init',
  );
  git('worktree', 'add', '--quiet', '--detach', worktree);
  // The script asks from server/, never from the repo root.
  mkdirSync(join(main, 'server'));
  mkdirSync(join(worktree, 'server'));
});

afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('isMainCheckout', () => {
  it('is true in the main checkout, from the root and from a subdirectory', () => {
    expect(isMainCheckout(main)).toBe(true);
    expect(isMainCheckout(join(main, 'server'))).toBe(true);
  });

  it('is false in a linked worktree, from the root and from a subdirectory', () => {
    expect(isMainCheckout(worktree)).toBe(false);
    expect(isMainCheckout(join(worktree, 'server'))).toBe(false);
  });

  it('is true when the main checkout is reached through a symlink', () => {
    const link = join(root, 'link');
    symlinkSync(main, link);
    expect(isMainCheckout(join(link, 'server'))).toBe(true);
  });

  it('is null outside any repository, and for a directory that does not exist', () => {
    expect(isMainCheckout(outside)).toBeNull();
    expect(isMainCheckout(join(root, 'missing'))).toBeNull();
  });

  it('answers for the directory asked about, not for an inherited GIT_DIR', () => {
    vi.stubEnv('GIT_DIR', join(main, '.git'));
    expect(isMainCheckout(worktree)).toBe(false);
    expect(isMainCheckout(outside)).toBeNull();
  });

  it('ignores GIT_DIR and GIT_WORK_TREE inherited as a pair', () => {
    vi.stubEnv('GIT_DIR', join(main, '.git'));
    vi.stubEnv('GIT_WORK_TREE', main);
    expect(isMainCheckout(worktree)).toBe(false);
  });

  it('ignores an inherited GIT_COMMON_DIR', () => {
    vi.stubEnv('GIT_COMMON_DIR', join(worktree, 'server'));
    expect(isMainCheckout(main)).toBe(true);
  });
});

describe('gitSafeEnv', () => {
  it('drops the variables that redirect git and keeps the rest', () => {
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
      vi.stubEnv(name, '/elsewhere');
    }
    vi.stubEnv('WANDER_UNRELATED', 'kept');
    const env = gitSafeEnv();
    expect(Object.keys(env).filter((k) => k.startsWith('GIT_') && env[k] === '/elsewhere')).toEqual([]);
    expect(env.WANDER_UNRELATED).toBe('kept');
  });
});
