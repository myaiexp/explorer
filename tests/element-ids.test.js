// @vitest-environment node
/**
 * Every element the scripts look up has to exist in index.html. The DOM suites
 * build their page from hand-written fixtures, so an id renamed or removed in
 * index.html alone leaves them green while the real page breaks: several scripts
 * bind listeners at load time, and a null there stops startup.
 */
import { describe, test, expect } from 'vitest';
import { INDEX_HTML } from './helpers/index-html.js';
import { loadedScripts } from './helpers/loaded-scripts.js';

const all = (src, re) => [...src.matchAll(re)].map((m) => m[1]);
const quoted = (src) => all(src, /'([\w-]+)'/g);

// Comments quote lookups in prose; only code counts.
const scripts = loadedScripts().map(({ file, src }) => ({
    file,
    src: src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''),
}));
const sourceOf = (name) => scripts.find(({ file }) => file === name).src;

/** The text a one-group regex captures; throws so a reformat cannot pass as "no ids". */
function capture(src, re) {
    const m = src.match(re);
    if (!m) throw new Error(`${re} matched nothing — did the source change shape?`);
    return m[1];
}

// The ids behind each lookup whose argument is a variable, keyed 'file: argument'.
const VARIABLE_LOOKUPS = {
    'settings.js: f.id': all(
        capture(sourceOf('settings.js'), /const SETTINGS_FIELDS = \[([\s\S]*?)\n\];/),
        /\bid: '([\w-]+)'/g),
    'form-controls.js: id': [
        ...quoted(capture(sourceOf('form-controls.js'), /for \(const id of \[([^\]]*)\]\)/)),
        ...all(INDEX_HTML, /\bdata-step-input="([\w-]+)"/g),
    ],
    'page-controls.js: id': all(
        ['CLICKS', 'BACKDROPS'].map((table) =>
            capture(sourceOf('page-controls.js'), new RegExp(`const PAGE_${table} = \\{([\\s\\S]*?)\\n\\};`))).join('\n'),
        /^\s+([\w-]+): \(\) =>/gm),
};

/** Every lookup: `ids` it can ask for, or `variable` when the argument names none. */
function lookups() {
    return scripts.flatMap(({ file, src }) => [
        ...all(src, /\bgetElementById\(([^()]*)\)/g).map((arg) => {
            const literal = arg.match(/^'([\w-]+)'$/);
            if (literal) return { file, ids: [literal[1]] };
            const either = arg.match(/\? '([\w-]+)' : '([\w-]+)'$/);
            if (either) return { file, ids: [either[1], either[2]] };
            return { file, ids: [], variable: `${file}: ${arg}` };
        }),
        // Leaflet looks its container up by id.
        ...all(src, /\bL\.map\('([\w-]+)'/g).map((id) => ({ file, ids: [id] })),
    ]);
}

const pageIds = new Set(all(INDEX_HTML, /\sid="([^"]+)"/g));
// Elements a script creates itself, such as the cloud-backup consent toast.
const runtimeIds = new Set(scripts.flatMap(({ src }) => all(src, /\.id = '([\w-]+)'/g)));
const missing = (ids) => ids.filter((id) => !pageIds.has(id) && !runtimeIds.has(id));

describe('element ids the scripts look up', () => {
    test('every id named in a lookup exists in index.html', () => {
        expect(lookups().flatMap(({ file, ids }) => missing(ids).map((id) => `${file}: #${id}`))).toEqual([]);
    });

    test.each(Object.entries(VARIABLE_LOOKUPS))('%s only asks for ids that exist', (_lookup, ids) => {
        expect(missing(ids)).toEqual([]);
    });

    test('every lookup by variable has its ids listed above', () => {
        const found = new Set(lookups().flatMap(({ variable }) => variable ?? []));
        expect([...found].sort()).toEqual(Object.keys(VARIABLE_LOOKUPS).sort());
    });

    test('every input name a selector asks for exists in index.html', () => {
        const names = scripts.flatMap(({ src }) => all(src, /input\[name="([\w-]+)"\]/g));
        expect(names).toContain('tripMode');
        expect(names.filter((name) => !INDEX_HTML.includes(` name="${name}"`))).toEqual([]);
    });

    test('the scan sees each kind of lookup', () => {
        // A broken regex would make the tests above pass on empty lists.
        const ids = lookups().flatMap((l) => l.ids);
        expect(ids).toEqual(expect.arrayContaining([
            'spreadSlider', 'maxMinutes', 'resultPanel', // literals
            'oneWay', 'roundTrip',                       // either side of a ternary
            'map',                                       // Leaflet container
            'cloudConsentToast',                         // created at runtime
        ]));
        expect(runtimeIds).toContain('cloudConsentToast');
        expect(pageIds).not.toContain('cloudConsentToast');
        expect(VARIABLE_LOOKUPS['settings.js: f.id']).toContain('winterMode');
        expect(VARIABLE_LOOKUPS['form-controls.js: id']).toEqual(
            expect.arrayContaining(['location', 'minDistance']));
        expect(VARIABLE_LOOKUPS['page-controls.js: id']).toEqual(
            expect.arrayContaining(['generateBtn', 'fitModal']));
    });
});
