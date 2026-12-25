/**
 * A throwaway data root and PATH stubs (docker, runuser, chown, systemctl, curl,
 * wget, id) for driving deploy/shelly-osrm/osrm-refresh.sh through its OSRM_DATA_ROOT
 * seam.
 */

import { execFileSync } from 'node:child_process';
import {
    mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
    symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SCRIPT = resolve(ROOT, 'deploy/shelly-osrm/osrm-refresh.sh');

export const scriptVar = (name) => readFileSync(SCRIPT, 'utf8').match(new RegExp(`^${name}=(\\S+)$`, 'm'))?.[1];
export const pinnedImage = () => scriptVar('IMAGE');
export const DIGEST_REF = `${pinnedImage().replace(/:[^:]*$/, '')}@${scriptVar('IMAGE_DIGEST')}`;
// The version label the image publishes for the pinned tag: v26.10.0-amd64-debian.
export const PINNED_LABEL = pinnedImage().replace(/^.*:(v[\d.]+)-/, '$1-amd64-');

const STUBS = {
    docker: `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  image)
    [ -n "$STUB_NOT_PULLED" ] && [ ! -e "$STUB_LOG.pulled" ] && exit 1
    case "$*" in *--format*) echo "\${STUB_LABEL-${PINNED_LABEL}}";; esac; exit 0;;
  pull) [ -n "$STUB_FAIL_PULL" ] && exit 1; : > "$STUB_LOG.pulled"; exit 0;;
  run)
    data=""; prev=""
    for a in "$@"; do
      if [ "$prev" = "-v" ]; then case "$a" in *:/data*) data=\${a%%:/data*};; esac; fi
      prev=$a
    done
    case "$*" in
      *osrm-extract*) [ -n "$STUB_FAIL_EXTRACT" ] && exit 1; : > "$data/finland-latest.osrm";;
      *--trial*) [ -n "$STUB_FAIL_TRIAL" ] && exit 1;;
    esac
    exit 0;;
esac
exit 0
`,
    runuser: `#!/bin/sh
printf 'runuser %s\\n' "$*" >> "$STUB_LOG"
while [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`,
    chown: '#!/bin/sh\nprintf \'chown %s\\n\' "$*" >> "$STUB_LOG"\n',
    // STUB_FAIL_FIRST_RESTART: the first restart fails, later ones succeed.
    systemctl: `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "$STUB_LOG"
if [ -n "$STUB_FAIL_FIRST_RESTART" ] && [ ! -e "$STUB_LOG.restarted" ]; then : > "$STUB_LOG.restarted"; exit 1; fi
exit 0
`,
    curl: '#!/bin/sh\n[ -n "$STUB_FAIL_SMOKE" ] && exit 22\necho \'{"code":"Ok","routes":[]}\'\n',
    wget: '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-O" ] && { shift; echo pbf > "$1"; }; shift; done\n',
    id: '#!/bin/sh\necho 957\n',
};

/** A fresh fixture per test; the caller removes `dir` afterwards. */
export function createRefreshFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'osrm-refresh-'));
    const processed = join(dir, 'data', 'processed');
    const stamps = join(dir, 'data', 'stamps');
    mkdirSync(processed, { recursive: true });
    mkdirSync(stamps);
    mkdirSync(join(dir, 'data', 'pbf'));
    mkdirSync(join(dir, 'bin'));
    for (const [name, body] of Object.entries(STUBS)) {
        writeFileSync(join(dir, 'bin', name), body, { mode: 0o755 });
    }
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');

    // `wrap` prefixes the command, e.g. a flock holding the refresh lock.
    function run(args = [], env = {}, wrap = []) {
        try {
            const [cmd, ...rest] = [...wrap, 'bash', SCRIPT, ...args];
            const out = execFileSync(cmd, rest, {
                env: {
                    ...process.env,
                    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                    OSRM_DATA_ROOT: join(dir, 'data'),
                    OSRM_SMOKE_TRIES: '2',
                    OSRM_SMOKE_INTERVAL: '0',
                    STUB_LOG: log,
                    ...env,
                },
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 10_000,
            });
            return { code: 0, out };
        } catch (e) {
            return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
        }
    }

    // `pin` also writes the stamp a finished refresh leaves behind.
    function addSet(name, { pin = null, ref = DIGEST_REF } = {}) {
        mkdirSync(join(processed, name));
        writeFileSync(join(processed, name, 'finland-latest.osrm'), '');
        if (pin) {
            writeFileSync(
                join(stamps, `${name}.env`),
                `OSRM_IMAGE=${ref}\nOSRM_IMAGE_PIN=${pin}\nOSRM_SET=${name}\n`,
            );
        }
    }
    const pointCurrentAt = (name) => symlinkSync(`${name}.env`, join(stamps, 'current.env'));
    const currentSet = () => readlinkSync(join(stamps, 'current.env')).replace(/\.env$/, '');
    const listSets = () => readdirSync(processed).sort();
    const listStamped = () => readdirSync(stamps)
        .filter((n) => n !== 'current.env').map((n) => n.replace(/\.env$/, '')).sort();
    const calls = () => readFileSync(log, 'utf8');

    return {
        dir, processed, stamps, run, addSet, pointCurrentAt, currentSet, listSets, listStamped, calls,
    };
}
