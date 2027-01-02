// @vitest-environment node
// Tests for junctions-cache/src/overpass-limit.ts — the global concurrency cap,
// the bounded wait queue and the per-client share that front every outbound
// Overpass fetch. The module holds singleton state (slot holders, waiter queue,
// per-client counts), so each test re-imports it fresh via vi.resetModules().

import { describe, test, expect, vi, beforeEach } from 'vitest';

type Limit = typeof import('../src/overpass-limit.js');
let mod: Limit;

beforeEach(async () => {
    vi.resetModules();
    mod = await import('../src/overpass-limit.js');
});

// A promise plus its resolve/reject, so a test can hold a "fetch" open and
// release it on demand to drive the slot/queue transitions deterministically.
function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

// Drain the microtask + macrotask queue so all pending continuations settle.
const flush = () => new Promise(r => setTimeout(r, 0));

describe('runWithOverpassSlot', () => {
    test('returns the wrapped fn result and releases the slot afterwards', async () => {
        const r = await mod.runWithOverpassSlot('a', () => Promise.resolve('done'));
        expect(r).toBe('done');
        expect(mod.overpassInFlight()).toBe(0);
        expect(mod.overpassQueued()).toBe(0);
    });

    test('caps concurrency at 2 — a third call waits until a slot frees', async () => {
        const d1 = deferred<string>();
        const d2 = deferred<string>();
        const d3 = deferred<string>();

        const p1 = mod.runWithOverpassSlot('a', () => d1.promise);
        const p2 = mod.runWithOverpassSlot('b', () => d2.promise);
        const p3 = mod.runWithOverpassSlot('c', () => d3.promise);

        // Two slots are busy; the third is parked in the queue, not running.
        expect(mod.overpassInFlight()).toBe(2);
        expect(mod.overpassQueued()).toBe(1);

        // Freeing one slot promotes the queued call into it.
        d1.resolve('a');
        await p1;
        await flush();
        expect(mod.overpassInFlight()).toBe(2);
        expect(mod.overpassQueued()).toBe(0);

        d2.resolve('b');
        d3.resolve('c');
        expect(await Promise.all([p2, p3])).toEqual(['b', 'c']);
        expect(mod.overpassInFlight()).toBe(0);
    });

    test('a failing fn still releases its slot and wakes the next waiter', async () => {
        const d1 = deferred<string>();
        const d2 = deferred<string>();
        const d3 = deferred<string>();
        const third = vi.fn(() => d3.promise);

        const p1 = mod.runWithOverpassSlot('a', () => d1.promise);
        const p2 = mod.runWithOverpassSlot('b', () => d2.promise);
        const p3 = mod.runWithOverpassSlot('c', third);
        expect(mod.overpassQueued()).toBe(1);
        expect(third).not.toHaveBeenCalled();

        d1.reject(new Error('boom'));
        await expect(p1).rejects.toThrow('boom');
        await flush();
        expect(third).toHaveBeenCalledTimes(1);
        expect(mod.overpassQueued()).toBe(0);
        expect(mod.overpassInFlight()).toBe(2);

        d2.resolve('b');
        d3.resolve('c');
        expect(await Promise.all([p2, p3])).toEqual(['b', 'c']);
        expect(mod.overpassInFlight()).toBe(0);
    });

    test('overflow past the wait-queue cap fails fast instead of growing unbounded', async () => {
        const held: Array<ReturnType<typeof deferred<string>>> = [];
        // Fill both slots (2) and the entire wait queue (MAX_QUEUED = 24) with
        // never-resolving fetches.
        for (let i = 0; i < 2 + 24; i++) {
            const d = deferred<string>();
            held.push(d);
            void mod.runWithOverpassSlot(`client-${i}`, () => d.promise);
        }
        expect(mod.overpassInFlight()).toBe(2);
        expect(mod.overpassQueued()).toBe(24);

        // The 27th caller can neither run nor queue → rejects immediately.
        await expect(
            mod.runWithOverpassSlot('late', () => Promise.resolve('x'))
        ).rejects.toThrow(/queue full/);

        // Release everything so no promise dangles into the next test's module.
        held.forEach((d, i) => d.resolve(String(i)));
        await flush();
    });
});

describe('the per-client share', () => {
    // Start a held-open fetch for `client`; `ran` says whether it got a slot.
    function hold(client: string) {
        const d = deferred<string>();
        const fn = vi.fn(() => d.promise);
        const done = mod.runWithOverpassSlot(client, fn);
        return { ran: () => fn.mock.calls.length > 0, finish: async () => { d.resolve('ok'); await done; await flush(); } };
    }

    test('a client holds one slot at a time, even while the other is free', async () => {
        const first = hold('a');
        const second = hold('a');
        await flush();
        expect([first.ran(), second.ran()]).toEqual([true, false]);
        expect(mod.overpassInFlight()).toBe(1);

        await first.finish();
        expect(second.ran()).toBe(true);
        await second.finish();
        expect(mod.overpassInFlight()).toBe(0);
    });

    test('a freed slot goes past the waiters of a client that still holds one', async () => {
        const a1 = hold('a');
        const b1 = hold('b');
        const a2 = hold('a');
        const c1 = hold('c');

        await b1.finish();
        expect([a2.ran(), c1.ran()]).toEqual([false, true]);

        await a1.finish();
        expect(a2.ran()).toBe(true);
        await a2.finish();
        await c1.finish();
    });

    test('a slot handed to a waiter cannot also go to a call made in the same tick', async () => {
        const d = deferred<string>();
        const a1 = mod.runWithOverpassSlot('a', () => d.promise);
        const b1 = hold('b');
        const c1 = hold('c');
        // Runs right after a1 settles, before the woken waiter resumes.
        let late!: ReturnType<typeof hold>;
        const raced = a1.then(() => { late = hold('d'); });
        d.resolve('ok');
        await raced;
        await flush();
        expect(mod.overpassInFlight()).toBe(2);
        expect([c1.ran(), late.ran()]).toEqual([true, false]);
        await b1.finish();
        await c1.finish();
        await late.finish();
    });

    test('a client at its share is refused, and a failed fetch gives back its one place', async () => {
        const d = deferred<string>();
        const failing = mod.runWithOverpassSlot('a', () => d.promise);
        const rest = Array.from({ length: mod.MAX_PER_CLIENT - 1 }, () => hold('a'));
        const refused = vi.fn(() => Promise.resolve('x'));
        await expect(mod.runWithOverpassSlot('a', refused)).rejects.toThrow(mod.ClientShareError);
        expect(refused).not.toHaveBeenCalled();

        d.reject(new Error('boom'));
        await expect(failing).rejects.toThrow('boom');
        const readmitted = hold('a');
        // One place came back, not the whole share.
        await expect(mod.runWithOverpassSlot('a', refused)).rejects.toThrow(mod.ClientShareError);
        for (const h of [...rest, readmitted]) await h.finish();
        expect(readmitted.ran()).toBe(true);
        expect([mod.overpassInFlight(), mod.overpassQueued()]).toEqual([0, 0]);
    });
});
