// @vitest-environment node
/**
 * The Overpass image is named in two files: the unit that runs it and the
 * installer that pre-pulls it. Both must name one digest, because a registry tag
 * can be re-pushed and would then start a different binary on the imported database.
 */
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../deploy/shelly-overpass');
const read = (name) => readFileSync(resolve(DIR, name), 'utf8');

test('the Overpass unit and its installer pin the same image digest', () => {
    const unitImage = read('wander-overpass.service').match(/^\s+(wiktorn\/overpass-api\S*)$/m)?.[1];
    const installImage = read('install.sh').match(/^IMAGE=(\S+)$/m)?.[1];
    expect(unitImage).toMatch(/^wiktorn\/overpass-api:v[\d.]+@sha256:[0-9a-f]{64}$/);
    expect(installImage).toBe(unitImage);
});
