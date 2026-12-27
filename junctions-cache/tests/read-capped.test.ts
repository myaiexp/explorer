// @vitest-environment node
// Tests for junctions-cache/src/lib/read-capped.ts — stream a Request/Response
// body with a hard byte cap so JSON.parse never sees an unbounded buffer.

import { describe, test, expect, vi } from 'vitest';
import { BodyTooLargeError, readTextCapped } from '../src/lib/read-capped.js';

function streamOf(text: string): ReadableStream<Uint8Array> {
    return new Blob([text]).stream();
}

describe('readTextCapped', () => {
    test('joins chunks before decoding, including a multibyte character split across them', async () => {
        const bytes = new TextEncoder().encode('Hämeenlinna');
        const splitAt = bytes.indexOf(0xc3); // leading byte of ä
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes.subarray(0, splitAt + 1));
                controller.enqueue(bytes.subarray(splitAt + 1));
                controller.close();
            },
        });
        expect(await readTextCapped(stream, 100, 'overpass')).toBe('Hämeenlinna');
    });

    test('a running total that crosses the cap on a later chunk is refused', async () => {
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(4));
                controller.enqueue(new Uint8Array(4));
                controller.enqueue(new Uint8Array(4));
                controller.close();
            },
        });
        await expect(readTextCapped(stream, 10, 'overpass')).rejects.toBeInstanceOf(BodyTooLargeError);
    });

    test('returns the decoded body when it is under the cap', async () => {
        const text = await readTextCapped(streamOf('{"ok":true}'), 100, 'overpass');
        expect(text).toBe('{"ok":true}');
    });

    test('empty/missing body is the empty string', async () => {
        expect(await readTextCapped(null, 100, 'overpass')).toBe('');
        expect(await readTextCapped(streamOf(''), 100, 'overpass')).toBe('');
    });

    // Either way the rest is cancelled: a body left open keeps its connection.
    test('Content-Length over the cap fails before reading, and closes the body', async () => {
        const pull = vi.fn();
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
        await expect(readTextCapped(body, 10, 'overpass', '999'))
            .rejects.toBeInstanceOf(BodyTooLargeError);
        expect(pull).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    test('a body that streams past the cap is closed, not read to its end', async () => {
        const cancel = vi.fn();
        const pull = vi.fn((c: ReadableStreamDefaultController<Uint8Array>) => c.enqueue(new Uint8Array(8)));
        const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
        await expect(readTextCapped(body, 10, 'overpass')).rejects.toBeInstanceOf(BodyTooLargeError);
        expect(pull).toHaveBeenCalledTimes(2);
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    test('a body of exactly the cap is read, declared or not', async () => {
        expect(await readTextCapped(streamOf('0123456789'), 10, 'overpass')).toBe('0123456789');
        expect(await readTextCapped(streamOf('0123456789'), 10, 'overpass', '10')).toBe('0123456789');
    });

    test('a body that streams past the cap is refused even without Content-Length', async () => {
        const body = streamOf('x'.repeat(50));
        await expect(readTextCapped(body, 16, 'overpass'))
            .rejects.toBeInstanceOf(BodyTooLargeError);
    });

    test('error names the kind so Overpass vs request caps are distinguishable', async () => {
        await expect(readTextCapped(streamOf('abcdef'), 3, 'request'))
            .rejects.toThrow(/request body too large/);
    });
});
