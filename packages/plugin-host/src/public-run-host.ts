// SPDX-License-Identifier: MPL-2.0

/**
 * #1340 (epic #763 E2-B) — the host executes a public operation's declared
 * `run` (SDK `./public-run.ts`); no plugin code answers a visitor.
 *
 * The context is the visitor call's (capabilities.ts): `ctx.query` reaches
 * only the operation's declared reads and writes on the plugin's own
 * public tables, under Postgres grants generated from the table kinds, and
 * `ctx.adminQuery` (where granted) only the admin data the plugin publishes
 * (`visitorProjection`). So a run can do no more than its declaration
 * says, and the declaration no more than the kinds allow.
 *
 * A refusal the declaration words (a failed check) is a
 * `PublicOperationError` (422); anything else is a failure (500), whose
 * text the visitor never sees (public-contract.ts `visitorSafeResult`).
 *
 * Epic #1893 — after a visitor's write that stored a row or ran a block,
 * the visitor-write hooks run before the answer (`visitor-write-hooks.ts`).
 *
 * Epic #1893 — for a plugin of manifest format 2 (`tables`), each table's
 * direction decides where a run reads it: a publish release table from
 * the released rows (`ctx.adminQuery`), a publish-now or both table from
 * its outside twin (`ctx.query`). An insert's values are checked against
 * their declared kinds first, and a `fields` column against its released
 * definition row, so a visitor gets a refusal instead of a database error.
 * The blocks are the format-2 ones (`visitor-auth-tables.ts`,
 * `opt-in-tables.ts`); the mails a block names ride on the hook event.
 */

import {
  isEmailAddress,
  matchesDropPattern,
  type PluginContextTier1,
  type PluginQuery,
  type PluginTables,
  type PublicAnswer,
  type PublicBlock,
  type PublicCheck,
  type PublicOperationDef,
  PublicOperationError,
  type PublicRun,
  type PublicValueRef,
  tableDirectionKind,
} from "@caelo-cms/plugin-sdk";
import { COMMENT_THREAD_BLOCKS } from "./public-blocks/comment-thread.js";
import { MAIL_BLOCKS } from "./public-blocks/mail-blocks.js";
import { OPT_IN_TABLE_BLOCKS } from "./public-blocks/opt-in-tables.js";
import {
  type TablesBlockFn,
  VISITOR_AUTH_TABLE_BLOCKS,
} from "./public-blocks/visitor-auth-tables.js";
import { publishedVisitorConfig } from "./published-visitor-config.js";
import { tableValueProblem } from "./tables/definition.js";
import {
  type BlockMail,
  runVisitorWriteHooks,
  type VisitorInsertedRow,
} from "./visitor-write-hooks.js";

type BlockFn = (
  ctx: PluginContextTier1,
  args: unknown,
  options: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

/**
 * The core building blocks a format-1 plugin may still run, by name. The
 * visitor login and the double opt-in run only in manifest format 2
 * (`TABLE_BLOCKS`, #1896).
 */
const BLOCKS: Readonly<Partial<Record<PublicBlock, BlockFn>>> = {
  ...MAIL_BLOCKS,
  ...COMMENT_THREAD_BLOCKS,
};

/** Every core building block of manifest format 2, by name. */
const TABLE_BLOCKS: Readonly<Record<string, TablesBlockFn>> = {
  ...VISITOR_AUTH_TABLE_BLOCKS,
  ...OPT_IN_TABLE_BLOCKS,
};

/** Sentinel: an optional input field that is absent leaves its column out. */
const ABSENT = Symbol("absent");

function inputAt(args: unknown, field: string): unknown {
  let at: unknown = args;
  for (const part of field.split(".")) {
    if (at === null || typeof at !== "object" || Array.isArray(at)) return undefined;
    at = Object.hasOwn(at, part) ? (at as Record<string, unknown>)[part] : undefined;
  }
  return at;
}

function resolve(ref: PublicValueRef, args: unknown, ctx: PluginContextTier1): unknown {
  switch (ref.from) {
    case "input": {
      const v = inputAt(args, ref.field);
      if (v === undefined) {
        if (ref.orElse !== undefined) return ref.orElse;
        if (ref.optional) return ABSENT;
        // The input schema should have required it: a declaration that
        // names a field its own schema does not guarantee is the plugin's
        // defect, not the visitor's.
        throw new Error(`public run: input field "${ref.field}" is missing`);
      }
      if (ref.distinct && Array.isArray(v)) return [...new Set(v)];
      return ref.trim && typeof v === "string" ? v.trim() : v;
    }
    case "visitor":
      return ctx.visitor.id ?? null;
    case "const":
      return ref.value;
    case "now":
      return new Date().toISOString();
    case "today":
      return new Date().toISOString().slice(0, 10);
  }
}

function resolveAll(
  refs: Readonly<Record<string, PublicValueRef>>,
  args: unknown,
  ctx: PluginContextTier1,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [column, ref] of Object.entries(refs)) {
    const v = resolve(ref, args, ctx);
    if (v !== ABSENT) out[column] = v;
  }
  return out;
}

