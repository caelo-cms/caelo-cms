// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin tables (epic #1893 part B, docs/plugin-tables.md).
 *
 * A plugin declares each of its tables once, in `tables`: its columns, who
 * may write which column, and its direction. The host builds the table in
 * the admin (the "admin twin", cms_admin `plugin_<slug>`) and, where the
 * direction needs one, a transit table in each public database (the
 * "outside twin", cms_public and cms_public_staging):
 *
 * | direction            | visitors write outside | the gateway reads outside | draft |
 * |----------------------|------------------------|---------------------------|-------|
 * | `collect`            | `visitors.insert`      | nothing (only `id` for RETURNING) | no |
 * | `both`               | `visitors.*`           | `checks` (hashes, tokens, times, flags) | no |
 * | `publish` `now`      | nothing                | `publish.columns`, written at once | no |
 * | `publish` `release`  | nothing                | `publish.columns`, frozen with the release | yes |
 * | `adminOnly`          | nothing                | nothing                   | `draft` |
 *
 * The admin collects collect and both rows from both public databases
 * within `within` (at most 24 hours), marks staging rows as test data and
 * deletes them after 7 days. After a both row is collected, only its
 * declared checks stay outside. A table without a draft (operational and
 * visitor data) is written at once, audited, without a snapshot. Such a
 * table declared `writes: "approved"` changes only in a call a person
 * approved or on the plugin's admin page: the host refuses every other
 * write (who receives visitors' messages, for example).
 *
 * `id`, `created_at` and `environment` are the host's: a plugin never
 * declares them, and a visitor can never write them (the database grants
 * the visitor role only the declared visitor columns).
 *
 * @example
 * ```ts
 * definePlugin({
 *   slug: "forms", version: "2.0.0", tier: 1, manifestFormat: 2, schema: {},
 *   tables: {
 *     forms: {
 *       description: "Form definitions the editors build.",
 *       columns: { title: "string", fields: "jsonb" },
 *       direction: { publish: { when: "release", columns: ["title", "fields"] } },
 *     },
 *     submissions: {
 *       description: "What visitors sent through a form.",
 *       columns: {
 *         form_id: "uuid",
 *         answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
 *         status: "enum:new,done,spam",
 *       },
 *       direction: { collect: { within: "24h" } },
 *       visitors: { insert: ["form_id", "answers"] },
 *       team: { update: ["status"], delete: true },
 *       retention: { live: "365d" },
 *       dailyCap: 5000,
 *       indexes: [["form_id", "created_at"]],
 *     },
 *   },
 *   operations: {},
 * });
 * ```
 */

import {
  COLLECT_WITHIN_MAX_MINUTES,
  HOST_NAME_PREFIX,
  isPluginColumnName,
  LIST_COLUMN_MAX_ITEMS,
} from "@caelo-cms/shared/plugin-tables";
import { z } from "zod";
import { keyedUnion } from "./keyed-union.js";

/**
 * The manifest format this SDK writes. Format 2 declares every table in
 * `tables`; format 1 (`schema`, `adminSchema`, `tableKinds`,
 * `visitorProjection`) is refused once every shipped plugin has moved
 * (docs/plugin-tables.md).
 */
export const MANIFEST_FORMAT = 2;

type Issue = (path: (string | number)[], message: string) => void;

const identifier = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,62}$/,
    "lower-case snake_case, starting with a letter, at most 63 characters",
  );

// ---------------------------------------------------------------------------
// Durations.
// ---------------------------------------------------------------------------

/** A duration: a whole number and a unit, minutes, hours or days (`"30m"`, `"24h"`, `"7d"`). */
export type PluginDuration = `${number}${"m" | "h" | "d"}`;

/** The shape of a {@link PluginDuration}. */
export const PLUGIN_DURATION_RE = /^([1-9][0-9]{0,4})([mhd])$/;

/** A {@link PluginDuration}. */
export const pluginDuration = z.custom<PluginDuration>(
  (v) => typeof v === "string" && PLUGIN_DURATION_RE.test(v),
  { error: 'a duration is a whole number and m, h or d, e.g. "30m", "24h", "7d"' },
);

const MINUTES_PER_UNIT = { m: 1, h: 60, d: 24 * 60 } as const;

/**
 * A duration in minutes.
 *
 * @throws when `d` is not a {@link PluginDuration} (the manifest schema refused it already).
 */
