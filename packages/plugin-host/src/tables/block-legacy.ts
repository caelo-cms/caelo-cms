// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the core blocks' own legacy step: the visitor state the
 * format-1 blocks kept moves to the tables the format-2 blocks read
 * (docs/plugin-tables.md, "Legacy data"). It runs at every load, in each
 * public database, and does nothing once done. Two phases:
 *
 * - **double-opt-in, before the history copy** (`prepareBlockLegacyRows`):
 *   the format-1 address hash was a 64-bit one, and format 1 stored the
 *   address as typed. In a subscriber table still in format-1 shape (no
 *   `caelo_claim`), every row with an address gets the SHA-256 of the
 *   normalised address the format-2 block looks up, and the normalised
 *   address itself where the format-2 `email` column takes it (else the
 *   collect would drop a subscriber who typed a capital letter). It runs
 *   before the legacy step copies the table's rows into the admin
 *   (`legacy-history.ts`), so the admin's copy holds the hash the gateway
 *   reads: a team change publishes the admin's check values outside.
 * - **visitor-auth, after the outside DDL** (`moveBlockLegacyRows`):
 *   `public_users`, `visitor_sessions`, `password_reset_tokens` and
 *   `email_verification_tokens` move into `accounts`, `sessions`,
 *   `reset_tokens` and `verification_tokens` by id, with the time format
 *   1 wrote them, then are dropped. An account keeps its address until
 *   the next collect; its `email_hash` is the format-1 `email_key`, or the
 *   hash of the normalised address for an account older than #1334, so it
 *   is in place before the collect clears the address. Before the old
 *   rows go, the moved ones are copied into the admin twins as the
 *   history copy copies an old row (`historyRow`): the collect would date
 *   an account to the update, the Accounts panel's "Signed up". A login
 *   throttle row gets its `expires_at`.
 *
 * A row the format-2 table refuses (an address its CHECK refuses, a
 * second pre-#1334 spelling of one address, an account reference that is
 * no uuid) stays behind and is counted, never silently dropped: the old
 * table is kept until it is empty.
 */

import {
  LOGIN_THROTTLE_WINDOW_MS,
  type PluginTableDecl,
  type PluginTables,
  type PublicOperationDef,
} from "@caelo-cms/plugin-sdk";
import {
  type DatabaseAdapter,
  defineOperation,
  execute,
  type OperationDefinition,
  type OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { EMAIL_COLUMN_MAX, EMAIL_COLUMN_SQL_PATTERN, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  type CollectSource,
  collectSources,
  pluginTablesSchema,
  tablesContext,
} from "./collect.js";
import { LEGACY_OPS, legacyColumnTypes, runLegacyOp } from "./legacy.js";
import { historyRow } from "./legacy-history.js";
import { fqTable, pluginSchemaIdent, tableIdent } from "./sql.js";

const SYSTEM_ONLY = ["system"] as const;

/** SQL: the SHA-256 hex of a normalised address (NFC, trimmed, lower case), as the blocks hash it. */
const ADDRESS_HASH = (column: string) =>
  `encode(sha256(convert_to(lower(btrim(normalize(${column}, NFC))), 'UTF8')), 'hex')`;
/** SQL: a normalised address the outside `email` CHECK takes. */
const ADDRESS = (column: string) => `lower(btrim(normalize(${column}, NFC)))`;
/**
 * SQL: an account reference as the format-2 `uuid` column takes it. The
 * format-1 auth plugin declared `public_user_id` a `string`, so on an
 * install the column is text; a fixture may have made it a uuid already.
 */
const ACCOUNT = (column: string) => `${column}::text::uuid`;
/** SQL: whether `column` holds a uuid (a text column might hold anything). */
const IS_UUID = (column: string) =>
  `${column}::text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;

/** One format-1 table → its format-2 table: target column → source expression. */
interface LegacyMove {
  readonly from: string;
  readonly to: string;
  readonly columns: Readonly<Record<string, string>>;
  /** A source column holding an address: a row moves only when the outside CHECK takes it. */
  readonly address?: string;
  /** A source column holding an account id: a row moves only when it is a uuid. */
  readonly account?: string;
}

const AUTH_MOVES: readonly LegacyMove[] = [
  {
    from: "public_users",
    to: "accounts",
    columns: {
      email: ADDRESS("email"),
      email_hash: `COALESCE(email_key, ${ADDRESS_HASH("email")})`,
      password_hash: "password_hash",
      confirmed_at: "email_verified_at",
    },
    address: "email",
  },
  {
    from: "visitor_sessions",
    to: "sessions",
    columns: {
      account_id: ACCOUNT("public_user_id"),
      token_hash: "token_hash",
      expires_at: "expires_at",
    },
    account: "public_user_id",
  },
  {
    from: "password_reset_tokens",
    to: "reset_tokens",
    columns: {
      account_id: ACCOUNT("public_user_id"),
      token_hash: "token_hash",
      expires_at: "expires_at",
      used_at: "used_at",
    },
    account: "public_user_id",
  },
  {
    from: "email_verification_tokens",
    to: "verification_tokens",
    columns: {
      account_id: ACCOUNT("public_user_id"),
      token_hash: "token_hash",
      password_hash: "password_hash",
      expires_at: "expires_at",
      used_at: "used_at",
    },
    account: "public_user_id",
  },
];

/** Whether `table` exists in `schema`, and whether the outside DDL already gave it its claim column. */
async function tableShape(
  tx: TransactionRunner,
  schema: string,
  table: string,
): Promise<{ present: boolean; formatTwo: boolean }> {
  const rows = (await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM information_schema.tables
                    WHERE table_schema = ${schema} AND table_name = ${table}) AS present,
           EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = ${schema} AND table_name = ${table}
                      AND column_name = 'caelo_claim') AS format_two
  `)) as unknown as { present: boolean; format_two: boolean }[];
  return { present: rows[0]?.present === true, formatTwo: rows[0]?.format_two === true };
}

