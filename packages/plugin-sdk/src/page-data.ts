// SPDX-License-Identifier: MPL-2.0

/**
 * Page data and module templates (epic #1893 part B, docs/plugin-tables.md).
 *
 * **Declared list sources.** What a page shows from a plugin (approved
 * comments, a rating, popular searches, the language switcher) is data the
 * build reads with the pages, never plugin code. A plugin declares a list
 * source over one of its `tables` (or over its configuration) instead of
 * answering it with an operation:
 *
 * - `from.table` with a `key`: `{ page }` (rows whose page column is the
 *   page), `{ group, page }` (rows of the page's group, e.g. every language
 *   version) or `"site"` (the same rows on every page); constant `where`
 *   filters, an `order` (the host adds `id` as the last tie-break) and a
 *   per-page `max`. `when` switches the source off by a configuration value
 *   at build time.
 * - `from.config`: one site-wide entry made of configuration values.
 *
 * `fields` names what an entry carries: a column's value as text, number,
 * boolean or date, a page link (`pageLink`, dropped when the build does not
 * ship that page) or whether the row is the current page
 * (`isCurrentPage`). A module binds the source like any list source
 * (`docs/lists.md`) and owns the markup. The build reads each source used
 * on a batch's pages in one statement; a page at `max` is a Stage warning.
 *
 * **Module templates.** A plugin may ship modules the AI copies into the
 * site and adapts (`insert_module_template`). The copy belongs to the
 * site: a newer template is offered, never written over it.
 *
 * @example
 * ```ts
 * listSources: [{
 *   name: "approved_comments", label: "Approved comments",
 *   description: "The approved comments of this page, newest first.",
 *   from: {
 *     table: "comments", key: { page: "page_id" }, where: { status: "approved" },
 *     order: [{ column: "created_at", dir: "desc" }], max: 200,
 *   },
 *   fields: {
 *     author: { column: "author_name", type: "text", label: "Author" },
 *     body: { column: "body", type: "text", label: "Comment" },
 *     date: { column: "created_at", type: "date", label: "Date" },
 *   },
 * }],
 * ```
 */

import { type ModuleField, moduleFieldSchema } from "@caelo-cms/shared/content";
import {
  DECLARED_SOURCE_MAX_ORDER,
  DECLARED_SOURCE_MAX_ROWS,
} from "@caelo-cms/shared/plugin-tables";
import { z } from "zod";
import { configLeaves, type PluginConfigSchema } from "./config.js";
import { keyedUnion } from "./keyed-union.js";
import { columnKind, enumValues, type PluginTables, type TableColumnSpec } from "./tables.js";

type Issue = (path: (string | number)[], message: string) => void;

const identifier = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,62}$/,
    "lower-case snake_case, starting with a letter, at most 63 characters",
  );
const sourceName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, "list source names are lowercase snake_case");
const configPath = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,47}(?:\.[a-z][a-z0-9_]{0,47}){0,3}$/,
    "a configuration leaf's dotted path",
  );

/** A constant a declared source filters by. */
export type SourceScalar = string | number | boolean | null;

const scalar = z.union([z.string().max(200), z.number().finite(), z.boolean(), z.null()]);

/** Which rows of the table belong to a page. */
export type DeclaredSourceKey =
  | { readonly page: string }
  | { readonly group: string; readonly page: string }
  | "site";

/** A declared source over one of the plugin's `tables`. */
export interface DeclaredTableFrom {
  readonly table: string;
  readonly key: DeclaredSourceKey;
  /** Column → constant (or constants, any of them). */
  readonly where?: Readonly<Record<string, SourceScalar | readonly SourceScalar[]>>;
  /** Build only while the configuration leaf at `config` equals `equals`. */
  readonly when?: { readonly config: string; readonly equals: SourceScalar };
  /** At most three columns; the host adds `id` as the last tie-break. */
  readonly order: ReadonlyArray<{ readonly column: string; readonly dir: "asc" | "desc" }>;
  /** The most rows on one page, 1–500. */
  readonly max: number;
}

