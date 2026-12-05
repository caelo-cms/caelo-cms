// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin tables (epic #1893, parts B and C; docs/plugin-tables.md): the
 * names and numbers the SDK, the DDL emitter, the plugin host, the
 * generator and the gateway share.
 *
 * Every plugin table lives in the admin (the "admin twin" in cms_admin
 * `plugin_<slug>`). A table that visitors write, or that the gateway
 * reads at once, also has an "outside twin" in each public database
 * (cms_public and cms_public_staging): a short transit buffer the admin
 * collects from and publishes into. The host owns a fixed set of columns
 * on both twins; a plugin declares only its own.
 *
 * The region markers at the end of this file wrap what a page shows from
 * a declared page-data source, so a plugin-data build can re-render
 * exactly that region in the live files and nothing else.
 *
 * No imports beyond the standard library: the plugin SDK bundles this file
 * into the plugin sandbox (`@caelo-cms/shared/plugin-tables`).
 */

/** The two environments a public database serves. Rows collected from each keep it. */
export const PLUGIN_TABLE_ENVIRONMENTS = ["live", "staging"] as const;

/** One of {@link PLUGIN_TABLE_ENVIRONMENTS}. */
export type PluginTableEnvironment = (typeof PLUGIN_TABLE_ENVIRONMENTS)[number];

/**
 * Columns the host owns. A plugin never declares, writes or (except `id`
 * and `created_at`, which it reads) sees them.
 *
 * Admin twin, every table: `id`, `created_at`, `caelo_import_id` and the
 * branch-aware storage columns (`caelo_chat_branch_id`, `caelo_deleted_at`,
 * `caelo_version`, `caelo_updated_at`; never set on a table without a
 * draft). Tables with an environment (collect, both, publish now) add
 * `environment`; collect and both add `caelo_collected_at`.
 *
 * Outside twin: `id`; collect and both add `created_at`, `caelo_claim` and
 * `caelo_claimed_until`; both adds `caelo_rev` and `caelo_pending`.
 */
export const PLUGIN_TABLE_HOST_COLUMNS = {
  id: "id",
  createdAt: "created_at",
  environment: "environment",
  collectedAt: "caelo_collected_at",
  importId: "caelo_import_id",
  chatBranchId: "caelo_chat_branch_id",
  deletedAt: "caelo_deleted_at",
  version: "caelo_version",
  updatedAt: "caelo_updated_at",
  claim: "caelo_claim",
  claimedUntil: "caelo_claimed_until",
  rev: "caelo_rev",
  pending: "caelo_pending",
} as const;

/** Column names a plugin may not declare: the host sets them. */
export const RESERVED_PLUGIN_COLUMNS: ReadonlySet<string> = new Set([
  PLUGIN_TABLE_HOST_COLUMNS.id,
  PLUGIN_TABLE_HOST_COLUMNS.createdAt,
  PLUGIN_TABLE_HOST_COLUMNS.environment,
]);

/** Every column (and table) name starting with this belongs to the host. */
export const HOST_NAME_PREFIX = "caelo_";

/** Whether a plugin may declare a column named `name`. */
export function isPluginColumnName(name: string): boolean {
  return !RESERVED_PLUGIN_COLUMNS.has(name) && !name.startsWith(HOST_NAME_PREFIX);
}

/** Staging rows are test data: deleted this many days after they were created. */
export const STAGING_RETENTION_DAYS = 7;

/** One claim takes at most this many rows of one table and environment. */
export const COLLECT_BATCH_ROWS = 1000;

/** The longest a collect or both table may leave a row outside (`within`). */
export const COLLECT_WITHIN_MAX_MINUTES = 24 * 60;

/** How long a claim holds its rows before another collect may take them again. */
export const COLLECT_CLAIM_LEASE_MINUTES = 10;

/**
 * The tick drains a table this long before its `within` runs out, so a
 * tick interval or a slow drain never leaves a row outside past `within`.
 */
export const COLLECT_DUE_MARGIN_MINUTES = 15;

/**
 * A row deleted from a table behind a declared source stays (soft-deleted,
 * `caelo_deleted_at`) at least this long, because the page-data consumer
 * needs its old key to find the pages that showed it.
 */
export const SOURCE_DELETE_GRACE_HOURS = 24;

/** The most rows one declared source puts on one page. */
export const DECLARED_SOURCE_MAX_ROWS = 500;

/** The most columns a declared source orders by (the host adds `id` as the last tie-break). */
export const DECLARED_SOURCE_MAX_ORDER = 3;