function answerOf(answer: PublicAnswer, insertedId: string | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(answer)) {
    out[key] = v !== null && typeof v === "object" && "from" in v ? insertedId : v;
  }
  return out;
}

/** Where a run reads a table: the plugin's format and the table's place. */
type Reader = (table: string, of: "schema" | "adminSchema" | undefined) => PluginQuery;

/** The reader of one call: by `of` (format 1), or by the table's direction (format 2). */
function readerOf(ctx: PluginContextTier1, tables: PluginTables | null): Reader {
  const released = (): PluginQuery => {
    if (!ctx.adminQuery) {
      throw new Error(
        "public run: a check reads released admin data, but this call has no handle on it",
      );
    }
    return ctx.adminQuery;
  };
  if (tables)
    return (table) => {
      const decl = tables[table];
      if (!decl) throw new Error(`public run: "${table}" is not declared in tables`);
      return tableDirectionKind(decl) === "publish-release" ? released() : ctx.query;
    };
  return (_table, of) => {
    if (of === "schema") return ctx.query;
    if (of === "adminSchema") return released();
    throw new Error("public run: a format-1 source names no `of` (the manifest lint requires it)");
  };
}

interface FormField {
  readonly name: string;
  readonly label: string;
  readonly type?: string;
  readonly required?: boolean;
  /** The values a `select` / `radio` field accepts; nothing else is (#1829). */
  readonly options?: readonly string[];
}

/** A stored field definition; a broken one is the Owner's defect, a loud failure. */
function formFieldsOf(raw: unknown): FormField[] {
  const fields = (raw as { fields?: unknown } | null)?.fields;
  const ok =
    Array.isArray(fields) &&
    fields.length > 0 &&
    fields.every(
      (f) =>
        f !== null &&
        typeof f === "object" &&
        typeof (f as FormField).name === "string" &&
        typeof (f as FormField).label === "string" &&
        ((f as FormField).options === undefined ||
          (Array.isArray((f as FormField).options) &&
            ((f as FormField).options as unknown[]).every((o) => typeof o === "string"))),
    );
  if (!ok) {
    throw new Error(
      "public run: a stored field definition has no valid fields — re-create it with the plugin's admin tool",
    );
  }
  return fields as FormField[];
}

/**
 * One submitted value against its field: required, then what the field's
 * type accepts — an address for `email`, a number for `number`, true or
 * false for `checkbox`, one of the offered `options` for a choice (#1829:
 * a select is no free-text field a script can fill with anything).
 */
function checkFormValue(f: FormField, v: unknown): void {
  const empty = v === undefined || v === null || String(v).trim() === "";
  if (f.required && (empty || v === false)) {
    throw new PublicOperationError(`"${f.label}" is required`);
  }
  if (empty) return;
  if (f.type === "email" && !isEmailAddress(String(v))) {
    throw new PublicOperationError(`"${f.label}" must be an email address`);
  }
  // A number as JSON, or the numeric text a browser field submits; never a
  // boolean, which Number() would read as 1 or 0.
  const numeric =
    (typeof v === "number" && Number.isFinite(v)) ||
    (typeof v === "string" && Number.isFinite(Number(v)));
  if (f.type === "number" && !numeric) {
    throw new PublicOperationError(`"${f.label}" must be a number`);
  }
  if (f.type === "checkbox" && typeof v !== "boolean") {
    throw new PublicOperationError(`"${f.label}" must be true or false`);
  }
  // Choices are strings in the markup; a number or boolean is none of them.
  if (f.options && (typeof v !== "string" || !f.options.includes(v))) {
    throw new PublicOperationError(`"${f.label}" must be one of the offered choices`);
  }
}

