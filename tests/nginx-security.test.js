// @vitest-environment node
/**
 * Pins the committed nginx snippets for the Wander page itself: the shared
 * header snippet and its CSP, the static /wander block, the legacy /explorer
 * prefix, and the img-src hosts map-view.js needs.
 *
 * Live `/etc/nginx/sites-enabled/default` is edited to match these files;
 * the snippets are the reviewable source of truth.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, readDeploy, blockFor, directivesOf } from './helpers/nginx-conf.js';
import { cspFrom, cspTokens } from './helpers/csp.js';

describe('deploy/nginx-wander-headers.conf', () => {
    // The header/CSP contract is asserted ONCE, against the shared snippet.
    // Prefix match: /wander/api/ is longer than /wander, so these headers apply
    // to the static SPA (and its fallback) — not to the Hono API, which sets
    // its own.
    const headers = readDeploy('nginx-wander-headers.conf');

    test('sets CSP, framing, nosniff, and Permissions-Policy', () => {
        expect(headers).toMatch(/add_header\s+Content-Security-Policy\s+"[^"]*frame-ancestors 'none'/);
        expect(headers).toMatch(/add_header\s+X-Frame-Options\s+"DENY"/);
        expect(headers).toMatch(/add_header\s+X-Content-Type-Options\s+"nosniff"/);
        expect(headers).toMatch(/Permissions-Policy\s+"[^"]*geolocation=\(self\)/);
    });

    test('Referrer-Policy still sends an origin — no-referrer blanks the OSM map', () => {
        const m = headers.match(/add_header\s+Referrer-Policy\s+"([^"]+)"/);
        expect(m).not.toBeNull();
        // OSM's tile usage policy answers a Referer-less request with a "403r
        // Access blocked" tile (HTTP 200, so nothing errors — the map just
        // turns into grey warning squares). "no-referrer" and "same-origin"
        // both strip it from every tile <img>; the origin-only policies hand
        // OSM https://mase.fi/ and leak no path, query or fragment — so the
        // /wander/<username> path and the #t=<token> secret stay private.
        expect(['strict-origin', 'strict-origin-when-cross-origin']).toContain(m[1]);
    });

    test('CSP allows the page\'s real third parties and nothing via default-src *', () => {
        const csp = cspFrom(headers);
        expect(csp).not.toBe('');
        expect(csp).toMatch(/default-src 'self'/);
        expect(csp).not.toMatch(/default-src[^;]*\*/);
        // Hosts are exact tokens on the directive that serves them. A
        // header-wide regex stays green when the same string sits on img-src
        // only, or when a longer token merely contains the host.
        // Leaflet's script and stylesheet are checked from index.html in
        // csp-coverage.test.js.
        const img = cspTokens(csp, 'img-src');
        const connect = cspTokens(csp, 'connect-src');
        expect(img).toContain('https://*.tile.openstreetmap.org');
        expect(img).toContain('https://server.arcgisonline.com');
        // No overpass-api.de: POI/road pools are same-origin POSTs to
        // /api/junctions/*, already covered by connect-src 'self'.
        expect(connect).toContain('https://nominatim.openstreetmap.org');
        expect(connect).toContain('https://api.open-meteo.com');
    });

    test('script-src refuses inline script; only style-src keeps the exception', () => {
        // An injected on* attribute or <script> would run beside the backup bearer.
        const csp = cspFrom(headers);
        const script = cspTokens(csp, 'script-src');
        expect(script).toContain("'self'");
        expect(script.filter((token) => /^'(unsafe-|nonce-|sha\d)/.test(token))).toEqual([]);
        // index.html has style= attributes.
        expect(cspTokens(csp, 'style-src')).toContain("'unsafe-inline'");
    });

    test('CSP does not allow the Cloudflare beacon', () => {
        // The apex sub_filter injects an unpinned beacon.min.js into every HTML
        // response. This page holds the backup bearer, so the header must not
        // name either beacon host — on any directive, not only script-src.
        const csp = cspFrom(headers);
        expect(csp).not.toMatch(/cloudflareinsights/);
        expect(cspTokens(csp, 'script-src')).not.toContain('https://static.cloudflareinsights.com');
        expect(cspTokens(csp, 'connect-src')).not.toContain('https://cloudflareinsights.com');
    });
});

