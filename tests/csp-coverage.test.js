// @vitest-environment node
/**
 * Derives the hosts and URLs the app loads or fetches from its own sources and
 * pins that the CSP in deploy/nginx-wander-headers.conf allows each of them.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, readDeploy } from './helpers/nginx-conf.js';
import { cspFrom, cspTokens } from './helpers/csp.js';

/**
 * CSP host-source path match (CSP3). An empty path or `/` allows any path on
 * that host; a path ending in `/` is a prefix; anything else matches the path
 * exactly. Query and fragment are ignored.
 *
 * index.html asks for `…/leaflet@1.9.4/dist/leaflet.js`. The live allowlist
 * token is the version directory `https://unpkg.com/leaflet@1.9.4/`, which
 * is a prefix of that file — not the file URL itself. Exact URL equality
 * would fail the header that actually allows the request.
 */
function tokenAllowsUrl(token, url) {
    let tokenUrl;
    let target;
    try {
        tokenUrl = new URL(token);
        target = new URL(url);
    } catch {
        return false;
    }
    if (tokenUrl.protocol !== target.protocol || tokenUrl.hostname !== target.hostname) return false;
    if (tokenUrl.port !== target.port) return false;
    const tokenPath = tokenUrl.pathname;
    if (tokenPath === '' || tokenPath === '/') return true;
    if (tokenPath.endsWith('/')) return target.pathname.startsWith(tokenPath);
    return target.pathname === tokenPath;
}

function isAbsoluteHttp(url) {
    return /^https?:\/\//.test(url);
}

/** URLs the directive does not allow. Same-origin references need `'self'`. */
function urlsMissingFrom(csp, directive, urls) {
    const tokens = cspTokens(csp, directive);
    const missing = [];
    for (const url of urls) {
        if (isAbsoluteHttp(url)) {
            if (!tokens.some((token) => tokenAllowsUrl(token, url))) missing.push(url);
        } else if (!tokens.includes("'self'")) {
            missing.push(url);
        }
    }
    return missing;
}

/** Hosts with no exact `https://<host>` token on connect-src. */
function hostsMissingFromConnect(csp, hosts) {
    const tokens = cspTokens(csp, 'connect-src');
    return hosts.filter((host) => host !== 'mase.fi' && !tokens.includes(`https://${host}`));
}

/** Stylesheet hrefs and script srcs from index.html, in document order. */
function pageResources() {
    const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
    const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1] ?? '';
    const scripts = [];
    const styles = [];
    for (const m of html.matchAll(/<script\b[^>]*>/g)) {
        const src = attr(m[0], 'src');
        if (src) scripts.push(src);
    }
    for (const m of html.matchAll(/<link\b[^>]*>/g)) {
        if (attr(m[0], 'rel') !== 'stylesheet') continue;
        const href = attr(m[0], 'href');
        if (href) styles.push(href);
    }
    return { scripts, styles };
}

