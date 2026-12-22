// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — the plugin's own storage as the measurement sees it:
 * `ctx.adminQuery` over rows held in memory, every call counted with the
 * rows it hands back. It stands in for the database (the sandbox broker
 * answers a runtime-installed plugin's calls from it, as it answers them
 * from Postgres in production), so a measurement needs no database and the
 * same artifact measures the same on every install.
 */

import type { PluginAdminQuery } from "@caelo-cms/plugin-sdk";

/** One own-storage row. */
export type MemoryRow = Record<string, unknown> & { id: string };

/** What a handler asked of its storage: calls, and rows handed back. */
export interface StorageMeter {
  calls: number;
  rows: number;
  /** The call that handed back the most rows (what grew, in the message). */
  largest: { readonly call: string; readonly rows: number } | null;
}

/** A fresh meter. */
export function newMeter(): StorageMeter {
  return { calls: 0, rows: 0, largest: null };
}

const OPTIONS = new Set(["limit", "afterId", "before", "since", "orderBy", "orderDir", "anyOf"]);

function matches(row: MemoryRow, filter: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!filter) return true;
  for (const [key, want] of Object.entries(filter)) {
    if (OPTIONS.has(key)) continue;
    if ((row[key] ?? null) !== (want ?? null)) return false;
  }
  const anyOf = filter.anyOf as Readonly<Record<string, readonly unknown[]>> | undefined;
  for (const [column, values] of Object.entries(anyOf ?? {})) {
    if (!values.some((v) => String(v) === String(row[column] ?? ""))) return false;
  }
  return true;
}

/**
 * #1845 — the most a measured plugin's rows may take in memory, per
 * generated site: 128 MB, about 26 KB of own rows per page of the large
 * site. In production the same writes go to Postgres; here they are the
 * admin's memory, which a handler must not be able to fill.
 */
export const MEMORY_STORE_BYTES = 128 * 1024 * 1024;

/** The store reached {@link MEMORY_STORE_BYTES}; the measurement stops there. */
export class MemoryStoreFull extends Error {
  constructor(readonly table: string) {
    super(
      `its own rows passed ${MEMORY_STORE_BYTES / 1024 / 1024} MB on a generated site (table "${table}")`,
    );
  }
}

/** Bytes a row takes, as its JSON. */
const sizeOf = (row: Readonly<Record<string, unknown>>): number => JSON.stringify(row).length;

/**
 * The plugin's tables in memory and the `ctx.adminQuery` over them. Writes
 * are not metered: they cost the same per page at every size by their
 * nature (a write names its rows), and the feed's own writes of an answer
 * are Caelo's. What the rows take is bounded ({@link MEMORY_STORE_BYTES}).
 */
export class MemoryStore {
  readonly #tables = new Map<string, MemoryRow[]>();
  #next = 0;
  #bytes = 0;

  /** Adds a row's bytes (and takes `before`'s back); throws past the bound. */
  #account(table: string, row: Readonly<Record<string, unknown>>, before = 0): void {
    this.#bytes += sizeOf(row) - before;
    if (this.#bytes > MEMORY_STORE_BYTES) throw new MemoryStoreFull(table);
  }

