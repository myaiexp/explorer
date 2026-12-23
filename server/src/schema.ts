// Drizzle table definitions for wander cloud-backup tables
import { sql } from 'drizzle-orm';
import {
  pgTable,
  text,
  timestamp,
  doublePrecision,
  jsonb,
  inet,
  cidr,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core';

export const accounts = pgTable('accounts', {
  username: text('username').primaryKey(),
  // SHA-256 hex digest of the 32-byte base64url bearer. The
  // plaintext is returned once at POST /accounts and never stored. Unique so
  // two accounts cannot share a credential even after hashing.
  token: text('token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  ipFirstSeen: inet('ip_first_seen'),
  // The network whose accounts share MAX_SOURCE_BYTES (lib/source-storage.ts). An
  // IPv6 customer can hold a whole /48, so a narrower group could be escaped by
  // changing prefix. IPv4-mapped addresses are all in one /48 and stay whole.
  // Accounts without a recorded address share 0.0.0.0/32 instead of going uncounted.
  ipSource: cidr('ip_source')
    .notNull()
    .generatedAlwaysAs(
      sql`CASE
        WHEN ip_first_seen IS NULL THEN '0.0.0.0/32'::cidr
        WHEN family(ip_first_seen) = 6 AND NOT ip_first_seen <<= '::ffff:0:0/96'::inet
          THEN network(set_masklen(ip_first_seen, 48))
        ELSE network(set_masklen(ip_first_seen, CASE family(ip_first_seen) WHEN 6 THEN 128 ELSE 32 END))
      END`,
    ),
}, (t) => ({
  ipSourceIdx: index('accounts_ip_source_idx').on(t.ipSource),
}));

// Composite PK (username, id): the client-supplied id is unique only WITHIN an
// account, not globally. A bare `id` PK would let one account's PUT conflict on and
// silently overwrite another account's row, and would abort
// imports of a shared walks-export JSON, where two accounts carry identical ids.
// (username, id) makes cross-tenant collision structurally impossible — the same
// id under two owners is two rows. The PK's leading `username` column also serves
// the GET/DELETE `WHERE username = ?` scans, so no separate username index is
// needed (all four section tables follow this shape).
export const visits = pgTable(
  'visits',
  {
    id: text('id').notNull(),
    username: text('username')
      .notNull()
      .references(() => accounts.username, { onDelete: 'cascade' }),
    date: timestamp('date', { withTimezone: true, mode: 'string' }).notNull(),
    startLat: doublePrecision('start_lat').notNull(),
    startLng: doublePrecision('start_lng').notNull(),
    startLabel: text('start_label'),
    destLat: doublePrecision('dest_lat').notNull(),
    destLng: doublePrecision('dest_lng').notNull(),
    destName: text('dest_name'),
    poiCategory: text('poi_category'),
    tripMode: text('trip_mode'),
    distance: doublePrecision('distance').notNull(),
    routeCoords: jsonb('route_coords'),
    routeDuration: doublePrecision('route_duration'),
    returnRouteCoords: jsonb('return_route_coords'),
    returnRouteDuration: doublePrecision('return_route_duration'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.username, t.id] }),
  })
);

export const favorites = pgTable(
  'favorites',
  {
    id: text('id').notNull(),
    username: text('username')
      .notNull()
      .references(() => accounts.username, { onDelete: 'cascade' }),
    payload: jsonb('payload').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.username, t.id] }),
  })
);

export const savedLocations = pgTable(
  'saved_locations',
  {
    id: text('id').notNull(),
    username: text('username')
      .notNull()
      .references(() => accounts.username, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    value: text('value').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.username, t.id] }),
  })
);

export const history = pgTable(
  'history',
  {
    id: text('id').notNull(),
    username: text('username')
      .notNull()
      .references(() => accounts.username, { onDelete: 'cascade' }),
    date: timestamp('date', { withTimezone: true, mode: 'string' }).notNull(),
    startLat: doublePrecision('start_lat').notNull(),
    startLng: doublePrecision('start_lng').notNull(),
    startLabel: text('start_label'),
    destLat: doublePrecision('dest_lat').notNull(),
    destLng: doublePrecision('dest_lng').notNull(),
    destName: text('dest_name'),
    tripMode: text('trip_mode'),
    distance: doublePrecision('distance').notNull(),
    routeCoords: jsonb('route_coords'),
    routeDuration: doublePrecision('route_duration'),
    returnRouteCoords: jsonb('return_route_coords'),
    returnRouteDuration: doublePrecision('return_route_duration'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.username, t.id] }),
  })
);
