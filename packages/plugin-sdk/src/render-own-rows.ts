// SPDX-License-Identifier: MPL-2.0

/**
 * What every render point reads (#1843 `renderOwnRows`, extended to every
 * point by Fast Stage D, #1880; docs/content-feed.md "Own rows with a
 * render chunk").
 *
 * A render point asks a plugin about a chunk of items: the pages of a head,
 * list-source or content-variants call, the modules of a deferrals call, one
 * language and the lists of a page batch for list resolve. A Stage keeps a
 * page only while nothing it showed changed, so Caelo must know which of the
 * plugin's data and which core data each answer depends on. The plugin says
 * it here, per point, in the manifest the Owner approves:
 *
 * - **own rows by key** — `byItem` (the rows naming the item, and with
 *   `group` the rows of the item's group), `byLanguage` (the rows of the
 *   page's language), `byValue` (rows of fixed keys or a key prefix),
 *   `tables` (small tables read whole), `distinct` (the values of a column).
 *   Caelo reads them once per chunk, on the render's branch, as the plugin,
 *   and hands them to the call as `args.ownRows` with what they cover
 *   (`args.ownRowsCover`); {@link renderRowsQuery} answers the plugin's
 *   reads from them.
 * - **own rows the call finds itself** — `byKey` (list resolve, whose keys
 *   come out of core data): the call reads them through its storage handle,
 *   each read naming values of a declared column, and every value is noted
 *   for the call's pages.
 * - **core data** — `core`: the operations the call may ask core
 *   (`ctx.cms.call`) and which pages their input may name (the item, its
 *   group, the call's scope, or none).
 *
 * The host refuses every other read during the call, for a shipped and a
 * sandboxed plugin alike, and the render point fails loudly with the next
 * step (a render failure; Publish live refuses the build). A point without
 * a declaration keeps its reads, and its plugin is opaque to the Stage: a
 * change of the data it read builds every page, and the Stage names the
 * plugin.
 *
 * @example
 * ```ts
 * renderOwnRows: {
 *   contributions: {
 *     byItem: [{ table: "page_variants", key: "page_id", group: "group_id" }],
 *     tables: ["locales"],
 *     byValue: [{ table: "settings", column: "key", equals: ["prefix_default_locale"] }],
 *     columns: { page_variants: ["page_id", "group_id", "locale_code", "created_at"] },
 *     core: [
 *       { operation: "pages.list_statuses", pages: "group" },
 *       { operation: "site_defaults.get" },
 *     ],
 *   },
 * },
 * // In the operation:
 * head_contributions: async (ctx, args) => {
 *   const q = renderRowsQuery(ctx.adminQuery, args); // reads the rows that came with the call
 *   const mine = await q.list("page_variants", { anyOf: { page_id: args.pageIds } });
 *   …
 * },
 * ```
 */

import { z } from "zod";
import type { PluginAdminQuery, PluginQueryFilter } from "./index.js";

/** Bytes a render call's whole tables, value reads and distinct values may take. */
export const RENDER_OWN_ROWS_BYTES = 256 * 1024;

/** One row of the plugin's own storage, as a render call receives it. */
export type RenderRow = Readonly<Record<string, unknown>>;

const ident = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);
const keyValue = z.union([z.string().max(2000), z.number(), z.boolean()]);

/**
 * Every render point a plugin can declare reads for, with the kind of item
 * one call is asked about.
 */
export const RENDER_OWN_ROWS_POINTS = {
  /** `deferralsOperation` — items are modules. */
  deferrals: "modules",
  /** Code list sources (`listSourcesOperation`) — items are pages. */
  listSources: "pages",
  /** Head and sitemap entries (`contributionsOperation`) — items are pages. */
  contributions: "pages",
  /** `contentVariantsOperation` — items are pages. */
  contentVariants: "pages",
  /** `linkResolveOperation` — items are pages. */
  linkResolve: "pages",
  /** `listResolveOperation` — one language and the lists, contents and pages a batch shows. */
  listResolve: "scope",
  /** `shareImagesOperation` — items are pages. */
  shareImages: "pages",
  /** `structuredDataOperation` — items are pages. */
  structuredData: "pages",
  /** `sitemapEntriesOperation` — items are pages. */
  sitemapEntries: "pages",
  /** `urlAnnotationsOperation` (code URL contributions) — items are pages. */
  urlAnnotations: "pages",
} as const;

/** A render point with declarable reads. */
export type RenderOwnRowsPoint = keyof typeof RENDER_OWN_ROWS_POINTS;

/**
 * The core operations a render point may declare (`core`), with the page
 * relations their input may take. Each is a read whose reach the Stage
 * knows (`@caelo-cms/shared` `RENDER_CORE_READS`):
 *
 * - `item` — the call's own pages;
 * - `group` — the call's pages and every page of their groups (the group
 *   rows a `byItem` with `group` read);
 * - `scope` — what a list-resolve call's scope names;
 * - `site` — no page input: the whole kind it reads reaches every page that
 *   called the point.
 */
export const RENDER_CORE_OPERATIONS = {
  "pages.list_statuses": ["item", "group"],
  "pages.resolve_public_urls": ["item", "group"],
  "site_defaults.get": ["site"],
  "list_types.list": ["site", "scope"],
  "page_types.list": ["site"],
  "lists.list": ["scope"],
  "modules.list": ["scope"],
  "content_instances.list": ["scope"],
  "pages.list": ["scope"],
  "pages.list_shared_content": ["scope"],
} as const satisfies Readonly<Record<string, readonly RenderCorePages[]>>;

/** How a declared core read's input relates to the call's pages. */
export type RenderCorePages = "item" | "group" | "scope" | "site";

/** A core operation a render point may declare. */
export type RenderCoreOperation = keyof typeof RENDER_CORE_OPERATIONS;

/** #1970 — what one kind of list unit's overlay reads (see `units`). */
const unitReads = z
  .object({
    /** Tables of this declaration the overlay reads (whole, by key, by value). */
    tables: z.array(ident).max(8).optional(),
    /** Operations of this declaration's `core` the overlay depends on. */
    core: z.array(z.string().min(1).max(100)).max(12).optional(),
  })
  .strict();

/** The kinds of list units a list-resolve plugin overlays (`overlayUnit:<kind>/…`). */
export const LIST_UNIT_KINDS = ["source", "instance", "page"] as const;

/** A kind of list unit: a plugin source, a content's local list, a page's properties. */
export type ListUnitKind = (typeof LIST_UNIT_KINDS)[number];