/**
 * The cms_public (and cms_public_staging) trigger function on every outside
 * twin of a both table, created by migration (cms_public 1062–1065). On an
 * UPDATE the visitor role makes, it raises `caelo_rev` by one and sets
 * `caelo_pending`, so the next collect takes the changed row; the admin's
 * own writes (the release after a collect, a publish of check values)
 * leave both alone. Schema-qualified in the DDL: the trigger must not
 * depend on `search_path`.
 */
export const PLUGIN_ROW_PENDING_FUNCTION = "caelo_plugin_row_pending";

/** The longest a `fields` value (a form's answers) may be on an outside twin, in bytes of its JSON text. */
export const FIELDS_VALUE_MAX_BYTES = 64 * 1024;

/** The most elements a `list` column may declare (`{ list, max }`). */
export const LIST_COLUMN_MAX_ITEMS = 100;

/** The longest element of a `list` column of strings, unless it declares `maxLength`. */
export const LIST_COLUMN_DEFAULT_MAX_LENGTH = 200;

/** A `hash` column's shape: sha-256 hex, an argon2 PHC string and similar opaque values. */
export const HASH_COLUMN_RE = /^[A-Za-z0-9$+/=.,:_-]{16,255}$/;

/** {@link HASH_COLUMN_RE} as a Postgres regular expression (the same characters). */
export const HASH_COLUMN_SQL_PATTERN = "^[A-Za-z0-9$+/=.,:_-]{16,255}$";

/** The longest e-mail address an `email` column holds (RFC 5321 path limit). */
export const EMAIL_COLUMN_MAX = 254;

/**
 * An `email` column's shape as a Postgres regular expression: one `@`, a
 * dot after it, no whitespace, quotes, angle brackets, commas, semicolons,
 * colons, backslashes, parentheses or square brackets. The same shape as
 * the SDK's `MAIL_RECIPIENT_RE`.
 */
export const EMAIL_COLUMN_SQL_PATTERN = String.raw`^[^][[:space:]@<>",;:\\()]+@[^][[:space:]@<>",;:\\()]+\.[^][[:space:]@<>",;:\\()]+$`;

/**
 * The longest HTML body of a mail template or of the theme's mail frame,
 * in bytes of UTF-8 (the plugin manifest, the AI tools and the renderer
 * all check it).
 */
export const MAIL_HTML_MAX_BYTES = 100 * 1024;

// ---------------------------------------------------------------------------
// Page-data region markers (`caelo-src`).
// ---------------------------------------------------------------------------

/** Plugin slugs as the SDK allows them (`pluginManifest.slug`). */
const SLUG = "[a-z][a-z0-9-]{0,54}";
/** List source names as the SDK allows them (`listSources[].name`). */
const SOURCE = "[a-z][a-z0-9_]{0,63}";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** The hash of a region's stored template: 16 lower-case hex digits. */
const TPL_HASH = "[0-9a-f]{16}";

/** A stored section template's hash as a region marker carries it. */
export const SOURCE_TEMPLATE_HASH_RE = new RegExp(`^${TPL_HASH}$`);

const SLUG_RE = new RegExp(`^${SLUG}$`);
const SOURCE_RE = new RegExp(`^${SOURCE}$`);
const UUID_RE = new RegExp(`^${UUID}$`);
const START_RE = new RegExp(`<!--caelo-src:(${SLUG}):(${SOURCE}):(${UUID}):(${TPL_HASH})-->`, "g");
/** Any comment that begins like a region marker (start or end). */
const MARKER_LIKE_RE = /<!--(\/?)caelo-src:/g;

/** What a region marker names. */
export interface SourceRegionKey {
  /** The plugin's slug. */
  readonly slug: string;
  /** The declared source's name. */
  readonly source: string;
  /** The page the region is on (lower-case UUID). */
  readonly pageId: string;
}

/** One page-data region inside a built page. */
export interface SourceRegion extends SourceRegionKey {
  /** The hash of the section template the build stored for the region. */
  readonly tplHash: string;
  /** Offset of the start marker. */
  readonly start: number;
  /** Offset just past the end marker. */
  readonly end: number;
  /** The region's content, without its markers. */
  readonly inner: string;
  /** The whole region, markers included. */
  readonly text: string;
}

