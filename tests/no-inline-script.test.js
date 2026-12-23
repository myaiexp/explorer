// @vitest-environment node
/**
 * The CSP's script-src has no 'unsafe-inline', because this page holds the
 * cloud-backup bearer. The browser therefore refuses every on* attribute, inline
 * <script> and javascript: URL — with a console line and a dead control, and only
 * where the header is served, so a local dev server would not show it.
 */
import { describe, test, expect } from 'vitest';
import { INDEX_HTML } from './helpers/index-html.js';
import { loadedScripts } from './helpers/loaded-scripts.js';

/** Inline script in a piece of markup, or in a script's markup strings. */
function inlineScript(text) {
    return [
        ...text.matchAll(/<[a-z][^<>]*?\son[a-z]+\s*=[^>]*/gi),
        ...text.matchAll(/<script\b(?![^>]*\ssrc=)[^>]*>/gi),
        ...text.matchAll(/["'`]\s*javascript:/gi),
        ...text.matchAll(/setAttribute\(\s*["'`]on[a-z]+["'`]/gi),
    ].map((m) => m[0]);
}

describe('nothing on the page needs an inline-script exception', () => {
    test('index.html has no inline handler, inline script or javascript: URL', () => {
        expect(inlineScript(INDEX_HTML)).toEqual([]);
    });

    test('no script builds one into the page either', () => {
        const found = loadedScripts().flatMap(({ file, src }) => inlineScript(src).map((hit) => `${file}: ${hit}`));
        expect(found).toEqual([]);
    });

    test('the scan sees each form, and leaves external scripts alone', () => {
        expect(inlineScript('<button type="button" onclick="go()">')).toHaveLength(1);
        expect(inlineScript('<input\n    onchange=go()>')).toHaveLength(1);
        expect(inlineScript('<script defer>go()</script>')).toHaveLength(1);
        expect(inlineScript('<a href="javascript:go()">')).toHaveLength(1);
        expect(inlineScript("el.setAttribute('onclick', 'go()')")).toHaveLength(1);
        expect(inlineScript('<script src="app.js" defer></script>')).toEqual([]);
    });
});
