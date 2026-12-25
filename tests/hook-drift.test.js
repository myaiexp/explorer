// @vitest-environment node
/**
 * Pins deploy/check-hook-drift.sh, which compares the committed git hook with the
 * copy a host runs. A push updates everything on shelly except the hook itself, so
 * an edited hook changes nothing until someone copies it over.
 *
 * Remote reads (ssh timeouts, unreachable hosts) are in drift-remote-read.test.js;
 * that a deploy runs this check is in post-deploy.test.js.
 */
import { describe, test, expect } from 'vitest';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDriftFixture } from './helpers/drift-fixture.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = '#!/bin/bash\n# deploy-host: local\n# deploy-as: /repo.git/hooks/post-receive\necho hi\n';

const { write, run } = installDriftFixture('check-hook-drift.sh');

const commitHook = (body) => write('src', 'post-receive', body);
const install = (body, mode = 0o755) => chmodSync(write('installed', 'repo.git/hooks/post-receive', body), mode);

test('the committed hook names its host and path, and is executable', () => {
    const hook = resolve(ROOT, 'deploy/post-receive');
    const src = readFileSync(hook, 'utf8');
    expect(src).toMatch(/^# deploy-host: shelly$/m);
    expect(src).toMatch(/^# deploy-as: \/\S+\/hooks\/post-receive$/m);
    expect(statSync(hook).mode & 0o111).toBeGreaterThan(0);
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