const renderRowsSpec = z
  .object({
    /**
     * The plugin's rows keyed to each item of the chunk (a module of a
     * deferrals call, a page of a page call): every row whose `key` column
     * holds one of the chunk's ids. With `group`: also every row whose
     * `group` column holds the value an item's own row holds there (the
     * other language versions of a page). `key` must lead a declared index.
     */
    byItem: z
      .array(z.object({ table: ident, key: ident, group: ident.optional() }).strict())
      .max(4)
      .optional(),
    /**
     * Rows whose `column` holds the page's language (its language as
     * Caelo's link resolution knows it): the same rows on every page of one
     * language. `contentVariants` only, the point asked with the languages.
     */
    byLanguage: z
      .array(z.object({ table: ident, column: ident }).strict())
      .max(4)
      .optional(),
    /**
     * Rows of fixed keys: whose `column` equals one of `equals`, or starts
     * with `prefix`. A settings row by its name.
     */
    byValue: z
      .array(
        z
          .object({
            table: ident,
            column: ident,
            equals: z.array(keyValue).min(1).max(16).optional(),
            prefix: z.string().min(1).max(200).optional(),
          })
          .strict()
          .refine((v) => (v.equals === undefined) !== (v.prefix === undefined), {
            message: "name exactly one of `equals` and `prefix`",
          }),
      )
      .max(4)
      .optional(),
    /** Small tables read whole (settings, categories), host-paged. */
    tables: z.array(ident).max(8).optional(),
    /**
     * The distinct values of a column among the rows that match `where`
     * (the categories in use): one read, whatever the number of values.
     */
    distinct: z
      .array(
        z
          .object({
            table: ident,
            column: ident,
            where: z.record(ident, keyValue).optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
    /**
     * Rows the call finds itself, because their keys come out of core data
     * (list resolve: the translations of the entries a batch shows). Each
     * read through the storage handle must name values of `column` (an
     * equality, `anyOf` or `readByKeys`); every value read is noted for the
     * call's pages. `as: "address"`: the column holds a list address
     * (`list/<id>/…`, `instance/<id>/…`, `page/<id>/…`, `source/<name>/…`),
     * noted and followed by the list, content or page it names.
     */
    byKey: z
      .array(
        z.object({ table: ident, column: ident, as: z.literal("address").optional() }).strict(),
      )
      .max(8)
      .optional(),
    /**
     * The columns the point reads of a table. The point sees only these,
     * the key columns it reads the table by, `id` and `created_at`: Caelo
     * hands it its rows with no other column and refuses a read that
     * filters or orders by one. A change of other columns only (a
     * translation's status) then reaches no page. Leave a table out to
     * read every column.
     */
    columns: z.record(ident, z.array(ident).min(1).max(32)).optional(),
    /**
     * #1970 — list resolve only: what the overlay of each kind of list unit
     * depends on, beyond the rows of its own list addresses (`byKey` with
     * `as: "address"`) and the plugin's settings: the tables of this
     * declaration and the operations of its `core` the overlay reads. A
     * page that shows a unit of that kind records only those; a kind left
     * out depends on everything the point declares. A plugin source's
     * overlay (`source/<name>`) usually reads its own translations only,
     * not the pages and placements the whole call's scope names.
     */
    units: z
      .object({
        source: unitReads.optional(),
        instance: unitReads.optional(),
        page: unitReads.optional(),
      })
      .strict()
      .optional(),
    /** The core operations the call asks (`ctx.cms.call`), and which pages their input names. */
    core: z
      .array(
        z
          .object({
            operation: z.string().min(1).max(100),
            pages: z.enum(["item", "group", "scope", "site"]).optional(),
          })
          .strict(),
      )
      .max(12)
      .optional(),
  })
  .strict();

/**
 * #1843, #1880 — what each render point reads, per point (see the file
 * comment). Caelo reads the declared rows once per chunk, on the render's
 * branch, and hands them to the call; every other read is refused.
 */
export const renderOwnRowsManifest = z
  .object(
    Object.fromEntries(
      Object.keys(RENDER_OWN_ROWS_POINTS).map((p) => [p, renderRowsSpec.optional()]),
    ) as Record<RenderOwnRowsPoint, z.ZodOptional<typeof renderRowsSpec>>,
  )
  .strict();

export type RenderOwnRowsManifest = Partial<Record<RenderOwnRowsPoint, RenderOwnRowsSpec>>;
export type RenderOwnRowsSpec = z.infer<typeof renderRowsSpec>;

/**
 * #1880 — the columns of `table` a point that declares `columns` for it
 * sees: those, the key columns it reads the table by (`byItem`,
 * `byLanguage`, `byValue`, `byKey`, a `distinct` read and its filter), and
 * the host's `id` and `created_at`. Null when the point sees every column.
 */
export function renderVisibleColumns(
  spec: RenderOwnRowsSpec,
  table: string,
): ReadonlySet<string> | null {
  const declared = spec.columns?.[table];
  if (declared === undefined) return null;
  const out = new Set<string>([...declared, "id", "created_at"]);
  for (const b of spec.byItem ?? []) {
    if (b.table !== table) continue;
    out.add(b.key);
    if (b.group !== undefined) out.add(b.group);
  }
  for (const b of spec.byLanguage ?? []) if (b.table === table) out.add(b.column);
  for (const b of spec.byValue ?? []) if (b.table === table) out.add(b.column);
  for (const b of spec.byKey ?? []) if (b.table === table) out.add(b.column);
  for (const d of spec.distinct ?? []) {
    if (d.table !== table) continue;
    out.add(d.column);
    for (const c of Object.keys(d.where ?? {})) out.add(c);
  }
  return out;
}

/** `row` with only the `visible` columns ({@link renderVisibleColumns}). */
export function renderVisibleRow<R extends Readonly<Record<string, unknown>>>(
  row: R,
  visible: ReadonlySet<string>,
): R {
  const out: Record<string, unknown> = {};
  for (const c of visible) if (Object.hasOwn(row, c)) out[c] = row[c];
  return out as R;
}

/**
 * The columns a storage filter names (equalities, `anyOf`, `orderBy`),
 * beside the paging words: a read of rows a point sees only some columns
 * of may name no other.
 */
export function renderFilterColumns(filter: Readonly<Record<string, unknown>>): string[] {
  const out = Object.keys(filter).filter((k) => !RESERVED.has(k));
  const anyOf = filter.anyOf;
  if (anyOf !== null && typeof anyOf === "object") out.push(...Object.keys(anyOf));
  if (typeof filter.orderBy === "string") out.push(filter.orderBy);
  return out;
}

/**
 * The key of one declared distinct read in {@link RenderOwnRows.distinct}:
 * `<table>.<column>`, and its `where` (keys sorted) when it has one, so a
 * read with another filter is never answered with these values.
 */
export function renderDistinctKey(d: {
  readonly table: string;
  readonly column: string;
  readonly where?: Readonly<Record<string, unknown>>;
}): string {
  const where = d.where && Object.keys(d.where).length > 0 ? `?${canonicalJson(d.where)}` : "";
  return `${d.table}.${d.column}${where}`;
}

/**
 * What one table's rows in a call cover: every row (`all`), or the rows
 * whose `column` holds one of `values`, or starts with `prefix`. A read the
 * cover cannot answer in full is refused ({@link renderRowsQuery}).
 */
export type RenderRowsCover =
  | { readonly all: true }
  | { readonly column: string; readonly values: readonly (string | number | boolean)[] }
  | { readonly column: string; readonly prefix: string };

/**
 * What a render call carries of the plugin's own rows, when its point
 * declares `renderOwnRows`: per table, the rows it declared for the chunk
 * (`ownRows`) and what they cover (`ownRowsCover`); per `<table>.<column>`,
 * the distinct values.
 */
export interface RenderOwnRows {
  readonly ownRows: Readonly<Record<string, readonly RenderRow[]>>;
  readonly distinct: Readonly<Record<string, readonly (string | number | boolean | null)[]>>;
  readonly ownRowsCover?: Readonly<Record<string, readonly RenderRowsCover[]>>;
  /**
   * Per table, its columns' kinds (`tables.<table>.columns`, the host's `id`
   * a uuid and `created_at` a timestamp): a filter compares a column as the
   * storage query does by its kind (a uuid in any case, a text exactly, a
   * jsonb column as JSON).
   */
  readonly ownRowsKinds?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/**
 * Whether each value a read names of `column` is one the call's covers of
 * that column answer for (a fixed value, or a prefix it starts with).
 */
function coveredValues(
  covering: readonly RenderRowsCover[],
  column: string,
  values: readonly unknown[],
  kind: string | undefined,
): boolean {
  const own = covering.filter((c) => !("all" in c) && c.column === column);
  const coverValues = own.flatMap((c) => ("values" in c ? c.values : []));
  const keyed =
    kind === undefined
      ? anyColumnValue(coverValues)
      : (
          (keys: Set<string | null>) => (v: unknown) =>
            keys.has(kindKey(kind, column, v, true))
        )(new Set(coverValues.map((c) => kindKey(kind, column, c, false))));
  const prefixes = own.flatMap((c) => ("prefix" in c ? [c.prefix] : []));
  return values.every(
    (v) => keyed(v) || (typeof v === "string" && prefixes.some((p) => v.startsWith(p))),
  );
}

/** The values a filter restricts `column` to, or null when it does not restrict it. */
function restrictedValues(
  filter: Readonly<Record<string, unknown>>,
  column: string,
): readonly unknown[] | null {
  const anyOf = anyOfLists(filter);
  if (anyOf && Object.hasOwn(anyOf, column)) return anyOf[column] as readonly unknown[];
  if (Object.hasOwn(filter, column)) return [filter[column]];
  return null;
}

/**
 * A filter's `anyOf`, each entry a list of values, as the storage query
 * takes it: a string there is no list of its characters but a mistake.
 */
function anyOfLists(
  filter: Readonly<Record<string, unknown>>,
): Readonly<Record<string, readonly unknown[]>> | undefined {
  const anyOf = filter.anyOf;
  if (anyOf === undefined || anyOf === null) return undefined;
  if (typeof anyOf !== "object" || Array.isArray(anyOf))
    throw new Error("list: anyOf maps columns to lists of values ({ column: [a, b] })");
  for (const [column, values] of Object.entries(anyOf))
    if (!Array.isArray(values))
      throw new Error(
        `list: anyOf.${column} must be a list of values ([${JSON.stringify(values)}]), not one value`,
      );
  return anyOf as Readonly<Record<string, readonly unknown[]>>;
}

const RESERVED = new Set(["limit", "orderBy", "orderDir", "since", "before", "anyOf", "afterId"]);

/**
 * Two timestamps compared to the microsecond, as PostgreSQL holds them:
 * `Date.parse` keeps milliseconds only, so the digits past them are compared
 * on their own (they do not depend on the time zone).
 */
function compareTimestamps(a: unknown, b: unknown): number {
  const ms = Date.parse(String(a)) - Date.parse(String(b));
  if (ms !== 0) return ms;
  const micro = (t: unknown) =>
    Number((/\.(\d+)/.exec(String(t))?.[1] ?? "").padEnd(6, "0").slice(3, 6));
  return micro(a) - micro(b);
}

/** An ISO timestamp with its zone, as a timestamptz column holds one. */
const TIMESTAMP_TEXT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)$/;

/**
 * Column kinds whose PostgreSQL text is the text a read names a value in
 * (a uuid or reference once lowercased): the only kinds a render may read
 * or follow by key (a timestamp or jsonb key has many spellings).
 */
export const RENDER_KEY_KINDS = /^(string|text|email|int|bool|uuid|ref:.+|enum:.+)$/;

/**
 * #1880 — a column's kind as the host stores it: the host's own `id` is a
 * uuid and `created_at` a timestamp on every table; the rest as declared.
 *
 * @param columns the table's declared columns (`tables.<table>.columns`)
 */
export function renderColumnKind(
  columns: Readonly<Record<string, unknown>> | undefined,
  column: string,
): unknown {
  if (column === "id") return "uuid";
  if (column === "created_at") return "timestamp";
  return columns?.[column];
}

/**
 * #1880 — a key value as a read, a recorded key and a changed row all
 * spell it, as PostgreSQL writes the column's text: a uuid or reference
 * lowercase, an integer without padding, a boolean `true`/`false`, any
 * other key kind as its text.
 *
 * @param kind the column's declared kind (`tables.<table>.columns.<column>`)
 */
export function renderKeyText(kind: unknown, value: unknown): string {
  const text = String(value);
  if (kind === "uuid" || (typeof kind === "string" && kind.startsWith("ref:")))
    return text.toLowerCase();
  // An integer or a boolean as its column's text writes it ("01" is 1,
  // "t" is true), whatever spelling the read used.
  if (kind === "int" && /^\s*[+-]?\d+\s*$/.test(text)) return BigInt(text.trim()).toString();
  if (kind === "bool") {
    const b = text.trim().toLowerCase();
    if (["t", "true", "y", "yes", "on", "1"].includes(b)) return "true";
    if (["f", "false", "n", "no", "off", "0"].includes(b)) return "false";
  }
  return text;
}

/** A uuid's text, in either case. */
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * #1880 — why `value` is no key of a `kind` column as a render may name it,
 * or null when it is one. A render names a key the way PostgreSQL writes
 * the column's text, give or take a uuid's case: the key a page records is
 * then the key a changed row names. Other spellings the column would take
 * (a braced or unhyphenated uuid, `0x10`, `1_000` or `01`, `yes` or `t`)
 * read the row but are recorded under a key no change names, so they are
 * refused: a hyphenated uuid, an integer as a number or as `-?(0|[1-9]\d*)`,
 * a boolean as one or as `"true"`/`"false"`. `null` names `IS NULL`.
 *
 * @param kind the column's kind ({@link renderColumnKind})
 */
export function renderKeySpellingError(kind: unknown, value: unknown): string | null {
  if (value === null) return null;
  if (kind === "uuid" || (typeof kind === "string" && kind.startsWith("ref:")))
    return typeof value === "string" && UUID_TEXT.test(value)
      ? null
      : `${JSON.stringify(value)} is no uuid as PostgreSQL writes one (8-4-4-4-12 hexadecimal digits with hyphens)`;
  if (kind === "int")
    return (typeof value === "number" && Number.isSafeInteger(value)) ||
      (typeof value === "string" && /^-?(0|[1-9]\d*)$/.test(value))
      ? null
      : `${JSON.stringify(value)} is no integer as PostgreSQL writes one (digits, a leading minus, no padding)`;
  if (kind === "bool")
    return typeof value === "boolean" || value === "true" || value === "false"
      ? null
      : `${JSON.stringify(value)} is no boolean as PostgreSQL writes one (true or false)`;
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? null
    : `${JSON.stringify(value)} is no key (a text, number or boolean)`;
}

/** A JSON value with its object keys sorted: equal JSON values give equal text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/**
 * Whether a filter value equals a column value as the storage query
 * compares them: null as `IS NULL`, objects and arrays as JSON values
 * (jsonb equality), the rest by value or by their text (a uuid, a number
 * given as text).
 */
function sameValue(filterValue: unknown, columnValue: unknown): boolean {
  if (filterValue === columnValue) return true;
  // A null filter is `IS NULL`; a null column equals nothing else (the text
  // "null" included).
  const filterNull = filterValue === null || filterValue === undefined;
  const columnNull = columnValue === null || columnValue === undefined;
  if (filterNull || columnNull) return filterNull && columnNull;
  // An integer or boolean column (its row value a number or a boolean)
  // compares a filter by value, as PostgreSQL casts it ("01" is 1, "yes"
  // is true).
  if (typeof columnValue === "number")
    return renderKeyText("int", filterValue) === renderKeyText("int", columnValue);
  if (typeof columnValue === "boolean")
    return renderKeyText("bool", filterValue) === renderKeyText("bool", columnValue);
  // A timestamp equals itself in any spelling of its zone, as a
  // timestamptz column compares it (to the microsecond).
  if (
    typeof filterValue === "string" &&
    typeof columnValue === "string" &&
    TIMESTAMP_TEXT.test(filterValue) &&
    TIMESTAMP_TEXT.test(columnValue)
  )
    return compareTimestamps(filterValue, columnValue) === 0;
  // A uuid equals itself in any case, as a uuid column compares it.
  if (
    typeof filterValue === "string" &&
    typeof columnValue === "string" &&
    UUID_TEXT.test(filterValue) &&
    UUID_TEXT.test(columnValue)
  )
    return filterValue.toLowerCase() === columnValue.toLowerCase();
  if (
    (filterValue !== null && typeof filterValue === "object") ||
    (columnValue !== null && typeof columnValue === "object")
  )
    return canonicalJson(filterValue) === canonicalJson(columnValue);
  return String(filterValue) === String(columnValue);
}

/** A timestamp's instant to the microsecond (equal keys: `compareTimestamps` 0). */
function instantKey(text: string): string {
  const ms = Date.parse(text);
  // An unparsable one equals only itself, as `sameValue` compares it.
  if (Number.isNaN(ms)) return `text:${text}`;
  return `${ms}.${(/\.(\d+)/.exec(text)?.[1] ?? "").padEnd(6, "0").slice(3, 6)}`;
}

/**
 * `columnValue => filterValues.some((f) => sameValue(f, columnValue))` with
 * one lookup per call: a read names hundreds of keys of thousands of rows
 * (a preview composes every page's address), so comparing every pair grew
 * with the site twice over.
 */
function anyFilterValue(filterValues: readonly unknown[]): (columnValue: unknown) => boolean {
  let nulls = false;
  const ints = new Set<string>();
  const bools = new Set<string>();
  const jsons = new Set<string>();
  const stamps = new Set<string>();
  const uuids = new Set<string>();
  const texts = new Set<string>();
  for (const f of filterValues) {
    if (f === null || f === undefined) {
      nulls = true;
      continue;
    }
    if (typeof f === "object") {
      jsons.add(canonicalJson(f));
      continue;
    }
    ints.add(renderKeyText("int", f));
    bools.add(renderKeyText("bool", f));
    texts.add(String(f));
    if (typeof f !== "string") continue;
    if (TIMESTAMP_TEXT.test(f)) stamps.add(instantKey(f));
    else if (UUID_TEXT.test(f)) uuids.add(f.toLowerCase());
  }
  return (c) => {
    if (c === null || c === undefined) return nulls;
    if (typeof c === "number") return ints.has(renderKeyText("int", c));
    if (typeof c === "boolean") return bools.has(renderKeyText("bool", c));
    if (typeof c === "object") return jsons.has(canonicalJson(c));
    if (typeof c !== "string") return texts.has(String(c));
    if (TIMESTAMP_TEXT.test(c)) return stamps.has(instantKey(c));
    if (UUID_TEXT.test(c)) return uuids.has(c.toLowerCase());
    return texts.has(c);
  };
}

/**
 * `filterValue => columnValues.some((c) => sameValue(filterValue, c))` with
 * one lookup per call (a cover's keys asked about a read's keys).
 */
function anyColumnValue(columnValues: readonly unknown[]): (filterValue: unknown) => boolean {
  let nulls = false;
  const ints = new Set<string>();
  const bools = new Set<string>();
  const jsons = new Set<string>();
  const stamps = new Set<string>();
  const uuids = new Set<string>();
  const texts = new Set<string>();
  for (const c of columnValues) {
    if (c === null || c === undefined) nulls = true;
    else if (typeof c === "number") ints.add(renderKeyText("int", c));
    else if (typeof c === "boolean") bools.add(renderKeyText("bool", c));
    else if (typeof c === "object") jsons.add(canonicalJson(c));
    else if (typeof c !== "string") texts.add(String(c));
    else if (TIMESTAMP_TEXT.test(c)) stamps.add(instantKey(c));
    else if (UUID_TEXT.test(c)) uuids.add(c.toLowerCase());
    else texts.add(c);
  }
  return (f) => {
    if (f === null || f === undefined) return nulls;
    if (ints.size > 0 && ints.has(renderKeyText("int", f))) return true;
    if (bools.size > 0 && bools.has(renderKeyText("bool", f))) return true;
    if (typeof f === "object") return jsons.has(canonicalJson(f));
    if (typeof f === "string" && TIMESTAMP_TEXT.test(f)) return stamps.has(instantKey(f));
    if (typeof f === "string" && UUID_TEXT.test(f)) return uuids.has(f.toLowerCase());
    return texts.has(String(f));
  };
}

/**
 * #1880 — a value of a column of `kind` as the storage query compares it,
 * or null for SQL NULL: a uuid or reference in any case, an integer or a
 * boolean by value, a timestamp by its instant, a jsonb value as JSON (a
 * filter's text read as JSON, as the query binds it), anything else by its
 * text, exactly.
 *
 * @param filter whether `value` is a filter's (read as the query binds it) or a row's
 */
function kindKey(kind: string, column: string, value: unknown, filter: boolean): string | null {
  if (value === null || value === undefined) return null;
  if (kind === "jsonb") {
    if (!filter || typeof value !== "string") return canonicalJson(value);
    try {
      return canonicalJson(JSON.parse(value));
    } catch {
      throw new Error(
        `list: ${JSON.stringify(value)} is no JSON value for the jsonb column "${column}"`,
      );
    }
  }
  if (kind === "uuid" || kind.startsWith("ref:")) return String(value).toLowerCase();
  if (kind === "int" || kind === "bool") return renderKeyText(kind, value);
  if (kind === "timestamp" || kind === "timestamp_nullable") {
    const text = String(value);
    return TIMESTAMP_TEXT.test(text) ? instantKey(text) : text;
  }
  if (typeof value === "object") return canonicalJson(value);
  return String(value);
}

/**
 * A predicate for the rows a storage filter matches (equality, `anyOf`,
 * `since`/`before`). With the columns' kinds a column compares as the
 * storage query compares it ({@link kindKey}); without, by the shape of the
 * values ({@link sameValue}).
 */
function matcher(
  filter: Readonly<Record<string, unknown>>,
  kinds: Readonly<Record<string, string>> = {},
): (row: RenderRow) => boolean {
  const kindOf = (col: string): string | undefined =>
    Object.hasOwn(kinds, col) ? kinds[col] : undefined;
  const anyOf = Object.entries(anyOfLists(filter) ?? {}).map(([col, values]) => {
    const kind = kindOf(col);
    if (kind === "jsonb")
      throw new Error(`list: anyOf cannot match the jsonb column "${col}", as the storage query`);
    if (kind === undefined) return [col, anyFilterValue(values)] as const;
    const keys = new Set(values.map((v) => kindKey(kind, col, v, true)));
    return [col, (c: unknown) => keys.has(kindKey(kind, col, c, false))] as const;
  });
  const equal = Object.entries(filter)
    .filter(([k]) => !RESERVED.has(k))
    .map(([k, v]) => {
      const kind = kindOf(k);
      if (kind === undefined) return (row: RenderRow) => sameValue(v, row[k]);
      const key = kindKey(kind, k, v, true);
      return (row: RenderRow) => kindKey(kind, k, row[k], false) === key;
    });
  return (row) => {
    for (const [col, has] of anyOf) if (!has(row[col])) return false;
    // Strictly after, as the storage query reads it (`created_at > since`).
    if (Object.hasOwn(filter, "since") && compareTimestamps(row.created_at, filter.since) <= 0)
      return false;
    if (Object.hasOwn(filter, "before") && compareTimestamps(row.created_at, filter.before) >= 0)
      return false;
    for (const same of equal) if (!same(row)) return false;
    return true;
  };
}

/**
 * Two column values as PostgreSQL orders them: numbers and booleans by
 * value, text and timestamps (ISO strings) by their text, null after every
 * value (so first when descending, as `ORDER BY … DESC` puts it).
 */
function compareColumn(x: unknown, y: unknown): number {
  const xNull = x === null || x === undefined;
  const yNull = y === null || y === undefined;
  if (xNull || yNull) return xNull === yNull ? 0 : xNull ? 1 : -1;
  if (typeof x === "number" && typeof y === "number") return x - y;
  if (typeof x === "boolean" && typeof y === "boolean") return Number(x) - Number(y);
  const a = String(x);
  const b = String(y);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rows one `list` returns without a `limit` (storage-ops.ts `parseListFilter`). */
const LIST_DEFAULT_LIMIT = 100;

/**
 * `rows` ordered and paged as `list` orders and pages a filter: `orderBy`
 * descending unless `orderDir` says `asc` (the storage default), and
 * `afterId` as a boundary (`id > afterId`, whether or not that row is still
 * there). Without `orderBy` the database promises no order; by id here.
 */
function ordered(rows: RenderRow[], filter: Readonly<Record<string, unknown>>): RenderRow[] {
  const ordering = typeof filter.orderBy === "string";
  if (typeof filter.afterId === "string" && (filter.orderBy !== "id" || filter.orderDir !== "asc"))
    throw new Error('list: afterId pages by id — pass orderBy: "id" and orderDir: "asc" with it');
  const by = ordering ? (filter.orderBy as string) : "id";
  const dir = ordering && filter.orderDir !== "asc" ? -1 : 1;
  const after = typeof filter.afterId === "string" ? filter.afterId.toLowerCase() : null;
  const out = rows
    .filter((r) => after === null || String(r.id).toLowerCase() > after)
    .sort((a, b) => compareColumn(a[by], b[by]) * dir || (String(a.id) < String(b.id) ? -1 : 1));
  // 100 rows unless `limit` says otherwise, the storage default (`readAll`
  // reads every row).
  const limit = typeof filter.limit === "number" ? filter.limit : LIST_DEFAULT_LIMIT;
  return out.slice(0, limit);
}

/**
 * #1880 — the plugin's storage handle for a render call that declares its
 * reads: a read of a table the call's rows cover is answered from them
 * (`list`, `readAll`, `readByKeys`, `distinct` over the covered rows); a read
 * they cannot answer in full is refused with the next step, never answered
 * with fewer rows; a table the call did not receive goes to the real handle,
 * which refuses it unless the point declares it in `byKey`. Without
 * `args.ownRows` (a tool, a worker, an undeclared point) it is `q` itself.
 *
 * @param q the plugin's storage handle (`ctx.adminQuery`)
 * @param args the render call's arguments
 */
export function renderRowsQuery(q: PluginAdminQuery, args: unknown): PluginAdminQuery {
  const own = (args as Partial<RenderOwnRows> | null)?.ownRows;
  if (own === undefined) return q;
  const cover = (args as Partial<RenderOwnRows>).ownRowsCover ?? {};
  const distinctOf = (args as Partial<RenderOwnRows>).distinct;
  const kindsOf = (args as Partial<RenderOwnRows>).ownRowsKinds ?? {};
  // A table named like an Object property (`constructor`) is no row list.
  const ownOf = <V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined =>
    record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
  const answer = (method: string, table: string, filter: Readonly<Record<string, unknown>>) => {
    const rows = ownOf(own, table);
    if (rows === undefined) return null;
    // Rows without what they cover answer nothing: a partial table must
    // never pass for the whole one (the host sends a cover with every table).
    const covering = ownOf(cover, table) ?? [];
    // Answered when the rows cover the whole table, or when the read names
    // values of a column and each of them is covered by one of the call's
    // covers of that column (two fixed keys of one column are two covers).
    const answered =
      covering.some((c) => "all" in c) ||
      [...new Set(covering.flatMap((c) => ("all" in c ? [] : [c.column])))].some((column) => {
        const values = restrictedValues(filter, column);
        const kinds = ownOf(kindsOf, table);
        return (
          values !== null &&
          coveredValues(covering, column, values, kinds ? ownOf(kinds, column) : undefined)
        );
      });
    if (!answered) {
      throw new Error(
        `${method}("${table}"): this render call received only the ${table} rows its renderOwnRows declaration names (${covering
          .map((c) =>
            "all" in c
              ? "all"
              : "prefix" in c
                ? `${c.column} starting with "${c.prefix}"`
                : `${c.column} in the call's keys`,
          )
          .join(
            ", ",
          )}) — read by those keys, or declare the rows this read needs in renderOwnRows (docs/content-feed.md "Own rows with a render chunk")`,
      );
    }
    // A column the rows do not carry (the point sees only the columns it
    // declares) would match nothing here and something in the database:
    // refused, as the storage handle refuses it.
    const sample = rows[0];
    if (sample !== undefined)
      for (const c of renderFilterColumns(filter))
        if (!Object.hasOwn(sample, c))
          throw new Error(
            `${method}("${table}"): this render call sees no "${c}" of ${table} — its renderOwnRows declaration's columns leave it out; add it to columns.${table}, or filter by a column the point reads`,
          );
    return rows.filter(matcher(filter, ownOf(kindsOf, table) ?? {}));
  };
  return new Proxy(q, {
    get(target, prop, receiver) {
      if (prop === "list")
        return async (table: string, filter: PluginQueryFilter = {}) => {
          const f = filter as Record<string, unknown>;
          const rows = answer("list", table, f);
          return rows === null ? target.list(table, filter) : ordered(rows, f);
        };
      if (prop === "readAll")
        return async (table: string, filter: PluginQueryFilter = {}) =>
          answer("readAll", table, filter as Record<string, unknown>) ??
          target.readAll(table, filter as never);
      if (prop === "readByKeys")
        return async (
          table: string,
          column: string,
          values: readonly (string | number | boolean)[],
        ) =>
          answer("readByKeys", table, { anyOf: { [column]: [...values] } }) ??
          target.readByKeys(table, column, values);
      if (prop === "distinct")
        return async (table: string, column: string, filter: PluginQueryFilter = {}) => {
          // A declared distinct read came with the call (`args.distinct`).
          const declared = ownOf(
            distinctOf,
            renderDistinctKey({ table, column, where: filter as Record<string, unknown> }),
          );
          if (declared !== undefined) return [...declared];
          const rows = answer("distinct", table, filter as Record<string, unknown>);
          if (rows === null) return target.distinct(table, column, filter as never);
          return [...new Set(rows.map((r) => r[column] as string | number | boolean | null))];
        };
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** The manifest fields that say which render points a plugin answers. */
interface AnsweringManifest {
  readonly renderOwnRows?: RenderOwnRowsManifest;
  readonly hasDeferrals?: boolean;
  readonly listSources?: ReadonlyArray<object>;
  readonly contributes?: ReadonlyArray<string>;
  readonly hasContentVariants?: boolean;
  readonly hasLinkResolve?: boolean;
  readonly hasListResolve?: boolean;
  readonly hasShareImages?: boolean;
  readonly hasStructuredData?: boolean;
  readonly hasSitemapEntries?: boolean;
  readonly urlContributions?: ReadonlyArray<object>;
}

/** Whether the manifest announces `point` (a declaration for a point nobody calls is a mistake). */
function answers(m: AnsweringManifest, point: RenderOwnRowsPoint): boolean {
  switch (point) {
    case "deferrals":
      return m.hasDeferrals === true;
    case "listSources":
      // Code sources only: a declared source (`from`) is read by core.
      return (m.listSources ?? []).some((s) => !("from" in s));
    case "contributions":
      return (m.contributes ?? []).length > 0;
    case "contentVariants":
      return m.hasContentVariants === true;
    case "linkResolve":
      return m.hasLinkResolve === true;
    case "listResolve":
      return m.hasListResolve === true;
    case "shareImages":
      return m.hasShareImages === true;
    case "structuredData":
      return m.hasStructuredData === true;
    case "sitemapEntries":
      return m.hasSitemapEntries === true;
    case "urlAnnotations":
      return (m.urlContributions ?? []).length > 0;
  }
}

/**
 * #1843, #1880 — `renderOwnRows` names points the plugin answers, its own
 * tables and their declared columns, and core reads from
 * {@link RENDER_CORE_OPERATIONS} with a relation they allow.
 *
 * @param own the plugin's tables and their columns (`tables.<name>.columns`)
 */
export function checkRenderOwnRows(
  m: AnsweringManifest,
  own: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  issueAt: (path: readonly (string | number)[], message: string) => void,
  /** Each table's index column lists: a column read by key must lead one. */
  indexes: Readonly<Record<string, readonly (readonly string[])[]>> = {},
): void {
  for (const [p, spec] of Object.entries(m.renderOwnRows ?? {})) {
    const point = p as RenderOwnRowsPoint;
    if (spec === undefined) continue;
    const at = (...rest: (string | number)[]) => ["renderOwnRows", point, ...rest];
    if (!answers(m, point))
      issueAt(at(), `renderOwnRows.${point} names a render point the plugin does not answer`);
    const column = (table: string, col: string, path: (string | number)[]) => {
      const t = own[table];
      if (!t) issueAt(path, `renderOwnRows names "${table}", which tables does not declare`);
      // `id` and `created_at` are the host's, on every table.
      else if (col !== "id" && col !== "created_at" && !(col in t))
        issueAt(
          path,
          `renderOwnRows names "${table}.${col}", which tables.${table} does not declare`,
        );
    };
    // A column read or followed by key compares as text (the keys a page
    // records and a changed row names are text).
    const keyKind = (table: string, col: string, path: (string | number)[]) => {
      const kind = renderColumnKind(own[table], col);
      if (kind !== undefined && (typeof kind !== "string" || !RENDER_KEY_KINDS.test(kind)))
        issueAt(
          path,
          `renderOwnRows reads "${table}" by ${col}, a ${typeof kind === "string" ? kind : "list"} column: a render reads by text, number, boolean, uuid, reference or enum columns only — key the rows by one of those`,
        );
    };
    for (const [j, b] of (spec.byItem ?? []).entries()) {
      keyKind(b.table, b.key, at("byItem", j));
      if (b.group !== undefined) keyKind(b.table, b.group, at("byItem", j));
      // The rows are read by the call's items, page and module ids: a
      // column of another kind could not hold one (the read would fail).
      const itemKind = renderColumnKind(own[b.table], b.key);
      if (
        itemKind !== undefined &&
        !(typeof itemKind === "string" && /^(uuid|ref:.+|string|text)$/.test(itemKind))
      )
        issueAt(
          at("byItem", j),
          `renderOwnRows reads "${b.table}" by the item in ${b.key}, a ${typeof itemKind === "string" ? itemKind : "list"} column: an item is a page or module id — key the rows by a uuid, reference or text column`,
        );
    }
    for (const [j, b] of (spec.byLanguage ?? []).entries())
      keyKind(b.table, b.column, at("byLanguage", j));
    for (const [j, b] of (spec.byValue ?? []).entries())
      keyKind(b.table, b.column, at("byValue", j));
    for (const [j, b] of (spec.byKey ?? []).entries()) keyKind(b.table, b.column, at("byKey", j));
    const pagePoint = RENDER_OWN_ROWS_POINTS[point] === "pages";
    // A read by key runs on every render: its column leads an index, as the
    // storage handle requires (docs/plugin-indexes.md).
    const leads = (table: string, col: string, path: (string | number)[]) => {
      if (col === "id" || own[table] === undefined) return;
      // A `ref:` column is indexed by the host itself.
      const spec = own[table]?.[col];
      if (typeof spec === "string" && spec.startsWith("ref:")) return;
      if (!(indexes[table] ?? []).some((cols) => cols[0] === col))
        issueAt(
          path,
          `renderOwnRows reads "${table}" by ${col}, which leads no index of it — add tables.${table}.indexes: [["${col}"]]`,
        );
    };
    for (const [j, b] of (spec.byItem ?? []).entries()) {
      column(b.table, b.key, at("byItem", j));
      leads(b.table, b.key, at("byItem", j));
      if (b.group !== undefined) {
        column(b.table, b.group, at("byItem", j, "group"));
        leads(b.table, b.group, at("byItem", j, "group"));
      }
    }
    for (const [j, b] of (spec.byLanguage ?? []).entries()) {
      column(b.table, b.column, at("byLanguage", j));
      leads(b.table, b.column, at("byLanguage", j));
      // Only content variants are asked with the pages' languages at hand
      // (core resolves them for its links first); any other point could not
      // be answered, so it is refused here rather than at every render.
      if (point !== "contentVariants")
        issueAt(
          at("byLanguage", j),
          `renderOwnRows.${point}: byLanguage is read for contentVariants only, the point Caelo asks with each page's language — key the rows to the page (byItem) or read the table whole (tables) here`,
        );
      // The rows are read by the pages' language codes ("de", "pt-BR"): a
      // number, boolean or uuid column could not hold one (the read would
      // fail at every render). A kind no key takes is refused above.
      const langKind = renderColumnKind(own[b.table], b.column);
      if (
        typeof langKind === "string" &&
        RENDER_KEY_KINDS.test(langKind) &&
        !/^(string|text|enum:.+)$/.test(langKind)
      )
        issueAt(
          at("byLanguage", j),
          `renderOwnRows reads "${b.table}" by the page's language in ${b.column}, a ${langKind} column: a language is a code such as "de" — key the rows by a string, text or enum column`,
        );
    }
    // A fixed key is read by its column's index, unless the table is read
    // whole or scanned for a key prefix anyway (then it is answered from those rows).
    const scannedTables = new Set([
      ...(spec.tables ?? []),
      ...(spec.byValue ?? []).flatMap((v) => (v.prefix !== undefined ? [v.table] : [])),
    ]);
    for (const [j, b] of (spec.byValue ?? []).entries()) {
      column(b.table, b.column, at("byValue", j));
      if (b.equals !== undefined && !scannedTables.has(b.table))
        leads(b.table, b.column, at("byValue", j));
      // A fixed key as the column's text writes it: the key its pages record
      // is the one a change of its row names.
      const kind = renderColumnKind(own[b.table], b.column);
      // A prefix is a text's: an integer, boolean or uuid column has none a
      // row's value starts with as the read and the drain compare it.
      if (
        b.prefix !== undefined &&
        !(typeof kind === "string" && /^(string|text|email|enum:.+)$/.test(kind))
      )
        issueAt(
          at("byValue", j),
          `renderOwnRows reads "${b.table}.${b.column}" by the prefix "${b.prefix}", a ${typeof kind === "string" ? kind : "host"} column: a prefix is read of a text column only — name its keys (equals) instead`,
        );
      for (const [k, value] of (b.equals ?? []).entries()) {
        const wrong = renderKeySpellingError(kind, value);
        if (wrong !== null)
          issueAt(
            at("byValue", j, "equals", k),
            `renderOwnRows reads "${b.table}.${b.column}" = ${wrong} — name the key as the column holds it`,
          );
      }
    }
    for (const [j, t] of (spec.tables ?? []).entries()) column(t, "id", at("tables", j));
    for (const [j, d] of (spec.distinct ?? []).entries()) {
      column(d.table, d.column, at("distinct", j));
      // The host's own columns are no declared column the storage handle
      // lists distinct values of (and every row's id is distinct anyway).
      if (d.column === "id" || d.column === "created_at")
        issueAt(
          at("distinct", j),
          `renderOwnRows reads the distinct values of "${d.table}.${d.column}", a column of the host's: read the distinct values of a column tables.${d.table} declares`,
        );
      // The storage handle lists distinct values of scalar columns only.
      const distinctKind = renderColumnKind(own[d.table], d.column);
      if (
        distinctKind !== undefined &&
        (typeof distinctKind !== "string" || distinctKind === "jsonb")
      )
        issueAt(
          at("distinct", j),
          `renderOwnRows reads the distinct values of "${d.table}.${d.column}", a ${typeof distinctKind === "string" ? distinctKind : "list"} column, which has none to list — read a scalar column`,
        );
      const where = Object.keys(d.where ?? {});
      for (const c of where) column(d.table, c, at("distinct", j, "where"));
      // A filtered distinct read is driven by an index one of its filter
      // columns leads (the storage handle holds it to that).
      if (
        where.length > 0 &&
        own[d.table] !== undefined &&
        !where.some((c) => {
          // A `ref:` column is indexed by the host itself.
          const kind = own[d.table]?.[c];
          if (c === "id" || (typeof kind === "string" && kind.startsWith("ref:"))) return true;
          return (indexes[d.table] ?? []).some((cols) => cols[0] === c);
        })
      )
        issueAt(
          at("distinct", j, "where"),
          `renderOwnRows reads the values of "${d.table}.${d.column}" where ${where.join(", ")}, none of which leads an index of it — add tables.${d.table}.indexes: [["${where[0]}"]]`,
        );
    }
    for (const [j, b] of (spec.byKey ?? []).entries()) {
      column(b.table, b.column, at("byKey", j));
      // The call reads these rows itself, by the column and whatever else
      // it filters on (the storage handle holds each read to an index then);
      // a column in no index at all could never be read that way.
      const spec = own[b.table]?.[b.column];
      const refColumn = typeof spec === "string" && spec.startsWith("ref:");
      if (
        b.column !== "id" &&
        own[b.table] !== undefined &&
        !refColumn &&
        !(indexes[b.table] ?? []).some((cols) => cols.includes(b.column))
      )
        issueAt(
          at("byKey", j),
          `renderOwnRows reads "${b.table}" by ${b.column}, which is in no index of it — add it to tables.${b.table}.indexes`,
        );
    }
    const read = new Set([
      ...(spec.byItem ?? []).map((b) => b.table),
      ...(spec.byLanguage ?? []).map((b) => b.table),
      ...(spec.byValue ?? []).map((b) => b.table),
      ...(spec.tables ?? []),
      ...(spec.distinct ?? []).map((d) => d.table),
      ...(spec.byKey ?? []).map((b) => b.table),
    ]);
    for (const [table, cols] of Object.entries(spec.columns ?? {})) {
      if (!read.has(table))
        issueAt(
          at("columns", table),
          `renderOwnRows.${point}.columns names "${table}", which the point does not read`,
        );
      for (const c of cols) column(table, c, at("columns", table));
    }
    const hasGroup = (spec.byItem ?? []).some((b) => b.group !== undefined);
    for (const [j, c] of (spec.core ?? []).entries()) {
      const allowed = (
        RENDER_CORE_OPERATIONS as Readonly<Record<string, readonly RenderCorePages[]>>
      )[c.operation];
      if (allowed === undefined) {
        issueAt(
          at("core", j, "operation"),
          `"${c.operation}" is no core read a render point may declare (it may: ${Object.keys(RENDER_CORE_OPERATIONS).join(", ")})`,
        );
        continue;
      }
      const pages = c.pages ?? (allowed.length === 1 ? allowed[0] : undefined);
      if (pages === undefined || !allowed.includes(pages))
        issueAt(
          at("core", j, "pages"),
          `${c.operation} takes pages: ${allowed.map((a) => `"${a}"`).join(" or ")}`,
        );
      else if (pages === "scope" && point !== "listResolve")
        issueAt(
          at("core", j, "pages"),
          `pages: "scope" is list resolve's: other points name "item", "group" or "site"`,
        );
      else if (pages === "group" && !hasGroup)
        issueAt(
          at("core", j, "pages"),
          `pages: "group" needs a byItem with a group column: the group is what its rows name`,
        );
      else if (pages !== "site" && pages !== "scope" && !pagePoint)
        issueAt(at("core", j, "pages"), `renderOwnRows.${point} is asked about no page`);
    }
    // #1970 — what each kind of list unit's overlay reads is a part of
    // what the point declares.
    if (spec.units !== undefined) {
      if (point !== "listResolve")
        issueAt(
          at("units"),
          `renderOwnRows.${point}.units is list resolve's: only its overlays are of list units`,
        );
      const read = renderReadTables(spec);
      const asked = new Set((spec.core ?? []).map((c) => c.operation));
      for (const kind of LIST_UNIT_KINDS) {
        const u = spec.units[kind];
        if (u === undefined) continue;
        for (const [j, t] of (u.tables ?? []).entries())
          if (!read.has(t))
            issueAt(
              at("units", kind, "tables", j),
              `renderOwnRows.${point}.units.${kind} names "${t}", which the point reads by no row but its list addresses — name a table it reads whole, by item, by language, by value or by key`,
            );
        for (const [j, op] of (u.core ?? []).entries())
          if (!asked.has(op))
            issueAt(
              at("units", kind, "core", j),
              `renderOwnRows.${point}.units.${kind} names "${op}", which renderOwnRows.${point}.core does not declare`,
            );
      }
    }
  }
}

/**
 * #1970 — the tables a point reads beyond its list addresses: whole, by
 * item, by language, by value, by key (not `as: "address"`) and for their
 * distinct values.
 */
export function renderReadTables(spec: RenderOwnRowsSpec): ReadonlySet<string> {
  return new Set([
    ...(spec.byItem ?? []).map((b) => b.table),
    ...(spec.byLanguage ?? []).map((b) => b.table),
    ...(spec.byValue ?? []).map((b) => b.table),
    ...(spec.tables ?? []),
    ...(spec.distinct ?? []).map((d) => d.table),
    ...(spec.byKey ?? []).filter((b) => b.as !== "address").map((b) => b.table),
  ]);
}

/** The page relation of a declared core read (its `pages`, or the one relation its operation allows). */
export function renderCorePages(c: {
  readonly operation: string;
  readonly pages?: RenderCorePages;
}): RenderCorePages | undefined {
  const allowed = (RENDER_CORE_OPERATIONS as Readonly<Record<string, readonly RenderCorePages[]>>)[
    c.operation
  ];
  return c.pages ?? (allowed?.length === 1 ? allowed[0] : undefined);
}

/**
 * #1880 — what a declared render call adds to its point's arguments, for
 * the point's own argument schema: `z.object({ pageIds, ...renderOwnRowsArgs }).strict()`.
 */
export const renderOwnRowsArgs = {
  ownRows: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).optional(),
  distinct: z
    .record(z.string(), z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
    .optional(),
  ownRowsCover: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).optional(),
  ownRowsKinds: z.record(z.string(), z.record(z.string(), z.string())).optional(),
};
