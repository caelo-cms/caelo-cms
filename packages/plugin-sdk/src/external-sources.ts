// SPDX-License-Identifier: MPL-2.0

/**
 * External data sources (#1990, docs/plugin-external-sources.md).
 *
 * With the `external_data` grant a plugin declares documents on the public
 * web that Caelo keeps one of its tables equal to: a changelog in a public
 * repository, a price list, an event calendar. The work is split so that
 * plugin code never reaches the network (CLAUDE.md §2: one sandbox, no net):
 *
 * - **Caelo fetches.** On the source's schedule, or when a person asks, the
 *   host requests the declared `https` address through its SSRF guard, up to
 *   the declared size, and compares the document with the last one it
 *   applied. An unchanged document ends the run there.
 * - **The plugin reads the format.** For a changed document the host calls
 *   the source's `operation` with the document on `ctx.source`. In that call
 *   the plugin has its configuration and the document and nothing else: no
 *   storage handle, no core content, no AI, no mail. It answers
 *   {@link ExternalSourceAnswer}: the rows the document stands for.
 * - **Caelo checks and applies.** The host checks every row against the
 *   table's declaration, refuses a repeated key and more rows than declared,
 *   compares the rows with the table and writes the new, changed and gone
 *   ones in one transaction; an unchanged row is not touched. A result that
 *   is empty or would remove more than half of the stored rows is held until
 *   a person confirms or discards it.
 *
 * The rows reach visitors the way the table's direction says, like any row
 * of the plugin (docs/plugin-tables.md): a table without a draft within
 * minutes, through the plugin-data build; a table with a draft with the
 * next Stage and Publish live.
 */

import { z } from "zod";
import {
  columnKind,
  normalizeTableIndexes,
  type PluginTables,
  tableDirectionKind,
} from "./tables.js";

/** Most sources one plugin declares. */
export const MAX_EXTERNAL_SOURCES = 4;

/** The largest document a source may ask for, in bytes (8 MiB). */
export const EXTERNAL_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

/** The most rows one source may fill its table with. */
export const EXTERNAL_SOURCE_MAX_ROWS = 20_000;

/**
 * The most bytes a source operation's answer may take as JSON (16 MiB):
 * the rows of the largest document, with their column names repeated.
 */
export const EXTERNAL_SOURCE_ANSWER_MAX_BYTES = 16 * 1024 * 1024;

/** A source's schedule fetches at most this often. */
export const EXTERNAL_SOURCE_MIN_INTERVAL_MINUTES = 15;

/**
 * From this many stored rows on, a result that would remove more than half
 * of them is held for a person ({@link EXTERNAL_SOURCE_HOLD_SHARE}). Below
 * it a table is too small for a share to mean anything; an empty result is
 * held at any size.
 */
export const EXTERNAL_SOURCE_HOLD_MIN_ROWS = 20;

/** The share of the stored rows a result may remove without being held. */
export const EXTERNAL_SOURCE_HOLD_SHARE = 0.5;

const identifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);

/** How the document relates to the table. */
export const EXTERNAL_SOURCE_MODES = ["mirror", "append"] as const;
export type ExternalSourceMode = (typeof EXTERNAL_SOURCE_MODES)[number];

/** Manifest form of one external source. */
export const pluginExternalSource = z
  .object({
    /** The source's name inside the plugin, as panels, tools and health show it. */
    name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "a snake_case name of at most 40 characters"),
    /** What the source is, for the Owner who approves it. */
    description: z.string().min(1).max(300),
    /**
     * The address Caelo fetches: `https`, a host name (no IP address), the
     * default port, no credentials, written as a URL parser prints it. The
     * Owner approves this exact address; a redirect is not followed.
     */
    url: z.string().min(1).max(2000),
    /**
     * When Caelo fetches on its own: a cron expression in croner's syntax
     * (5 fields, or a nickname such as `@hourly`), at most every
     * {@link EXTERNAL_SOURCE_MIN_INTERVAL_MINUTES} minutes. It runs on the
     * scheduler tick, so it starts up to one tick after the minute named.
     */
    schedule: z.string().min(1).max(120),
    /** The largest document accepted, in bytes; a larger answer fails the run. */
    maxBytes: z.number().int().min(1024).max(EXTERNAL_SOURCE_MAX_BYTES),
    /** The operation that turns the document into rows; it must be in `operations`. */
    operation: z.string().min(1).max(120),
    /** The table Caelo keeps equal to the result; only this source writes it. */
    fills: identifier,
    /** The column that names a row across fetches (a stable id of the entry). */
    key: identifier,
    /**
     * `mirror`: the document is the whole stock, so a row it no longer
     * names is removed. `append`: rows are added and changed, never removed
     * (a feed that only carries its latest entries).
     */
    mode: z.enum(EXTERNAL_SOURCE_MODES),
    /** The most rows a result may carry; a larger one fails the run. */
    maxRows: z.number().int().min(1).max(EXTERNAL_SOURCE_MAX_ROWS),
  })
  .strict();