export function durationMinutes(d: string): number {
  const m = PLUGIN_DURATION_RE.exec(d);
  if (!m) throw new Error(`"${d}" is not a duration (e.g. "30m", "24h", "7d")`);
  return Number(m[1]) * MINUTES_PER_UNIT[m[2] as keyof typeof MINUTES_PER_UNIT];
}

// ---------------------------------------------------------------------------
// Columns.
// ---------------------------------------------------------------------------

/**
 * Column types written as a plain string:
 *
 * - `uuid`, `string`, `text`, `int`, `bool`, `timestamp` (not null, the
 *   insert time unless given), `timestamp_nullable`;
 * - `email`: one address, at most 254 characters, lower-cased;
 * - `hash`: an opaque value of 16–255 characters of `A-Za-z0-9$+/=.,:_-`
 *   (a sha-256 in hex, an argon2 PHC string);
 * - `jsonb`: admin-written only, never a visitor column.
 */
export const SCALAR_COLUMN_TYPES = [
  "uuid",
  "string",
  "text",
  "int",
  "bool",
  "timestamp",
  "timestamp_nullable",
  "email",
  "hash",
  "jsonb",
] as const;

/** One of {@link SCALAR_COLUMN_TYPES}. */
export type ScalarColumnType = (typeof SCALAR_COLUMN_TYPES)[number];

/** `enum:a,b,c`: one of the listed values. */
export type EnumColumnSpec = `enum:${string}`;

/** `ref:<core table>` or `ref:<core table>:cascade`: a uuid with a foreign key, admin twin only. */
export type RefColumnSpec = `ref:${string}`;

/**
 * A list of values, e.g. the consent categories a visitor granted.
 * `email` lists hold team addresses an editor sets (never visitor input).
 */
export interface ListColumnSpec {
  readonly list: "string" | "int" | "uuid" | "email";
  /** The most elements, at most 100. */
  readonly max: number;
  /** The longest string element (default 200). */
  readonly maxLength?: number;
}

/**
 * A form's answers: a JSON object whose keys and values the host checks
 * against the definition row they answer. `table` is a `publish release`
 * table holding the definitions; `key` its column (often `id`) the row's
 * `rowKey` column names; `definition` its column holding the field list.
 */
export interface FieldsColumnSpec {
  readonly fields: {
    readonly table: string;
    readonly key: string;
    readonly definition: string;
    readonly rowKey: string;
  };
}

/** One declared column. */
export type TableColumnSpec =
  | ScalarColumnType
  | EnumColumnSpec
  | RefColumnSpec
  | ListColumnSpec
  | FieldsColumnSpec;

const ENUM_VALUE = "[A-Za-z0-9_.-]{1,64}";
const ENUM_SPEC_RE = new RegExp(`^enum:${ENUM_VALUE}(?:,${ENUM_VALUE}){0,63}$`);
const REF_SPEC_RE = /^ref:[a-z_][a-z0-9_]{0,62}(?::cascade)?$/;

function isStringColumnSpec(v: unknown): v is ScalarColumnType | EnumColumnSpec | RefColumnSpec {
  if (typeof v !== "string") return false;
  if ((SCALAR_COLUMN_TYPES as readonly string[]).includes(v)) return true;
  if (REF_SPEC_RE.test(v)) return true;
  if (!ENUM_SPEC_RE.test(v)) return false;
  const values = v.slice("enum:".length).split(",");
  return new Set(values).size === values.length;
}

const stringColumnSpec = z.custom<ScalarColumnType | EnumColumnSpec | RefColumnSpec>(
  isStringColumnSpec,
  {
    error: `a column type is one of ${SCALAR_COLUMN_TYPES.join(", ")}, enum:a,b,c (distinct values of letters, digits, _ . -) or ref:<core table>[:cascade]`,
  },
);

const listColumnSpec = z
  .object({
    list: z.enum(["string", "int", "uuid", "email"]),
    max: z.number().int().min(1).max(LIST_COLUMN_MAX_ITEMS),
    maxLength: z.number().int().min(1).max(2000).optional(),
  })
  .strict();

const fieldsColumnSpec = z
  .object({
    fields: z
      .object({ table: identifier, key: identifier, definition: identifier, rowKey: identifier })
      .strict(),
  })
  .strict();

