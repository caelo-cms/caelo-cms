// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin storage as named Query API operations (CMS_REQUIREMENTS §14.7).
 *
 * Every read and write a plugin makes to its own tables goes through one
 * of these operations instead of SQL issued by the host, so it passes the
 * same Validator and adapter as every other database access. Two zones:
 *
 * - **private** (`plugin_storage.*`, `cms_admin`) — the plugin's
 *   author-side tables. Host-owned columns (`caelo_chat_branch_id`,
 *   `caelo_deleted_at`, `caelo_version`, `caelo_updated_at`) carry the
 *   branch and history state; deletes are soft. Writes from a chat land
 *   on the chat's branch, writes without one go live with a snapshot;
 *   reads see the caller's branch (private-storage.ts). A plugin can
 *   neither read nor write a host column.
 * - **public** (`plugin_public_storage.*`, `cms_public`) — visitor data
 *   such as form submissions. Unchanged semantics: live, hard delete.
 *
 * Isolation does not rest on these handlers: every plugin table carries
 * an RLS policy on `caelo.plugin_id`, which the adapter sets from the
 * caller's context. A handler handed another plugin's schema reads and
 * writes nothing.
 *
 * The host broker (capabilities.ts) validates a call against the
 * plugin's manifest and passes the declared column map for the table;
 * the handlers re-check every identifier and column against it.
 */

import {
  defineOperation,
  OperationAbortError,
  type OperationDefinition,
  type OperationRegistry,
  type TransactionRunner,
  uuidArray,
} from "@caelo-cms/query-api";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { makeBulkStorageOps } from "./bulk-storage.js";
import { importViewSchema } from "./import-rows.js";
import {
  listAccessOf,
  listIndexRefusal,
  readsByColumn,
  rememberedIndexLeadColumns,
} from "./index-coverage.js";
import {
  type ListPlan,
  noDraftContext,
  noDraftRefusal,
  type PluginRowLocker,
  privateCompareAndSwap,
  privateDelete,
  privateInsert,
  privateList,
  privateStorageRefusal,
  privateUpdate,
  privateUpdateMany,
} from "./private-storage.js";
import { privateUpsert, upsertKeyPlan } from "./private-upsert.js";
import { makeSourceSyncOp } from "./source-sync.js";
import {
  checkColumn,
  fail,
  IDENT_RE,
  UUID_RE,
  undefinedValueProblem,
  upsertKeyOf,
  valueSql,
} from "./storage-columns.js";
import { withImportRule } from "./tables/imports.js";

const ident = z.string().regex(IDENT_RE);

const base = {
  schema: ident,
  table: ident,
  /** The table's declared columns → declared type, from the manifest. */
  columns: z.record(ident, z.string().min(1).max(200)),
  /**
   * Epic #1893 — false for a table without a draft: the write acts on main
   * at once, without a row lock or snapshot, also from a chat
   * ({@link withDraftRule}). Omitted: the table has a draft.
   */
  draft: z.boolean().optional(),
};

const insertInput = z
  .object({
    ...base,
    data: z.record(z.string(), z.unknown()),
    /**
     * Epic #1893 — public zone: the table's `dailyCap`. The insert first
     * counts itself at the door (`plugin_table_door_counts`, per table and
     * UTC day) and is refused, with nothing written, once the day's count
     * reached it.
     */
    dailyCap: z.number().int().min(1).max(1_000_000).optional(),
    /**
     * Epic #1893 — public zone: an outside twin grants visitors
     * `INSERT` on their columns and `SELECT (id)`, not `INSERT (id)`: the
     * database picks the id and the insert reads it back.
     */
    returnId: z.literal(true).optional(),
    /**
     * Epic #1893 — private zone: the import whose apply call this insert
     * belongs to (`PluginInvocation.importId`); the row is the import's
     * (tables/imports.ts).
     */
    importId: z.string().uuid().optional(),
  })
  .strict();
