/**
 * Readers for the committed nginx snippets under deploy/: a file, one of its
 * location blocks, and its directives without comments.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function readDeploy(name) {
    return readFileSync(resolve(ROOT, 'deploy', name), 'utf8');
}

/**
 * The body of one `location <path> { … }` block.
 *
 * Matches the location header exactly, so `/wander` does not also match
 * `/wander/api/` — nginx-wander.conf holds four blocks whose paths are
 * prefixes of each other, and the old `conf.split(...)[1]` could not tell
 * them apart.
 */
export function blockFor(conf, path) {
    // Spaces in a matcher (`^~ /explorer/`, `= /explorer`) become \s+ so the
    // lookup does not depend on the file's exact spacing.
    const escaped = path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/ +/g, '\\s+');
    const open = new RegExp(`location\\s+${escaped}\\s*\\{`, 'g');
    const m = open.exec(conf);
    if (!m) return '';
    let depth = 0;
    for (let i = m.index + m[0].length - 1; i < conf.length; i++) {
        if (conf[i] === '{') depth++;
        else if (conf[i] === '}' && --depth === 0) return conf.slice(m.index + m[0].length, i);
    }
    return '';
}

/**
 * Just the directives — `#` comment lines dropped.
 *
 * Comments here name the thing they are warning against
 * (`$proxy_add_x_forwarded_for`, `add_header`), so an assertion that a config
 * does NOT do something has to read past them or it fails on its own
 * explanation.
 */
export function directivesOf(text) {
    return text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
}
