// Bounded spawn for deploy-drift tests — a stuck ssh must not pin the worker.
//
// ssh's ConnectTimeout covers the TCP handshake, not getaddrinfo. The drift
// scripts run that ssh inside a command substitution, and execFileSync's
// timeout SIGTERMs only its direct child — bash dies, the ssh grandchild is
// reparented, and the lookup keeps going. The direct child is therefore
// coreutils' timeout, which owns the process group and forwards the signal. Its own
// timer sits behind the caller's bound, so a refused host still fails inside
// ConnectTimeout and reports unreachable; only a stuck resolver hits this.
// The scripts bound their own ssh too (deploy/lib/read-installed.sh, 20s),
// but that bound sits past this one, so it is not what keeps a test inside it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Past ConnectTimeout=10 so a refused host still reports itself unreachable.
export const DRIFT_SUBPROCESS_TIMEOUT_MS = 15_000;

export function execDriftScript(script, env, timeoutMs = DRIFT_SUBPROCESS_TIMEOUT_MS) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error('drift subprocess timeout must be a positive number of milliseconds');
    }
    // Backstop only. Node's timeout is the one that fires; the timeout binary's own
    // timer is there so a signal that `timeout` itself ignores still ends the tree.
    const backstopSec = Math.ceil(timeoutMs / 1000) + 5;
    try {
        const stdout = execFileSync(
            'timeout',
            ['--signal=TERM', '--kill-after=2s', `${backstopSec}s`, 'bash', script],
            {
                env,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: timeoutMs,
            },
        );
        return { code: 0, out: stdout, timedOut: false };
    } catch (e) {
        return {
            code: e.status ?? null,
            out: `${e.stdout ?? ''}${e.stderr ?? ''}`,
            // Node's own verdict. How the timeout binary ends once signalled differs:
            // GNU's dies of the signal, uutils' exits 124.
            timedOut: e.code === 'ETIMEDOUT',
        };
    }
}

// An ssh stand-in that logs its arguments and then runs `body` as sh, so a test
// can play each outcome read_installed has to tell apart: a hung lookup, a sentinel
// "no such file", a stray remote error. The log starts empty on every install, and
// each call ends in a NUL because the remote command itself spans several lines.
//
// Like ssh, it reads its stdin to the end unless it is given -n. The scripts call
// ssh inside a `while read` loop, so without -n the loop's file list is gone after
// the first remote file.
export function installSsh(dir, body) {
    const bin = join(dir, 'ssh-bin');
    // log is single-quoted into the stub. mkdtemp paths have neither quotes
    // nor newlines; a caller that passes one would break the script.
    const log = join(dir, 'ssh-stub.log');
    mkdirSync(bin, { recursive: true });
    writeFileSync(log, '');
    writeFileSync(join(bin, 'ssh'), `#!/bin/sh
printf '%s\\0' "$*" >> '${log}'
drain=1
for arg do [ "$arg" = -n ] && drain=; done
[ -z "$drain" ] || cat > /dev/null
exec < /dev/null
${body}
`, { mode: 0o755 });
    return { bin, log };
}