/** One site-wide entry of configuration values: entry key → configuration leaf path. */
export interface DeclaredConfigFrom {
  readonly config: Readonly<Record<string, string>>;
}

/** What one entry field carries. */
export type DeclaredSourceField =
  | {
      readonly column: string;
      readonly type: "text" | "number" | "boolean" | "date";
      readonly label: string;
    }
  | { readonly pageLink: string; readonly label: string }
  | { readonly isCurrentPage: string; readonly label: string };

/** A list source the build reads from data (see the file comment). */
export interface PluginDeclaredSource {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly from: DeclaredTableFrom | DeclaredConfigFrom;
  readonly fields: Readonly<Record<string, DeclaredSourceField>>;
}

const sourceKey = keyedUnion(
  [
    z.object({ group: identifier, page: identifier }).strict(),
    z.object({ page: identifier }).strict(),
    z.literal("site"),
  ],
  ["group", "page", null],
  '{ page: <column> }, { group: <column>, page: <column> } or "site"',
);

const tableFrom = z
  .object({
    table: identifier,
    key: sourceKey,
    where: z
      .record(identifier, z.union([scalar, z.array(scalar).min(1).max(32)]))
      .refine((w) => Object.keys(w).length <= 8, { message: "at most 8 where columns" })
      .optional(),
    when: z.object({ config: configPath, equals: scalar }).strict().optional(),
    order: z
      .array(z.object({ column: identifier, dir: z.enum(["asc", "desc"]) }).strict())
      .min(1)
      .max(DECLARED_SOURCE_MAX_ORDER),
    max: z.number().int().min(1).max(DECLARED_SOURCE_MAX_ROWS),
  })
  .strict();

const configFrom = z
  .object({
    config: z
      .record(identifier, configPath)
      .refine((c) => Object.keys(c).length > 0 && Object.keys(c).length <= 32, {
        message: "name 1 to 32 configuration leaves",
      }),
  })
  .strict();

const sourceField = keyedUnion(
  [
    z
      .object({
        column: identifier,
        type: z.enum(["text", "number", "boolean", "date"]),
        label: z.string().min(1).max(128),
      })
      .strict(),
    z.object({ pageLink: identifier, label: z.string().min(1).max(128) }).strict(),
    z.object({ isCurrentPage: identifier, label: z.string().min(1).max(128) }).strict(),
  ],
  ["column", "pageLink", "isCurrentPage"],
  "{ column, type, label }, { pageLink, label } or { isCurrentPage, label }",
);

/** A declared list source (see {@link PluginDeclaredSource}). */
export const declaredListSource = z
  .object({
    name: sourceName,
    /** Operator-facing label ("Approved comments"). */
    label: z.string().min(1).max(128),
    /** One line for the AI: what the entries are and when the list is non-empty. */
    description: z.string().min(1).max(300),
    from: keyedUnion(
      [tableFrom, configFrom],
      ["table", "config"],
      "{ table, key, order, max, where?, when? } or { config: { <entry key>: <leaf path> } }",
    ),
    fields: z
      .record(sourceName, sourceField)
      .refine((f) => Object.keys(f).length > 0 && Object.keys(f).length <= 32, {
        message: "declare 1 to 32 fields",
      }),
  })
  .strict();

/** Whether a list source entry is declared (read from data) rather than answered by code. */
export function isDeclaredSource<T extends object>(
  entry: T,
): entry is Extract<T, { readonly from: unknown }> {
  return Object.hasOwn(entry, "from");
}

/** The entries of `listSources` an operation answers (`listSourcesOperation`). */
export function codeListSources<T extends object>(
  entries: ReadonlyArray<T> | undefined,
): Array<Exclude<T, { readonly from: unknown }>> {
  return (entries ?? []).filter(
    (e): e is Exclude<T, { readonly from: unknown }> => !isDeclaredSource(e),
  );
}

/** The entries of `listSources` the build reads from data. */
export function declaredListSources<T extends object>(
  entries: ReadonlyArray<T> | undefined,
): Array<Extract<T, { readonly from: unknown }>> {
  return (entries ?? []).filter(isDeclaredSource);
}