const listInput = z
  .object({
    ...base,
    filter: z.record(z.string(), z.unknown()).optional(),
    /**
     * Epic #1893 — private zone: which imported rows the
     * read shows (`importedRowShownSql`); rows no import wrote always.
     */
    importView: importViewSchema.optional(),
    /**
     * Epic #1893 — public zone: the columns to read. An outside twin
     * grants the visitor login SELECT on some columns only, so its reads
     * name them; omitted, every column is read.
     */
    select: z.array(ident).min(1).max(65).optional(),
  })
  .strict();
const updateInput = z
  .object({ ...base, id: z.string().uuid(), patch: z.record(z.string(), z.unknown()) })
  .strict();
const deleteInput = z.object({ ...base, id: z.string().uuid() }).strict();

/** #1391 — rows one `update_many` writes at most: the ceiling of one read. */
export const UPDATE_MANY_MAX = 1000;
const updateManyInput = z
  .object({
    ...base,
    // Lowercase and once each: the handler matches them to returned ids.
    ids: z
      .array(z.string().uuid())
      .min(1)
      .max(UPDATE_MANY_MAX)
      .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
    patch: z.record(z.string(), z.unknown()),
  })
  .strict();
/** #1659 — `upsert`: the key's columns, the values, and what to do with an existing row. */
const upsertInput = z
  .object({
    ...base,
    key: z.record(z.string(), z.unknown()),
    values: z.record(z.string(), z.unknown()),
    ifExists: z.enum(["update", "keep"]),
  })
  .strict();
const casInput = z
  .object({
    ...base,
    id: z.string().uuid(),
    expected: z.record(z.string(), z.unknown()),
    patch: z.record(z.string(), z.unknown()),
  })
  .strict();

/**
 * The predicate and assignments of a compare-and-swap, or the reason the
 * call is refused. `id` may be expected but never patched; host-owned
 * and undeclared columns are refused on both sides.
 */
function casFragments(
  op: string,
  columns: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
): { conditions: ReturnType<typeof sql>[]; sets: ReturnType<typeof sql>[] } | string {
  const conditions: ReturnType<typeof sql>[] = [];
  const sets: ReturnType<typeof sql>[] = [];
  for (const [values, matching] of [
    [expected, true],
    [patch, false],
  ] as const) {
    const entries = Object.entries(values);
    if (entries.length === 0 || entries.length > 64) {
      return `${op}: expected and patch must each contain 1..64 columns`;
    }
    for (const [column, value] of entries) {
      const declared = column === "id" || checkColumn(op, columns, column) === null;
      if (!IDENT_RE.test(column) || !declared || (!matching && column === "id")) {
        return `${op}: column "${column}" is undeclared or immutable`;
      }
      if (value === undefined) {
        return `${op}: undefined is not a stored value; use null explicitly`;
      }
      const name = sql.raw(`"${column}"`);
      const param = valueSql(columns, column, value);
      if (matching) conditions.push(sql`t.${name} IS NOT DISTINCT FROM ${param}`);
      else sets.push(sql`${name} = ${param}`);
    }
  }
  return { conditions, sets };
}

/**
 * The assignments of an update patch, or the reason it is refused: `id`
 * is skipped (never updated), host-owned, undeclared and undefined values
 * are refused, and at least one column must remain.
 */
function patchFragments(
  op: string,
  columns: Readonly<Record<string, string>>,
  raw: Readonly<Record<string, unknown>>,
): { patch: Record<string, unknown>; sets: ReturnType<typeof sql>[] } | string {
  const sets: ReturnType<typeof sql>[] = [];
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "id") continue; // never update id
    const problem = checkColumn(op, columns, k) ?? undefinedValueProblem(op, "patch", k, v);
    if (problem) return problem;
    sets.push(sql`${sql.raw(`"${k}"`)} = ${valueSql(columns, k, v)}`);
    patch[k] = v;
  }
  if (sets.length === 0) return `${op}: patch must include at least one declared column`;
  return { patch, sets };
}

type Zone = "private" | "public";

