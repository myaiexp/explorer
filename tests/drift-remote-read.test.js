// @vitest-environment node
/**
 * Pins deploy/lib/read-installed.sh through every drift script — how a remote
 * read's outcome maps to ok / MISSING / unreachable / ERROR.
 *
 * ssh's ConnectTimeout starts after getaddrinfo, so a dead resolver used to
 * hold `deploy`'s post-deploy hook for as long as the lookup took. The scripts
 * now bound the whole ssh with GNU timeout, and its 124 has to read as
 * unreachable: before, every status but 255 meant "the file is not there".
 * Every case stubs ssh on PATH, so none of them performs a lookup.
 */
import { describe, test, expect } from 'vitest';
import { installDriftFixture, SSH_UNREACHABLE } from './helpers/drift-fixture.js';

// Each script's file name and header shape, so one set of cases drives them all.
const SCRIPTS = [
    {
        name: 'check-unit-drift.sh',
        file: (n, host) => [`u${n}.service`, `# deploy-host: ${host}\n[Service]\nExecStart=/bin/true\n`],
    },
    {
        name: 'check-nginx-drift.sh',
        file: (n, host) => [
            `c${n}.conf`,
            `# deploy-host: ${host}\n# deploy-as: /etc/nginx/c${n}.conf\nlocation / { return 204; }\n`,
        ],
    },
    {
        name: 'check-hook-drift.sh',
        file: (n, host) => [
            `h${n}/post-receive`,
            `#!/bin/sh\n# deploy-host: ${host}\n# deploy-as: /r${n}.git/hooks/post-receive\n`,
        ],
        // The remote read says first whether git would run the file.
        served: (body) => `runs\n${body}`,
    },
];

describe.each(SCRIPTS)('$name remote reads', (s) => {
    const { write, run } = installDriftFixture(s.name);

    function add(n, host = 'remote-host') {
        const [name, body] = s.file(n, host);
        write('src', name, body);
        return name;
    }

    // The deploy path: nothing outside the script bounds it, so the script
    // has to. `exec` so the stub IS the hung process, as ssh in getaddrinfo is.
    test('a hung ssh is cut off and reported unreachable, not MISSING', () => {
        const name = add(1);
        const start = Date.now();
        const { code, out, timedOut } = run({ ssh: 'exec sleep 30', env: { DRIFT_SSH_TIMEOUT: '1' } });
        expect(timedOut).toBe(false);
        expect(Date.now() - start).toBeLessThan(5_000);
        expect(out).toMatch(new RegExp(`${name.replace('.', '\\.')}.*unreachable`));
        expect(out).not.toMatch(/MISSING/);
        expect(code).toBe(0);
    });

    // One timeout per dead host, not one per file: shelly carries several
    // units, and each would otherwise wait out its own bound.
    test('a host found unreachable is not dialled again for its other files', () => {
        add(1);
        add(2);
        add(3, 'other-host');
        const { code, out, calls } = run({ ssh: SSH_UNREACHABLE });
        expect(calls.filter((c) => c.includes('remote-host'))).toHaveLength(1);
        expect(calls.filter((c) => c.includes('other-host'))).toHaveLength(1);
        expect(out.match(/unreachable/g)).toHaveLength(3);
        expect(code).toBe(0);
    });

    // MISSING is the remote command's own sentinel, so it means "reached the
    // host and looked", never "something went wrong somewhere".
    test('the remote sentinel 10 is MISSING and fails', () => {
        const name = add(1);
        const { code, out } = run({ ssh: 'exit 10' });
        expect(out).toMatch(new RegExp(`${name.replace('.', '\\.')}.*MISSING`));
        expect(code).not.toBe(0);
    });

    // An unreadable file, ssh missing from PATH, a bad timeout value: none of
    // those says the file is absent, and none of them is drift-neutral either.
    test('any other ssh status is an ERROR naming it, and fails', () => {
        const name = add(1);
        const { code, out } = run({ ssh: 'exit 1' });
        expect(out).toMatch(new RegExp(`${name.replace('.', '\\.')}.*ERROR.*exit 1`));
        expect(out).not.toMatch(/MISSING/);
        expect(code).not.toBe(0);
    });

    test('a reachable host serving the repo copy is ok', () => {
        const name = add(1);
        const body = s.file(1, 'remote-host')[1];
        const served = write('remote', 'served', s.served?.(body) ?? body);
        const { code, out } = run({ ssh: `cat '${served}'` });
        expect(out).toMatch(new RegExp(`${name.replace('.', '\\.')}\\s+ok`));
        expect(code).toBe(0);
    });
});
