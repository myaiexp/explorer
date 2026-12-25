// @vitest-environment node
/**
 * Pins which image deploy/shelly-osrm/osrm-refresh.sh runs, and when --check
 * calls the current dataset stale.
 *
 * osrm-routed accepts a dataset only when its major.minor matches the binary
 * that built it, so every set's stamp records the image that built it.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { rmSync } from 'node:fs';
import {
    scriptVar, pinnedImage, DIGEST_REF, PINNED_LABEL, createRefreshFixture,
} from './helpers/osrm-refresh-fixture.js';

const OTHER_REF = `ghcr.io/project-osrm/osrm-backend@sha256:${'0'.repeat(64)}`;

describe('osrm-refresh.sh', () => {
    let dir, run, addSet, pointCurrentAt, currentSet, calls;

    beforeEach(() => {
        ({ dir, run, addSet, pointCurrentAt, currentSet, calls } = createRefreshFixture());
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test('pins an image by tag and digest', () => {
        expect(pinnedImage()).toMatch(/^ghcr\.io\/project-osrm\/osrm-backend:v\d+\.\d+\.\d+/);
        expect(scriptVar('IMAGE_DIGEST')).toMatch(/^sha256:[0-9a-f]{64}$/);
    });

    // A tag can be re-pushed. Docker verifies content against a digest reference,
    // so one command naming the tag is one that could run a substituted image.
    test('every docker command names the image by digest, the first pull included', () => {
        const { code, out } = run([], { STUB_NOT_PULLED: '1' });
        expect(code, out).toBe(0);
        const docker = calls().split('\n').filter((l) => /^(image|pull|run) /.test(l));
        expect(docker.some((l) => l.startsWith('pull '))).toBe(true);
        expect(docker.filter((l) => !l.includes(DIGEST_REF))).toEqual([]);
        expect(calls()).not.toContain(pinnedImage());
    });

    test('an image already present is not pulled again', () => {
        expect(run().code).toBe(0);
        expect(calls()).not.toMatch(/^pull /m);
    });

    // Docker ignores the tag once a digest is given, so bumping one of the two
    // lines would build with an image other than the one the tag names.
    test.each([
        ['another version', 'v26.8.0-amd64-debian'],
        ['another variant', PINNED_LABEL.replace('-debian', '-alpine')],
        ['a longer version', PINNED_LABEL.replace(/^(v[\d.]+)/, '$11')],
        ['no version', ''],
    ])('refuses a digest whose image is labelled %s', (_what, label) => {
        addSet('20200101T000000Z', { pin: pinnedImage() });
        pointCurrentAt('20200101T000000Z');
        const { code, out } = run([], { STUB_LABEL: label });
        expect(code).not.toBe(0);
        expect(out).toMatch(/IMAGE_DIGEST/);
        expect(calls()).not.toMatch(/^run /m);
        expect(currentSet()).toBe('20200101T000000Z');
    });

    describe('--check', () => {
        test('stale when there is no current set', () => {
            expect(run(['--check']).code).toBe(3);
        });

        test('stale when the current set has no stamp (built by an unrecorded binary)', () => {
            addSet('20261018T000003Z');
            pointCurrentAt('20261018T000003Z');
            expect(run(['--check']).code).toBe(3);
        });

        test('stale when the current set was built by another image', () => {
            addSet('20261018T000003Z', { pin: 'ghcr.io/project-osrm/osrm-backend:v26.8.0-debian', ref: OTHER_REF });
            pointCurrentAt('20261018T000003Z');
            expect(run(['--check']).code).toBe(3);
        });

        // Otherwise the installer would report an upgrade that never happened.
        test('stale when only the tag was bumped, so the refresh gets to refuse it', () => {
            addSet('20261018T000003Z', { pin: 'ghcr.io/project-osrm/osrm-backend:v26.8.0-debian' });
            pointCurrentAt('20261018T000003Z');
            expect(run(['--check']).code).toBe(3);
        });

        test('stale when the same tag resolved to another digest', () => {
            addSet('20261018T000003Z', { pin: pinnedImage(), ref: OTHER_REF });
            pointCurrentAt('20261018T000003Z');
            expect(run(['--check']).code).toBe(3);
        });

        test('fresh when the current set was built by the pinned image', () => {
            addSet('20261018T000003Z', { pin: pinnedImage() });
            pointCurrentAt('20261018T000003Z');
            const { code, out } = run(['--check']);
            expect(out).toMatch(/built by/);
            expect(code).toBe(0);
        });
    });
});
