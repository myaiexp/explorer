// @vitest-environment node
/**
 * Pins the osrm-foot.service contract that osrm-refresh.sh feeds.
 *
 * The native AUR binary and the weekly dataset moved on separate schedules —
 * pacman at 04:00 or a reboot could start a newer binary on the old graph and
 * crash-loop it, which is why shelly sat on IgnorePkg. The fix gives every set
 * a stamp naming the image that built it (written last), and the unit serves
 * whatever the current stamp names, so the two can only move together.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { SCRIPT } from './helpers/osrm-refresh-fixture.js';

const UNIT = resolve(dirname(SCRIPT), 'osrm-foot.service');
const INSTALLER = resolve(dirname(SCRIPT), 'install.sh');

describe('osrm-foot.service serves each set with the image that built it', () => {
    const unit = readFileSync(UNIT, 'utf8');

    test('reads the image and the set from the current stamp', () => {
        // No leading `-`: an unstamped set must refuse to start, not be guessed at.
        expect(unit).toMatch(/^EnvironmentFile=\/srv\/osrm\/finland\/stamps\/current\.env$/m);
        expect(unit).toContain('/srv/osrm/finland/processed/${OSRM_SET}:/data:ro');
        expect(unit).toMatch(/^\s+\$\{OSRM_IMAGE\} \\$/m);
        expect(unit).toMatch(/--user \$\{OSRM_USER\}/);
    });

    // systemd starts this container as root with the image, uid and mount the
    // stamp names. An osrm-writable directory anywhere on that path would let the
    // osrm uid choose all three; on processed/ it could redirect root's deletes.
    test('the installer leaves osrm owning the download directory and nothing above it', () => {
        const script = readFileSync(INSTALLER, 'utf8');
        const owners = {};
        for (const [, owner, paths] of script.matchAll(/^sudo install -d -o (\S+) -g \1 -m 0755 (.+)$/gm)) {
            for (const path of paths.match(/"[^"]+"/g)) owners[path.slice(1, -1)] = owner;
        }
        expect(owners).toEqual({
            '$DATA_ROOT': 'root',
            '$DATA_ROOT/processed': 'root',
            '$DATA_ROOT/stamps': 'root',
            '$DATA_ROOT/pbf': 'osrm',
        });
        expect(script).not.toMatch(/chown/);
    });

    // The trial load exists to fail where the unit would. A sandbox flag added
    // to the unit and not to the trial would let a set pass that cannot serve.
    test('the refresh trial-loads with every container flag the unit serves with', () => {
        const execStart = unit.match(/^ExecStart=([\s\S]*?[^\\])$/m)[1];
        const flags = execStart.match(/--[a-z-]+(?: [^-\s/\\][^\s\\]*)?/g)
            .filter((f) => !/^--(rm|name|network|memory|algorithm|ip|port|env)\b/.test(f));
        expect(flags.length).toBeGreaterThanOrEqual(4);
        const script = readFileSync(SCRIPT, 'utf8');
        const end = script.indexOf('osrm-routed --algorithm mld --trial=1');
        const trial = script.slice(script.lastIndexOf('docker run', end), end);
        for (const flag of flags) expect(trial).toContain(flag.replace('${OSRM_USER}', '"$OSRM_IDS"'));
        expect(trial).toContain(':/data:ro');
    });

    // osrm-routed logs every request line, and the walker's start is in it.
    test('turns off the request log osrm-routed writes to the journal', () => {
        expect(unit).toMatch(/^\s+--env DISABLE_ACCESS_LOGGING=1 \\$/m);
        expect(unit.indexOf('--env DISABLE_ACCESS_LOGGING')).toBeLessThan(unit.indexOf('${OSRM_IMAGE} \\'));
    });

    test('names no image of its own', () => {
        expect(unit).not.toMatch(/osrm-backend[:@]/);
        expect(unit).not.toMatch(/\/usr\/bin\/osrm-routed/);
    });
});