/** Parse a `list` filter once; the private zone applies it as SQL and to overlay rows. */
export function parseListFilter(
  op: string,
  columns: Readonly<Record<string, string>>,
  filter: Readonly<Record<string, unknown>>,
): ListPlan | string {
  let limit = 100;
  let orderBy: string | null = null;
  let orderDir: "asc" | "desc" = "desc";
  let since: string | null = null;
  let before: string | null = null;
  let afterId: string | null = null;
  const equals: [string, unknown][] = [];
  const anyOf: [string, unknown[]][] = [];
  for (const [k, v] of Object.entries(filter)) {
    if (k === "limit") {
      if (typeof v !== "number" || v <= 0 || v > 1000) return `${op}: limit must be 1..1000`;
      limit = v;
    } else if (k === "orderBy") {
      if (typeof v !== "string") return `${op}: orderBy must be string`;
      // `id` is host-owned but orderable: it is the keyset `afterId` pages by.
      const problem = v === "id" ? null : checkColumn(op, columns, v);
      if (problem) return problem;
      orderBy = v;
    } else if (k === "anyOf") {
      const problem = parseAnyOf(op, columns, v, anyOf);
      if (problem) return problem;
    } else if (k === "afterId") {
      if (typeof v !== "string" || !UUID_RE.test(v)) return `${op}: afterId must be a row id`;
      afterId = v.toLowerCase();
    } else if (k === "orderDir") {
      if (v !== "asc" && v !== "desc") return `${op}: orderDir must be asc|desc`;
      orderDir = v;
    } else if (k === "since") {
      if (typeof v !== "string") return `${op}: since must be ISO timestamp string`;
      if (!("created_at" in columns)) return `${op}: \`since\` requires a created_at column`;
      since = v;
    } else if (k === "before") {
      if (typeof v !== "string") return `${op}: before must be ISO timestamp string`;
      if (!("created_at" in columns)) return `${op}: \`before\` requires a created_at column`;
      before = v;
    } else {
      const problem = checkColumn(op, columns, k) ?? undefinedValueProblem(op, "filter", k, v);
      if (problem) return problem;
      equals.push([k, v]);
    }
  }
  if (afterId !== null && (orderBy !== "id" || orderDir !== "asc")) {
    return `${op}: afterId pages by id — pass orderBy: "id" and orderDir: "asc" with it`;
  }
  return { limit, orderBy, orderDir, since, before, afterId, equals, anyOf };
}

/** Values one `anyOf` column may list — the same ceiling as one read's rows. */
const ANY_OF_MAX = 1000;

/**
 * #1213 — parse `anyOf: { column: [values] }` into `out`, or return the
 * reason it is refused. Scalars only: a jsonb column has no IN semantics
 * the overlay rows could mirror exactly, and `null` never equals in SQL.
 */
function parseAnyOf(
  op: string,
  columns: Readonly<Record<string, string>>,
  raw: unknown,
  out: [string, unknown[]][],
): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return `${op}: anyOf must be an object of column → list of values`;
  }
  for (const [column, values] of Object.entries(raw)) {
    // #1269 — `id` is host-owned but listable: a plugin reads the rows a
    // change of its own tables names (a change carries only the row id).
    const problem = column === "id" ? null : checkColumn(op, columns, column);
    if (problem) return problem;
    if (
      column === "id" &&
      Array.isArray(values) &&
      values.some((v) => typeof v !== "string" || !UUID_RE.test(v))
    ) {
      return `${op}: anyOf.id lists row ids only`;
    }
    if (columns[column] === "jsonb")
      return `${op}: anyOf cannot match the jsonb column "${column}"`;
    if (!Array.isArray(values) || values.length > ANY_OF_MAX) {
      return `${op}: anyOf.${column} must be a list of at most ${ANY_OF_MAX} values — split a longer list into several reads`;
    }
    for (const value of values) {
      if (!["string", "number", "boolean"].includes(typeof value)) {
        return `${op}: anyOf.${column} holds ${JSON.stringify(value)}; only strings, numbers and booleans can be listed`;
      }
    }
    out.push([column, values]);
  }
  return null;
}

