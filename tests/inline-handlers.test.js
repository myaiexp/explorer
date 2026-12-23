// @vitest-environment node
/**
 * index.html wires its controls with inline onclick/onchange attributes, which
 * resolve their function by name only when the control is used. Renaming a
 * script's function without its attribute leaves a dead button and no load-time
 * error, and the suites that call the function directly stay green.
 */
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const html = readFileSync(join(ROOT, 'index.html'), 'utf8');

/** Function names the inline handlers call bare — `x.y()` is a method, not a global. */
function handlerCalls() {
    const names = new Set();
    for (const [, code] of html.matchAll(/\son[a-z]+="([^"]*)"/g)) {
        for (const [, name] of code.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) names.add(name);
    }
    return names;
}

/** Names the scripts index.html loads put on the global object. */
function scriptGlobals() {
    const names = new Set();
    for (const [, file] of html.matchAll(/<script src="([\w-]+\.js)[?"]/g)) {
        const src = readFileSync(join(ROOT, file), 'utf8');
        for (const [, name] of src.matchAll(/^(?:async )?function ([\w$]+)\s*\(/gm)) names.add(name);
        for (const [, name] of src.matchAll(/\bglobalThis\.([\w$]+)\s*=(?!=)/g)) names.add(name);
    }
    return names;
}

describe('index.html inline handlers', () => {
    test('every function a handler calls is defined by a script the page loads', () => {
        const globals = scriptGlobals();
        expect([...handlerCalls()].filter((name) => !globals.has(name))).toEqual([]);
    });

    test('the mark-visited button toggles, so its handler is toggleVisited', () => {
        expect(html).toMatch(/id="markVisitedBtn" onclick="toggleVisited\(\)"/);
    });

    test('the scan sees handlers with and without arguments', () => {
        // A broken regex would make the first test pass on an empty list.
        const calls = handlerCalls();
        expect(calls).toContain('generateDestination');
        expect(calls).toContain('stepNumInput');
        expect(calls).toContain('importVisits');
        expect(calls).not.toContain('click');
    });
});