function checkedKey(key: SourceRegionKey): SourceRegionKey {
  if (!SLUG_RE.test(key.slug)) throw new Error(`source region: "${key.slug}" is not a plugin slug`);
  if (!SOURCE_RE.test(key.source))
    throw new Error(`source region: "${key.source}" is not a list source name`);
  if (!UUID_RE.test(key.pageId))
    throw new Error(`source region: "${key.pageId}" is not a lower-case page id`);
  return key;
}

/**
 * The start marker of a region:
 * `<!--caelo-src:<slug>:<source>:<pageId>:<tplHash>-->`.
 *
 * @throws when a part does not have its grammar's shape (a caller's bug, never data).
 */
export function sourceRegionStart(key: SourceRegionKey & { readonly tplHash: string }): string {
  const k = checkedKey(key);
  if (!SOURCE_TEMPLATE_HASH_RE.test(key.tplHash))
    throw new Error(`source region: "${key.tplHash}" is not a template hash (16 hex digits)`);
  return `<!--caelo-src:${k.slug}:${k.source}:${k.pageId}:${key.tplHash}-->`;
}

/** The end marker of a region: `<!--/caelo-src:<slug>:<source>:<pageId>-->`. */
export function sourceRegionEnd(key: SourceRegionKey): string {
  const k = checkedKey(key);
  return `<!--/caelo-src:${k.slug}:${k.source}:${k.pageId}-->`;
}

/**
 * Make marker-shaped comments inert (`<!--caelo-src:` becomes
 * `<!-- caelo-src:`), so text that did not come from the template engine
 * (a field value, module HTML the AI wrote, a plugin's row) can never open
 * or close a region. Browsers ignore comments either way.
 */
export function neutraliseSourceMarkers(html: string): string {
  return html.replace(MARKER_LIKE_RE, "<!-- $1caelo-src:");
}

/**
 * A region around `html`: start marker, `html` with every marker in it
 * neutralised, end marker. So the first end marker after a start marker is
 * always the real one.
 */
export function wrapSourceRegion(
  key: SourceRegionKey & { readonly tplHash: string },
  html: string,
): string {
  return sourceRegionStart(key) + neutraliseSourceMarkers(html) + sourceRegionEnd(key);
}

/**
 * Every complete region in `html`, in document order. A start marker
 * without its end marker is not a region (a truncated or hand-edited
 * file): nothing is replaced there.
 */
export function findSourceRegions(html: string): SourceRegion[] {
  const out: SourceRegion[] = [];
  const starts = new RegExp(START_RE.source, "g");
  for (let m = starts.exec(html); m !== null; m = starts.exec(html)) {
    const [startText, slug, source, pageId, tplHash] = m as unknown as [
      string,
      string,
      string,
      string,
      string,
    ];
    const close = `<!--/caelo-src:${slug}:${source}:${pageId}-->`;
    const innerStart = m.index + startText.length;
    const endAt = html.indexOf(close, innerStart);
    if (endAt === -1) continue;
    const end = endAt + close.length;
    out.push({
      slug,
      source,
      pageId,
      tplHash,
      start: m.index,
      end,
      inner: html.slice(innerStart, endAt),
      text: html.slice(m.index, end),
    });
    starts.lastIndex = end;
  }
  return out;
}

/**
 * The region around an offset of `html`, for readers that say where what a
 * page shows came from (the page facts plugins read, the links check): the
 * offset is an HTML parser's index into the same `html` (a tag's start, a
 * text run's end). The regions are {@link findSourceRegions}', so a start
 * marker without its end marker is no region here either. Offsets may be
 * asked in any order; each costs a binary search.
 *
 * @example
 *   const regionAt = sourceRegionLookup(html);
 *   regionAt(parser.startIndex)?.slug // → "comments" inside a comments region
 */
export function sourceRegionLookup(html: string): (offset: number) => SourceRegion | null {
  const regions = findSourceRegions(html);
  return (offset) => {
    let lo = 0;
    let hi = regions.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = regions[mid] as SourceRegion;
      if (offset < r.start) hi = mid - 1;
      else if (offset >= r.end) lo = mid + 1;
      else return r;
    }
    return null;
  };
}

/**
 * Replace regions. `replace` returns the new region text (markers
 * included, e.g. from {@link wrapSourceRegion}), or null to keep the region
 * as it is. Every byte outside the regions is kept.
 */
export function replaceSourceRegions(
  html: string,
  replace: (region: SourceRegion) => string | null,
): string {
  let out = "";
  let at = 0;
  for (const region of findSourceRegions(html)) {
    out += html.slice(at, region.start);
    out += replace(region) ?? region.text;
    at = region.end;
  }
  return out + html.slice(at);
}