  /** Adds a new row to `table`, accounted. */
  #push(table: string, row: MemoryRow): void {
    this.#account(table, row);
    this.rows(table).push(row);
  }

  /** Applies `values` to `row`, accounted. */
  #assign(table: string, row: MemoryRow, values: Record<string, unknown>): void {
    const before = sizeOf(row);
    Object.assign(row, values);
    this.#account(table, row, before);
  }

  /** Removes the rows of `table` that `keep` rejects, accounted. */
  #remove(table: string, keep: (r: MemoryRow) => boolean): void {
    const rows = this.rows(table);
    for (const r of rows) if (!keep(r)) this.#bytes -= sizeOf(r);
    this.#tables.set(table, rows.filter(keep));
  }

  /** The rows of `table` (the feed reads own rows and run inputs from here, unmetered). */
  rows(table: string): MemoryRow[] {
    let rows = this.#tables.get(table);
    if (!rows) {
      rows = [];
      this.#tables.set(table, rows);
    }
    return rows;
  }

  /** Insert or update the row of `table` whose `key` columns hold these values. */
  upsert(table: string, key: Record<string, unknown>, values: Record<string, unknown>): string {
    const rows = this.rows(table);
    const found = rows.find((r) => Object.entries(key).every(([c, v]) => r[c] === v));
    if (found) {
      this.#assign(table, found, values);
      return found.id;
    }
    this.#next += 1;
    const id = `00000000-0000-4000-9000-${this.#next.toString(16).padStart(12, "0")}`;
    this.#push(table, { ...key, ...values, id });
    return id;
  }

  /** Delete the rows of `table` whose `key` columns hold these values. */
  deleteWhere(table: string, key: Record<string, unknown>): void {
    this.#remove(table, (r) => !Object.entries(key).every(([c, v]) => String(r[c]) === String(v)));
  }

  /** `ctx.adminQuery` over these tables, metered into `meter`. */
  query(meter: StorageMeter): PluginAdminQuery {
    const read = (call: string, rows: MemoryRow[]): MemoryRow[] => {
      meter.calls += 1;
      meter.rows += rows.length;
      if (!meter.largest || rows.length > meter.largest.rows) {
        meter.largest = { call, rows: rows.length };
      }
      return rows.map((r) => ({ ...r }));
    };
    const write = (): void => {
      meter.calls += 1;
    };
    const page = (rows: MemoryRow[], filter: Readonly<Record<string, unknown>> | undefined) => {
      const after = filter?.afterId as string | undefined;
      const limit = (filter?.limit as number | undefined) ?? 1000;
      const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const from = after ? sorted.filter((r) => r.id > after) : sorted;
      return from.slice(0, limit);
    };
    const api = {
      list: async (table: string, filter?: Record<string, unknown>) =>
        read(
          `list ${table}`,
          page(
            this.rows(table).filter((r) => matches(r, filter)),
            filter,
          ),
        ),
      readAll: async (table: string, filter?: Record<string, unknown>) =>
        read(
          `readAll ${table}`,
          this.rows(table).filter((r) => matches(r, filter)),
        ),
      // The paged forms the sandbox broker uses for a runtime-installed
      // plugin's readAll / readByKeys (host-admin-query.ts): one page here.
      readAllPage: async (table: string, filter?: Record<string, unknown>) => ({
        rows: read(
          `readAll ${table}`,
          this.rows(table).filter((r) => matches(r, filter)),
        ),
        next: null,
      }),
      readByKeysPage: async (table: string, column: string, values: readonly unknown[]) => {
        const wanted = new Set(values.map(String));
        return {
          rows: read(
            `readByKeys ${table}`,
            this.rows(table).filter((r) => wanted.has(String(r[column] ?? ""))),
          ),
          next: null,
        };
      },
      readByKeys: async (table: string, column: string, values: readonly unknown[]) => {
        const wanted = new Set(values.map(String));
        return read(
          `readByKeys ${table}`,
          this.rows(table).filter((r) => wanted.has(String(r[column] ?? ""))),
        );
      },
      distinct: async (table: string, column: string, filter?: Record<string, unknown>) => {
        const seen = [
          ...new Set(
            this.rows(table)
              .filter((r) => matches(r, filter))
              .map((r) => r[column]),
          ),
        ];
        read(
          `distinct ${table}.${column}`,
          seen.map((v, i) => ({ id: String(i), v })),
        );
        return seen as (string | number | boolean | null)[];
      },
      insert: async (table: string, values: Record<string, unknown>) => {
        write();
        this.#next += 1;
        const id = `00000000-0000-4000-9000-${this.#next.toString(16).padStart(12, "0")}`;
        this.#push(table, { ...values, id });
        return { id };
      },
      insertMany: async (table: string, rows: readonly Record<string, unknown>[]) => {
        write();
        const ids: string[] = [];
        for (const values of rows) {
          this.#next += 1;
          const id = `00000000-0000-4000-9000-${this.#next.toString(16).padStart(12, "0")}`;
          this.#push(table, { ...values, id });
          ids.push(id);
        }
        return { ids };
      },
      upsert: async (
        table: string,
        key: Record<string, unknown>,
        values: Record<string, unknown>,
      ) => {
        write();
        const existed = this.rows(table).some((r) =>
          Object.entries(key).every(([c, v]) => r[c] === v),
        );
        return { id: this.upsert(table, key, values), created: !existed };
      },
      upsertMany: async (
        table: string,
        rows: readonly { key: Record<string, unknown>; values: Record<string, unknown> }[],
      ) => {
        write();
        return rows.map((r) => ({ id: this.upsert(table, r.key, r.values), created: false }));
      },
      update: async (table: string, id: string, values: Record<string, unknown>) => {
        write();
        const row = this.rows(table).find((r) => r.id === id);
        if (row) this.#assign(table, row, values);
        return { id };
      },
      updateMany: async (
        table: string,
        ids: readonly string[],
        values: Record<string, unknown>,
      ) => {
        write();
        const wanted = new Set(ids);
        for (const row of this.rows(table))
          if (wanted.has(row.id)) this.#assign(table, row, values);
        return { updated: ids.length };
      },
      compareAndSwap: async (
        table: string,
        id: string,
        expected: Record<string, unknown>,
        values: Record<string, unknown>,
      ) => {
        write();
        const row = this.rows(table).find((r) => r.id === id);
        if (!row || !Object.entries(expected).every(([c, v]) => (row[c] ?? null) === v)) {
          return false;
        }
        this.#assign(table, row, values);
        return true;
      },
      delete: async (table: string, id: string) => {
        write();
        this.#remove(table, (r) => r.id !== id);
      },
      deleteMany: async (table: string, ids: readonly string[]) => {
        write();
        const gone = new Set(ids);
        this.#remove(table, (r) => !gone.has(r.id));
      },
      // Epic #1893 — the measured store has no outside twin: nothing to collect.
      collectNow: async () => ({ collected: 0 }),
    };
    return api as unknown as PluginAdminQuery;
  }
}
