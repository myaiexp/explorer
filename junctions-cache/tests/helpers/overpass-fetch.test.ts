// @vitest-environment node
// Tests for the query-settling helpers in overpass-fetch.ts.

import { describe, test, expect } from 'vitest';
import { failureOf, installFetchLifecycle, settled } from './overpass-fetch.js';

installFetchLifecycle();

const BACK_OFF_MS = 15_000;
const sleep = () => new Promise<void>((resolve) => { setTimeout(resolve, BACK_OFF_MS); });
const resolvesLate = async () => { await sleep(); return 'answer'; };
const rejectsLate = async () => { await sleep(); throw new Error('boom'); };

describe('settled', () => {
    test('returns the result of a query that sleeps first', async () => {
        expect(await settled(resolvesLate())).toBe('answer');
    });

    test('throws the rejection of a query that fails after a sleep', async () => {
        await expect(settled(rejectsLate())).rejects.toThrow('boom');
    });
});

describe('failureOf', () => {
    test('returns the rejection of a query that fails after a sleep', async () => {
        expect((await failureOf(rejectsLate())).message).toBe('boom');
    });

    test('fails when the query resolves', async () => {
        await expect(failureOf(resolvesLate())).rejects.toThrow('resolved with "answer"');
    });
});