/**
 * The statement a public-zone `list` runs. Exported so the index tests
 * EXPLAIN exactly what runs (#1292).
 */
export function publicListSql(
  t: {
    readonly schema: string;
    readonly table: string;
    readonly columns: Readonly<Record<string, string>>;
    readonly select?: readonly string[] | undefined;
  },
  plan: ListPlan,
) {
  const wheres: ReturnType<typeof sql>[] = [];
  if (plan.since !== null) wheres.push(sql`"created_at" > ${plan.since}`);
  if (plan.before !== null) wheres.push(sql`"created_at" < ${plan.before}`);
  if (plan.afterId !== null) wheres.push(sql`"id" > ${plan.afterId}::uuid`);
  for (const [k, v] of plan.equals) {
    wheres.push(
      v === null
        ? sql`${sql.raw(`"${k}"`)} IS NULL`
        : sql`${sql.raw(`"${k}"`)} = ${valueSql(t.columns, k, v)}`,
    );
  }
  for (const [k, values] of plan.anyOf) {
    wheres.push(
      values.length === 0
        ? sql`FALSE`
        : // caelo:bounded-list parseAnyOf caps one column at ANY_OF_MAX (1000) values, and they bind typed (string | number | boolean)
          sql`${sql.raw(`"${k}"`)} IN (${sql.join(
            values.map((v) => sql`${v}`),
            sql`, `,
          )})`,
    );
  }
  const whereSql = wheres.length === 0 ? sql.raw("") : sql`WHERE ${sql.join(wheres, sql` AND `)}`;
  const orderSql = plan.orderBy
    ? sql.raw(`ORDER BY "${plan.orderBy}" ${plan.orderDir.toUpperCase()}`)
    : sql.raw("");
  const what = t.select ? sql.raw(t.select.map((c) => `"${c}"`).join(", ")) : sql.raw("*");
  return sql`SELECT ${what} FROM ${sql.raw(`"${t.schema}"."${t.table}"`)} ${whereSql} ${orderSql} ${sql.raw(`LIMIT ${plan.limit}`)}`;
}

/**
 * Epic #1893 — count one visitor insert at the door of a table with a
 * `dailyCap`: one statement adds it to today's count unless the count
 * already reached the cap; a refused insert is counted as refused, and the
 * first refusal of the day records when the door closed (plugin health
 * shows it). In the insert's own transaction: an insert that fails after
 * the count takes the count back with it.
 *
 * @returns whether the insert may go in
 */
async function passDoor(
  tx: TransactionRunner,
  pluginId: string,
  table: string,
  cap: number,
): Promise<boolean> {
  const today = sql.raw(`(now() AT TIME ZONE 'UTC')::date`);
  const counted = (await tx.execute(sql`
    INSERT INTO plugin_table_door_counts AS d (plugin_id, table_name, day, accepted)
    VALUES (${pluginId}::uuid, ${table}, ${today}, 1)
    ON CONFLICT (plugin_id, table_name, day)
      DO UPDATE SET accepted = d.accepted + 1 WHERE d.accepted < ${cap}
    RETURNING accepted
  `)) as unknown as unknown[];
  if (counted.length > 0) return true;
  await tx.execute(sql`
    UPDATE plugin_table_door_counts
       SET refused = refused + 1, capped_at = COALESCE(capped_at, now())
     WHERE plugin_id = ${pluginId}::uuid AND table_name = ${table} AND day = ${today}
  `);
  return false;
}

