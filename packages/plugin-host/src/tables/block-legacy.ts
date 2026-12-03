// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the core blocks' own legacy step: the visitor state the
 * format-1 blocks kept moves to the tables the format-2 blocks read
 * (docs/plugin-tables.md, "Legacy data"). It runs at every load, in each
 * public database, after the outside DDL, and does nothing once done:
 *
 * - **visitor-auth:** `public_users`, `visitor_sessions`,
 *   `password_reset_tokens` and `email_verification_tokens` move into
 *   `accounts`, `sessions`, `reset_tokens` and `verification_tokens` by
 *   id, then are dropped. An account keeps its address until the next
 *   collect; its `email_hash` is the format-1 `email_key`, or the hash
 *   of the normalised address for an account older than #1334, so it is
 *   in place before the collect clears the address. A login throttle row
 *   gets its `expires_at`.
 * - **double-opt-in:** the format-1 address hash was a 64-bit one; every
 *   row that still has its address gets the SHA-256 of the normalised
 *   address the format-2 block looks up.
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
} from "@caelo-cms/query-api";
import { EMAIL_COLUMN_MAX, EMAIL_COLUMN_SQL_PATTERN, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { pluginTablesSchema, tablesContext } from "./collect.js";
import { pluginSchemaIdent, tableIdent } from "./sql.js";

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

const moveOp = defineOperation({
  name: "plugin_tables.block_legacy_move",
  // Why human-only: the loader's legacy step for the core blocks, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      auth: z.boolean(),
      throttleWindowMs: z.number().int().positive(),
      optInTables: z.array(tableIdent).max(8),
    })
    .strict(),
  output: z.object({ moved: z.number().int(), rehashed: z.number().int(), left: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const exists = async (table: string): Promise<boolean> =>
      (
        (await tx.execute(
          sql`SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = ${input.schema} AND table_name = ${table}`,
        )) as unknown as unknown[]
      ).length > 0;
    const fq = (table: string) => sql.raw(`"${input.schema}"."${table}"`);
    let moved = 0;
    let left = 0;
    if (input.auth) {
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
    }
    let rehashed = 0;
    for (const table of input.optInTables) {
      if (!(await exists(table))) continue;
      const updated = (await tx.execute(sql`
        UPDATE ${fq(table)} SET email_hash = ${sql.raw(ADDRESS_HASH("email"))}
         WHERE email IS NOT NULL AND email_hash IS DISTINCT FROM ${sql.raw(ADDRESS_HASH("email"))}
        RETURNING id`)) as unknown as unknown[];
      rehashed += updated.length;
    }
    return ok({ moved, rehashed, left });
  },
});

/** Register the blocks' legacy operation; idempotent. */
export function registerBlockLegacyOps(registry: OperationRegistry): void {
  if (!registry.has(moveOp.name))
    registry.register(moveOp as unknown as OperationDefinition<unknown, unknown>);
}

/** What the blocks' legacy step did in one database. */
export interface BlockLegacyReport {
  readonly moved: number;
  readonly rehashed: number;
  /** Rows a format-2 table would refuse, kept in their old table. */
  readonly left: number;
}

/**
 * Move the format-1 blocks' visitor state of a format-2 plugin in every
 * public database this process reaches. A plugin that activates no
 * visitor-auth or double-opt-in block does nothing.
 */
export async function moveBlockLegacyRows(
  infra: {
    readonly adapter: DatabaseAdapter;
    readonly stagingAdapter?: DatabaseAdapter;
    readonly registry: OperationRegistry;
  },
  plugin: { readonly pluginId: string; readonly slug: string },
  publicOperations: readonly Pick<PublicOperationDef, "run">[],
): Promise<BlockLegacyReport> {
  const blocks = publicOperations.flatMap((op) => (op.run.action === "block" ? [op.run] : []));
  const auth = blocks.some((b) => b.block.startsWith("visitor-auth."));
  const optInTables = [
    ...new Set(
      blocks
        .filter((b) => b.block === "double-opt-in.subscribe")
        .map((b) => String(b.options?.table ?? "")),
    ),
  ].filter((t) => t !== "");
  if (!auth && optInTables.length === 0) return { moved: 0, rehashed: 0, left: 0 };
  registerBlockLegacyOps(infra.registry);
  const input = {
    schema: pluginTablesSchema(plugin.slug),
    auth,
    throttleWindowMs: LOGIN_THROTTLE_WINDOW_MS,
    optInTables,
  };
  const total = { moved: 0, rehashed: 0, left: 0 };
  for (const adapter of [infra.adapter, infra.stagingAdapter]) {
    if (!adapter) continue;
    const r = await execute(
      infra.registry,
      adapter,
      tablesContext(plugin.pluginId, "plugin-block-legacy-step"),
      moveOp.name,
      input,
    );
    if (!r.ok)
      throw new Error(`${moveOp.name}: ${"message" in r.error ? r.error.message : r.error.kind}`);
    const done = r.value as BlockLegacyReport;
    total.moved += done.moved;
    total.rehashed += done.rehashed;
    total.left += done.left;
  }
  if (total.left > 0)
    console.error(
      `[plugin-host] ${plugin.slug}: ${total.left} format-1 visitor rows do not fit the format-2 tables and stay in their old table — fix or delete them there`,
    );
  return total;
}