/** One declared external source. */
export type PluginExternalSource = z.infer<typeof pluginExternalSource>;

/** The column types a source's `key` may have: those that name a row by equality. */
export const EXTERNAL_SOURCE_KEY_KINDS = ["string", "text", "int", "uuid", "enum"] as const;

/** Query parameters that carry a secret: version 1 reads public addresses only. */
const SECRET_PARAMETER =
  /^(api[_-]?key|access[_-]?token|token|secret|password|passwd|auth|authorization|signature)$/i;

/**
 * Why `raw` cannot be a source's address, or null when it can. The same
 * rule at submission, at approval and before every fetch (a stored manifest
 * is never trusted to have passed it).
 *
 * @example externalSourceUrlProblem("http://example.com/a.json") // "must start with https://"
 */
export function externalSourceUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "is not a URL";
  }
  if (u.protocol !== "https:") return "must start with https://";
  if (u.username !== "" || u.password !== "")
    return "must not carry a user name or password (version 1 reads public addresses without a key)";
  if (u.port !== "") return "must use the default port";
  if (u.hash !== "") return "must not carry a fragment (#…), which no server sees";
  const host = u.hostname;
  if (host.startsWith("[") || /^[0-9.]+$/.test(host)) return "must name a host, not an IP address";
  if (!host.includes(".") || host.endsWith("."))
    return "must name a public host (a name with a dot, such as example.com)";
  if (/(^|\.)(localhost|local|internal|lan|home|test|invalid|example)$/.test(host))
    return `names "${host}", which is no public host`;
  for (const name of u.searchParams.keys()) {
    if (SECRET_PARAMETER.test(name))
      return `carries the parameter "${name}": version 1 reads public addresses without a key, and a manifest is no place for a secret`;
  }
  if (u.href !== raw) return `must be written as a URL parser prints it: ${u.href}`;
  return null;
}

type Issue = (path: readonly (string | number)[], message: string) => void;

/** A mail declaration, as far as this check reads it (mails.ts owns the schema). */
interface MailShape {
  readonly on?: unknown;
  readonly to?: unknown;
  readonly rowValues?: unknown;
}

/** The string at `path` of a declaration, or null when there is none. */
function tableOf(value: unknown, ...path: string[]): string | null {
  let at: unknown = value;
  for (const key of path) {
    if (typeof at !== "object" || at === null || !(key in at)) return null;
    at = (at as Record<string, unknown>)[key];
  }
  return typeof at === "string" ? at : null;
}

/**
 * The manifest checks of `externalSources`: every source names an operation
 * and a table it can own, a key column that names a row, and nothing else
 * of the plugin writes the table or acts on its rows.
 *
 * A source fills a table of the plugin's own content: `adminOnly` (with or
 * without a draft) or `publish` with `when: "release"`. A table visitors
 * write (`collect`, `both`) or whose rows are environment-scoped
 * (`publish` with `when: "now"`) is refused, as data imports refuse it.
 */