const prepareOp = defineOperation({
  name: "plugin_tables.block_legacy_prepare",
  // Why human-only: the loader's legacy step for the core blocks, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      optInTables: z.array(tableIdent).min(1).max(8),
    })
    .strict(),
  output: z.object({ rehashed: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    let rehashed = 0;
    for (const table of input.optInTables) {
      // Once the outside DDL gave the table its claim column, it is done.
      const shape = await tableShape(tx, input.schema, table);
      if (!shape.present || shape.formatTwo) continue;
      // One pass over the table, once per install. Every SET reads the
      // row as it was: the hash is of the address as typed, normalised.
      const address = sql.raw(ADDRESS("email"));
      const updated = (await tx.execute(sql`
        UPDATE ${fqTable(input.schema, table)}
           SET email_hash = CASE WHEN email IS NULL THEN email_hash
                                 ELSE ${sql.raw(ADDRESS_HASH("email"))} END,
               email = CASE WHEN email IS NOT NULL
                             AND char_length(${address}) <= ${EMAIL_COLUMN_MAX}
                             AND ${address} ~ ${EMAIL_COLUMN_SQL_PATTERN}
                            THEN ${address} ELSE email END
        RETURNING email IS NOT NULL AS had_address`)) as unknown as { had_address: boolean }[];
      rehashed += updated.filter((r) => r.had_address).length;
    }
    return ok({ rehashed });
  },
});

