// @vitest-environment node
// scripts/build-dist.sh — what `pnpm build` leaves in dist/, in server/ and
// junctions-cache/. Runs the real script in a scratch directory with a stand-in
// `tsc`, so no test touches a real dist/.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/build-dist.sh');

let dir;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wander-build-'));
    mkdirSync(join(dir, 'bin'));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

// `$out` is the directory the real tsc would emit into.
function build(tscBody) {
    const tsc = join(dir, 'bin/tsc');
    writeFileSync(tsc, `#!/bin/sh
echo "$*" > tsc-args
while [ "$1" != --outDir ]; do shift; done
out=$2
mkdir -p "$out"
${tscBody}
`);
    chmodSync(tsc, 0o755);
    return spawnSync('sh', [SCRIPT, 'tsconfig.build.json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
    });
}

function seedDist() {
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist/index.js'), 'old');
    writeFileSync(join(dir, 'dist/renamed-away.js'), 'old');
}

const leftovers = () => readdirSync(dir).filter((f) => f.startsWith('dist')).sort();

describe('scripts/build-dist.sh', () => {
    test.each([
        ['server', 'tsconfig.build.json'],
        ['junctions-cache', 'tsconfig.json'],
    ])('is what `pnpm build` runs in %s/, on %s', (pkgDir, config) => {
        const pkg = JSON.parse(readFileSync(join(ROOT, pkgDir, 'package.json'), 'utf8'));
        expect(pkg.scripts.build).toBe(`sh ../scripts/build-dist.sh ${config}`);
        expect(existsSync(join(ROOT, pkgDir, config))).toBe(true);
    });

    test('compiles the config it is given', () => {
        expect(build('echo new > "$out/index.js"').status).toBe(0);
        expect(readFileSync(join(dir, 'tsc-args'), 'utf8')).toContain('-p tsconfig.build.json');
    });

    test('drops the output of a source that no longer exists', () => {
        seedDist();
        expect(build('echo new > "$out/index.js"').status).toBe(0);
        expect(readdirSync(join(dir, 'dist'))).toEqual(['index.js']);
        expect(readFileSync(join(dir, 'dist/index.js'), 'utf8').trim()).toBe('new');
        expect(leftovers()).toEqual(['dist']);
    });

    test('works with no dist/ yet', () => {
        expect(build('echo new > "$out/index.js"').status).toBe(0);
        expect(existsSync(join(dir, 'dist/index.js'))).toBe(true);
    });

    // The storage check starts from dist/ every 15 minutes, deploy or not.
    test('keeps the old dist/ whole while compiling, and when the compile fails', () => {
        seedDist();
        const failed = build('echo half > "$out/index.js"; ls dist > during; exit 2');
        expect(failed.status).toBe(2);
        expect(readFileSync(join(dir, 'during'), 'utf8').split('\n').filter(Boolean)).toEqual(['index.js', 'renamed-away.js']);
        expect(readFileSync(join(dir, 'dist/index.js'), 'utf8')).toBe('old');
    });

    test('is not confused by what an interrupted build left behind', () => {
        seedDist();
        mkdirSync(join(dir, 'dist.next'));
        writeFileSync(join(dir, 'dist.next/stale.js'), 'x');
        mkdirSync(join(dir, 'dist.old'));
        expect(build('echo new > "$out/index.js"').status).toBe(0);
        expect(readdirSync(join(dir, 'dist'))).toEqual(['index.js']);
        expect(leftovers()).toEqual(['dist']);
    });
});
