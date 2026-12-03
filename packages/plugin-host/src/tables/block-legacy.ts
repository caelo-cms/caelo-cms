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
 *   `reset_tokens` and `verification_tokens` by id, then are dropped. An
 *   account keeps its address until the next collect; its `email_hash` is
 *   the format-1 `email_key`, or the hash of the normalised address for
 *   an account older than #1334, so it is in place before the collect
 *   clears the address. A login throttle row gets its `expires_at`.
 *
 * A row the format-2 table refuses (an address its CHECK refuses, a
 * second pre-#1334 spelling of one address, an account reference that is
 * no uuid) stays behind and is counted, never silently dropped: the old
 * table is kept until it is empty.
 */

import { LOGIN_THROTTLE_WINDOW_MS, type PublicOperationDef } from "@caelo-cms/plugin-sdk";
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
import { pluginTablesSchema, tablesContext } from "./collect.js";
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
  output: z.object({ moved: z.number().int(), left: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const exists = async (table: string) => (await tableShape(tx, input.schema, table)).present;
    const fq = (table: string) => fqTable(input.schema, table);
    let moved = 0;
    let left = 0;
    for (const m of AUTH_MOVES) {
      if (!(await exists(m.from)) || !(await exists(m.to))) continue;
      const targets = Object.keys(m.columns);
      const inserted = (await tx.execute(sql`
        INSERT INTO ${fq(m.to)} (id, ${sql.raw(targets.map((c) => `"${c}"`).join(", "))})
        SELECT id, ${sql.raw(Object.values(m.columns).join(", "))} FROM ${fq(m.from)}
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
      await tx.execute(
        sql`DELETE FROM ${fq(m.from)} AS f WHERE EXISTS (SELECT 1 FROM ${fq(m.to)} t WHERE t.id = f.id)`,
      );
      const rest = (await tx.execute(
        sql`SELECT count(*)::int AS n FROM ${fq(m.from)}`,
      )) as unknown as { n: number }[];
      if ((rest[0]?.n ?? 0) === 0) await tx.execute(sql`DROP TABLE ${fq(m.from)}`);
      else left += rest[0]?.n ?? 0;
    }
    if (await exists("login_throttle"))
      await tx.execute(sql`
        UPDATE ${fq("login_throttle")}
           SET expires_at = window_started_at + make_interval(secs => ${input.throttleWindowMs / 1000})
         WHERE expires_at IS NULL`);
    return ok({ moved, left });
  },
});

/** Register the blocks' legacy operations; idempotent. */
export function registerBlockLegacyOps(registry: OperationRegistry): void {
  for (const op of [prepareOp, moveOp]) {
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

/** Run one of the blocks' legacy operations in every public database; the results, in order. */
async function inEveryPublicDatabase<T>(
  infra: BlockLegacyInfra,
  plugin: { readonly pluginId: string },
  op: string,
  input: unknown,
): Promise<T[]> {
  registerBlockLegacyOps(infra.registry);
  const out: T[] = [];
  for (const adapter of [infra.adapter, infra.stagingAdapter]) {
    if (!adapter) continue;
    const r = await execute(
      infra.registry,
      adapter,
      tablesContext(plugin.pluginId, "plugin-block-legacy-step"),
      op,
      input,
    );
    if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
    out.push(r.value as T);
  }
  return out;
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
  const done = await inEveryPublicDatabase<{ rehashed: number }>(infra, plugin, prepareOp.name, {
    schema: pluginTablesSchema(plugin.slug),
    optInTables,
  });
  return done.reduce((n, d) => n + d.rehashed, 0);
}

/**
 * The second phase, after the outside DDL: move the format-1
 * visitor-auth state of a format-2 plugin in every public database this
 * process reaches. A plugin that activates no visitor-auth block does
 * nothing.
 */
export async function moveBlockLegacyRows(
  infra: BlockLegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  publicOperations: readonly Pick<PublicOperationDef, "run">[],
): Promise<{ readonly moved: number; readonly left: number }> {
  if (!blocksOf(publicOperations).auth) return { moved: 0, left: 0 };
  const done = await inEveryPublicDatabase<{ moved: number; left: number }>(
    infra,
    plugin,
    moveOp.name,
    { schema: pluginTablesSchema(plugin.slug), throttleWindowMs: LOGIN_THROTTLE_WINDOW_MS },
  );
  const total = {
    moved: done.reduce((n, d) => n + d.moved, 0),
    left: done.reduce((n, d) => n + d.left, 0),
  };
  if (total.left > 0)
    console.error(
      `[plugin-host] ${plugin.slug}: ${total.left} format-1 visitor rows do not fit the format-2 tables and stay in their old table — fix or delete them there`,
    );
  return total;
}
