// @vitest-environment node
/**
 * Pins scripts/post-deploy.sh, which runs every deploy/check-*-drift.sh and exits
 * non-zero if any of them did. That exit code is how a deploy reports a host running
 * an old unit, nginx conf or git hook.
 *
 * The script finds deploy/ relative to itself, so a copy beside stub checks runs
 * the real thing without reading any host. The checks have their own suites.
 */
import { test, expect, beforeEach, afterEach } from 'vitest';
import {
    copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execDriftScript } from './helpers/drift-exec.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Read from disk, so a check added to deploy/ and never run by the hook fails here.
const CHECKS = readdirSync(join(ROOT, 'deploy')).filter((f) => /^check-.+-drift\.sh$/.test(f)).sort();

let dir;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'postdeploy-'));
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'deploy'));
    copyFileSync(join(ROOT, 'scripts/post-deploy.sh'), join(dir, 'scripts/post-deploy.sh'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Runs the hook over stubs that log their name; the ones in `failing` exit with `status`.
function runHook(failing = [], status = 1) {
    const log = join(dir, 'ran.log');
    for (const name of CHECKS) {
        const code = failing.includes(name) ? status : 0;
        writeFileSync(join(dir, 'deploy', name), `#!/bin/sh\necho ${name} >> '${log}'\nexit ${code}\n`, { mode: 0o755 });
    }
    const { code } = execDriftScript(join(dir, 'scripts/post-deploy.sh'), process.env);
    const ran = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').sort() : [];
    return { code, ran };
}

test('deploy/ has the unit, nginx and hook checks', () => {
    expect(CHECKS).toEqual(expect.arrayContaining([
        'check-hook-drift.sh', 'check-nginx-drift.sh', 'check-unit-drift.sh',
    ]));
});

test('every check passing exits 0', () => {
    expect(runHook()).toEqual({ code: 0, ran: CHECKS });
});

test.each(CHECKS)('%s failing alone exits 1, and every check still runs', (name) => {
    expect(runHook([name])).toEqual({ code: 1, ran: CHECKS });
});

test('every check failing, with any non-zero status, exits 1 after running them all', () => {
    expect(runHook(CHECKS, 3)).toEqual({ code: 1, ran: CHECKS });
});

// The hook calls the checks by path, so one without the bit fails every deploy.
test.each(CHECKS)('%s is executable', (name) => {
    expect(statSync(join(ROOT, 'deploy', name)).mode & 0o111).toBeGreaterThan(0);
});