const PAGE_COLUMN_KINDS: ReadonlySet<string> = new Set(["uuid"]);

function isPageColumn(spec: TableColumnSpec | undefined): boolean {
  if (spec === undefined) return false;
  if (PAGE_COLUMN_KINDS.has(columnKind(spec))) return true;
  return typeof spec === "string" && /^ref:pages(?::cascade)?$/.test(spec);
}

/** Column kinds an entry field of each type may show. */
const FIELD_COLUMN_KINDS: Readonly<Record<string, ReadonlySet<string>>> = {
  text: new Set(["string", "text", "enum"]),
  number: new Set(["int"]),
  boolean: new Set(["bool"]),
  date: new Set(["timestamp", "timestamp_nullable"]),
};

function scalarFits(spec: TableColumnSpec, v: SourceScalar): boolean {
  if (v === null) return true;
  const kind = columnKind(spec);
  switch (kind) {
    case "bool":
      return typeof v === "boolean";
    case "int":
      return typeof v === "number" && Number.isInteger(v);
    case "enum":
      return typeof v === "string" && enumValues(spec as `enum:${string}`).includes(v);
    case "string":
    case "text":
    case "uuid":
    case "ref":
    case "timestamp":
    case "timestamp_nullable":
      return typeof v === "string";
    default:
      return false;
  }
}

/**
 * The manifest checks of declared list sources: the table and every key,
 * `where`, `order` and field column exist with a fitting type, page links
 * and the current-page flag name page columns, no address or hash reaches
 * a page, and a configuration source names scalar leaves.
 */
export function checkDeclaredSources(
  m: {
    readonly listSources?: ReadonlyArray<object>;
    readonly tables?: PluginTables;
    readonly config?: PluginConfigSchema;
  },
  issue: Issue,
): void {
  const leaves = new Map(configLeaves(m.config ?? {}).map((l) => [l.path, l.field]));
  for (const [i, entry] of (m.listSources ?? []).entries()) {
    if (!isDeclaredSource(entry)) continue;
    const src = entry as unknown as PluginDeclaredSource;
    const at = (...path: (string | number)[]) => ["listSources", i, ...path];
    if ("table" in src.from) checkTableSource(src, src.from, m.tables, at, issue);
    else checkConfigSource(src, src.from, leaves, at, issue);
  }
}