/** Whether `column` exists on `schema`.`table`. */
async function hasColumn(
  tx: TransactionRunner,
  schema: string,
  table: string,
  column: string,
): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS ok FROM information_schema.columns
     WHERE table_schema = ${schema} AND table_name = ${table} AND column_name = ${column}
  `)) as unknown as unknown[];
  return rows.length > 0;
}

const moveOp = defineOperation({
  name: "plugin_tables.block_legacy_move",
  // Why human-only: the loader's legacy step for the core blocks, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      throttleWindowMs: z.number().int().positive(),
    })
    .strict(),
  output: z.object({ moved: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const exists = async (table: string) => (await tableShape(tx, input.schema, table)).present;
    const fq = (table: string) => fqTable(input.schema, table);
    let moved = 0;
    for (const m of AUTH_MOVES) {
      if (!(await exists(m.from)) || !(await exists(m.to))) continue;
      // The time format 1 wrote the row, for the admin's copy (format 1
      // declared `created_at` on every one of these tables).
      const columns = (await hasColumn(tx, input.schema, m.from, "created_at"))
        ? { ...m.columns, created_at: "created_at" }
        : m.columns;
      const inserted = (await tx.execute(sql`
        INSERT INTO ${fq(m.to)} (id, ${sql.raw(
          Object.keys(columns)
            .map((c) => `"${c}"`)
            .join(", "),
        )})
        SELECT id, ${sql.raw(Object.values(columns).join(", "))} FROM ${fq(m.from)}
         ${
           m.address
             ? sql`WHERE char_length(${sql.raw(ADDRESS(m.address))}) <= ${EMAIL_COLUMN_MAX}
                     AND ${sql.raw(ADDRESS(m.address))} ~ ${EMAIL_COLUMN_SQL_PATTERN}`
             : m.account
               ? sql`WHERE ${sql.raw(IS_UUID(m.account))}`
               : sql``
         }
        ON CONFLICT DO NOTHING
        RETURNING id`)) as unknown as unknown[];
      moved += inserted.length;
    }
    if (await exists("login_throttle"))
      await tx.execute(sql`
        UPDATE ${fq("login_throttle")}
           SET expires_at = window_started_at + make_interval(secs => ${input.throttleWindowMs / 1000})
         WHERE expires_at IS NULL`);
    return ok({ moved });
  },
});

/** Moved rows one read hands the admin's copy. */
const MOVED_BATCH_ROWS = 1000;

const movedRowsOp = defineOperation({
  name: "plugin_tables.block_legacy_moved_rows",
  // Why human-only: the loader's legacy step for the core blocks, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      from: tableIdent,
      to: tableIdent,
      afterId: z.string().uuid().nullable(),
    })
    .strict(),
  output: z.object({ rows: z.array(z.record(z.string(), z.unknown())) }),
  handler: async (_ctx, input, tx) => {
    const from = await tableShape(tx, input.schema, input.from);
    const to = await tableShape(tx, input.schema, input.to);
    if (!from.present || !to.present) return ok({ rows: [] });
    // Moved (in the new table) and not released yet (still in the old one).
    const after = input.afterId ? sql`AND t.id > ${input.afterId}::uuid` : sql``;
    const rows = (await tx.execute(sql`
      SELECT to_jsonb(t) AS row FROM ${fqTable(input.schema, input.to)} AS t
       WHERE EXISTS (SELECT 1 FROM ${fqTable(input.schema, input.from)} AS f WHERE f.id = t.id) ${after}
       ORDER BY t.id LIMIT ${MOVED_BATCH_ROWS}
    `)) as unknown as { row: Record<string, unknown> }[];
    return ok({ rows: rows.map((r) => r.row) });
  },
});

const releaseOp = defineOperation({
  name: "plugin_tables.block_legacy_release",
  // Why human-only: the loader's legacy step for the core blocks, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z.object({ schema: pluginSchemaIdent }).strict(),
  output: z.object({ left: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const exists = async (table: string) => (await tableShape(tx, input.schema, table)).present;
    const fq = (table: string) => fqTable(input.schema, table);
    let left = 0;
    for (const m of AUTH_MOVES) {
      if (!(await exists(m.from)) || !(await exists(m.to))) continue;
      await tx.execute(
        sql`DELETE FROM ${fq(m.from)} AS f WHERE EXISTS (SELECT 1 FROM ${fq(m.to)} t WHERE t.id = f.id)`,
      );
      const rest = (await tx.execute(
        sql`SELECT count(*)::int AS n FROM ${fq(m.from)}`,
      )) as unknown as { n: number }[];
      if ((rest[0]?.n ?? 0) === 0) await tx.execute(sql`DROP TABLE ${fq(m.from)}`);
      else left += rest[0]?.n ?? 0;
    }
    return ok({ left });
  },
});

/** Register the blocks' legacy operations; idempotent. */
export function registerBlockLegacyOps(registry: OperationRegistry): void {
  for (const op of [prepareOp, moveOp, movedRowsOp, releaseOp]) {
    if (!registry.has(op.name))
      registry.register(op as unknown as OperationDefinition<unknown, unknown>);
  }
}

/** What the blocks' legacy step did, over every public database. */
export interface BlockLegacyReport {
  readonly moved: number;
  readonly rehashed: number;
  /** Rows a format-2 table would refuse, kept in their old table. */
  readonly left: number;
}

/** What the process's databases and registry give the blocks' legacy step. */
interface BlockLegacyInfra {
  readonly adapter: DatabaseAdapter;
  readonly stagingAdapter?: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

/** The core blocks a plugin's visitor operations run. */
function blocksOf(publicOperations: readonly Pick<PublicOperationDef, "run">[]): {
  readonly auth: boolean;
  readonly optInTables: string[];
} {
  const blocks = publicOperations.flatMap((op) => (op.run.action === "block" ? [op.run] : []));
  return {
    auth: blocks.some((b) => b.block.startsWith("visitor-auth.")),
    optInTables: [
      ...new Set(
        blocks
          .filter((b) => b.block === "double-opt-in.subscribe")
          .map((b) => String(b.options?.table ?? "")),
      ),
    ].filter((t) => t !== ""),
  };
}

/** Run one of the blocks' legacy operations in one public database. */
async function runBlockOp<T>(
  infra: BlockLegacyInfra,
  adapter: DatabaseAdapter,
  plugin: { readonly pluginId: string },
  op: string,
  input: unknown,
): Promise<T> {
  registerBlockLegacyOps(infra.registry);
  const r = await execute(
    infra.registry,
    adapter,
    tablesContext(plugin.pluginId, "plugin-block-legacy-step"),
    op,
    input,
  );
  if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
  return r.value as T;
}

/**
 * The first phase, before the legacy step copies a table's rows into the
 * admin (`legacy-history.ts`): a double-opt-in table still in format-1
 * shape gets the format-2 address hash and the normalised address. A
 * plugin that activates no double-opt-in block does nothing.
 *
 * @returns how many rows with an address were rehashed
 */
export async function prepareBlockLegacyRows(
  infra: BlockLegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  publicOperations: readonly Pick<PublicOperationDef, "run">[],
): Promise<number> {
  const { optInTables } = blocksOf(publicOperations);
  if (optInTables.length === 0) return 0;
  let rehashed = 0;
  for (const { adapter } of collectSources(infra)) {
    const done = await runBlockOp<{ rehashed: number }>(infra, adapter, plugin, prepareOp.name, {
      schema: pluginTablesSchema(plugin.slug),
      optInTables,
    });
    rehashed += done.rehashed;
  }
  return rehashed;
}

/**
 * The second phase, after the outside DDL: move the format-1
 * visitor-auth state of a format-2 plugin in every public database this
 * process reaches. Each database in three steps, so a load that stopped
 * part way is finished by the next one: the rows are copied into the new
 * tables (with the time format 1 wrote them), the moved rows into the
 * admin twins (`historyRow`, as the history copy takes an old row: an
 * account keeps when it signed up), and only then are they deleted from
 * the old tables. A plugin that activates no visitor-auth block does
 * nothing.
 */
export async function moveBlockLegacyRows(
  infra: BlockLegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  publicOperations: readonly Pick<PublicOperationDef, "run">[],
  tables: PluginTables,
): Promise<{ readonly moved: number; readonly left: number }> {
  if (!blocksOf(publicOperations).auth) return { moved: 0, left: 0 };
  const schema = pluginTablesSchema(plugin.slug);
  const total = { moved: 0, left: 0 };
  for (const source of collectSources(infra)) {
    const done = await runBlockOp<{ moved: number }>(infra, source.adapter, plugin, moveOp.name, {
      schema,
      throttleWindowMs: LOGIN_THROTTLE_WINDOW_MS,
    });
    total.moved += done.moved;
    for (const m of AUTH_MOVES) {
      const decl = tables[m.to];
      if (decl) await copyMovedRows(infra, plugin, source, m, decl);
    }
    const released = await runBlockOp<{ left: number }>(
      infra,
      source.adapter,
      plugin,
      releaseOp.name,
      { schema },
    );
    total.left += released.left;
  }
  if (total.left > 0)
    console.error(
      `[plugin-host] ${plugin.slug}: ${total.left} format-1 visitor rows do not fit the format-2 tables and stay in their old table — fix or delete them there`,
    );
  return total;
}

/** Copy the rows of one move that are moved but not released yet into the admin twin of `m.to`. */
async function copyMovedRows(
  infra: BlockLegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  source: CollectSource,
  m: LegacyMove,
  decl: PluginTableDecl,
): Promise<void> {
  const schema = pluginTablesSchema(plugin.slug);
  let afterId: string | null = null;
  for (;;) {
    const page: { rows: Record<string, unknown>[] } = await runBlockOp(
      infra,
      source.adapter,
      plugin,
      movedRowsOp.name,
      { schema, from: m.from, to: m.to, afterId },
    );
    if (page.rows.length === 0) return;
    const now = new Date();
    // A row the admin twin refuses stays outside for the collect, which
    // drops it the same way.
    const rows = page.rows.flatMap((raw) => {
      const parsed = historyRow(m.to, decl, raw, "created_at", now);
      return parsed?.row ? [parsed.row] : [];
    });
    await runLegacyOp(infra, infra.adapter, plugin.pluginId, LEGACY_OPS.insert, {
      schema,
      table: m.to,
      types: legacyColumnTypes(decl),
      rows,
      environment: source.environment,
      collected: true,
      consumed: [],
      slug: plugin.slug,
    });
    const last = page.rows.at(-1)?.id;
    afterId = typeof last === "string" ? last : null;
    if (afterId === null || page.rows.length < MOVED_BATCH_ROWS) return;
  }
}