/** A declared column's type (see {@link TableColumnSpec}). */
export const tableColumnSpec = keyedUnion(
  [stringColumnSpec, listColumnSpec, fieldsColumnSpec],
  [null, "list", "fields"],
  "a type string, { list, max } or { fields: { table, key, definition, rowKey } }",
);

/** The scalar type of a column: its string spec, `enum`/`ref` for those, `list` or `fields` for objects. */
export function columnKind(
  spec: TableColumnSpec,
): ScalarColumnType | "enum" | "ref" | "list" | "fields" {
  if (typeof spec !== "string") return "list" in spec ? "list" : "fields";
  if (spec.startsWith("enum:")) return "enum";
  if (spec.startsWith("ref:")) return "ref";
  return spec as ScalarColumnType;
}

/** The values of an `enum:` column. */
export function enumValues(spec: EnumColumnSpec): string[] {
  return spec.slice("enum:".length).split(",");
}

// ---------------------------------------------------------------------------
// Directions and table declarations.
// ---------------------------------------------------------------------------

/**
 * How long a check value stays outside: `row` while the admin row exists;
 * a duration counted from `created_at`; `{ until }` until the time in that
 * timestamp column (itself a check). When every check of a row has run
 * out, the host deletes the outside row.
 */
export type CheckLifetime = "row" | PluginDuration | { readonly until: string };

const checkLifetime = z.union([
  z.literal("row"),
  pluginDuration,
  z.object({ until: identifier }).strict(),
]);

const collectDirection = z
  .object({ collect: z.object({ within: pluginDuration }).strict() })
  .strict();
const bothDirection = z
  .object({
    both: z
      .object({
        within: pluginDuration,
        checks: z.record(identifier, checkLifetime).refine((c) => Object.keys(c).length > 0, {
          message: "a both table keeps at least one check value outside; without one, use collect",
        }),
      })
      .strict(),
  })
  .strict();
const publishDirection = z
  .object({
    publish: z
      .object({
        when: z.enum(["release", "now"]),
        columns: z.array(identifier).min(1).max(64),
      })
      .strict(),
  })
  .strict();
const adminOnlyDirection = z
  .object({ adminOnly: z.object({ draft: z.boolean() }).strict() })
  .strict();

/** Where a table's rows live and flow (see the table at the top of this file). */
export type TableDirection =
  | { readonly collect: { readonly within: PluginDuration } }
  | {
      readonly both: {
        readonly within: PluginDuration;
        readonly checks: Readonly<Record<string, CheckLifetime>>;
      };
    }
  | { readonly publish: { readonly when: "release" | "now"; readonly columns: readonly string[] } }
  | { readonly adminOnly: { readonly draft: boolean } };

const tableDirection = keyedUnion(
  [collectDirection, bothDirection, publishDirection, adminOnlyDirection],
  ["collect", "both", "publish", "adminOnly"],
  "{ collect: { within } }, { both: { within, checks } }, { publish: { when, columns } } or { adminOnly: { draft } }",
);

const columnList = z.array(identifier).min(1).max(64);

/** One index: its columns, or `{ columns, unique?, method?, outside? }`. */
export type TableIndexSpec =
  | readonly string[]
  | {
      readonly columns: readonly string[];
      /** Unique: outside twin only (`outside: true`). */
      readonly unique?: true;
      /** An equality-only lookup on one long value (a hash index). */
      readonly method?: "hash";
      /** On the outside twin (the gateway's reads), not the admin twin. */
      readonly outside?: true;
    };

const tableIndexSpec = z.union([
  z.array(identifier).min(1).max(4),
  z
    .object({
      columns: z.array(identifier).min(1).max(4),
      unique: z.literal(true).optional(),
      method: z.literal("hash").optional(),
      outside: z.literal(true).optional(),
    })
    .strict(),
]);