function makeOps(zone: Zone, locker: PluginRowLocker | undefined) {
  const family = zone === "private" ? "plugin_storage" : "plugin_public_storage";
  const database = zone === "private" ? "cms_admin" : "cms_public";
  const table = (schema: string, name: string) => sql.raw(`"${schema}"."${name}"`);
  const pluginOnly = (ctx: ExecutionContext, operation: string) =>
    ctx.actorKind === "plugin" && ctx.pluginId
      ? null
      : fail(operation, `${operation}: only a plugin can use its own storage`);
  const settle = <T>(
    operation: string,
    r: { ok: true; value: T } | { ok: false; message: string },
  ) => {
    if (r.ok) return ok(r.value);
    throw new OperationAbortError({ kind: "HandlerError", operation, message: r.message });
  };

  const insert = defineOperation({
    name: `${family}.insert`,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: the caller's plugin id scopes the RLS policy; any
    // other actor has no storage of its own here.
    actorScope: ["plugin"],
    database,
    input: insertInput,
    // `capped`: the public zone's door refused the insert (`dailyCap`); nothing was written.
    output: z.object({ id: z.string(), capped: z.boolean().optional() }),
    handler: async (ctx, input, tx) => {
      const op = `${family}.insert`;
      const denied = pluginOnly(ctx, op);
      if (denied) return denied;
      if (zone === "private") {
        const refused = await privateStorageRefusal(tx, ctx);
        if (refused) return fail(op, `${op}: ${refused}`);
      }
      const cols: string[] = [];
      const values: ReturnType<typeof sql>[] = [];
      for (const [k, v] of Object.entries(input.data)) {
        const problem =
          checkColumn(op, input.columns, k) ?? undefinedValueProblem(op, "data", k, v);
        if (problem) return fail(op, problem);
        cols.push(k);
        values.push(valueSql(input.columns, k, v));
      }
      if (cols.length === 0)
        return fail(op, `${op}: data must include at least one declared column`);
      if (zone === "private") {
        return settle(op, await privateInsert(tx, ctx, input, cols, values, locker, op));
      }
      if (input.dailyCap !== undefined && ctx.pluginId) {
        if (!(await passDoor(tx, ctx.pluginId, input.table, input.dailyCap)))
          return ok({ id: "", capped: true });
      }
      if (input.returnId) {
        if (cols.length === 0 || "id" in input.data)
          return fail(op, `${op}: a row the database numbers names its own columns, not its id`);
        const inserted = (await tx.execute(
          sql`INSERT INTO ${table(input.schema, input.table)} (${sql.raw(cols.map((c) => `"${c}"`).join(", "))}) VALUES (${sql.join(values, sql`, `)}) RETURNING id::text AS id`,
        )) as unknown as { id: string }[];
        const first = inserted[0];
        if (!first) throw new Error(`${op}: the insert returned no id`);
        return ok({ id: first.id });
      }
      // #1332 — the id is chosen here, not read back: an inbox table grants
      // visitors INSERT only, and `RETURNING` would need SELECT.
      let id: string;
      if ("id" in input.data) {
        if (typeof input.data.id !== "string" || !UUID_RE.test(input.data.id)) {
          return fail(op, `${op}: id must be a UUID`);
        }
        id = input.data.id;
      } else {
        id = crypto.randomUUID();
        cols.push("id");
        values.push(sql`${id}::uuid`);
      }
      await tx.execute(
        sql`INSERT INTO ${table(input.schema, input.table)} (${sql.raw(cols.map((c) => `"${c}"`).join(", "))}) VALUES (${sql.join(values, sql`, `)})`,
      );
      return ok({ id });
    },
  });

  const list = defineOperation({
    name: `${family}.list`,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see insert.
    actorScope: ["plugin"],
    database,
    input: listInput,
    output: z.object({ rows: z.array(z.record(z.string(), z.unknown())) }),
    handler: async (ctx, input, tx) => {
      const op = `${family}.list`;
      const denied = pluginOnly(ctx, op);
      if (denied) return denied;
      if (zone === "private") {
        const refused = await privateStorageRefusal(tx, ctx, "read");
        if (refused) return fail(op, `${op}: ${refused}`);
      }
      const plan = parseListFilter(op, input.columns, input.filter ?? {});
      if (typeof plan === "string") return fail(op, plan);
      // #1292 — no read that an index cannot drive (index-coverage.ts).
      const access = listAccessOf(plan);
      if (readsByColumn(access)) {
        const unindexed = listIndexRefusal({
          label: op,
          zone: zone === "private" ? "tables" : "outside",
          table: input.table,
          leads: await rememberedIndexLeadColumns(
            tx,
            ctx.pluginId,
            zone,
            input.schema,
            input.table,
          ),
          access,
        });
        if (unindexed) return fail(op, unindexed);
      }
      if (zone === "private") return ok({ rows: await privateList(tx, ctx, input, plan) });
      const rows = (await tx.execute(publicListSql(input, plan))) as unknown as Record<
        string,
        unknown
      >[];
      return ok({ rows });
    },
  });

  const update = defineOperation({
    name: `${family}.update`,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see insert.
    actorScope: ["plugin"],
    database,
    input: updateInput,
    output: z.object({}),
    handler: async (ctx, input, tx) => {
      const op = `${family}.update`;
      const denied = pluginOnly(ctx, op);
      if (denied) return denied;
      if (zone === "private") {
        const refused = await privateStorageRefusal(tx, ctx);
        if (refused) return fail(op, `${op}: ${refused}`);
      }
      const parsed = patchFragments(op, input.columns, input.patch);
      if (typeof parsed === "string") return fail(op, parsed);
      const { patch, sets } = parsed;
      if (zone === "private") {
        return settle(op, await privateUpdate(tx, ctx, input, input.id, patch, sets, locker, op));
      }
      await tx.execute(
        sql`UPDATE ${table(input.schema, input.table)} SET ${sql.join(sets, sql`, `)} WHERE id = ${input.id}::uuid`,
      );
      return ok({});
    },
  });

  const updateMany = defineOperation({
    name: `${family}.update_many`,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see insert.
    actorScope: ["plugin"],
    database,
    input: updateManyInput,
    output: z.object({ updated: z.number().int() }),
    handler: async (ctx, input, tx) => {
      const op = `${family}.update_many`;
      const denied = pluginOnly(ctx, op);
      if (denied) return denied;
      if (zone === "private") {
        const refused = await privateStorageRefusal(tx, ctx);
        if (refused) return fail(op, `${op}: ${refused}`);
      }
      const parsed = patchFragments(op, input.columns, input.patch);
      if (typeof parsed === "string") return fail(op, parsed);
      const { patch, sets } = parsed;
      if (zone === "private") {
        return settle(
          op,
          await privateUpdateMany(tx, ctx, input, input.ids, patch, sets, locker, op),
        );
      }
      const rows = (await tx.execute(
        sql`UPDATE ${table(input.schema, input.table)} SET ${sql.join(sets, sql`, `)} WHERE id = ANY(${uuidArray(input.ids)}) RETURNING id::text AS id`,
      )) as unknown as { id: string }[];
      if (rows.length !== input.ids.length) {
        // Every row or none, as in the private zone: the UPDATE rolls back.
        const found = new Set(rows.map((r) => r.id));
        const missing = input.ids.filter((id) => !found.has(id));
        throw new OperationAbortError({
          kind: "HandlerError",
          operation: op,
          message: `${op}: rows ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} not found — nothing was updated; list the table to get current ids and send the call again without them`,
        });
      }
      return ok({ updated: rows.length });
    },
  });

  const remove = defineOperation({
    name: `${family}.delete`,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see insert.
    actorScope: ["plugin"],
    database,
    input: deleteInput,
    output: z.object({}),
    handler: async (ctx, input, tx) => {
      const op = `${family}.delete`;
      const denied = pluginOnly(ctx, op);
      if (denied) return denied;
      if (zone === "private") {
        const refused = await privateStorageRefusal(tx, ctx);
        if (refused) return fail(op, `${op}: ${refused}`);
      }
      if (zone === "private") {
        return settle(op, await privateDelete(tx, ctx, input, input.id, locker, op));
      }
      await tx.execute(
        sql`DELETE FROM ${table(input.schema, input.table)} WHERE id = ${input.id}::uuid`,
      );
      return ok({});
    },
  });

  const compareAndSwap = defineOperation({
    name: `${family}.compare_and_swap`,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see insert.
    actorScope: ["plugin"],
    database,
    input: casInput,
    output: z.object({ swapped: z.boolean() }),
    handler: async (ctx, input, tx) => {
      const op = `${family}.compare_and_swap`;
      const denied = pluginOnly(ctx, op);
      if (denied) return denied;
      if (zone === "private") {
        const refused = await privateStorageRefusal(tx, ctx);
        if (refused) return fail(op, `${op}: ${refused}`);
      }
      const fragments = casFragments(op, input.columns, input.expected, input.patch);
      if (typeof fragments === "string") return fail(op, fragments);
      if (zone === "private") {
        return settle(
          op,
          await privateCompareAndSwap(
            tx,
            ctx,
            input,
            input.id,
            { expected: input.expected, patch: input.patch, ...fragments },
            locker,
            op,
          ),
        );
      }
      // One statement: the check and the write cannot interleave.
      const rows = (await tx.execute(
        sql`UPDATE ${table(input.schema, input.table)} AS t SET ${sql.join(fragments.sets, sql`, `)} WHERE t.id = ${input.id}::uuid AND ${sql.join(fragments.conditions, sql` AND `)} RETURNING t.id`,
      )) as unknown as unknown[];
      return ok({ swapped: rows.length === 1 });
    },
  });

  return [insert, list, update, updateMany, remove, compareAndSwap];
}

