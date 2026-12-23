// The cloud-backup section registry — names, tables, and which columns count as
// stored bytes. The archive pager and the storage budget both read it, so the
// two cannot disagree on a section or a column.
import { getTableColumns, getTableName, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { schema } from '../db.js';

export const ARCHIVE_SECTIONS = ['visits', 'history', 'favorites', 'savedLocations'] as const;
export type ArchiveSection = (typeof ARCHIVE_SECTIONS)[number];

export function isArchiveSection(v: string): v is ArchiveSection {
  return (ARCHIVE_SECTIONS as readonly string[]).includes(v);
}

export interface SectionDescriptor {
  table: PgTable & { id: PgColumn; username: PgColumn };
  // Newest-first archive order.
  sortColumn: PgColumn;
  // Row properties whose size the client chooses: every text and jsonb column. The
  // others are fixed-width, so the row count alone bounds them.
  countedFields: Array<{ field: string; jsonb: boolean }>;
  // Bytes of those columns in one row, as SQL. octet_length(::text) is the
  // uncompressed text; pg_column_size is TOAST-compressed and would under-count.
  rowBytes: SQL;
  // The same columns as they sit on disk, TOAST-compressed. Postgres reads this
  // from the row header without decompressing, so it is cheap over many rows.
  rowDiskBytes: SQL;
}

// Counted columns are read off the drizzle table, not listed: a column added in
// schema.ts is charged to the quota without a second edit.
function describeSection(
  table: SectionDescriptor['table'],
  sortColumn: PgColumn,
): SectionDescriptor {
  const counted = Object.entries(getTableColumns(table)).filter(([, column]) =>
    ['text', 'jsonb'].includes(column.getSQLType()),
  );
  const terms = counted.map(([, column]) => sql`COALESCE(octet_length(${column}::text), 0)`);
  const diskTerms = counted.map(([, column]) => sql`COALESCE(pg_column_size(${column}), 0)`);
  return {
    table,
    sortColumn,
    countedFields: counted.map(([field, column]) => ({
      field,
      jsonb: column.getSQLType() === 'jsonb',
    })),
    rowBytes: sql.join(terms, sql` + `),
    rowDiskBytes: sql.join(diskTerms, sql` + `),
  };
}

export const SECTIONS: Record<ArchiveSection, SectionDescriptor> = {
  visits: describeSection(schema.visits, schema.visits.date),
  history: describeSection(schema.history, schema.history.date),
  favorites: describeSection(schema.favorites, schema.favorites.updatedAt),
  savedLocations: describeSection(schema.savedLocations, schema.savedLocations.updatedAt),
};

// Throws on a table outside the registry: a 0 here would let an unregistered
// section write past the storage quota unnoticed.
export function sectionForTable(table: PgTable): SectionDescriptor {
  const section = Object.values(SECTIONS).find((s) => s.table === table);
  if (!section) throw new Error(`Not a cloud-backup section table: ${getTableName(table)}`);
  return section;
}
