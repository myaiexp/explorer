// Fixture for the deploy-drift suites: a temp tree with a repo side and an installed
// side, and a check script pointed at both.
import { afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execDriftScript, installSsh } from './drift-exec.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// Each check script's two environment seams: `src` is the tree it scans, and
// `installed` stands in for the host's side. Both default to production paths, so
// a script missing here is refused rather than run against the real ones.
const SEAMS = {
    'check-unit-drift.sh': { src: 'UNIT_SRC_DIR', installed: 'SYSTEMD_UNIT_DIR' },
    'check-nginx-drift.sh': { src: 'NGINX_SRC_DIR', installed: 'NGINX_ROOT_PREFIX' },
    'check-hook-drift.sh': { src: 'HOOK_SRC_DIR', installed: 'HOOK_ROOT_PREFIX' },
};

// ssh body for a host that cannot be reached: 255 is ssh's own failure status.
// ssh's ConnectTimeout does not cover getaddrinfo, so a real lookup of a made-up
// host can outlast vitest's 5s on a slow resolver. Check `calls` as well as the
// output: a real ssh on a fast resolver would report unreachable too.
export const SSH_UNREACHABLE = 'exit 255';

// ssh body for a reachable host: runs the remote command, ssh's last argument, in
// sh as the host's login shell would. The paths in it lead to the 'installed' side.
export const SSH_RUNS_COMMAND = 'for command do :; done; exec sh -c "$command"';

/**
 * Registers the temp tree's beforeEach/afterEach in the calling scope and returns:
 * - write(side, rel, body): writes a file under 'src' or 'installed' (any other
 *   name is scratch space beside them), creating parents; returns its path.
 * - run({ ssh, env }): runs the script on the tree. `ssh` is an sh body for a stub
 *   put first on PATH, and `calls` is then the arguments of each ssh call. `env`
 *   adds variables. Returns { code, out, timedOut, calls }.
 */
export function installDriftFixture(scriptName) {
    const seams = SEAMS[scriptName];
    if (!seams) throw new Error(`no seams declared for ${scriptName} in drift-fixture.js`);
    const script = resolve(ROOT, 'deploy', scriptName);
    let dir;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'drift-'));
        mkdirSync(join(dir, 'src'));
        mkdirSync(join(dir, 'installed'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function write(side, rel, body) {
        const path = join(dir, side, rel);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, body);
        return path;
    }

    function run({ ssh, env = {} } = {}) {
        const stub = ssh === undefined ? null : installSsh(dir, ssh);
        const result = execDriftScript(script, {
            ...process.env,
            [seams.src]: join(dir, 'src'),
            [seams.installed]: join(dir, 'installed'),
            ...(stub && { PATH: `${stub.bin}:${process.env.PATH}` }),
            ...env,
        });
        const calls = stub ? readFileSync(stub.log, 'utf8').split('\0').filter(Boolean) : [];
        return { ...result, calls };
    }

    return { write, run };
}