async function runCheck(check: PublicCheck, args: unknown, read: Reader): Promise<void> {
  const value = inputAt(args, check.field);
  switch (check.check) {
    case "not-blank":
      if (typeof value !== "string" || value.trim() === "")
        throw new PublicOperationError(check.refusal);
      return;
    case "equals-row": {
      const rows = await read(check.source.table, check.source.of).list(check.source.table, {
        limit: 1,
      });
      if (!rows[0] || rows[0][check.column] !== value)
        throw new PublicOperationError(check.refusal);
      return;
    }
    case "all-in": {
      if (!Array.isArray(value)) throw new PublicOperationError(check.refusal);
      const rows = await read(check.source.table, check.source.of).list(check.source.table, {
        limit: 1000,
      });
      const known = new Set(rows.map((r) => r[check.column]));
      if (!value.every((v) => known.has(v))) throw new PublicOperationError(check.refusal);
      return;
    }
    case "form-fields": {
      const key = inputAt(args, check.keyField);
      const rows = await read(check.source.table, check.source.of).list(check.source.table, {
        [check.keyColumn]: key,
        limit: 1,
      });
      if (!rows[0]) throw new PublicOperationError(check.missing);
      checkAnswers(formFieldsOf(rows[0][check.definitionColumn]), value);
      return;
    }
  }
}

/** Answers against their field definitions: no unknown field, each value as its field takes it. */
function checkAnswers(fields: readonly FormField[], value: unknown): void {
  const data = (value ?? {}) as Record<string, unknown>;
  const byName = new Map(fields.map((f) => [f.name, f]));
  for (const name of Object.keys(data))
    if (!byName.has(name)) throw new PublicOperationError(`this form has no field "${name}"`);
  for (const f of fields) checkFormValue(f, data[f.name]);
}

/**
 * Format 2: an insert's values against their declared kinds, and each
 * `fields` column against the released definition its `rowKey` names.
 */
async function checkInsertValues(
  tables: PluginTables,
  table: string,
  values: Readonly<Record<string, unknown>>,
  read: Reader,
): Promise<void> {
  const decl = tables[table];
  if (!decl) throw new Error(`public run: "${table}" is not declared in tables`);
  const problem = tableValueProblem(table, decl, values);
  if (problem) throw new PublicOperationError(problem);
  for (const [column, spec] of Object.entries(decl.columns)) {
    if (typeof spec === "string" || !("fields" in spec) || !(column in values)) continue;
    const f = spec.fields;
    const key = values[f.rowKey];
    const rows = await read(f.table, undefined).list(f.table, { [f.key]: key, limit: 1 });
    if (!rows[0]) throw new PublicOperationError(`${table}.${column}: this form is not published`);
    checkAnswers(formFieldsOf(rows[0][f.definition]), values[column]);
  }
}

function honeypotTripped(args: unknown, field: string): boolean {
  const v = inputAt(args, field);
  return typeof v === "string" && v.trim() !== "";
}

/**
 * What a run did: its answer, and whether it wrote. `inserted` is the row
 * an insert stored as a real submission; a honeypot row is spam and never
 * counts as one.
 */
interface RunOutcome {
  readonly answer: unknown;
  readonly wrote: boolean;
  readonly inserted: VisitorInsertedRow | null;
  readonly blockMails: readonly BlockMail[];
}

const NOTHING_WRITTEN = { wrote: false, inserted: null, blockMails: [] } as const;

async function runInsert(
  run: Extract<PublicRun, { action: "insert" }>,
  args: unknown,
  ctx: PluginContextTier1,
  pluginId: string | undefined,
  tables: PluginTables | null,
): Promise<RunOutcome> {
  const read = readerOf(ctx, tables);
  if (run.honeypot && honeypotTripped(args, run.honeypot.field)) {
    // Same answer as a real submission: the bot learns nothing.
    if (run.honeypot.store === "nothing")
      return { answer: answerOf(run.honeypot.answer, null), ...NOTHING_WRITTEN };
    const row = {
      ...resolveAll(run.values, args, ctx),
      ...resolveAll(run.honeypot.values ?? {}, args, ctx),
    };
    if (tables) await checkInsertValues(tables, run.table, row, read);
    const r = await ctx.query.insert(run.table, row);
    return { answer: answerOf(run.honeypot.answer, r.id), ...NOTHING_WRITTEN };
  }
  if (run.onlyIf && "config" in run.onlyIf) {
    // The released value; none readable here (or not released yet) stores nothing.
    const values = pluginId ? await publishedVisitorConfig(pluginId) : null;
    if ((values?.[run.onlyIf.config] ?? null) !== run.onlyIf.equals)
      return { answer: answerOf(run.onlyIf.answer, null), ...NOTHING_WRITTEN };
  } else if (run.onlyIf) {
    const rows = await read(run.onlyIf.source.table, run.onlyIf.source.of).list(
      run.onlyIf.source.table,
      { limit: 1 },
    );
    if ((rows[0]?.[run.onlyIf.column] ?? null) !== run.onlyIf.equals)
      return { answer: answerOf(run.onlyIf.answer, null), ...NOTHING_WRITTEN };
  }
  if (run.drop) {
    for (const field of run.drop.fields) {
      const v = inputAt(args, field);
      if (typeof v === "string" && matchesDropPattern(v, run.drop.patterns))
        return { answer: answerOf(run.drop.answer, null), ...NOTHING_WRITTEN };
    }
  }
  for (const check of run.checks ?? []) await runCheck(check, args, read);
  const values = resolveAll(run.values, args, ctx);
  if (tables) await checkInsertValues(tables, run.table, values, read);
  const r = await ctx.query.insert(run.table, values);
  return {
    answer: answerOf(run.answer, r.id),
    wrote: true,
    inserted: { table: run.table, id: r.id, values },
    blockMails: [],
  };
}

