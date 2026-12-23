// The source of each repo-root script index.html loads — for suites that check the
// scripts against the page without running either.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INDEX_HTML } from './index-html.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * `{ file, src }` per root script with a <script src> tag. Listed from the
 * directory rather than parsed out of the tags so that related-tests.js sees a
 * whole-tree reader and reruns these suites when any root script changes.
 */
export function loadedScripts() {
    return readdirSync(ROOT)
        .filter((f) => f.endsWith('.js') && INDEX_HTML.includes(`<script src="${f}?`))
        .map((file) => ({ file, src: readFileSync(join(ROOT, file), 'utf8') }));
}
