// SPDX-License-Identifier: MPL-2.0

/**
 * What a plugin release declares differently from the approved one, in the
 * Owner's words (#1420, CMS_REQUIREMENTS §14.5).
 */

import type { PluginManifest } from "@caelo-cms/plugin-sdk";
import { BATCH_SIZES } from "@caelo-cms/plugin-sdk";

/** One area of the manifest that changed; the entries are their manifest names. */
export interface ManifestChange {
  readonly area: string;
  readonly added: string[];
  readonly removed: string[];
  readonly changed: string[];
}

/** Identity: shown by the approval itself, not as a change. */
type NotCompared = "slug" | "version" | "tier";

/**
 * Every other manifest field. A `Record` over the manifest's keys, so a new
 * field does not compile until the Owner can read it here: a change the
 * digest counts must never be missing from the dialog.
 */
const AREAS: Readonly<Record<Exclude<keyof PluginManifest, NotCompared>, string>> = {
  schema: "Public data tables",
  adminSchema: "Private data tables",
  aiReadableTables: "Private data the AI may read",
  indexes: "Database indexes",
  operations: "Internal operations",
  component: "Web component",
  hasStaticRender: "Static rendering",
  hasOnActivate: "Setup it runs when it starts",
  publicOperations: "What visitors can send",
  tableKinds: "Who can reach its tables",
  requires: "Required site setup",
  mailTemplates: "Mails it sends to visitors",
  mailUnsubscribe: "Unsubscribe link in its mails",
  visitorProjection: "Private data shown to visitors",
  clientFiles: "Files added to every page",
  hasBuildData: "Data added to every page",
  hasDeferrals: "Withheld page modules",
  deferralPlaceholders: "What stands in for a withheld module",
  hasContentVariants: "Content variants",
  hasLinkResolve: "Internal link handling",
  linkResolveReads: "What its internal link handling reads",
  hasShareImages: "Default social-share images",
  hasStructuredData: "Structured data of your pages",
  hasSitemapEntries: "Entries of the news and video sitemaps",
  auditFindingsOperation: "Stage audit findings",
  siteAuditOperation: "Stage audit, whole-site checks",
  writeHintsOperation: "Hints to the AI",
  writeHintsKinds: "Writes it gives hints on",
  agentFilesOperation: "Files for AI agents (llms.txt)",
  changeConsumer: "Followed site changes",
  pageOutputObserver: "What it read of the staged pages",
  requestedCapabilities: "Permissions it asks for",
  capabilityReasons: "Its reasons for its permissions",
  capabilityConstraints: "Limits on its permissions",
  workers: "Background jobs",
  tools: "AI tools",
  urlContributions: "Page addresses",
  urlTables: "Which of its tables shape page addresses",
  contributes: "Page head and sitemap",
  skills: "AI instructions",
  listSources: "List data",
  listTypes: "List types",
  listExt: "List extensions",
  hasListResolve: "List rendering",
  adminPanels: "Admin pages",
  editorToolbar: "Editor toolbar",
  requiresPlugins: "Required plugins",
  consentPurposes: "Visitor consent purposes",
  consentProvider: "How it decides which consent covers what",
  bakedData: "Data baked into pages",
  config: "Its settings",
  entityConfig: "Its settings per page, module or page type",
  configPreviewOperation: "Preview of setting changes",
  collections: "Search indexes it keeps",
  collectionOperations: "What visitors can search and read",
  aiChatOperations: "What visitors can ask its AI, and which searches it may use to answer",
  contentFeed: "What it reads from your pages at each Stage and from your edits as you make them",
  renderOwnRows: "What each page it helps render reads: its own data and the site's",
  batchOperations: "Long-running tasks it runs",
  imports: "Data it can import from another system",
  externalSources: "Web addresses Caelo fetches for it, and the table each one fills",
  // Epic #1893 — manifest format 2.
  manifestFormat: "Manifest format",
  tables: "Its data tables, and which rows visitors send or see",
  moduleTemplates: "Ready-made modules it offers",
  mails: "Mails it sends, and to whom",
};

/**
 * Epic #1893 — a decision inside one field that the Owner reads on its own
 * line: which tables change only with a person's approval
 * (`tables.<name>.writes: "approved"`). A table that gains it shows as
 * added; one that loses it, which the plugin could then change on its own,
 * as removed.
 */
const APPROVAL_AREA = "Tables only a person's approval changes";

/** The tables a stored manifest declares `writes: "approved"`. */
function approvedWriteTablesOf(manifest: Record<string, unknown>): string[] {
  const tables = manifest.tables;
  if (tables === null || typeof tables !== "object") return [];
  return Object.entries(tables as Record<string, unknown>)
    .filter(
      ([, decl]) =>
        decl !== null &&
        typeof decl === "object" &&
        (decl as { writes?: unknown }).writes === "approved",
    )
    .map(([name]) => name);
}

/**
 * #1880 — the render points by the names the Owner reads elsewhere in the
 * dialog ({@link AREAS}).
 */
