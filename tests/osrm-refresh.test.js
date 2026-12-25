// @vitest-environment node
/**
 * Pins how deploy/shelly-osrm/osrm-refresh.sh builds, swaps in, garbage-collects
 * and rolls back datasets, and its lock against a concurrent run.
 *
 * Driven through PATH stubs against a fixture data root
 * (helpers/osrm-refresh-fixture.js).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DIGEST_REF, pinnedImage, createRefreshFixture } from './helpers/osrm-refresh-fixture.js';

describe('osrm-refresh.sh', () => {
    let dir, processed, stamps, run, addSet, pointCurrentAt, currentSet, listSets, listStamped, calls;

    beforeEach(() => {
        ({
            dir, processed, stamps, run, addSet, pointCurrentAt, currentSet, listSets, listStamped, calls,
        } = createRefreshFixture());
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test('a refresh stamps the new set with the digest that built it, then swaps and restarts', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code, out } = run();
        expect(code, out).toBe(0);

        const fresh = currentSet();
        expect(fresh).not.toBe('20200101T000000Z');
        const stamp = readFileSync(join(stamps, `${fresh}.env`), 'utf8');
        expect(stamp).toContain(`OSRM_IMAGE=${DIGEST_REF}\n`);
        expect(stamp).toContain(`OSRM_IMAGE_PIN=${pinnedImage()}\n`);
        expect(stamp).toContain(`OSRM_SET=${fresh}\n`);
        // .fileIndex comes out of osrm-extract as 0700, so the set is served as its owner.
        expect(stamp).toContain('OSRM_USER=957:957\n');
        // Every build step ran from the digest, and the set was load-tested by it.
        for (const step of ['osrm-extract', 'osrm-partition', 'osrm-customize', 'osrm-routed']) {
            expect(calls()).toMatch(new RegExp(`run .*${DIGEST_REF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ${step}`));
        }
        // The trial load runs in the unit's shape: read-only data, owner uid, no caps.
        const trial = calls().split('\n').find((l) => l.includes('--trial'));
        for (const token of ['--read-only', '--user 957:957', '--cap-drop ALL', ':/data:ro ', '--trial=1 ']) {
            expect(trial).toContain(token);
        }
        expect(calls()).toMatch(/systemctl restart osrm-foot\.service/);
    });

    test('GC keeps current plus the newest finished set, and drops unstamped leftovers', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() }); // oldest finished: goes
        addSet('20200108T000000Z', { pin: pinnedImage() }); // previous current: rollback target, stays
        addSet('20991231T000000Z'); // a refresh killed mid-build sorts newest: must not count
        pointCurrentAt('20200108T000000Z');
        const { code, out } = run();
        expect(code, out).toBe(0);
        expect(listSets()).toEqual(['20200108T000000Z', currentSet()].sort());
        expect(listStamped()).toEqual(listSets());
    });

    // Root starts a container from the stamp and deletes by path here, so the
    // osrm uid may write only the download directory and inside its own set.
    test('the osrm user writes nothing root acts on: no stamp, no pointer, no set directory entry', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code, out } = run();
        expect(code, out).toBe(0);
        const data = join(dir, 'data');
        const asOsrm = calls().split('\n').filter((l) => l.startsWith('runuser '));
        const paths = asOsrm.flatMap((l) => l.split(' ')).filter((w) => w.startsWith(data));
        expect(paths.length).toBeGreaterThan(0);
        const own = [join(data, 'pbf') + '/', join(processed, currentSet()) + '/'];
        expect(paths.filter((p) => !own.some((prefix) => p.startsWith(prefix)))).toEqual([]);
        // Root creates the set directory, then hands over that directory alone.
        expect(calls().split('\n').filter((l) => l.startsWith('chown ')))
            .toEqual([`chown 957:957 ${join(processed, currentSet())}`]);
    });

    test('a set the image cannot load is never stamped or swapped in', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code } = run([], { STUB_FAIL_TRIAL: '1' });
        expect(code).not.toBe(0);
        expect(currentSet()).toBe('20200101T000000Z');
        expect(listSets()).toEqual(['20200101T000000Z']);
        expect(listStamped()).toEqual(['20200101T000000Z']);
        expect(calls()).not.toMatch(/systemctl restart/);
    });

    test('a failed build leaves current alone and removes its staging set', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code } = run([], { STUB_FAIL_EXTRACT: '1' });
        expect(code).not.toBe(0);
        expect(currentSet()).toBe('20200101T000000Z');
        expect(listSets()).toEqual(['20200101T000000Z']);
        expect(existsSync(join(dir, 'data', 'pbf', 'staging.osm.pbf'))).toBe(false);
    });

    test('a failed smoke check rolls back to the previous finished set', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code } = run([], { STUB_FAIL_SMOKE: '1' });
        expect(code).not.toBe(0);
        expect(currentSet()).toBe('20200101T000000Z');
        expect(listSets()).toEqual(['20200101T000000Z']);
        expect(listStamped()).toEqual(['20200101T000000Z']);
        expect(calls().match(/systemctl restart osrm-foot\.service/g)).toHaveLength(2);
    });

    test('a failed restart rolls back too, not just a failed smoke check', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code } = run([], { STUB_FAIL_FIRST_RESTART: '1' });
        expect(code).not.toBe(0);
        expect(currentSet()).toBe('20200101T000000Z');
        expect(listSets()).toEqual(['20200101T000000Z']);
    });

    // GC deletes every unstamped set, so a second run alongside the timer's
    // would delete the first one's staging set from under it.
    test('refuses to run while another refresh holds the lock', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const lock = join(dir, 'data', '.refresh.lock');
        const { code, out } = run([], {}, ['flock', lock]);
        expect(out).toMatch(/another refresh is running/);
        expect(code).not.toBe(0);
        expect(calls()).toBe('');
    });

    test('--check does not need the lock', () => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        expect(run(['--check'], {}, ['flock', join(dir, 'data', '.refresh.lock')]).code).toBe(0);
    });

    test('with no finished set to roll back to, the new set stays current and is kept', () => {
        addSet('20200101T000000Z'); // pre-stamp set, e.g. the native-binary era
        pointCurrentAt('20200101T000000Z');
        const { code } = run([], { STUB_FAIL_SMOKE: '1' });
        expect(code).not.toBe(0);
        const fresh = currentSet();
        expect(fresh).not.toBe('20200101T000000Z');
        expect(existsSync(join(stamps, `${fresh}.env`))).toBe(true);
    });
});