function checkTableSource(
  src: PluginDeclaredSource,
  from: DeclaredTableFrom,
  tables: PluginTables | undefined,
  at: (...path: (string | number)[]) => (string | number)[],
  issue: Issue,
): void {
  const decl = tables?.[from.table];
  if (!decl) {
    issue(
      at("from", "table"),
      `list source "${src.name}" reads "${from.table}", which tables does not declare`,
    );
    return;
  }
  const columns = decl.columns;
  const spec = (c: string): TableColumnSpec | undefined =>
    c === "created_at" ? "timestamp" : columns[c];
  const key = from.key;
  if (key !== "site") {
    if (!isPageColumn(columns[key.page]))
      issue(
        at("from", "key", "page"),
        `key.page "${key.page}" must be a uuid or ref:pages column of "${from.table}": it names the page a row belongs to`,
      );
    if ("group" in key) {
      const g = columns[key.group];
      if (g === undefined)
        issue(
          at("from", "key", "group"),
          `key.group "${key.group}" is not a column of "${from.table}"`,
        );
      else if (!["uuid", "string", "text", "int", "enum"].includes(columnKind(g)))
        issue(
          at("from", "key", "group"),
          `key.group "${key.group}" is ${columnKind(g)}; a group is a uuid, string, int or enum column`,
        );
    }
  }
  for (const [c, v] of Object.entries(from.where ?? {})) {
    const s = columns[c];
    if (s === undefined) {
      issue(at("from", "where", c), `where names "${c}", which is not a column of "${from.table}"`);
      continue;
    }
    const values = Array.isArray(v) ? v : [v as SourceScalar];
    for (const value of values) {
      if (!scalarFits(s, value))
        issue(
          at("from", "where", c),
          `where.${c} = ${JSON.stringify(value)} does not fit the ${columnKind(s)} column "${c}"`,
        );
    }
  }
  const ordered = new Set<string>();
  for (const [j, o] of from.order.entries()) {
    const s = spec(o.column);
    if (ordered.has(o.column)) issue(at("from", "order", j), `order names "${o.column}" twice`);
    ordered.add(o.column);
    if (o.column === "id")
      issue(at("from", "order", j), `the host orders by id last on its own: remove it`);
    else if (s === undefined)
      issue(
        at("from", "order", j),
        `order names "${o.column}", which is not a column of "${from.table}"`,
      );
    else if (["jsonb", "list", "fields"].includes(columnKind(s)))
      issue(at("from", "order", j), `"${o.column}" is ${columnKind(s)} and cannot order rows`);
  }
  for (const [name, f] of Object.entries(src.fields)) {
    const fat = at("fields", name);
    if ("column" in f) {
      const s = spec(f.column);
      if (s === undefined) {
        issue(fat, `field "${name}" shows "${f.column}", which is not a column of "${from.table}"`);
        continue;
      }
      const kind = columnKind(s);
      if (kind === "email" || kind === "hash")
        issue(
          fat,
          `field "${name}" shows the ${kind} column "${f.column}": addresses and hashes never reach a page`,
        );
      else if (!FIELD_COLUMN_KINDS[f.type]?.has(kind))
        issue(fat, `field "${name}" is ${f.type}, but "${f.column}" is ${kind}`);
    } else {
      const c = "pageLink" in f ? f.pageLink : f.isCurrentPage;
      if (!isPageColumn(columns[c]))
        issue(
          fat,
          `field "${name}" names "${c}", which must be a uuid or ref:pages column of "${from.table}"`,
        );
    }
  }
}

function checkConfigSource(
  src: PluginDeclaredSource,
  from: DeclaredConfigFrom,
  leaves: ReadonlyMap<string, { readonly type: string }>,
  at: (...path: (string | number)[]) => (string | number)[],
  issue: Issue,
): void {
  const leafType = new Map<string, string>();
  for (const [entryKey, path] of Object.entries(from.config)) {
    const leaf = leaves.get(path);
    if (!leaf)
      issue(at("from", "config", entryKey), `"${path}" is not a leaf of the plugin's config`);
    else if (!["bool", "int", "number", "enum", "string", "pageRef"].includes(leaf.type))
      issue(
        at("from", "config", entryKey),
        `"${path}" is a ${leaf.type} leaf; a source shows bool, int, number, enum, string and pageRef leaves`,
      );
    else leafType.set(entryKey, leaf.type);
  }
  const fits: Readonly<Record<string, readonly string[]>> = {
    text: ["string", "enum"],
    number: ["int", "number"],
    boolean: ["bool"],
    date: [],
  };
  for (const [name, f] of Object.entries(src.fields)) {
    const fat = at("fields", name);
    const entryKey = "column" in f ? f.column : "pageLink" in f ? f.pageLink : f.isCurrentPage;
    if (!Object.hasOwn(from.config, entryKey)) {
      issue(fat, `field "${name}" names "${entryKey}", which is not a key of from.config`);
      continue;
    }
    const type = leafType.get(entryKey);
    if (type === undefined) continue;
    const ok = "column" in f ? (fits[f.type] ?? []).includes(type) : type === "pageRef";
    if (!ok)
      issue(
        fat,
        `field "${name}" cannot show the ${type} leaf "${from.config[entryKey]}"${"column" in f ? ` as ${f.type}` : ": page links and the current-page flag need a pageRef leaf"}`,
      );
  }
}

// ---------------------------------------------------------------------------
// Module templates.
// ---------------------------------------------------------------------------

/** Size limits of one module template, in bytes of UTF-8, and the most templates per plugin. */
export const MODULE_TEMPLATE_LIMITS = {
  htmlBytes: 64 * 1024,
  cssBytes: 32 * 1024,
  jsBytes: 32 * 1024,
  perPlugin: 10,
} as const;

