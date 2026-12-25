// Pins which database `pnpm dev` opens — never the one .env names, unless asked.
import { describe, expect, it } from 'vitest';
import { devTarget } from './dev-target.js';

const ENV_URL = 'postgresql://wander:secret@localhost:5432/wander';
const DEV_URL = 'postgresql://wander:secret@localhost:5432/wander_dev';

describe('devTarget', () => {
  it('derives a _dev database of its own from the .env URL', () => {
    expect(devTarget([], ENV_URL)).toEqual({ url: DEV_URL, isolated: true });
  });

  it('keeps the query string', () => {
    expect(devTarget([], `${ENV_URL}?sslmode=disable`).url).toBe(`${DEV_URL}?sslmode=disable`);
  });

  it('opens the .env database only with --env-database', () => {
    expect(devTarget(['--env-database'], ENV_URL)).toEqual({ url: ENV_URL, isolated: false });
  });

  it('refuses any other argument, so a mistyped flag is not read as the default', () => {
    expect(() => devTarget(['--env-databse'], ENV_URL)).toThrow(/--env-databse/);
  });

  it('refuses a missing URL', () => {
    expect(() => devTarget([], undefined)).toThrow(/DATABASE_URL/);
  });

  // pg would fall back to a database named after the user, which can be the real one.
  it('refuses a URL that names no database', () => {
    expect(() => devTarget([], 'postgresql://wander:secret@localhost:5432/')).toThrow(/names no database/);
  });
});