/**
 * #1659 — `plugin_storage.upsert`: the one row of a key, inserted or
 * updated in one transaction (private-upsert.ts). Private zone only: a
 * public table declares a `unique` index instead (docs/plugin-indexes.md),
 * which the private zone cannot hold.
 */
function makeUpsertOp(locker: PluginRowLocker | undefined) {
  const op = STORAGE_OPS.private.upsert;
  return defineOperation({
    name: op,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see insert.
    actorScope: ["plugin"],
    database: "cms_admin",
    input: upsertInput,
    output: z.object({ id: z.string(), created: z.boolean() }),
    handler: async (ctx, input, tx) => {
      if (ctx.actorKind !== "plugin" || !ctx.pluginId) {
        return fail(op, `${op}: only a plugin can use its own storage`);
      }
      const refused = await privateStorageRefusal(tx, ctx);
      if (refused) return fail(op, `${op}: ${refused}`);
      const key = upsertKeyOf(op, input.columns, input.key, input.values);
      if (typeof key === "string") return fail(op, key);
      // #1292 — the key is read like a list filter: an index must drive it.
      const unindexed = listIndexRefusal({
        label: op,
        zone: "tables",
        table: input.table,
        leads: await rememberedIndexLeadColumns(
          tx,
          ctx.pluginId,
          "private",
          input.schema,
          input.table,
        ),
        access: listAccessOf(upsertKeyPlan(key)),
      });
      if (unindexed) return fail(op, unindexed);
      const r = await privateUpsert(
        tx,
        ctx,
        input,
        {
          key,
          values: input.values,
          bind: (column, value) => valueSql(input.columns, column, value),
          ifExists: input.ifExists,
        },
        locker,
        op,
      );
      if (r.ok) return ok(r.value);
      throw new OperationAbortError({ kind: "HandlerError", operation: op, message: r.message });
    },
  });
}