describe('deploy/nginx-wander.conf static block', () => {
    const conf = readDeploy('nginx-wander.conf');

    test('/wander serves the wander webroot and includes the shared header snippet', () => {
        const block = blockFor(conf, '/wander');
        expect(block).not.toBe('');
        expect(block).toMatch(/alias\s+\/var\/www\/html\/wander;/);
        expect(block).toMatch(/include\s+\S*wander-headers\.conf;/);
        // nginx add_header is all-or-nothing per context: a block that grew its
        // own copy would silently shadow the shared set, and the weaker of the
        // two would win for whoever hit that block, with no error anywhere.
        expect(directivesOf(block)).not.toMatch(/add_header/);
    });

    test('the static block replaces the inherited beacon sub_filter', () => {
        // nginx has no `sub_filter off`. A location-level sub_filter replaces
        // the server-level list, which is what injects beacon.min.js. /explorer/
        // rewrites into this location, so one directive covers both prefixes.
        // The substitution itself must not be the beacon.
        const block = directivesOf(blockFor(conf, '/wander'));
        expect(block).toMatch(/sub_filter\s+/);
        expect(block).not.toMatch(/cloudflareinsights/);
        expect(block).not.toMatch(/beacon\.min\.js/);
    });

    // Cloud-backup links are /<prefix>/<username>#t=<token>. Dropping try_files
    // serves a 404 instead of index.html, so the SPA never reads
    // location.pathname. The committed snippet is the reviewable source of
    // truth — live nginx is copied from it.
    test('/wander falls back to its own index', () => {
        expect(blockFor(conf, '/wander')).toMatch(/^\s*try_files\s+\$uri\s+\$uri\/\s+\/wander\/index\.html;/m);
    });

    test('blockFor tells the static block from its API sibling', () => {
        // Guards the helper itself: `location /wander` is a prefix of
        // `location /wander/api/`, and the old split-on-substring approach
        // matched the wrong one.
        expect(blockFor(conf, '/wander')).toMatch(/alias/);
        expect(blockFor(conf, '/wander')).not.toMatch(/proxy_pass/);
    });
});

describe('deploy/nginx-wander.conf legacy /explorer prefix', () => {
    const conf = readDeploy('nginx-wander.conf');

    test('everything under /explorer/ is re-matched as /wander/, internally', () => {
        // A REWRITE, not a redirect: the browser URL must stay put so the
        // #t=<token> fragment and the username in the path reach the SPA
        // exactly as sent, with no dependence on client redirect behaviour
        // for a credential.
        const block = blockFor(conf, '^~ /explorer/');
        expect(block).not.toBe('');
        expect(block).toMatch(/rewrite\s+\^\/explorer\/\(\.\*\)\$\s+\/wander\/\$1\s+last;/);
        expect(directivesOf(block)).not.toMatch(/return\s+30[12]/);
    });

    test('the legacy prefix is ^~, so the regex asset locations cannot outrank it', () => {
        // This is the whole bug the rewrite replaced. A regex location beats a
        // prefix location, so the vhost's `location ~* \.(css|js|…)$` blocks
        // won against a plain `location /explorer` — meaning /explorer/sync.js
        // was never served by the /explorer block at all, only ever from the
        // server-level root, and 404'd the moment the webroot was renamed.
        // Drop the ^~ and the legacy prefix serves an HTML shell with no
        // scripts: HTTP 200, blank app, nothing in any log.
        expect(conf).toMatch(/location\s+\^~\s+\/explorer\/\s*\{/);
    });

    test('bare /explorer redirects — it carries no username and no fragment', () => {
        expect(blockFor(conf, '= /explorer')).toMatch(/return\s+301\s+\/wander\/;/);
    });

    test('the legacy prefix owns no headers, no alias and no proxy of its own', () => {
        // Everything it needs it gets by being re-matched into the /wander
        // blocks. A second copy of the CSP or the proxy pins is exactly the
        // drift this structure exists to make impossible.
        const block = directivesOf(blockFor(conf, '^~ /explorer/'));
        expect(block).not.toMatch(/add_header|alias|proxy_pass|try_files/);
    });
});

describe('CSP img-src covers every tile host map-view.js can request', () => {
    // Sibling of the connect-src scan in csp-coverage.test.js, same failure shape:
    // a tile host the CSP does not list is refused with only a console
    // violation — the map turns grey and nothing throws. `{s}` is the sharp
    // case: `https://*.tile.openstreetmap.org` matches `a.tile...` but NOT
    // the bare `tile.openstreetmap.org`, so dropping Leaflet's deprecated
    // subdomain placeholder (which OSM operations and Leaflet's own docs now
    // steer clients toward) blanks every tile. Both forms are allowed so the
    // switch is a one-line edit in map-view.js, not a silent outage.
    const csp = cspFrom(readDeploy('nginx-wander-headers.conf'));
    const imgSrc = cspTokens(csp, 'img-src');

    function tileHosts() {
        const src = readFileSync(resolve(ROOT, 'map-view.js'), 'utf8');
        return [...new Set(
            [...src.matchAll(/L\.tileLayer\(\s*'https:\/\/([^/']+)/g)].map((m) => m[1])
        )];
    }

    test('every tile host is allowed by img-src, with and without {s}', () => {
        const missing = [];
        for (const host of tileHosts()) {
            // `{s}.example.org` needs the wildcard for Leaflet's a/b/c
            // expansion AND the bare host for the no-placeholder form.
            const bare = host.replace(/^\{s\}\./, '');
            const needed = host === bare ? [`https://${bare}`] : [`https://*.${bare}`, `https://${bare}`];
            for (const token of needed) {
                if (!imgSrc.includes(token)) missing.push(`${token} (${host})`);
            }
        }
        expect(missing).toEqual([]);
    });

    test('the scan sees real tile layers, so it cannot pass vacuously', () => {
        expect(imgSrc.length).toBeGreaterThan(0);
        expect(tileHosts()).toContain('{s}.tile.openstreetmap.org');
        expect(tileHosts()).toContain('server.arcgisonline.com');
    });
});
