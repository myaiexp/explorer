// @vitest-environment node
/**
 * Pins deploy/check-hook-drift.sh, which compares the committed git hook with the
 * copy a host runs. A push updates everything on shelly except the hook itself, so
 * an edited hook changes nothing until someone copies it over.
 *
 * Remote reads (ssh timeouts, unreachable hosts) are in drift-remote-read.test.js.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execDriftScript } from './helpers/drift-exec.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = resolve(ROOT, 'deploy/check-hook-drift.sh');
const HOOK = '#!/bin/bash\n# deploy-host: local\n# deploy-as: /repo.git/hooks/post-receive\necho hi\n';

let dir;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hookdrift-'));
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'root/repo.git/hooks'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const commitHook = (body) => writeFileSync(join(dir, 'src/post-receive'), body);

function install(body, mode = 0o755) {
    const path = join(dir, 'root/repo.git/hooks/post-receive');
    writeFileSync(path, body);
    chmodSync(path, mode);
}

const run = () => execDriftScript(SCRIPT, {
    ...process.env, HOOK_SRC_DIR: join(dir, 'src'), HOOK_ROOT_PREFIX: join(dir, 'root'),
});

test('the committed hook names its host and path, and is executable', () => {
    const hook = resolve(ROOT, 'deploy/post-receive');
    const src = readFileSync(hook, 'utf8');
    expect(src).toMatch(/^# deploy-host: shelly$/m);
    expect(src).toMatch(/^# deploy-as: \/\S+\/hooks\/post-receive$/m);
    expect(statSync(hook).mode & 0o111).toBeGreaterThan(0);
});

test('the deploy runs the check, and can execute it', () => {
    expect(readFileSync(resolve(ROOT, 'scripts/post-deploy.sh'), 'utf8')).toMatch(/^deploy\/check-hook-drift\.sh \|\| rc=1$/m);
    expect(statSync(SCRIPT).mode & 0o111).toBeGreaterThan(0);
});

describe('check-hook-drift.sh', () => {
    test('an identical installed copy passes', () => {
        commitHook(HOOK);
        install(HOOK);
        const { code, out } = run();
        expect(out).toMatch(/post-receive.*ok/);
        expect(out).toMatch(/none \(1 checked\)/);
        expect(code).toBe(0);
    });

    test.each([
        ['a changed command', HOOK.replace('hi', 'ho')],
        ['a changed comment', HOOK.replace('/bin/bash\n', '/bin/bash\n# note\n')],
    ])('%s is DRIFT', (_name, installed) => {
        commitHook(HOOK);
        install(installed);
        const { code, out } = run();
        expect(out).toMatch(/post-receive.*DRIFT/);
        expect(code).toBe(1);
    });

    // git skips a hook without the bit, with only a hint on the pusher's side.
    test('an installed copy that is not executable is DRIFT', () => {
        commitHook(HOOK);
        install(HOOK, 0o644);
        const { code, out } = run();
        expect(out).toMatch(/post-receive.*not executable/);
        expect(code).toBe(1);
    });

    test('a hook that was never installed is MISSING', () => {
        commitHook(HOOK);
        const { code, out } = run();
        expect(out).toMatch(/post-receive.*MISSING/);
        expect(code).toBe(1);
    });

    test.each(['deploy-host', 'deploy-as'])('a hook without a %s header fails', (header) => {
        commitHook(HOOK.replace(new RegExp(`^# ${header}:.*\n`, 'm'), ''));
        install(HOOK);
        const { code, out } = run();
        expect(out).toMatch(new RegExp(`UNDECLARED.*${header}`));
        expect(code).toBe(1);
    });

    test('a tree without hooks fails rather than reporting a clean sweep', () => {
        const { code, out } = run();
        expect(out).toMatch(/no hooks found/);
        expect(code).toBe(1);
    });
});
