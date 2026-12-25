// @vitest-environment node
/**
 * Pins the committed nginx snippets for Wander's proxied locations (OSRM,
 * junctions cache, wander-api): rate limits, forwarded headers, cookies, body
 * caps and what the logs may hold.
 *
 * Live `/etc/nginx/sites-enabled/default` is edited to match these files;
 * the snippets are the reviewable source of truth.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, readDeploy, blockFor, directivesOf } from './helpers/nginx-conf.js';

describe('deploy/nginx-osrm-fi.conf', () => {
    const conf = readDeploy('nginx-osrm-fi.conf');

    test('applies the wander-API limit_req zone', () => {
        expect(conf).toMatch(/limit_req\s+zone=api\s+burst=10\s+nodelay;/);
    });

    test('does not wildcard-CORS the Finland OSRM proxy', () => {
        expect(conf).not.toMatch(/Access-Control-Allow-Origin\s+\*/);
        expect(conf).not.toMatch(/Access-Control-Allow-Origin\s+"\*"/);
    });

    // The coordinates are in the request PATH, the walker's start first, so $uri
    // is as revealing as $request here.
    test('access_log uses a format with no request path in it', () => {
        const block = directivesOf(blockFor(conf, '/api/osrm-fi/'));
        expect(block.match(/^\s*access_log\s.*$/gm)).toEqual([
            expect.stringMatching(/access_log\s+\/var\/log\/nginx\/mase\.fi\.access\.log\s+osrm_no_path;/),
        ]);
        const fmt = directivesOf(readDeploy('nginx-osrm-log-format.conf'));
        expect(fmt).toMatch(/log_format\s+osrm_no_path\s/);
        // Combined shape: helm's error-tracker reads the path and status by position.
        expect(fmt).toMatch(/"\$request_method \/api\/osrm-fi\/ \$server_protocol" \$status \$body_bytes_sent/);
        const vars = [...fmt.matchAll(/\$\w+/g)].map((m) => m[0]);
        expect(vars.sort()).toEqual([
            '$body_bytes_sent', '$http_referer', '$http_user_agent', '$remote_addr',
            '$remote_user', '$request_method', '$server_protocol', '$status', '$time_local',
        ]);
    });

    // A limit_req rejection or an upstream failure writes the full request line to
    // error_log, and no log format applies there.
    test('error_log is discarded, since nginx puts the request line in it', () => {
        expect(directivesOf(blockFor(conf, '/api/osrm-fi/'))).toMatch(/^\s*error_log\s+\/dev\/null;/m);
    });
});

describe('deploy/nginx-junctions.conf', () => {
    const conf = readDeploy('nginx-junctions.conf');
    const logFmt = readDeploy('nginx-junctions-log-format.conf');

    test('proxies /api/junctions/ to the shelly cache with the api limit_req zone', () => {
        expect(conf).toMatch(/location \/api\/junctions\//);
        expect(conf).toMatch(/limit_req\s+zone=api\b/);
        expect(conf).toMatch(/proxy_pass\s+http:\/\/100\.69\.160\.113:5001\//);
        expect(conf).toMatch(/proxy_read_timeout\s+60s;/);
    });

    test('access_log uses the path-only format so query strings cannot persist coords', () => {
        expect(conf).toMatch(/access_log\s+\S+\s+junctions_no_qs;/);
        expect(logFmt).toMatch(/log_format\s+junctions_no_qs/);
        // Only the format string is the log line — comments may name $request
        // as the thing we are *not* logging.
        const formatLines = logFmt.split('\n').filter((l) => /^\s*log_format|^\s+'/.test(l)).join('\n');
        expect(formatLines).toMatch(/\$request_method \$uri \$server_protocol/);
        expect(formatLines).not.toMatch(/\$request_uri/);
        expect(formatLines).not.toMatch(/\$request[^_m]/);
    });

    test('caps POST bodies so the proxy cannot be used as a large-body dump', () => {
        expect(conf).toMatch(/client_max_body_size\s+16k;/);
    });

    test('overwrites X-Forwarded-For with $remote_addr so client hops cannot key rate limits', () => {
        const locMatch = conf.match(/location \/api\/junctions\/\s*\{([^}]+)\}/);
        const block = locMatch ? locMatch[1] : '';
        expect(locMatch).not.toBeNull();
        expect(block).toMatch(/^\s*proxy_set_header\s+X-Real-IP\s+\$remote_addr;/m);
        expect(block).toMatch(/^\s*proxy_set_header\s+X-Forwarded-For\s+\$remote_addr;/m);
        expect(block).not.toMatch(/^\s*proxy_set_header\s+X-Forwarded-For\s+\$proxy_add_x_forwarded_for;/m);
    });
});

describe('deploy/nginx-wander.conf API proxy', () => {
    const conf = readDeploy('nginx-wander.conf');

    // One proxy block, not two. /explorer/api/ is permanent, but it reaches
    // this same block through the legacy-prefix rewrite, so its rate limit and
    // XFF overwrite cannot drift away from the canonical prefix's.
    test('/wander/api/ is pinned to the wander-api upstream, rate-limited, and does not trust client XFF', () => {
        const block = blockFor(conf, '/wander/api/');
        expect(block).not.toBe('');
        expect(block).toMatch(/^\s*limit_req\s+zone=api\s+burst=10\s+nodelay;/m);
        // The root:www-data unix socket, never loopback TCP: wander-api trusts
        // X-Real-IP only on that socket.
        expect(block).toMatch(/^\s*proxy_pass\s+http:\/\/unix:\/run\/wander-api\.sock:\/api\/;/m);
        expect(directivesOf(block)).not.toMatch(/127\.0\.0\.1|localhost/);
        expect(block).toMatch(/^\s*proxy_set_header\s+X-Real-IP\s+\$remote_addr;/m);
        // Overwrite, do not append — client-supplied XFF hops must not become
        // the rate-limit key.
        expect(block).toMatch(/^\s*proxy_set_header\s+X-Forwarded-For\s+\$remote_addr;/m);
        expect(directivesOf(block)).not.toMatch(/\$proxy_add_x_forwarded_for/);
    });

    test('/wander/api/ admits every body the API itself accepts', () => {
        // Without the directive nginx applies its 1 MiB default and answers 413
        // before the API sees the upload, so its own caps never get a say.
        const limits = readFileSync(resolve(ROOT, 'server/src/lib/limits.ts'), 'utf8');
        const caps = [...limits.matchAll(/export const MAX_\w+_BODY_BYTES = ([\d_* ]+);/g)]
            .map((m) => m[1].split('*').reduce((n, f) => n * Number(f.replaceAll('_', '')), 1));
        expect(caps).toHaveLength(2);
        const m = directivesOf(blockFor(conf, '/wander/api/'))
            .match(/^\s*client_max_body_size\s+(\d+)m;/m);
        expect(m).not.toBeNull();
        expect(Number(m[1]) * 1_048_576).toBeGreaterThan(Math.max(...caps));
    });
});

// Neither upstream can read central-hub's signing secret, so neither may be handed
// the .mase.fi admin cookie.
describe('proxied locations withhold hub_session', () => {
    test.each([
        ['nginx-wander.conf', '/wander/api/', '$cookie_without_hub'],
        ['nginx-osrm-fi.conf', '/api/osrm-fi/', '""'],
        ['nginx-junctions.conf', '/api/junctions/', '""'],
    ])('%s', (file, location, value) => {
        const block = directivesOf(blockFor(readDeploy(file), location));
        expect(block.match(/proxy_set_header\s+Cookie\s+[^;]+;/g)).toEqual([`proxy_set_header Cookie ${value};`]);
    });
});
