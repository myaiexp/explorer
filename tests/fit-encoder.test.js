// @vitest-environment node
/**
 * Tests for fit-encoder.js's encodeCourse — the Garmin FIT course file it
 * writes: header, CRCs, messages, positions and elevation.
 *
 * Cumulative-distance assertions call the same globalThis.haversineM the encoder uses.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    installFitEncoderSuite, enc, internals, CP, crc16arc_ref, u8a, readU16LE, readI32LE,
    readU32LE,
} from './helpers/fit-encoder-suite.js';

installFitEncoderSuite();

// Minimal FIT message-stream parser: walks definition + data messages so we
// can assert structure (record counts, field values) instead of byte-scanning.
function parseFit(out) {
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const headerSize = out[0];
    const dataSize = view.getUint32(4, true);
    const headerCrc = view.getUint16(12, true);
    const fileCrc = view.getUint16(out.length - 2, true);

    const defs = {};
    const messages = [];
    let pos = headerSize;
    const dataEnd = headerSize + dataSize;
    while (pos < dataEnd) {
        const recHeader = out[pos++];
        const isDef = (recHeader & 0x40) !== 0 && (recHeader & 0x80) === 0;
        const localType = recHeader & 0x0F;
        if (isDef) {
            pos++; pos++; // reserved + architecture
            const globalMesg = view.getUint16(pos, true); pos += 2;
            const numFields = out[pos++];
            const fields = [];
            let totalSize = 0;
            for (let i = 0; i < numFields; i++) {
                const defNum = out[pos++];
                const size = out[pos++];
                const baseType = out[pos++];
                fields.push({ defNum, size, baseType });
                totalSize += size;
            }
            defs[localType] = { globalMesg, fields, totalSize };
        } else {
            const def = defs[localType];
            if (!def) throw new Error('data message before definition: local ' + localType);
            const fieldVals = {};
            let p = pos;
            for (const f of def.fields) {
                fieldVals[f.defNum] = Array.from(out.slice(p, p + f.size));
                p += f.size;
            }
            messages.push({ localType, globalMesg: def.globalMesg, fields: fieldVals });
            pos += def.totalSize;
        }
    }
    return { headerSize, dataSize, headerCrc, fileCrc, messages };
}

// FIT global message numbers (mirror of SUT's M, used only for assertions)
const G = { FILE_ID: 0, FILE_CREATOR: 49, COURSE: 31, LAP: 19, EVENT: 21, RECORD: 20, COURSE_POINT: 32 };

// Haversine itself lives in geo-utils.js (haversineM) and is covered there.
// encodeCourse's cumulative-distance test below pins that the encoder calls it.

// ── encodeCourse (structure, header, CRCs, record count, positions) ──────────

describe('encodeCourse', () => {
    const coords = [[60.1699, 24.9384], [60.1750, 24.9500]];

    test('throws without at least 2 coordinates', () => {
        expect(() => enc.encodeCourse({ coords: [] })).toThrow();
        expect(() => enc.encodeCourse({ coords: [[60, 24]] })).toThrow();
        expect(() => enc.encodeCourse({})).toThrow();
    });

    test('14-byte header with profile version 2140 and ".FIT" magic', () => {
        const out = enc.encodeCourse({ name: 'Test', coords });
        expect(out[0]).toBe(14);                  // header size
        expect(out[1]).toBe(0x10);                // protocol version
        expect(readU16LE([out[2], out[3]])).toBe(2140); // profile version
        expect([out[8], out[9], out[10], out[11]]).toEqual([0x2E, 0x46, 0x49, 0x54]); // ".FIT"
    });

    test('declared data size matches the body length', () => {
        const out = enc.encodeCourse({ name: 'Test', coords });
        const { dataSize } = parseFit(out);
        // total = 14 (header) + dataSize + 2 (file CRC)
        expect(dataSize).toBe(out.length - 16);
    });

    test('header CRC and file CRC validate against an independent CRC', () => {
        const out = enc.encodeCourse({ name: 'Test', coords });
        const { headerCrc, fileCrc } = parseFit(out);
        expect(headerCrc).toBe(crc16arc_ref(Array.from(out.slice(0, 12))));
        expect(fileCrc).toBe(crc16arc_ref(Array.from(out.slice(0, out.length - 2))));
    });

    test('emits one record per coordinate, plus the expected message set', () => {
        const out = enc.encodeCourse({ name: 'Test', coords });
        const { messages } = parseFit(out);
        const count = (g) => messages.filter((m) => m.globalMesg === g).length;
        expect(count(G.RECORD)).toBe(coords.length); // one record per coord
        expect(count(G.FILE_ID)).toBe(1);
        expect(count(G.COURSE)).toBe(1);
        expect(count(G.LAP)).toBe(1);
        expect(count(G.EVENT)).toBe(2);              // start + stop
        expect(count(G.COURSE_POINT)).toBe(0);       // none supplied
    });

    // A watch reads the course as unfinished without it.
    test('the last message stops the timer at the time of the last record', () => {
        const { messages } = parseFit(enc.encodeCourse({ name: 'Test', coords }));
        const last = messages.at(-1);
        expect(last.globalMesg).toBe(G.EVENT);
        const lastRecord = messages.filter((m) => m.globalMesg === G.RECORD).at(-1);
        expect(last.fields[253]).toEqual(lastRecord.fields[253]);
        expect([last.fields[0][0], last.fields[1][0]]).toEqual([0, 4]);   // timer, stop_all
    });

    test.each([
        ['Harju', 'Harju'],
        [undefined, 'Wander route'],
    ])('a course named %s is listed on the watch as %s', (name, listed) => {
        const { messages } = parseFit(enc.encodeCourse({ name, coords }));
        const field = messages.find((m) => m.globalMesg === G.COURSE).fields[5];
        expect(new TextDecoder().decode(u8a(field)).replace(/\0+$/, '')).toBe(listed);
    });

    test('record positions are semicircle-encoded coordinates', () => {
        const out = enc.encodeCourse({ name: 'Test', coords });
        const recs = parseFit(out).messages.filter((m) => m.globalMesg === G.RECORD);
        for (let i = 0; i < coords.length; i++) {
            expect(readI32LE(recs[i].fields[0])).toBe(internals.toSemicircles(coords[i][0]));
            expect(readI32LE(recs[i].fields[1])).toBe(internals.toSemicircles(coords[i][1]));
        }
    });

    test('first record distance is 0; last equals cumulative haversine (cm)', () => {
        const out = enc.encodeCourse({ name: 'Test', coords });
        const recs = parseFit(out).messages.filter((m) => m.globalMesg === G.RECORD);
        expect(readU32LE(recs[0].fields[5])).toBe(0);
        const expectedCm = Math.round(
            globalThis.haversineM(coords[0][0], coords[0][1], coords[1][0], coords[1][1]) * 100
        );
        expect(readU32LE(recs[1].fields[5])).toBe(expectedCm);
    });

    test('emits one course_point per supplied turn cue', () => {
        const coursePoints = [{ index: 1, type: CP.LEFT, name: 'Turn' }];
        const out = enc.encodeCourse({ name: 'Test', coords, coursePoints });
        const { messages } = parseFit(out);
        const cps = messages.filter((m) => m.globalMesg === G.COURSE_POINT);
        expect(cps.length).toBe(1);
        expect(cps[0].fields[5][0]).toBe(CP.LEFT); // course_point.type (ENUM)
    });
});

// ── turn cues, record times and the lap summary on a three-point walk ────────

describe('encodeCourse positions, distances and times', () => {
    const coords = [[60.1699, 24.9384], [60.1750, 24.9500], [60.1800, 24.9300]];
    const START_UNIX = Date.UTC(2026, 0, 1) / 1000;
    const START_FIT = START_UNIX - 631065600;

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'], now: START_UNIX * 1000 });
    });
    afterEach(() => vi.useRealTimers());

    function encodeAndParse(coursePoints = []) {
        const { messages } = parseFit(enc.encodeCourse({ name: 'Test', coords, coursePoints }));
        const of = (g) => messages.filter((m) => m.globalMesg === g).map((m) => m.fields);
        return { records: of(G.RECORD), laps: of(G.LAP), cues: of(G.COURSE_POINT) };
    }

    test('record times start now and advance at walking pace', () => {
        const { records } = encodeAndParse();
        const times = records.map((r) => readU32LE(r[253]));
        expect(times[0]).toBe(START_FIT);
        for (let i = 1; i < times.length; i++) {
            expect(times[i]).toBeGreaterThan(times[i - 1]);
            const metres = readU32LE(records[i][5]) / 100;
            expect(times[i] - START_FIT).toBe(Math.round(metres / 1.39)); // 5 km/h
        }
    });

    test('a turn cue carries the position, distance and time of the vertex it indexes', () => {
        const { records, cues } = encodeAndParse([{ index: 1, type: CP.LEFT, name: 'Turn' }]);
        expect(cues).toHaveLength(1);
        const [cue] = cues;
        expect(readI32LE(cue[2])).toBe(internals.toSemicircles(coords[1][0]));
        expect(readI32LE(cue[3])).toBe(internals.toSemicircles(coords[1][1]));
        expect(readU32LE(cue[4])).toBe(readU32LE(records[1][5]));
        expect(readU32LE(cue[1])).toBe(readU32LE(records[1][253]));
        expect(cue[6].slice(0, 5)).toEqual([...new TextEncoder().encode('Turn'), 0]);
    });

    test('the lap summary spans the first record to the last', () => {
        const { records, laps } = encodeAndParse();
        const [lap] = laps;
        const last = records.at(-1);
        expect(readI32LE(lap[3])).toBe(internals.toSemicircles(coords[0][0]));
        expect(readI32LE(lap[4])).toBe(internals.toSemicircles(coords[0][1]));
        expect(readI32LE(lap[5])).toBe(internals.toSemicircles(coords[2][0]));
        expect(readI32LE(lap[6])).toBe(internals.toSemicircles(coords[2][1]));
        expect(readU32LE(lap[2])).toBe(START_FIT);
        expect(readU32LE(lap[253])).toBe(readU32LE(last[253]));
        const elapsedMs = (readU32LE(last[253]) - START_FIT) * 1000;
        expect(readU32LE(lap[7])).toBe(elapsedMs);
        expect(readU32LE(lap[8])).toBe(elapsedMs);
        expect(readU32LE(lap[9])).toBe(readU32LE(last[5]));
    });
});

// ── elevation offset encoding: (m + 500) * 5, clamped to [0, 65535] ──────────

describe('elevation encoding', () => {
    const coords = [[60.1699, 24.9384], [60.1750, 24.9500]];

    // Decode the altitude (field 2, UINT16) from each RECORD message.
    const altitudes = (elevations) => {
        const out = enc.encodeCourse({ name: 'Elev', coords, elevations });
        return parseFit(out).messages
            .filter((m) => m.globalMesg === G.RECORD)
            .map((m) => readU16LE(m.fields[2]));
    };

    test('nominal: altitude = (m + 500) * 5', () => {
        expect(altitudes([0, 100])).toEqual([2500, 3000]);
    });

    test('clamps at the low end to 0', () => {
        // m = -1000 → (-500)*5 = -2500 → clamp 0;  m = -500 → exactly 0
        expect(altitudes([-1000, -500])).toEqual([0, 0]);
    });

    test('clamps at the high end to 65535', () => {
        // m = 13000 → 67500 → clamp 65535;  m = 12607 → exactly 65535
        expect(altitudes([13000, 12607])).toEqual([65535, 65535]);
    });

    test('null elevation entry encodes as 0 m → 2500', () => {
        expect(altitudes([null, 0])).toEqual([2500, 2500]);
    });

    test('mismatched elevation length omits altitude rather than filling 0 m', () => {
        // One sample for two coords — the downsample/full-coords glue bug.
        // Writing altitude on the second RECORD as 0 m (sea level) is the
        // failure mode; omitting the field entirely is the safe fallback.
        const short = enc.encodeCourse({ name: 'Elev', coords, elevations: [100] });
        const long = enc.encodeCourse({ name: 'Elev', coords, elevations: [100, 200, 300] });
        for (const out of [short, long]) {
            const recs = parseFit(out).messages.filter((m) => m.globalMesg === G.RECORD);
            expect(recs).toHaveLength(coords.length);
            for (const rec of recs) expect(rec.fields[2]).toBeUndefined();
        }
    });
});
