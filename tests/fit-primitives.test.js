// @vitest-environment node
/**
 * Tests for fit-encoder.js's byte-level primitives: ByteWriter, crc16,
 * semicircle coordinates and FIT time.
 *
 * The FIT CRC-16 is exactly CRC-16/ARC (reflected, poly 0xA001, init 0,
 * catalog check value 0xBB3D for "123456789"). We validate the SUT's
 * table-driven crc16 against an independent bitwise CRC-16/ARC reference and
 * the catalog check value, so the CRC tests are not tautological.
 */

import { describe, test, expect } from 'vitest';
import {
    installFitEncoderSuite, internals, crc16arc_ref, u8a, readI32LE, readU32LE,
} from './helpers/fit-encoder-suite.js';

installFitEncoderSuite();

// ── ByteWriter ───────────────────────────────────────────────────────────────

describe('ByteWriter', () => {
    test('u8 writes one little-endian byte and masks to 0xFF', () => {
        const w = internals.ByteWriter();
        w.u8(0x12);
        w.u8(0x1FF); // masked → 0xFF
        expect(Array.from(w.toUint8Array())).toEqual([0x12, 0xFF]);
        expect(w.length()).toBe(2);
    });

    test('u16 writes little-endian and masks to 16 bits', () => {
        const w = internals.ByteWriter();
        w.u16(0x1234);
        w.u16(0x12345); // masked → 0x2345
        expect(Array.from(w.toUint8Array())).toEqual([0x34, 0x12, 0x45, 0x23]);
    });

    test('u32 writes little-endian incl. high bit set', () => {
        const w = internals.ByteWriter();
        w.u32(0x12345678);
        w.u32(0xFFFFFFFF);
        const b = w.toUint8Array();
        expect(readU32LE(Array.from(b.slice(0, 4)))).toBe(0x12345678);
        expect(readU32LE(Array.from(b.slice(4, 8)))).toBe(0xFFFFFFFF);
        expect(Array.from(b.slice(0, 4))).toEqual([0x78, 0x56, 0x34, 0x12]);
    });

    test('i32 roundtrips negatives via twos-complement little-endian', () => {
        const cases = [-1, -2147483648, 2147483647, 0, -715827883];
        for (const v of cases) {
            const w = internals.ByteWriter();
            w.i32(v);
            expect(readI32LE(Array.from(w.toUint8Array()))).toBe(v);
        }
        // -1 is all 0xFF
        const w = internals.ByteWriter();
        w.i32(-1);
        expect(Array.from(w.toUint8Array())).toEqual([0xFF, 0xFF, 0xFF, 0xFF]);
    });

    test('string null-pads to fieldSize', () => {
        const w = internals.ByteWriter();
        w.string('Hi', 5);
        expect(Array.from(w.toUint8Array())).toEqual([0x48, 0x69, 0, 0, 0]);
        expect(w.length()).toBe(5);
    });

    test('string truncates to fieldSize-1 then pads (always null-terminated)', () => {
        const w = internals.ByteWriter();
        w.string('ABCDEF', 4); // keeps 'ABC' (slice 0..3), pads 1 → null term
        expect(Array.from(w.toUint8Array())).toEqual([0x41, 0x42, 0x43, 0x00]);
    });

    test.each([
        // Each name's last kept byte would be the first half of its final letter.
        ['Hämeenlinnanväy', 16, 'Hämeenlinnanv'],
        ['Pitkäkatuäö', 6, 'Pitk'],
        ['ä', 2, ''],
    ])('string never cuts a multi-byte character in half: %s in %i bytes', (name, size, kept) => {
        const w = internals.ByteWriter();
        w.string(name, size);
        const bytes = w.toUint8Array();
        expect(bytes).toHaveLength(size);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        expect(text).toBe(kept.padEnd(text.length, '\0'));
        expect(text.replace(/\0+$/, '')).toBe(kept);
        expect(bytes[size - 1]).toBe(0);
    });

    test('string keeps a multi-byte character that exactly fills the field', () => {
        const w = internals.ByteWriter();
        w.string('Kää', 6);
        expect(new TextDecoder('utf-8', { fatal: true }).decode(w.toUint8Array())).toBe('Kää\0');
    });
});

// ── crc16 (FIT CRC-16 == CRC-16/ARC) ─────────────────────────────────────────

describe('crc16', () => {
    test('empty buffer → 0', () => {
        expect(internals.crc16(u8a([]))).toBe(0);
    });

    test('catalog check value: "123456789" → 0xBB3D', () => {
        const bytes = new TextEncoder().encode('123456789');
        // Anchor: our independent reference reproduces the CRC-16/ARC catalog value.
        expect(crc16arc_ref(bytes)).toBe(0xBB3D);
        // SUT's table-driven crc16 must match.
        expect(internals.crc16(bytes)).toBe(0xBB3D);
    });

    test('matches independent bitwise CRC-16/ARC across varied buffers', () => {
        const buffers = [
            [0x00],
            [0xFF],
            [0x00, 0x01, 0x02, 0x03],
            [0x2E, 0x46, 0x49, 0x54], // ".FIT"
            [14, 0x10, 0x5C, 0x08, 0, 0, 0, 0, 0x2E, 0x46, 0x49, 0x54], // FIT header sans CRC
            Array.from({ length: 200 }, (_, i) => (i * 37 + 11) & 0xFF),
        ];
        for (const buf of buffers) {
            expect(internals.crc16(u8a(buf))).toBe(crc16arc_ref(buf));
        }
    });
});

// ── SEMICIRCLE coordinate conversion ─────────────────────────────────────────

describe('SEMICIRCLE / toSemicircles', () => {
    test('SEMICIRCLE constant == 2^31 / 180', () => {
        expect(internals.SEMICIRCLE).toBeCloseTo(11930464.711111, 4);
    });

    test('toSemicircles known value (60° → 715827883)', () => {
        expect(internals.toSemicircles(60.0)).toBe(715827883);
    });

    test('sign is preserved (negative latitude → negative semicircles)', () => {
        expect(internals.toSemicircles(-60.0)).toBe(-715827883);
        expect(internals.toSemicircles(-24.9384)).toBeLessThan(0);
    });

    test('roundtrip: semicircles / SEMICIRCLE recovers degrees', () => {
        for (const deg of [0, 60.1699, 24.9384, -89.5, 179.9]) {
            const back = internals.toSemicircles(deg) / internals.SEMICIRCLE;
            expect(back).toBeCloseTo(deg, 5);
        }
    });
});

// ── FIT epoch ────────────────────────────────────────────────────────────────

describe('FIT_EPOCH / toFitTime', () => {
    test('FIT_EPOCH == 631065600 and is 1989-12-31T00:00:00Z', () => {
        expect(internals.FIT_EPOCH).toBe(631065600);
        expect(new Date(internals.FIT_EPOCH * 1000).toISOString())
            .toBe('1989-12-31T00:00:00.000Z');
    });

    test('toFitTime subtracts the epoch (concrete value, not epoch-derived)', () => {
        // 631066600 unix = epoch + 1000 s
        expect(internals.toFitTime(631066600)).toBe(1000);
    });

    test('toFitTime clamps below the epoch to 0', () => {
        expect(internals.toFitTime(internals.FIT_EPOCH)).toBe(0);
        expect(internals.toFitTime(internals.FIT_EPOCH - 5000)).toBe(0);
        expect(internals.toFitTime(0)).toBe(0);
    });
});
