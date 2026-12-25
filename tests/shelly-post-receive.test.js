// @vitest-environment node
/**
 * Tests for deploy/post-receive, run by real pushes into a temporary bare repo.
 *
 * pnpm and sudo are stand-ins that log their arguments, so nothing is installed,
 * built or restarted. Whether shelly runs this same file is check-hook-drift.sh's
 * job (hook-drift.test.js).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), '../deploy/post-receive');
const REBUILD = ['pnpm install --frozen-lockfile', 'pnpm build', 'sudo /bin/systemctl restart wander-junctions.service'];

let dir, env;

function git(...args) {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: join(dir, 'source'), env, encoding: 'utf8', timeout: 10_000,
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
}

function commit(path, body) {
    const file = join(dir, 'source', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
    git('add', '-A');
    git('commit', '-q', '-m', path);
}

/** Push HEAD and return the commands the hook ran for it. */
function push(branch = 'master') {
    writeFileSync(join(dir, 'calls'), '');
    git('push', '-q', join(dir, 'wander.git'), `HEAD:refs/heads/${branch}`);
    return readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean);
}

/** Make `pnpm build` fail, or work again. */
const breakBuild = (broken) => (broken
    ? writeFileSync(join(dir, 'broken'), '')
    : rmSync(join(dir, 'broken')));

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wander-hook-'));
    for (const d of ['source', 'work', 'bin']) mkdirSync(join(dir, d));
    for (const cmd of ['pnpm', 'sudo']) {
        writeFileSync(join(dir, 'bin', cmd),
            `#!/bin/sh\necho "${cmd} $*" >> '${dir}/calls'\n[ "$1" = build ] && [ -e '${dir}/broken' ] && exit 1\nexit 0\n`,
            { mode: 0o755 });
    }
    // A suite started from a git hook inherits GIT_DIR, which would redirect every call here.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    env = {
        ...clean,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        WORK_TREE: join(dir, 'work'),
        REPO_DIR: join(dir, 'wander.git'),
        PNPM: join(dir, 'bin/pnpm'),
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    };
    git('init', '-q', '--bare', '-b', 'master', join(dir, 'wander.git'));
    git('init', '-q', '-b', 'master', '.');
    copyFileSync(HOOK, join(dir, 'wander.git/hooks/post-receive'));
    commit('junctions-cache/a.ts', '1');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('deploy/post-receive', () => {
    test('the first push checks out master, builds and restarts', () => {
        expect(push()).toEqual(REBUILD);
        expect(readFileSync(join(dir, 'work/junctions-cache/a.ts'), 'utf8')).toBe('1');
    });

    test('a push that leaves junctions-cache alone is checked out without a rebuild', () => {
        push();
        commit('app.js', 'x');
        expect(push()).toEqual([]);
        expect(existsSync(join(dir, 'work/app.js'))).toBe(true);
    });

    test('a push that changes junctions-cache rebuilds', () => {
        push();
        commit('junctions-cache/a.ts', '2');
        expect(push()).toEqual(REBUILD);
    });

    // git ignores this hook's exit status, so the push that broke looks fine.
    test('after a failed build, the next push builds again even if it changes nothing there', () => {
        push();
        commit('junctions-cache/a.ts', '2');
        breakBuild(true);
        expect(push()).toEqual(REBUILD.slice(0, 2));

        breakBuild(false);
        commit('app.js', 'x');
        expect(push()).toEqual(REBUILD);

        commit('app.js', 'y');
        expect(push()).toEqual([]);
    });

    test('a marker naming a commit the repo does not have rebuilds', () => {
        push();
        writeFileSync(join(dir, 'work/.last-deploy-sha'), `${'1'.repeat(40)}\n`);
        commit('app.js', 'x');
        expect(push()).toEqual(REBUILD);
    });

    test('a push to another branch does nothing', () => {
        push();
        commit('junctions-cache/a.ts', '2');
        expect(push('side')).toEqual([]);
        expect(readFileSync(join(dir, 'work/junctions-cache/a.ts'), 'utf8')).toBe('1');
    });
});
