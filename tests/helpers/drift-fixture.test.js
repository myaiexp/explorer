// @vitest-environment node
/**
 * Pins tests/helpers/drift-fixture.js — the temp tree, seams and ssh wiring every
 * drift suite runs on. The scripts' own verdicts are the drift suites' job.
 */
import { afterAll, describe, expect, test } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { installDriftFixture, SSH_UNREACHABLE } from './drift-fixture.js';

const UNIT = '# deploy-host: local\n[Service]\nExecStart=/bin/true\n';
const REMOTE_UNIT = UNIT.replace('local', 'no-such-host-for-wander');

describe('installDriftFixture', () => {
    const { write, run } = installDriftFixture('check-unit-drift.sh');
    const written = [];
    afterAll(() => expect(written.filter(existsSync)).toEqual([]));

    test('write creates parent directories and returns the path it wrote', () => {
        const path = write('src', 'nested/deep/a.service', UNIT);
        written.push(path);
        expect(path).toMatch(/\/src\/nested\/deep\/a\.service$/);
        expect(readFileSync(path, 'utf8')).toBe(UNIT);
    });

    test('run points the script at both sides of the tree', () => {
        written.push(write('src', 'a.service', UNIT), write('installed', 'a.service', UNIT));
        const { code, out } = run();
        expect(out).toMatch(/a\.service\s+ok/);
        expect(out).toMatch(/none \(1 checked\)/);
        expect(code).toBe(0);
    });

    test('each test starts on an empty tree', () => {
        expect(run().out).toMatch(/no units found/);
    });

    test('ssh is a stub first on PATH, and calls lists what each run dialled', () => {
        write('src', 'a.service', REMOTE_UNIT);
        const first = run({ ssh: SSH_UNREACHABLE });
        expect(first.out).toMatch(/a\.service.*unreachable/);
        expect(first.calls).toHaveLength(1);
        expect(first.calls[0]).toContain('no-such-host-for-wander');
        // A second run in the same test replaces the stub and starts a fresh log.
        const second = run({ ssh: 'exit 10' });
        expect(second.out).toMatch(/a\.service.*MISSING/);
        expect(second.calls).toHaveLength(1);
    });

    test('calls is empty when the script never dialled', () => {
        write('src', 'a.service', UNIT);
        expect(run({ ssh: SSH_UNREACHABLE }).calls).toEqual([]);
    });

    test('env reaches the script', () => {
        write('src', 'a.service', REMOTE_UNIT);
        const { out, timedOut } = run({ ssh: 'exec sleep 30', env: { DRIFT_SSH_TIMEOUT: '1' } });
        expect(timedOut).toBe(false);
        expect(out).toMatch(/a\.service.*unreachable/);
    });
});

// Without its seams a script would scan the real deploy/ and read this machine's files.
test('a script with no declared seams is refused', () => {
    expect(() => installDriftFixture('check-other-drift.sh')).toThrow(/check-other-drift\.sh/);
});