/** One table declaration (see the file comment). */
export const pluginTableDecl = z
  .object({
    /** What the rows are, for the Owner, the AI and the admin views. */
    description: z.string().trim().min(1).max(600),
    columns: z
      .record(identifier, tableColumnSpec)
      .refine((c) => Object.keys(c).length > 0, { message: "declare at least one column" })
      .refine((c) => Object.keys(c).length <= 64, { message: "at most 64 columns" }),
    direction: tableDirection,
    /** The columns a visitor may write outside (collect: insert only). */
    visitors: z
      .object({
        insert: columnList,
        update: columnList.optional(),
        delete: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** What the team may change directly, in panels and tools (tables without a draft). */
    team: z
      .object({
        insert: columnList.optional(),
        update: columnList.optional(),
        delete: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /**
     * `"approved"`: every write needs a person's decision. The host takes a
     * write only from a call a person approved on its card in the chat (a
     * tool with `approvalMode: "user-approval"`) or from the plugin's admin
     * page, and refuses every other one: the AI acting alone, the plugin's
     * own background code (workers, batches, the content feed, onActivate)
     * and data imports. For tables without a draft that visitors do not
     * write (`adminOnly: { draft: false }`, publish `now`), where a write
     * acts at once (who receives visitors' messages, say).
     */
    writes: z.literal("approved").optional(),
    /** How long live rows stay. Required for collect and both; staging rows always go after 7 days. */
    retention: z
      .object({ live: z.union([pluginDuration, z.literal("forever")]) })
      .strict()
      .optional(),
    /**
     * The most visitor inserts per environment and UTC day. The gateway
     * refuses an insert above it with a "too many today" error, and plugin
     * health says when the cap was reached. Required for collect and both.
     */
    dailyCap: z.number().int().min(1).max(1_000_000).optional(),
    indexes: z.array(tableIndexSpec).max(16).optional(),
  })
  .strict();

/** One table declaration. */
export interface PluginTableDecl {
  readonly description: string;
  readonly columns: Readonly<Record<string, TableColumnSpec>>;
  readonly direction: TableDirection;
  readonly visitors?: {
    readonly insert: readonly string[];
    readonly update?: readonly string[];
    readonly delete?: boolean;
  };
  readonly team?: {
    readonly insert?: readonly string[];
    readonly update?: readonly string[];
    readonly delete?: boolean;
  };
  /** `"approved"`: only a person's approved call or the plugin's admin page writes it. */
  readonly writes?: "approved";
  readonly retention?: { readonly live: PluginDuration | "forever" };
  readonly dailyCap?: number;
  readonly indexes?: readonly TableIndexSpec[];
}

/** Table name → declaration: the manifest's `tables`. */
export const pluginTables = z
  .record(identifier, pluginTableDecl)
  .refine((t) => Object.keys(t).length <= 32, { message: "at most 32 tables" });

/** Table name → declaration. */
export type PluginTables = Readonly<Record<string, PluginTableDecl>>;

/** A table's direction as one word. */
export type TableDirectionKind =
  | "collect"
  | "both"
  | "publish-release"
  | "publish-now"
  | "admin-only";

/** The direction of `decl` as one word. */
export function tableDirectionKind(decl: Pick<PluginTableDecl, "direction">): TableDirectionKind {
  const d = decl.direction;
  if ("collect" in d) return "collect";
  if ("both" in d) return "both";
  if ("publish" in d) return d.publish.when === "release" ? "publish-release" : "publish-now";
  return "admin-only";
}

/** Whether the table has a draft: `publish release` and `adminOnly { draft: true }`. */
export function tableHasDraft(decl: Pick<PluginTableDecl, "direction">): boolean {
  const d = decl.direction;
  return (
    ("publish" in d && d.publish.when === "release") || ("adminOnly" in d && d.adminOnly.draft)
  );
}

/** Whether the table's admin rows carry `environment`: collect, both and publish now. */
export function tableHasEnvironment(decl: Pick<PluginTableDecl, "direction">): boolean {
  const kind = tableDirectionKind(decl);
  return kind === "collect" || kind === "both" || kind === "publish-now";
}

/** Whether the table has an outside twin in each public database: collect, both and publish now. */
export function tableHasOutsideTwin(decl: Pick<PluginTableDecl, "direction">): boolean {
  return tableHasEnvironment(decl);
}

/**
 * The tables declared `writes: "approved"`, in declaration order: only a
 * person's approved call or the plugin's admin page changes them.
 */
export function approvedWriteTables(tables: PluginTables | undefined): string[] {
  return Object.entries(tables ?? {})
    .filter(([, decl]) => decl.writes === "approved")
    .map(([name]) => name);
}

/**
 * The declared columns of the outside twin, in declaration order: the
 * visitor columns of a collect table, the visitor columns and checks of a
 * both table, the published columns of a publish-now table; none otherwise.
 */
export function outsideTableColumns(decl: PluginTableDecl): string[] {
  const d = decl.direction;
  const names = new Set<string>();
  if ("collect" in d) for (const c of decl.visitors?.insert ?? []) names.add(c);
  if ("both" in d) {
    for (const c of decl.visitors?.insert ?? []) names.add(c);
    for (const c of decl.visitors?.update ?? []) names.add(c);
    for (const c of Object.keys(d.both.checks)) names.add(c);
  }
  if ("publish" in d && d.publish.when === "now") for (const c of d.publish.columns) names.add(c);
  return Object.keys(decl.columns).filter((c) => names.has(c));
}

/** A both table's check columns, in declaration order. */
export function checkColumns(decl: PluginTableDecl): string[] {
  const d = decl.direction;
  return "both" in d ? Object.keys(decl.columns).filter((c) => c in d.both.checks) : [];
}

/** An index with its shorthand resolved. */
export interface NormalizedTableIndex {
  readonly columns: readonly string[];
  readonly unique: boolean;
  readonly method: "btree" | "hash";
  readonly outside: boolean;
}

/** Resolve the `string[]` shorthand of a table's `indexes`; order is kept. */
export function normalizeTableIndexes(
  specs: ReadonlyArray<TableIndexSpec> | undefined,
): NormalizedTableIndex[] {
  return (specs ?? []).map((s) =>
    isColumnList(s)
      ? { columns: [...s], unique: false, method: "btree", outside: false }
      : {
          columns: [...s.columns],
          unique: s.unique === true,
          method: s.method ?? "btree",
          outside: s.outside === true,
        },
  );
}

function isColumnList(s: TableIndexSpec): s is readonly string[] {
  return Array.isArray(s);
}

// ---------------------------------------------------------------------------
// Lints.
// ---------------------------------------------------------------------------

/** Column kinds a check value may have: values the gateway compares, never text or addresses. */
const CHECK_KINDS: ReadonlySet<string> = new Set([
  "hash",
  "uuid",
  "timestamp",
  "timestamp_nullable",
  "bool",
  "int",
  "enum",
]);

/** Column kinds no index can hold. */
const UNINDEXABLE_KINDS: ReadonlySet<string> = new Set(["jsonb", "list", "fields"]);

/**
 * The manifest checks of `tables` (docs/plugin-tables.md, "Lint rules"):
 * host-owned column names, who may write which column, check values,
 * published columns, the draft rule, approved writes and a way to make
 * them, retention and the daily cap, indexes, `fields` columns and the URL
 * tables. Every message names the field and what to write instead.
 */
export function checkTables(
  m: {
    readonly tables?: PluginTables;
    readonly urlTables?: {
      readonly pages: { readonly table: string };
      readonly values: { readonly table: string };
    };
    readonly tools?: ReadonlyArray<{ readonly approvalMode?: string }>;
    readonly adminPanels?: ReadonlyArray<unknown>;
  },
  issue: Issue,
): void {
  const tables = m.tables ?? {};
  for (const [name, decl] of Object.entries(tables)) {
    checkTable(name, decl, tables, (path, message) => issue(["tables", name, ...path], message));
  }
  // A table only a person's call writes needs a call a person can make.
  const askable =
    (m.tools ?? []).some((t) => t.approvalMode === "user-approval") ||
    (m.adminPanels ?? []).length > 0;
  if (!askable) {
    for (const name of approvedWriteTables(tables))
      issue(
        ["tables", name, "writes"],
        `nobody could change "${name}": writes: "approved" takes only a call a person approved or the plugin's admin page; declare a tool with approvalMode: "user-approval" or an adminPanels page that writes it`,
      );
  }
  if (m.urlTables && m.tables) {
    for (const role of ["pages", "values"] as const) {
      const t = m.urlTables[role].table;
      const decl = tables[t];
      if (!decl || !("adminOnly" in decl.direction) || !decl.direction.adminOnly.draft) {
        issue(
          ["urlTables", role, "table"],
          `urlTables.${role} names "${t}", which must be a tables entry with direction { adminOnly: { draft: true } }: page addresses change only with a reviewed release`,
        );
      }
    }
  }
}

function checkTable(name: string, decl: PluginTableDecl, tables: PluginTables, issue: Issue): void {
  const kind = tableDirectionKind(decl);
  const columns = decl.columns;
  const declared = (c: string) => Object.hasOwn(columns, c);
  if (name.startsWith(HOST_NAME_PREFIX))
    issue([], `table names starting with "${HOST_NAME_PREFIX}" are the host's: rename "${name}"`);
  for (const c of Object.keys(columns)) {
    if (!isPluginColumnName(c))
      issue(
        ["columns", c],
        `"${c}" is set by the host (id, created_at, environment and every caelo_ column are): remove it from columns`,
      );
  }
  const hasVisitors = kind === "collect" || kind === "both";
  for (const [c, spec] of Object.entries(columns)) {
    if (hasVisitors && columnKind(spec) === "ref")
      issue(
        ["columns", c],
        `a ${kind} table holds visitor rows, so it cannot have the ref: column "${c}": declare it "uuid"`,
      );
  }

  // Visitors.
  if (decl.visitors) {
    if (!hasVisitors) {
      issue(
        ["visitors"],
        `only collect and both tables take visitor writes; this ${kind} table is written by the admin: remove visitors`,
      );
    } else {
      if (kind === "collect" && (decl.visitors.update || decl.visitors.delete !== undefined))
        issue(
          ["visitors"],
          "a collect table takes visitor inserts only: remove visitors.update and visitors.delete, or make it a both table",
        );
      for (const list of ["insert", "update"] as const) {
        for (const [i, c] of (decl.visitors[list] ?? []).entries()) {
          const at = ["visitors", list, i];
          const spec = columns[c];
          if (spec === undefined)
            issue(at, `visitors.${list} names "${c}", which columns does not declare`);
          else if (columnKind(spec) === "jsonb" || columnKind(spec) === "ref")
            issue(
              at,
              `visitors.${list} names "${c}" (${columnKind(spec)}): a visitor never writes jsonb or ref columns; give it a typed column (string, list, fields, …)`,
            );
        }
      }
    }
  } else if (hasVisitors) {
    issue(
      ["visitors"],
      `a ${kind} table needs visitors: { insert: [the columns a visitor sends] }`,
    );
  }

  // Checks.
  const d = decl.direction;
  if ("both" in d) {
    for (const [c, lifetime] of Object.entries(d.both.checks)) {
      const at = ["direction", "both", "checks", c];
      const spec = columns[c];
      if (spec === undefined) {
        issue(at, `checks names "${c}", which columns does not declare`);
        continue;
      }
      if (!CHECK_KINDS.has(columnKind(spec)))
        issue(
          at,
          `check "${c}" is ${columnKind(spec)}: a check is a hash, uuid, timestamp, bool, int or enum, never text or an address; keep a hash of it as the check instead`,
        );
      if (typeof lifetime === "object") {
        const until = columns[lifetime.until];
        const untilKind = until === undefined ? undefined : columnKind(until);
        if (untilKind !== "timestamp" && untilKind !== "timestamp_nullable")
          issue(
            [...at, "until"],
            `check "${c}" lasts until "${lifetime.until}", which must be a declared timestamp or timestamp_nullable column`,
          );
        else if (!(lifetime.until in d.both.checks))
          issue(
            [...at, "until"],
            `check "${c}" lasts until "${lifetime.until}": make "${lifetime.until}" a check too, so the gateway can see the time`,
          );
      }
    }
  }

  // Published columns.
  if ("publish" in d) {
    for (const [i, c] of d.publish.columns.entries()) {
      if (!declared(c))
        issue(
          ["direction", "publish", "columns", i],
          `publish.columns names "${c}", which columns does not declare`,
        );
    }
  }

  // Team writes: tables without a draft only.
  if (decl.team) {
    if (tableHasDraft(decl))
      issue(
        ["team"],
        `team writes act at once without a snapshot, so they are for tables without a draft; this ${kind} table changes through the plugin's operations on a chat's draft: remove team`,
      );
    for (const list of ["insert", "update"] as const) {
      for (const [i, c] of (decl.team[list] ?? []).entries()) {
        if (!declared(c))
          issue(["team", list, i], `team.${list} names "${c}", which columns does not declare`);
      }
    }
  }

  // Approved writes: the host can hold every write of the table to a
  // person's decision only where each write passes the plugin's storage
  // handle. Visitors write collect and both tables outside, and a table
  // with a draft changes again by an undo, a revert or a branch merge.
  if (decl.writes === "approved") {
    if (hasVisitors)
      issue(
        ["writes"],
        `visitors write this ${kind} table, so its writes cannot all wait for a person's approval: remove writes, and keep what needs approval in an { adminOnly: { draft: false } } table`,
      );
    else if (tableHasDraft(decl))
      issue(
        ["writes"],
        `writes: "approved" is for tables without a draft, whose writes act at once; this ${kind} table changes on a chat's draft, and an undo or a revert changes it again without asking: make it { adminOnly: { draft: false } } or publish now, or remove writes`,
      );
  }

  // Collect timing, retention and the daily cap.
  if ("collect" in d || "both" in d) {
    const within = "collect" in d ? d.collect.within : d.both.within;
    const at = ["direction", "collect" in d ? "collect" : "both", "within"];
    if (durationMinutes(within) > COLLECT_WITHIN_MAX_MINUTES)
      issue(
        at,
        `within is ${within}: nothing readable stays outside longer than 24h; use "24h" or less`,
      );
    if (!decl.retention)
      issue(
        ["retention"],
        `a ${kind} table needs retention: { live: "<duration>" | "forever" } (staging rows always go after 7 days)`,
      );
    if (decl.dailyCap === undefined)
      issue(
        ["dailyCap"],
        `a ${kind} table needs dailyCap: the most visitor inserts per environment and day`,
      );
  } else {
    if (decl.retention && !tableHasEnvironment(decl))
      issue(
        ["retention"],
        `retention applies to tables with live and staging rows (collect, both, publish now); remove it from this ${kind} table`,
      );
    if (decl.dailyCap !== undefined)
      issue(
        ["dailyCap"],
        `dailyCap limits visitor inserts; this ${kind} table takes none: remove it`,
      );
  }

  // Indexes.
  const outside = new Set(outsideTableColumns(decl));
  const seen = new Set<string>();
  for (const [i, index] of normalizeTableIndexes(decl.indexes).entries()) {
    const at = ["indexes", i];
    const key = `${index.outside ? "outside" : "admin"}:${index.method}:${index.columns.join(",")}`;
    if (seen.has(key)) issue(at, `this index is declared twice`);
    seen.add(key);
    if (index.outside && !tableHasOutsideTwin(decl))
      issue(
        at,
        `outside indexes are for collect, both and publish-now tables; this ${kind} table has no outside twin`,
      );
    if (index.unique && !index.outside)
      issue(
        at,
        "a unique index holds only on the outside twin (outside: true): the admin twin holds rows of both environments",
      );
    if (index.method === "hash" && (index.columns.length !== 1 || index.unique))
      issue(at, "a hash index covers exactly one column and is not unique");
    const names = new Set<string>();
    for (const [j, c] of index.columns.entries()) {
      if (names.has(c)) issue([...at, j], `"${c}" appears twice in one index`);
      names.add(c);
      if (c === "id") {
        if (j === 0)
          issue(
            [...at, j],
            `"id" is the primary key and already indexed: put it after the column you filter by`,
          );
        continue;
      }
      if (c === "created_at") {
        if (index.outside && !(kind === "collect" || kind === "both"))
          issue([...at, j], `the outside twin of a ${kind} table has no created_at`);
        continue;
      }
      const spec = columns[c];
      if (spec === undefined) {
        issue([...at, j], `index column "${c}" is not declared in columns`);
        continue;
      }
      if (UNINDEXABLE_KINDS.has(columnKind(spec)))
        issue(
          [...at, j],
          `"${c}" is ${columnKind(spec)}, which cannot be indexed: keep the value you read by in its own column`,
        );
      if (index.outside && !outside.has(c))
        issue(
          [...at, j],
          `"${c}" is not on the outside twin (visitor columns, checks or published columns)`,
        );
    }
  }

  // `fields` columns: answers checked against a released definition.
  for (const [c, spec] of Object.entries(columns)) {
    if (typeof spec === "string" || !("fields" in spec)) continue;
    const f = spec.fields;
    const at = ["columns", c, "fields"];
    const def = tables[f.table];
    if (!def || !("publish" in def.direction) || def.direction.publish.when !== "release") {
      issue(
        [...at, "table"],
        `"${c}" checks answers against "${f.table}", which must be a tables entry with direction { publish: { when: "release", … } }: the gateway reads the released definition`,
      );
    } else {
      const published = new Set(["id", ...def.direction.publish.columns]);
      for (const part of ["key", "definition"] as const) {
        if (!published.has(f[part]))
          issue(
            [...at, part],
            `"${f.table}.${f[part]}" must be published (in ${f.table}'s publish.columns), because the gateway checks answers against it`,
          );
      }
    }
    if (!declared(f.rowKey) || f.rowKey === c)
      issue(
        [...at, "rowKey"],
        `rowKey "${f.rowKey}" must be another declared column of "${name}" that names the definition row`,
      );
  }
}

/**
 * A plugin's admin-side tables and their declared column names: `tables`
 * when the manifest declares it (format 2), else `adminSchema`. The run
 * references (`aiReadableTables`, `linkResolveReads`, `contentFeed`
 * own rows, `renderOwnRows`) are checked against it, and `field` names
 * the manifest field a message points at.
 */
export function adminTablesOf(m: {
  readonly tables?: PluginTables;
  readonly adminSchema?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}): {
  readonly field: "tables" | "adminSchema";
  readonly tables: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
} {
  if (m.tables)
    return {
      field: "tables",
      tables: Object.fromEntries(Object.entries(m.tables).map(([t, d]) => [t, d.columns])),
    };
  return { field: "adminSchema", tables: m.adminSchema ?? {} };
}

/**
 * The format checks: a format-2 manifest declares no format-1 field, and
 * a manifest that uses a format-2 field says `manifestFormat: 2`. Each
 * message names the replacement (docs/plugin-tables.md).
 */
export function checkManifestFormat(
  m: {
    readonly manifestFormat?: number;
    readonly schema?: Readonly<Record<string, unknown>>;
    readonly adminSchema?: Readonly<Record<string, unknown>>;
    readonly tableKinds?: Readonly<Record<string, unknown>>;
    readonly visitorProjection?: Readonly<Record<string, unknown>>;
    readonly indexes?: unknown;
    readonly hasStaticRender?: boolean;
    readonly bakedData?: unknown;
    readonly mailTemplates?: Readonly<Record<string, unknown>>;
    readonly workers?: ReadonlyArray<{ readonly publicDatabases?: unknown }>;
    readonly requestedCapabilities?: ReadonlyArray<string>;
    readonly tables?: unknown;
    readonly mails?: unknown;
    readonly moduleTemplates?: unknown;
    readonly listSources?: ReadonlyArray<object>;
  },
  issue: Issue,
): void {
  if (m.manifestFormat !== MANIFEST_FORMAT) {
    const usesFormat2 =
      m.tables !== undefined ||
      m.mails !== undefined ||
      m.moduleTemplates !== undefined ||
      (m.listSources ?? []).some((s) => Object.hasOwn(s, "from"));
    if (usesFormat2)
      issue(
        ["manifestFormat"],
        "tables, mails, moduleTemplates and declared list sources are manifest format 2: set manifestFormat: 2 (docs/plugin-tables.md)",
      );
    return;
  }
  const old: Array<[string, boolean, string]> = [
    [
      "schema",
      Object.keys(m.schema ?? {}).length > 0,
      "declare each table once in tables (outside twins come from the direction)",
    ],
    ["adminSchema", m.adminSchema !== undefined, "declare each table once in tables"],
    ["tableKinds", m.tableKinds !== undefined, "a table's direction in tables replaces its kind"],
    [
      "visitorProjection",
      m.visitorProjection !== undefined,
      'use direction { publish: { when: "release", columns } }',
    ],
    ["indexes", m.indexes !== undefined, "declare indexes on their table (tables.<name>.indexes)"],
    [
      "hasStaticRender",
      m.hasStaticRender === true,
      "declare a list source over a table (from: { table, … }) and ship a module template",
    ],
    [
      "bakedData",
      m.bakedData !== undefined,
      "a declared list source's regions are re-rendered when its rows change",
    ],
    ["mailTemplates", m.mailTemplates !== undefined, "declare mails"],
  ];
  for (const [field, present, next] of old) {
    if (present) issue([field], `${field} is manifest format 1: ${next} (docs/plugin-tables.md)`);
  }
  for (const [i, w] of (m.workers ?? []).entries()) {
    if (w.publicDatabases !== undefined)
      issue(
        ["workers", i, "publicDatabases"],
        "workers[].publicDatabases is manifest format 1: a worker reads collected rows of both environments in the admin (their environment column)",
      );
  }
  if ((m.requestedCapabilities ?? []).includes("cms_admin_schema"))
    issue(
      ["requestedCapabilities"],
      "cms_admin_schema is manifest format 1: a plugin's own tables need no grant; remove it",
    );
}