/** A module a plugin ships for the AI to copy into the site and adapt. */
export interface PluginModuleTemplate {
  /** The template's name, a slug; the copy's provenance names it. */
  readonly name: string;
  /** What the module is for and when to use it (CLAUDE.md §1A). */
  readonly description: string;
  readonly kind: "chrome" | "hero" | "content" | "cta" | "utility";
  readonly html: string;
  readonly css: string;
  readonly js?: string;
  /** The module's fields, as `modules.create` takes them. */
  readonly fields: readonly ModuleField[];
  /** The plugin's list sources the module shows. */
  readonly sources: readonly string[];
  /** Page types the module fits (the AI places it there). */
  readonly pageTypes?: readonly string[];
}

const slug = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
    "a slug: lowercase letters, digits, or hyphens (1–64 chars, no leading/trailing hyphen)",
  );

/** One module template (see {@link PluginModuleTemplate}). */
export const pluginModuleTemplate = z
  .object({
    name: slug,
    description: z.string().trim().min(1).max(600),
    kind: z.enum(["chrome", "hero", "content", "cta", "utility"]),
    html: z.string().min(1),
    css: z.string(),
    js: z.string().optional(),
    fields: z.array(moduleFieldSchema).max(64),
    sources: z.array(sourceName).max(8),
    pageTypes: z.array(slug).max(16).optional(),
  })
  .strict();

const utf8 = new TextEncoder();

/**
 * The manifest checks of module templates: at most ten, distinct names,
 * the size limits, distinct field names, and every source a template (or
 * one of its list fields) names is one of the plugin's list sources. The
 * HTML itself is checked like any module's when the plugin loads.
 */
export function checkModuleTemplates(
  m: {
    readonly moduleTemplates?: ReadonlyArray<PluginModuleTemplate>;
    readonly listSources?: ReadonlyArray<{ readonly name: string }>;
  },
  issue: Issue,
): void {
  const templates = m.moduleTemplates ?? [];
  if (templates.length > MODULE_TEMPLATE_LIMITS.perPlugin)
    issue(
      ["moduleTemplates"],
      `at most ${MODULE_TEMPLATE_LIMITS.perPlugin} module templates per plugin`,
    );
  const sourceNames = new Set((m.listSources ?? []).map((s) => s.name));
  const names = new Set<string>();
  for (const [i, t] of templates.entries()) {
    const at = (...path: (string | number)[]) => ["moduleTemplates", i, ...path];
    if (names.has(t.name)) issue(at("name"), `module template "${t.name}" is declared twice`);
    names.add(t.name);
    for (const [part, limit] of [
      ["html", MODULE_TEMPLATE_LIMITS.htmlBytes],
      ["css", MODULE_TEMPLATE_LIMITS.cssBytes],
      ["js", MODULE_TEMPLATE_LIMITS.jsBytes],
    ] as const) {
      const bytes = utf8.encode(t[part] ?? "").length;
      if (bytes > limit)
        issue(
          at(part),
          `the ${part} of "${t.name}" is ${bytes} bytes; at most ${limit}: move shared parts into fields or shorten it`,
        );
    }
    const fieldNames = new Set<string>();
    for (const [j, f] of t.fields.entries()) {
      if (fieldNames.has(f.name))
        issue(at("fields", j, "name"), `field "${f.name}" is declared twice`);
      fieldNames.add(f.name);
      if (f.kind === "list" && f.source?.kind === "plugin" && !t.sources.includes(f.source.name))
        issue(
          at("fields", j, "source"),
          `field "${f.name}" binds list source "${f.source.name}": list it in sources`,
        );
    }
    for (const [j, s] of t.sources.entries()) {
      if (!sourceNames.has(s))
        issue(
          at("sources", j),
          `"${s}" is not one of the plugin's listSources: declare it, or remove it from sources`,
        );
    }
    if (t.pageTypes && new Set(t.pageTypes).size !== t.pageTypes.length)
      issue(at("pageTypes"), "a page type is named twice");
  }
}