describe('CSP connect-src covers every host the app actually fetches', () => {
    // The public-OSRM fallback shipped inert: osrm.js fetched
    // routing.openstreetmap.de, connect-src did not list it, and the browser
    // blocked every request with "TypeError: Failed to fetch". Unit tests
    // passed and a local dev server (which sends no CSP) passed — only prod
    // failed. Deriving the host list from the source is what closes that gap:
    // adding a fetch to a new host now fails here until the CSP catches up.
    const FETCHING_MODULES = [
        'osrm.js',
        'overpass.js',
        'elevation.js',
        'location-input.js',
        'sync.js',
    ];

    const csp = cspFrom(readDeploy('nginx-wander-headers.conf'));

    function hostsIn(file) {
        const src = readFileSync(resolve(ROOT, file), 'utf8');
        return [...new Set([...src.matchAll(/https:\/\/([a-zA-Z0-9._-]+)/g)].map((m) => m[1]))];
    }

    test('every fetched host is its own connect-src token', () => {
        const missing = [];
        for (const file of FETCHING_MODULES) {
            for (const host of hostsMissingFromConnect(csp, hostsIn(file))) {
                missing.push(`${host} (${file})`);
            }
        }
        expect(missing).toEqual([]);
        // mase.fi is skipped above because 'self' covers it. That skip is a
        // lie if the token is gone: osrm.js fetches this origin.
        expect(cspTokens(csp, 'connect-src')).toContain("'self'");
    });

    test('a longer host or a path-restricted token does not count', () => {
        const bad = [
            'connect-src https://routing.openstreetmap.de.invalid',
            'https://api.open-meteo.com/wrong',
            'https://nominatim.openstreetmap.org.example',
        ].join(' ');
        expect(hostsMissingFromConnect(bad, [
            'routing.openstreetmap.de',
            'api.open-meteo.com',
            'nominatim.openstreetmap.org',
        ])).toEqual([
            'routing.openstreetmap.de',
            'api.open-meteo.com',
            'nominatim.openstreetmap.org',
        ]);
        // The old String.includes check matches every one of these.
        expect(bad.includes('https://routing.openstreetmap.de')).toBe(true);
        expect(bad.includes('https://api.open-meteo.com')).toBe(true);
    });

    test('the scan sees real hosts, so it cannot pass vacuously', () => {
        expect(cspTokens(csp, 'connect-src').length).toBeGreaterThan(0);
        expect(hostsIn('osrm.js')).toContain('routing.openstreetmap.de');
        // Anchored on elevation.js since overpass.js stopped naming a third
        // party (its pools are same-origin now). This assertion is why the
        // scan above cannot pass by scanning nothing, so it must always point
        // at a module that really does fetch a cross-origin host — re-anchor
        // it, never delete it.
        expect(hostsIn('elevation.js')).toContain('api.open-meteo.com');
    });
});

describe('CSP script-src and style-src cover every URL index.html loads', () => {
    const csp = cspFrom(readDeploy('nginx-wander-headers.conf'));
    const { scripts, styles } = pageResources();

    test('every stylesheet is allowed by style-src and every script by script-src', () => {
        expect(urlsMissingFrom(csp, 'style-src', styles)).toEqual([]);
        expect(urlsMissingFrom(csp, 'script-src', scripts)).toEqual([]);
    });

    test('the scan sees the leaflet files and a same-origin script, so it cannot pass vacuously', () => {
        expect(scripts.some((s) => s.startsWith('https://unpkg.com/leaflet@'))).toBe(true);
        expect(styles.some((s) => s.startsWith('https://unpkg.com/leaflet@'))).toBe(true);
        expect(scripts.some((s) => !isAbsoluteHttp(s))).toBe(true);
        expect(styles.some((s) => !isAbsoluteHttp(s))).toBe(true);
    });

    test('a directory token allows the file; the same token on img-src does not', () => {
        const script = scripts.find((s) => s.startsWith('https://unpkg.com/leaflet@'));
        const style = styles.find((s) => s.startsWith('https://unpkg.com/leaflet@'));
        expect(script).toBeTruthy();
        expect(style).toBeTruthy();
        // Parent directory of the file, the way the live header allows the
        // version path rather than naming leaflet.js itself.
        const prefix = script.slice(0, script.lastIndexOf('/') + 1);
        const allowed = `script-src ${prefix}; style-src ${prefix}`;
        expect(urlsMissingFrom(allowed, 'script-src', [script])).toEqual([]);
        expect(urlsMissingFrom(allowed, 'style-src', [style])).toEqual([]);
        // A header-wide search still sees the token. script-src and style-src do not.
        const onlyImg = `script-src 'self'; style-src 'self'; img-src ${prefix}`;
        expect(onlyImg.includes(prefix)).toBe(true);
        expect(urlsMissingFrom(onlyImg, 'script-src', [script])).toEqual([script]);
        expect(urlsMissingFrom(onlyImg, 'style-src', [style])).toEqual([style]);
    });
});