export function checkExternalSources(
  m: {
    readonly externalSources?: ReadonlyArray<PluginExternalSource>;
    readonly tables?: PluginTables;
    readonly operations?: ReadonlyArray<string>;
    readonly urlTables?: {
      readonly pages: { readonly table: string };
      readonly values: { readonly table: string };
    };
    readonly mails?: Readonly<Record<string, MailShape>>;
  },
  issue: Issue,
): void {
  const sources = m.externalSources ?? [];
  const names = new Set<string>();
  const filled = new Map<string, string>();
  for (const [i, s] of sources.entries()) {
    const at = (...path: (string | number)[]) => ["externalSources", i, ...path];
    if (names.has(s.name)) issue(at("name"), `two sources are named "${s.name}"`);
    names.add(s.name);
    const urlProblem = externalSourceUrlProblem(s.url);
    if (urlProblem) issue(at("url"), `source "${s.name}": the address ${urlProblem}`);
    if (!(m.operations ?? []).includes(s.operation))
      issue(
        at("operation"),
        `source "${s.name}" names the operation "${s.operation}", which operations does not declare`,
      );
    const other = filled.get(s.fills);
    if (other !== undefined)
      issue(
        at("fills"),
        `sources "${other}" and "${s.name}" both fill "${s.fills}": a table has one source, because Caelo keeps it equal to that source's result`,
      );
    filled.set(s.fills, s.name);
    const decl = m.tables?.[s.fills];
    if (!decl) {
      issue(at("fills"), `source "${s.name}" fills "${s.fills}", which tables does not declare`);
      continue;
    }
    const kind = tableDirectionKind(decl);
    if (kind === "collect" || kind === "both")
      issue(
        at("fills"),
        `source "${s.name}" fills "${s.fills}", a ${kind} table: its rows come from visitors. Declare a table of the plugin's own content for the source (adminOnly, or publish with when: "release")`,
      );
    else if (kind === "publish-now")
      issue(
        at("fills"),
        `source "${s.name}" fills "${s.fills}", a publish table with when: "now": its rows belong to one environment each and reach visitors with no release. Declare it adminOnly with draft: false (list sources over it are refreshed on the live site within minutes) or publish with when: "release"`,
      );
    if (decl.writes === "approved")
      issue(
        at("fills"),
        `source "${s.name}" fills "${s.fills}", which is declared writes: "approved": every write of that table needs a person's decision, and a scheduled fetch has none. Remove writes, or fill another table`,
      );
    if (decl.team !== undefined)
      issue(
        at("fills"),
        `source "${s.name}" fills "${s.fills}", which the team may change (team): Caelo keeps the table equal to the source's result, so a change by hand would be undone by the next fetch. Remove team, or keep the team's data in another table`,
      );
    if (
      m.urlTables &&
      (m.urlTables.pages.table === s.fills || m.urlTables.values.table === s.fills)
    )
      issue(
        at("fills"),
        `source "${s.name}" fills "${s.fills}", one of the plugin's urlTables: a document from outside must not change page addresses. Fill another table`,
      );
    // A document from outside names no row of this site: a `ref:` column
    // would take ids it cannot know, and a `fields` column follows another
    // table's definition per row.
    for (const [name, spec] of Object.entries(decl.columns)) {
      const columnType = columnKind(spec);
      if (columnType === "ref" || columnType === "fields")
        issue(
          at("fills"),
          `source "${s.name}" fills "${s.fills}", whose column "${name}" is a ${columnType} column: a document from outside cannot name rows of this site. Use plain columns in the table the source fills`,
        );
    }
    const column = decl.columns[s.key];
    if (column === undefined)
      issue(at("key"), `source "${s.name}": "${s.key}" is not a column of "${s.fills}"`);
    else if (!(EXTERNAL_SOURCE_KEY_KINDS as readonly string[]).includes(columnKind(column)))
      issue(
        at("key"),
        `source "${s.name}": the key "${s.key}" is a ${columnKind(column)} column, which names no row by equality. A key is one of ${EXTERNAL_SOURCE_KEY_KINDS.join(", ")}`,
      );
    // Caelo finds every stored row by its key on each fetch.
    else if (
      !normalizeTableIndexes(decl.indexes).some(
        (index) => !index.outside && index.method === "btree" && index.columns[0] === s.key,
      )
    )
      issue(
        at("key"),
        `source "${s.name}": Caelo finds the rows of "${s.fills}" by "${s.key}" on every fetch, which needs an index that leads with it. Add indexes: [["${s.key}"]] to the table`,
      );
  }
  // A document from outside must not make Caelo send mail or choose who
  // gets it: no mail fires on a source's operation or on the rows of a
  // filled table, reads its recipients from one or is switched by one.
  const operations = new Map(sources.map((s) => [s.operation, s.name]));
  for (const [name, mail] of Object.entries(m.mails ?? {})) {
    const trigger = tableOf(mail.on, "operation");
    const reader = trigger === null ? undefined : operations.get(trigger);
    if (reader !== undefined)
      issue(
        ["mails", name],
        `mail "${name}" fires on the operation "${trigger}", which reads the external source "${reader}": a document from outside must not send mail`,
      );
    const uses: Array<[string, string | null]> = [
      ["fires on inserts into", tableOf(mail.on, "insert")],
      ["reads its recipients from", tableOf(mail.to, "team", "table")],
      ["is switched by", tableOf(mail.rowValues, "switch", "table")],
    ];
    for (const [what, table] of uses) {
      const source = table === null ? undefined : filled.get(table);
      if (source !== undefined)
        issue(
          ["mails", name],
          `mail "${name}" ${what} "${table}", which the external source "${source}" fills: a document from outside must not send mail or decide who receives it`,
        );
    }
  }
}

/** The document of one source call, as the plugin's operation reads it. */
export interface PluginSourceDocument {
  /** The declared source's name. */
  readonly name: string;
  /** The document's size in bytes. */
  readonly bytes: number;
  /** The media type the server named (`application/json`), lowercase and without parameters; null when it named none. */
  readonly contentType: string | null;
  /**
   * The whole document as text, decoded as UTF-8 (a byte order mark is
   * dropped). The plugin parses it: JSON, CSV, XML, whatever the source
   * publishes.
   *
   * @example
   * ```ts
   * const feed = JSON.parse(await ctx.source.text());
   * return { rows: feed.entries.map((e) => ({ entry_id: e.id, title: e.title })) };
   * ```
   */
  text(): Promise<string>;
}

/**
 * What a source's operation answers: one object per row, each with the
 * table's declared columns (the `key` column on every row). Caelo checks
 * the rows and writes the difference to the table; the operation writes
 * nothing itself.
 */
export interface ExternalSourceAnswer {
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** The answer's shape; the rows' columns are checked against the table by the host. */
export const externalSourceAnswer = z
  .object({ rows: z.array(z.record(z.string(), z.unknown())).max(EXTERNAL_SOURCE_MAX_ROWS) })
  .strict();