/** Operation names by zone, for the host broker. */
export const STORAGE_OPS = {
  private: {
    insert: "plugin_storage.insert",
    list: "plugin_storage.list",
    update: "plugin_storage.update",
    updateMany: "plugin_storage.update_many",
    delete: "plugin_storage.delete",
    compareAndSwap: "plugin_storage.compare_and_swap",
    upsert: "plugin_storage.upsert",
    lockUrlTables: "plugin_storage.lock_url_tables",
  },
  public: {
    insert: "plugin_public_storage.insert",
    list: "plugin_public_storage.list",
    update: "plugin_public_storage.update",
    updateMany: "plugin_public_storage.update_many",
    delete: "plugin_public_storage.delete",
    compareAndSwap: "plugin_public_storage.compare_and_swap",
  },
} as const;

/**
 * #1729 — the lock every write to a plugin's declared URL tables
 * (`urlTables`, url-tables.ts) takes before its checks read them: one per
 * plugin, held to the end of the transaction the checks and the write share
 * (capabilities.ts `urlTableWrite`), on main and on every branch alike. Two
 * approved writes at once therefore run one after the other, and the second
 * checks against the first's rows: two rows of one value, or a page naming
 * a value deleted at the same moment, cannot both commit. A unique index
 * cannot hold this: private storage refuses them (indexes.ts), as a chat
 * branch's update lives in a snapshot no index sees until publish.
 *
 * The chat-scoped `pluginRow` lock (`lockPluginRow`) is a different thing:
 * it reserves one row for one chat's draft until that is staged or
 * dropped, is taken only on a branch, and is keyed by row, not table.
 *
 * Only useful inside a transaction the caller holds: on its own, the lock
 * ends with the op's own transaction.
 */