async function runList(
  run: Extract<PublicRun, { action: "list" }>,
  args: unknown,
  ctx: PluginContextTier1,
  tables: PluginTables | null,
): Promise<unknown> {
  const filter: Record<string, unknown> = {
    ...resolveAll(run.where ?? {}, args, ctx),
    limit: run.limit,
  };
  if (run.orderBy) filter.orderBy = run.orderBy;
  if (run.orderDir) filter.orderDir = run.orderDir;
  const rows = await readerOf(ctx, tables)(run.table, run.of ?? "schema").list(run.table, filter);
  return {
    [run.as]: rows.map((r) => Object.fromEntries(run.columns.map((c) => [c, r[c] ?? null]))),
  };
}

async function runOutcome(
  run: PublicRun,
  args: unknown,
  ctx: PluginContextTier1,
  pluginId: string | undefined,
  tables: PluginTables | null,
): Promise<RunOutcome> {
  switch (run.action) {
    case "insert":
      return runInsert(run, args, ctx, pluginId, tables);
    case "list":
      return { answer: await runList(run, args, ctx, tables), ...NOTHING_WRITTEN };
    case "block": {
      if (tables) {
        const block = TABLE_BLOCKS[run.block];
        if (!block)
          throw new Error(`public run: block "${run.block}" does not exist in manifest format 2`);
        const blockMails: BlockMail[] = [];
        const answer = await block(ctx, args, run.options ?? {}, blockMails);
        return { answer, wrote: true, inserted: null, blockMails };
      }
      const block = BLOCKS[run.block];
      if (!block)
        throw new Error(
          `public run: block "${run.block}" runs only in manifest format 2: declare the plugin's tables (PUBLIC_BLOCK_TABLE_CONTRACTS, docs/plugin-tables.md)`,
        );
      return {
        answer: await block(ctx, args, run.options ?? {}),
        wrote: true,
        inserted: null,
        blockMails: [],
      };
    }
  }
}

/**
 * Run a public operation's declaration for one visitor call. `args` is the
 * body after the host's contract checks (captcha, input schema).
 *
 * With `visitorWrite` (a visitor's call, never a system one), a `write`
 * operation that stored a row or ran a block runs the visitor-write hooks
 * before it answers; their failures never change the answer.
 */
export async function runDeclaredPublicOperation(
  op: PublicOperationDef,
  ctx: PluginContextTier1,
  args: unknown,
  /** The plugin's id: an `onlyIf: { config }` switch reads its released configuration. */
  pluginId?: string,
  /** Epic #1893 — the visitor's call: which plugin the hooks are told about. */
  visitorWrite?: { readonly pluginId: string; readonly pluginSlug: string },
  /** Epic #1893 — the plugin's `tables` (manifest format 2); null or absent for format 1. */
  tables?: PluginTables | null,
): Promise<unknown> {
  const outcome = await runOutcome(op.run, args, ctx, pluginId, tables ?? null);
  if (visitorWrite && op.kind === "write" && outcome.wrote) {
    await runVisitorWriteHooks({
      pluginId: visitorWrite.pluginId,
      pluginSlug: visitorWrite.pluginSlug,
      operation: op.name,
      inserted: outcome.inserted,
      blockMails: outcome.blockMails,
      args,
      answer: outcome.answer,
      ctx,
    });
  }
  return outcome.answer;
}