const RENDER_POINT_NAMES: Readonly<Record<string, string>> = {
  deferrals: "Withheld page modules",
  listSources: "List data",
  contributions: "Page head and sitemap",
  contentVariants: "Content variants",
  linkResolve: "Internal link handling",
  listResolve: "List rendering",
  shareImages: "Default social-share images",
  structuredData: "Structured data of your pages",
  sitemapEntries: "Entries of the news and video sitemaps",
  urlAnnotations: "Page addresses",
};

/** The page relations of a declared core read, in words. */
const CORE_PAGES: Readonly<Record<string, string>> = {
  item: "of the page",
  group: "of the pages of the page's group",
  scope: "of what the pages show",
  site: "",
};

/** #1970 — a kind of list unit, as the Owner reads it. */
const UNIT_NAMES: Readonly<Record<string, string>> = {
  source: "a plugin's list source",
  instance: "a content's own list",
  page: "a page's properties",
};

/**
 * #1880 — what a plugin declares each render point reads
 * (`renderOwnRows`), one readable line per read, so the approval shows
 * which of its data and which site data a page it renders depends on, and
 * what a new version reads more or less than the approved one.
 */
export function renderReadLines(value: unknown): string[] {
  if (value === null || typeof value !== "object") return [];
  const lines: string[] = [];
  for (const [point, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === null || typeof raw !== "object") continue;
    const spec = raw as {
      byItem?: { table: string; key: string; group?: string }[];
      byLanguage?: { table: string; column: string }[];
      byValue?: { table: string; column: string; equals?: unknown[]; prefix?: string }[];
      tables?: string[];
      distinct?: { table: string; column: string; where?: Record<string, unknown> }[];
      byKey?: { table: string; column: string; as?: string }[];
      columns?: Record<string, string[]>;
      core?: { operation: string; pages?: string }[];
      units?: Record<string, { tables?: string[]; core?: string[] }>;
    };
    const name = RENDER_POINT_NAMES[point] ?? point;
    // The declaration itself, empty or not: with it the host refuses every
    // read it does not name; without it the point reads as before (opaque).
    lines.push(`${name}: reads nothing it does not declare here`);
    const cols = (table: string) =>
      spec.columns?.[table] ? ` (columns ${spec.columns[table].join(", ")})` : "";
    for (const b of spec.byItem ?? [])
      lines.push(
        `${name}: its ${b.table} rows of the item (${b.key})${b.group ? ` and of the item's group (${b.group})` : ""}${cols(b.table)}`,
      );
    for (const b of spec.byLanguage ?? [])
      lines.push(
        `${name}: its ${b.table} rows of the page's language (${b.column})${cols(b.table)}`,
      );
    for (const v of spec.byValue ?? [])
      lines.push(
        `${name}: its ${v.table} rows whose ${v.column} ${v.prefix !== undefined ? `starts with "${v.prefix}"` : `is ${(v.equals ?? []).map((e) => JSON.stringify(e)).join(" or ")}`}${cols(v.table)}`,
      );
    for (const t of spec.tables ?? []) lines.push(`${name}: its whole ${t} table${cols(t)}`);
    // The predicate is part of what is read: a release that drops it reads more.
    for (const d of spec.distinct ?? []) {
      const where = Object.entries(d.where ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
      lines.push(
        `${name}: the values of ${d.table}.${d.column} in use${where.length > 0 ? ` where ${where.join(" and ")}` : ""}`,
      );
    }
    for (const b of spec.byKey ?? [])
      lines.push(
        `${name}: its ${b.table} rows it finds by ${b.column}${b.as === "address" ? " (list addresses)" : ""}${cols(b.table)}`,
      );
    for (const c of spec.core ?? []) {
      const pages = c.pages ? CORE_PAGES[c.pages] : "";
      lines.push(`${name}: site data through ${c.operation}${pages ? ` ${pages}` : ""}`);
    }
    // #1970 — what one kind of list unit's overlay reads: what a page that
    // shows one is built again for.
    for (const [kind, u] of Object.entries(spec.units ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const parts = [
        "its own translations",
        ...(u.tables ?? []).map((t) => `its ${t} rows`),
        ...(u.core ?? []).map((op) => `site data through ${op}`),
      ];
      lines.push(
        `${name}: the overlay of ${UNIT_NAMES[kind] ?? kind} reads only ${parts.join(", ")}`,
      );
    }
  }
  return lines.sort();
}

/**
 * Fields whose value the dialog reads as lines rather than by its raw keys.
 */
const READABLE: Readonly<Record<string, (value: unknown) => unknown>> = {
  renderOwnRows: renderReadLines,
  externalSources: externalSourceLines,
};

/**
 * #1990 — a plugin's external sources, one line each: the address Caelo
 * requests, how often, how much it accepts and which table it keeps equal
 * to the document. A new address reads as a line added and one removed, so
 * the Owner never approves a changed address as a detail of an old one.
 */
export function externalSourceLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const lines: string[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object") continue;
    const s = raw as Record<string, unknown>;
    const megabytes = typeof s.maxBytes === "number" ? (s.maxBytes / 1_000_000).toFixed(1) : "?";
    const keeps =
      s.mode === "append"
        ? `adds and changes rows of its table "${s.fills}" (never removes one)`
        : `keeps its table "${s.fills}" equal to it (rows the document drops are removed)`;
    lines.push(
      `${s.name}: fetches ${s.url} on the schedule "${s.schedule}" (up to ${megabytes} MB, up to ${s.maxRows} rows) and ${keeps}`,
    );
  }
  return lines;
}

/** Stable JSON: two values compare equal whatever their key order in jsonb. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/**
 * #1776 — a batch operation by its name and the machine it asks for, so
 * the Owner sees at approval what a task of it costs, and a new size or
 * width reads as the batch it is (`learn (machine M: 2 vCPU, 4 GiB, in
 * pieces on up to 8 tasks)`).
 */
function batchName(record: Record<string, unknown>): string | null {
  if (typeof record.operation !== "string" || !Array.isArray(record.triggers)) return null;
  const size = record.size === "M" || record.size === "L" ? record.size : "S";
  const machine = BATCH_SIZES[size];
  const pieces = record.pieces as { maxTasks?: unknown } | undefined;
  const width =
    pieces && typeof pieces.maxTasks === "number"
      ? `, in pieces on up to ${pieces.maxTasks} tasks`
      : "";
  return `${record.operation} (machine ${size}: ${machine.vcpu} vCPU, ${machine.memoryGiB} GiB${width})`;
}

/** The name an array entry goes by, or its JSON when it declares none. */
function entryName(entry: unknown): string {
  if (typeof entry === "string") return entry;
  if (entry !== null && typeof entry === "object") {
    const record = entry as Record<string, unknown>;
    const batch = batchName(record);
    if (batch) return batch;
    for (const key of ["name", "slug", "id", "key", "tag", "tagName"]) {
      const value = record[key];
      if (typeof value === "string") return value;
    }
  }
  return canonical(entry);
}

/** A field as name → value, so lists and maps compare alike; null for a scalar. */
function entries(value: unknown): Map<string, string> | null {
  if (Array.isArray(value)) return new Map(value.map((e) => [entryName(e), canonical(e)]));
  if (value !== null && typeof value === "object") {
    return new Map(Object.entries(value).map(([k, v]) => [k, canonical(v)]));
  }
  return null;
}

function compare(area: string, before: unknown, after: unknown): ManifestChange | null {
  const oldEntries = entries(before ?? (Array.isArray(after) ? [] : {}));
  const newEntries = entries(after ?? (Array.isArray(before) ? [] : {}));
  if (oldEntries === null || newEntries === null) {
    // A flag or a single name: there is nothing to list inside it.
    return canonical(before ?? false) === canonical(after ?? false)
      ? null
      : { area, added: [], removed: [], changed: [area] };
  }
  const added = [...newEntries.keys()].filter((k) => !oldEntries.has(k));
  const removed = [...oldEntries.keys()].filter((k) => !newEntries.has(k));
  const changed = [...newEntries.keys()].filter(
    (k) => oldEntries.has(k) && oldEntries.get(k) !== newEntries.get(k),
  );
  if (added.length + removed.length + changed.length === 0) return null;
  return { area, added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

const DESCRIBED = new Set<string>([...Object.keys(AREAS), "slug", "version", "tier"]);

/**
 * #1894 — the area of a manifest field this Caelo version has no words
 * for. A release offered on Settings → Updates is newer than the admin
 * that shows it, so its plugins may declare fields this admin's plugin SDK
 * does not know; the digest the Owner approves covers them too, so they
 * are listed by name instead of left out.
 */
export function undescribedArea(field: string): string {
  return `Not described by this Caelo version: ${field}`;
}

/**
 * The areas in which `next` differs from `previous`, in a stable order:
 * the known areas, then any field this version cannot describe.
 *
 * @param previous the approved manifest, as stored.
 * @param next the manifest of the release waiting for approval.
 */
export function describeManifestChanges(previous: unknown, next: unknown): ManifestChange[] {
  const before = (previous ?? {}) as Record<string, unknown>;
  const after = (next ?? {}) as Record<string, unknown>;
  const known = Object.entries(AREAS).flatMap(([field, area]) => {
    const readable = READABLE[field];
    const change = readable
      ? compare(area, readable(before[field]), readable(after[field]))
      : compare(area, before[field], after[field]);
    return change ? [change] : [];
  });
  const approval = compare(
    APPROVAL_AREA,
    approvedWriteTablesOf(before),
    approvedWriteTablesOf(after),
  );
  const unknownFields = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => !DESCRIBED.has(field))
    .sort();
  const unknown = unknownFields.flatMap((field) => {
    const change = compare(undescribedArea(field), before[field], after[field]);
    return change ? [change] : [];
  });
  return [...known, ...(approval ? [approval] : []), ...unknown];
}