function makeUrlTablesLockOp() {
  const op = STORAGE_OPS.private.lockUrlTables;
  return defineOperation({
    name: op,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: the lock is keyed by the calling plugin's id; no
    // other actor writes a plugin's URL tables.
    actorScope: ["plugin"],
    database: "cms_admin",
    input: z.object({}).strict(),
    output: z.object({}),
    handler: async (ctx, _input, tx) => {
      if (ctx.actorKind !== "plugin" || !ctx.pluginId) {
        return fail(op, `${op}: only a plugin can lock its own URL tables`);
      }
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`caelo:plugin-url-tables:${ctx.pluginId}`}, 0))`,
      );
      return ok({});
    },
  });
}

/**
 * Epic #1893 — a private storage operation called with `draft: false`
 * works on a table without a draft: it runs with {@link noDraftContext}
 * (main line, no lock, no snapshot) after the database confirmed the
 * table can hold no branch row ({@link noDraftRefusal}).
 */
function withDraftRule<I, O>(op: OperationDefinition<I, O>): OperationDefinition<I, O> {
  const handler = op.handler;
  return {
    ...op,
    handler: async (ctx, input, tx) => {
      const target = input as { schema: string; table: string; draft?: boolean };
      if (target.draft !== false) return handler(ctx, input, tx);
      const refused = await noDraftRefusal(tx, target, op.name);
      if (refused) return fail(op.name, refused);
      return handler(noDraftContext(ctx), input, tx);
    },
  };
}

/**
 * Register the storage operations on a registry. Idempotent: the admin
 * app, the gateway and tests each bootstrap their own registry. The
 * first registration binds `lockPluginRow`; a branch write on a registry
 * registered without one fails loudly.
 */
export function registerPluginStorageOps(
  registry: OperationRegistry,
  deps: { readonly lockPluginRow?: PluginRowLocker } = {},
): void {
  if (registry.has(STORAGE_OPS.private.insert)) return;
  // Epic #1893 — inside the draft rule, so a table without a draft is
  // proven one before an import's insert runs (tables/imports.ts).
  const privateRules = (op: OperationDefinition<unknown, unknown>) =>
    withDraftRule(withImportRule(op));
  for (const op of [
    ...makeOps("private", deps.lockPluginRow).map((op) =>
      privateRules(op as OperationDefinition<unknown, unknown>),
    ),
    privateRules(makeUpsertOp(deps.lockPluginRow) as OperationDefinition<unknown, unknown>),
    makeUrlTablesLockOp(),
    // #1843 — the private zone's bulk reads and writes (bulk-storage.ts).
    ...makeBulkStorageOps(deps.lockPluginRow).map(privateRules),
    // #1990 — the sync of a table an external source fills (source-sync.ts).
    withDraftRule(makeSourceSyncOp()),
    ...makeOps("public", deps.lockPluginRow),
  ]) {
    // The registry stores every op as OperationDefinition<unknown, unknown>.
    if (!registry.has(op.name)) registry.register(op as OperationDefinition<unknown, unknown>);
  }
}
