// @vitest-environment node
/**
 * Our timers on shelly fire outside its quiet hours. From 23:00 to 08:00 Helsinki,
 * shelly's own clock, the machine caps every job to a fraction of one CPU, so a
 * build started then runs for hours and into the 04:00 updater's reboot.
 */
import { test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEPLOY = resolve(dirname(fileURLToPath(import.meta.url)), '../deploy');

const timers = readdirSync(DEPLOY, { recursive: true })
    .filter((f) => f.endsWith('.timer'))
    .map((f) => [f, readFileSync(join(DEPLOY, f), 'utf8')])
    .filter(([, src]) => /^# deploy-host: shelly$/m.test(src));

test('the scan finds the OSRM refresh', () => {
    expect(timers.map(([f]) => f)).toContain('shelly-osrm/osrm-refresh.timer');
});

test.each(timers)('%s', (_file, src) => {
    const starts = [...src.matchAll(/^OnCalendar=.*?(\d{2}):\d{2}(?::\d{2})?\s*$/gm)].map((m) => Number(m[1]));
    expect(starts).toHaveLength(src.match(/^OnCalendar=/gm).length);
    for (const hour of starts) {
        expect(hour).toBeGreaterThanOrEqual(8);
        // An hour before the cap, for a job of about 25 minutes.
        expect(hour).toBeLessThan(22);
    }
});
