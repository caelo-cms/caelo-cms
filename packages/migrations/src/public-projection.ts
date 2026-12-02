// SPDX-License-Identifier: MPL-2.0

/**
 * The published projection: what the admin publishes from cms_admin into
 * the public databases so a public API gateway never reads authoring state
 * (issue #635, CLAUDE.md §2 "the public side has no path to cms_admin").
 *
 * ## Two targets (#1329, epic #763 E10)
 *
 * The live gateway reads cms_public, the staging gateway its twin
 * cms_public_staging ({@link PublicTarget}). Every publish writes both, from
 * the same read of cms_admin, each with what belongs to its environment:
 *
 *   - **Immediate sections** — `settings` (each environment its own cookie
 *     secret, so staging never holds the live one), `staging` (the gate),
 *     `rate_limits`, `comments` (moderation and team posts) and, for the
 *     staging database only, `redirects`: the live rows and the shared
 *     draft's Staged changes (#1550), which the staging gateway serves
 *     itself against the staged build. Published from the current state.
 *   - **Release sections** — `plugins` (the registry with its grants) and
 *     each `plugin:<id>` (a plugin's visitorProjection rows). They follow
 *     the release: a Stage freezes them with its build ({@link freezeRelease},
 *     `projection_releases`, cms_admin 0531), each environment serves the
 *     frozen state its pointer names (`projection_release_pointers`), and
 *     only Publish live, an Owner's production build and a rollback move
 *     the live pointer ({@link pointRelease}; the writers are pinned in
 *     scripts/no-automatic-production-deploy.test.ts). The drain and the
 *     boot publish write the pointed state, never the current one, so a
 *     staged plugin change cannot reach live visitors before Publish live
 *     (#763 N6). What does reach both databases at once is narrowing
 *     ({@link narrowRelease}): a plugin deactivated or a grant revoked since
 *     the freeze leaves the published state on the next publish. So does a
 *     release-signed plugin's approval, which is always the Owner's current
 *     one (#1587): a gateway runs the release-signed code of its own image,
 *     which a Caelo update replaced already, so the approval frozen with the
 *     last Stage names a release that no longer runs anywhere.
 *
 * The frozen state lives in cms_admin and is never read back from a public
 * database: the staging database is no more trusted than the live one.
 *
 * ## Direction and trust
 *
 * One way only: admin → public. Every publish recomputes a section from
 * cms_admin (or its frozen state there) and REPLACES it in the public
 * database. Nothing here reads the published tables back, so a compromised
 * public side that rewrites them can mislead only itself, never the admin.
 *
 * What crosses is declared here, column by column (the `SECTION_*` SQL
 * below) and, for plugin private storage, by the plugin's
 * `visitorProjection` in its signed definition. Adding a column to the
 * projection is a reviewed change to this file or to a plugin manifest.
 *
 * ## Freshness
 *
 * cms_admin migration 0281 puts triggers on every source table: each
 * committed write leaves a row in `public_projection_outbox` (same
 * transaction as the write). {@link drainPublicProjection} republishes the
 * sections named there and deletes the rows; the admin runs it right after
 * each of its own writes and as a backstop on every scheduler tick
 * (admin-core `createPublicProjectionPublisher`, #1140). A pointer move marks
 * `plugins` (0531). The migration job publishes everything
 * ({@link publishPublicProjection}) after every migration, so an install
 * converges even when the outbox was written before the triggers that a
 * newer release adds. An admin publishes everything at boot only when it
 * adds something the migration job could not (#1633,
 * {@link bootPublishDue}): the projections of a runtime-installed plugin,
 * the first frozen state they make possible, or the staging gate key.
 * A `plugin:<id>` outbox row (the plugin's admin-side rows changed) is
 * consumed without a publish: its content reaches a public database with
 * the next frozen release.
 *
 * Publishers read one at a time under a cms_admin advisory lock, and the
 * lock ends with the read (#1594): each read takes a {@link Generation}
 * there, the public writes follow without any admin transaction open, and
 * every public database keeps the newest generation it got per write unit
 * (`published_projection_generations`, {@link claimUnit}), so an older read
 * can never overwrite a newer publish. Holding the lock across the public
 * writes used to keep an admin connection idle in its transaction for as
 * long as both public databases took; on 2026-11-11 Postgres ended it at
 * the 60 s idle-in-transaction timeout and a Stage failed with it. The
 * outbox rows a read covered are consumed after its writes, in a short
 * transaction of their own; a failed write consumes nothing.
 *
 * A publisher never WAITS on that lock while holding a connection: it asks
 * with `pg_try_advisory_xact_lock`, and when another publisher has it, it
 * ends its transaction and asks again after a short pause (see
 * {@link withProjectionLock}). Waiting inside the transaction used to hold
 * one admin connection per waiter for up to the 15 s `lock_timeout`
 * (migration 0392); every admin instance drains every 2 s and after every
 * write, so on 2026-11-02 the waiters took every pooled connection while
 * the holder itself waited for a cms_public connection, and the admin
 * stopped answering for ten minutes.
 *
 * ## Why this is not a set of Query API ops
 *
 * CLAUDE.md §2 routes every *actor's* database access through Query API
 * ops, so it is validated, RLS-scoped and audited. The publisher is not an
 * actor's action: it copies state that ops already wrote (and audited) into
 * a derived, read-only replica, with no input from anyone. It runs as the
 * `system` actor inside the adapter's own transactions
 * (`DatabaseAdapter.withAdminTransaction` / `withPublicTransaction`, the
 * established path for system workers such as the site-import crawl
 * worker and the plugin host loader), so RLS still applies, and the only
 * identifiers it interpolates are the validated ones above. Auditing each
 * publish would record the same change twice, once per database; the
 * write that caused it is the audit record. The SQL also has to run in
 * the migration job, which has no op registry. Freezing and pointing run
 * inside the deploy ops' own transactions, which are audited.
 */

import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import {
  GATEWAY_MAIL_SETTINGS_COLUMNS,
  GATEWAY_MAIL_SETTINGS_RECORDSET,
  isMailRelease,
  type MailRelease,
  readGatewayMailSettings,
  readMailRelease,
  writeMailRelease,
} from "./release-extensions.js";

/** The query surface a publisher needs on each side (a drizzle transaction fits). */
export interface ProjectionTx {
  execute(query: SQL): Promise<unknown>;
}

/** A public database the projection is published to (#1329). */
export type PublicTarget = "live" | "staging";

/** Every public target, live first. */
export const PUBLIC_TARGETS: readonly PublicTarget[] = ["live", "staging"];

/**
 * How the publisher reaches the databases. Each callback runs its function
 * in ONE transaction as the `system` actor: `readAdmin` on cms_admin as
 * admin_role, `writePublic` on the target's public database (cms_public or
 * cms_public_staging) as admin_role.
 */
export interface ProjectionDatabases {
  readAdmin<T>(fn: (tx: ProjectionTx) => Promise<T>): Promise<T>;
  writePublic(target: PublicTarget, fn: (tx: ProjectionTx) => Promise<void>): Promise<void>;
  /**
   * #1330 / #1331 — the staging gate's key (`CAELO_STAGING_GATE_SECRET`, the
   * admin's), published into cms_public_staging only, for the staging
   * gateway. A process without it (the migration job) passes nothing: the
   * published key then stays as the last process that had it wrote it, and
   * is never cleared or read back.
   */
  readonly stagingGateSecret?: string | null;
}

/**
 * A plugin's declared visitor-readable projection of its private storage:
 * table → the columns visitor operations may read (`id` always included).
 */
export type VisitorProjection = Readonly<Record<string, ReadonlyArray<string>>>;

/**
 * What a freezing process knows of each plugin's projection, by slug:
 *
 *   - a projection: the plugin runs here (or ships in this image) and
 *     declares it;
 *   - `null`: the plugin runs here and declares none;
 *   - no entry: this process does not have the plugin. A release cannot be
 *     frozen here then ({@link freezeRelease} refuses): the frozen state
 *     would miss that plugin's rows.
 */
export type VisitorProjectionDeclarations = ReadonlyMap<string, VisitorProjection | null>;

/** A section of the projection, as the outbox and `published_projection_sections` name it. */
export type ProjectionSection =
  | "settings"
  | "staging"
  | "staging_site"
  | "rate_limits"
  | "plugins"
  | "comments"
  | "redirects"
  | `plugin:${string}`;

/** What one publish did, for logs and tests. */
export interface PublishReport {
  /** Sections published, per target. */
  readonly sections: Readonly<Record<PublicTarget, readonly ProjectionSection[]>>;
  /** Comments republished one by one (outbox entities), not counting a full resync. */
  readonly comments: number;
  /** Outbox rows consumed. */
  readonly drained: number;
  /**
   * #1594 — units this publish carried but left alone, per target, because
   * a publish of a later read had already written them.
   */
  readonly superseded: Readonly<Record<PublicTarget, readonly string[]>>;
  /**
   * Targets with no frozen release state yet (an install before #1329 whose
   * bootstrap could not run here): their release sections stay as published.
   */
  readonly unreleased: readonly PublicTarget[];
}

/** NOTIFY channel the gateways listen on (each public database); the payload names the section. */
export const GATEWAY_PROJECTION_CHANNEL = "caelo_gateway_settings";

/**
 * A list bound as ONE parameter (a JSON array expanded server-side), never
 * one parameter per element: Postgres refuses a statement past 65,535
 * parameters (#1267, rule 7). The same as `textArray` / `uuidArray` in
 * @caelo-cms/query-api, which this package does not depend on.
 */
function textArray(values: readonly string[]): SQL {
  return sql`ARRAY(SELECT jsonb_array_elements_text((${JSON.stringify(values)}::text)::jsonb))`;
}

/** {@link textArray} for uuids. */
function uuidArray(values: readonly string[]): SQL {
  return sql`ARRAY(SELECT jsonb_array_elements_text((${JSON.stringify(values)}::text)::jsonb)::uuid)`;
}

const PROJECTION_TRY_LOCK = sql`SELECT pg_try_advisory_xact_lock(hashtext('caelo_public_projection')) AS locked`;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const SLUG_RE = /^[a-z][a-z0-9-]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Rows per INSERT into a public database. */
const CHUNK = 500;

type Row = Record<string, unknown>;

/**
 * The origins the live site is served on, which alone may post to the
 * gateway's `/api/plugin/*` (#1326): the site's base URL and every public
 * domain of the domains registry, each as a browser sends it in `Origin`
 * (`https://example.com`, no path, default port dropped). The staging host
 * is never one of them, even when it is registered as a domain: it is
 * same-site with live, and unreviewed module JS on staging must not post
 * to the live data (#763 N4). An entry that is not a URL is left out; the
 * admin reports a malformed base URL on every build.
 *
 * @example
 *   liveSiteOrigins({ baseUrl: "https://Example.com/", publicHosts: ["www.example.com"],
 *                     stagingHost: "staging.example.com" })
 *   // → ["https://example.com", "https://www.example.com"]
 */
export function liveSiteOrigins(input: {
  readonly baseUrl: string | null | undefined;
  readonly publicHosts: readonly string[];
  readonly stagingHost: string | null | undefined;
}): string[] {
  const originOf = (url: string): string | null => {
    try {
      const u = new URL(url);
      return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
    } catch {
      return null;
    }
  };
  const staging = input.stagingHost ? originOf(`https://${input.stagingHost}`) : null;
  const found = [
    input.baseUrl ? originOf(input.baseUrl) : null,
    ...input.publicHosts.map((h) => originOf(`https://${h}`)),
  ].filter((o): o is string => o !== null && o !== staging);
  return [...new Set(found)].sort();
}

/**
 * #1330 — the origins the staging gateway takes plugin posts from: the
 * staging host only (the published `live_origins` of cms_public_staging).
 * Empty while no staging host is set, so every post is refused.
 */
export function stagingSiteOrigins(stagingHost: string | null | undefined): string[] {
  if (!stagingHost) return [];
  try {
    return [new URL(`https://${stagingHost}`).origin];
  } catch {
    return [];
  }
}

async function rows(tx: ProjectionTx, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)) as unknown as Row[];
}

/**
 * Validate a plugin's declaration before any identifier from it reaches
 * SQL. The manifest schema already checks it; this is the publisher's own
 * gate, because the migration job reads declarations straight from disk.
 */
export function assertVisitorProjection(slug: string, projection: VisitorProjection): void {
  if (!SLUG_RE.test(slug)) throw new Error(`visitorProjection: invalid plugin slug "${slug}"`);
  for (const [table, columns] of Object.entries(projection)) {
    if (!IDENT_RE.test(table)) {
      throw new Error(`visitorProjection of "${slug}": invalid table name "${table}"`);
    }
    for (const c of columns) {
      if (!IDENT_RE.test(c) || c.startsWith("caelo_")) {
        throw new Error(`visitorProjection of "${slug}".${table}: invalid column "${c}"`);
      }
    }
  }
}

/** `jsonb_build_object('id', t.id, 'col', t.col, …)` over validated identifiers. */
function projectedRowJson(columns: ReadonlyArray<string>): SQL {
  const names = [...new Set(["id", ...columns])];
  const chunks: SQL[] = [];
  // jsonb_build_object takes at most 100 arguments.
  for (let i = 0; i < names.length; i += 40) {
    const pairs = names.slice(i, i + 40).map((n) => sql`${n}::text, t.${sql.raw(`"${n}"`)}`);
    chunks.push(sql`jsonb_build_object(${sql.join(pairs, sql`, `)})`);
  }
  return sql.join(chunks, sql` || `);
}

/** Replace a whole table's contents in a public database with `data`. */
async function replaceAll(
  tx: ProjectionTx,
  table: string,
  columns: string,
  recordset: string,
  data: readonly Row[],
): Promise<void> {
  await tx.execute(sql`DELETE FROM ${sql.raw(table)}`);
  await insertRows(tx, table, columns, recordset, data);
}

async function insertRows(
  tx: ProjectionTx,
  table: string,
  columns: string,
  recordset: string,
  data: readonly Row[],
): Promise<void> {
  for (let i = 0; i < data.length; i += CHUNK) {
    const chunk = JSON.stringify(data.slice(i, i + CHUNK));
    await tx.execute(sql`
      INSERT INTO ${sql.raw(table)} (${sql.raw(columns)})
      SELECT ${sql.raw(columns)} FROM jsonb_to_recordset((${chunk}::text)::jsonb) AS x(${sql.raw(recordset)})
    `);
  }
}

/**
 * Mark `section` published. `published_at` is when the publisher READ the
 * state it wrote (its {@link Generation}), not when it wrote it: that is
 * what {@link claimUnit} compares, and what a publisher of the previous
 * release (which stamps `now()` at its write, after its read) still
 * compares correctly against during a roll. The gateway reads only that a
 * row exists and its `xmin`.
 */
async function markPublished(
  tx: ProjectionTx,
  section: ProjectionSection,
  gen: Generation,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO published_projection_sections (section, published_at)
    VALUES (${section}, ${gen.readAt}::timestamptz)
    ON CONFLICT (section) DO UPDATE
      SET published_at = GREATEST(published_projection_sections.published_at, EXCLUDED.published_at)
  `);
  await tx.execute(sql`SELECT pg_notify(${GATEWAY_PROJECTION_CHANNEL}, ${section})`);
}

/**
 * #1594 — which read of cms_admin a publish writes. Taken under the
 * projection lock as the read transaction's first statement: the lock
 * makes reads one at a time, so a later read always has a larger
 * `generation` (its transaction id, assigned after the earlier read's
 * transaction ended) and a later `readAt`.
 */
export interface Generation {
  /** The read transaction's id (`pg_current_xact_id`), as decimal text. */
  readonly generation: string;
  /** The database clock at the read. */
  readonly readAt: string;
}

/** Take the {@link Generation} of the read `tx` runs (under the projection lock). */
async function readGeneration(tx: ProjectionTx): Promise<Generation> {
  const [row] = (await rows(
    tx,
    sql`SELECT pg_current_xact_id()::text AS generation, clock_timestamp()::text AS read_at`,
  )) as unknown as { generation: string; read_at: string }[];
  if (!row) throw new Error("pg_current_xact_id() returned no row");
  return { generation: row.generation, readAt: row.read_at };
}

/**
 * The units a public database is written in, one claim each (#1594). A
 * unit's tables are replaced together; `plugins` is the whole release
 * (registry, grants, rows and every `plugin:<id>` mark). Claimed in this
 * order, so two publishers writing the same database never wait on each
 * other in a cycle.
 */
type ProjectionUnit =
  | "settings"
  | "staging"
  | "staging_site"
  | "rate_limits"
  | "redirects"
  | "plugins"
  | "comments";

/**
 * Lock `section`'s row of `published_projection_sections` for this
 * transaction — creating it, marked with this read, when there is none —
 * and answer when it was last marked (null when this call created it).
 *
 * Every publisher marks the sections it wrote in that row, publishers of
 * the previous release included (`INSERT … ON CONFLICT DO UPDATE` at the
 * end of their write), so holding it is the one lock both releases take
 * (#1594 review): a previous-release publisher that writes the section
 * meanwhile waits here until this transaction commits, and its write then
 * lands after this one. A row created here is never left marked with
 * nothing written: the caller writes the section (it found no one newer).
 */
async function lockMarker(
  tx: ProjectionTx,
  section: ProjectionUnit,
  gen: Generation,
): Promise<string | null> {
  const created = await rows(
    tx,
    sql`
      INSERT INTO published_projection_sections (section, published_at)
      VALUES (${section}, ${gen.readAt}::timestamptz)
      ON CONFLICT (section) DO NOTHING
      RETURNING section
    `,
  );
  if (created.length > 0) return null;
  const [row] = (await rows(
    tx,
    sql`SELECT published_at::text AS at FROM published_projection_sections
        WHERE section = ${section} FOR UPDATE`,
  )) as unknown as { at: string }[];
  return row?.at ?? null;
}

/** Whether timestamp `a` is later than `b` (database text; compared in SQL). */
async function later(tx: ProjectionTx, a: string, b: string): Promise<boolean> {
  const [row] = (await rows(
    tx,
    sql`SELECT ${a}::timestamptz > ${b}::timestamptz AS later`,
  )) as unknown as { later: boolean }[];
  return row?.later === true;
}

/**
 * #1594 — may this publish write the whole unit `unit` in this public
 * database? It may when nothing newer was written there:
 *
 *   - no publisher with a later read: `published_projection_generations`
 *     is raised to this generation, or the claim fails. The row is never
 *     deleted, so a section that a newer publish removed (a cleared cookie
 *     secret) cannot come back from an older read; its row lock serialises
 *     two publishers of the unit;
 *   - no publisher of the previous release (which does not claim) that
 *     wrote the unit after this read: under the marker's lock
 *     ({@link lockMarker}), a mark later than this read can only be one,
 *     since every current publisher with a later read has a larger
 *     generation and failed the claim above.
 *
 * A whole unit is rewritten from the state its publisher read, so a
 * publish of a later read covers everything an earlier one carried.
 */
async function claimUnit(
  tx: ProjectionTx,
  unit: Exclude<ProjectionUnit, "comments">,
  gen: Generation,
): Promise<boolean> {
  const claimed = await rows(
    tx,
    sql`
      INSERT INTO published_projection_generations (unit, generation, read_at)
      VALUES (${unit}, ${gen.generation}::bigint, ${gen.readAt}::timestamptz)
      ON CONFLICT (unit) DO UPDATE
        SET generation = EXCLUDED.generation, read_at = EXCLUDED.read_at
        WHERE published_projection_generations.generation < EXCLUDED.generation
      RETURNING unit
    `,
  );
  if (claimed.length === 0) return false;
  const marked = await lockMarker(tx, unit, gen);
  return marked === null || !(await later(tx, marked, gen.readAt));
}

// ---------------------------------------------------------------------------
// The release state: frozen per Stage, narrowed on every publish.
// ---------------------------------------------------------------------------

/**
 * The release sections as {@link freezeRelease} stores them: the rows the
 * public tables get, so a publish is a copy, never a re-read of the main
 * line. The one exception is a plugin's actor, which is no release content
 * (one per plugin, never changed) and which the publisher adds from the
 * main line ({@link narrowRelease}, #1587); states frozen before that may
 * still carry a (possibly null) `actor_id`, which a publish replaces.
 */
export interface ReleaseState {
  readonly version: 1;
  /** `published_plugins` rows: the active plugins at the freeze. */
  readonly plugins: readonly Row[];
  /** `published_plugin_grants` rows of the active artifacts. */
  readonly grants: readonly Row[];
  /** `published_plugin_rows` rows of every plugin that declares a projection. */
  readonly pluginRows: readonly Row[];
  /** The plugins whose `plugin:<id>` section the state publishes. */
  readonly projected: readonly string[];
  /**
   * #1654 — `published_plugin_visitor_config` rows: each active plugin's
   * visitor-visible configuration (`{ plugin_id, values }`, values keyed by
   * leaf path). Absent in states frozen before it existed: nothing published.
   */
  readonly visitorConfig?: readonly Row[];
  /**
   * Epic #1893 part C — the site's mail design (release-extensions.ts):
   * frame, site name, logo and the staging team. Its template and team
   * rows ride in `pluginRows`. Absent in states frozen before it existed.
   */
  readonly mail?: MailRelease;
}

const releaseState = {
  parse(value: unknown): ReleaseState {
    const v = value as Partial<ReleaseState> | null;
    if (
      v === null ||
      typeof v !== "object" ||
      v.version !== 1 ||
      !Array.isArray(v.plugins) ||
      !Array.isArray(v.grants) ||
      !Array.isArray(v.pluginRows) ||
      !Array.isArray(v.projected) ||
      (v.visitorConfig !== undefined && !Array.isArray(v.visitorConfig)) ||
      (v.mail !== undefined && !isMailRelease(v.mail))
    ) {
      throw new Error("projection_releases.state has an unknown shape (expected version 1)");
    }
    return v as ReleaseState;
  },
};

interface ActivePlugin {
  readonly id: string;
  readonly slug: string;
}

async function readActivePlugins(tx: ProjectionTx): Promise<ActivePlugin[]> {
  return (await rows(
    tx,
    sql`SELECT id::text AS id, slug FROM plugins WHERE status = 'active' ORDER BY slug`,
  )) as unknown as ActivePlugin[];
}

/**
 * Every declared table's columns, or null when a declared table or column
 * does not exist yet (the admin's boot evolves them).
 */
async function provisionedColumns(
  tx: ProjectionTx,
  schema: string,
  projection: VisitorProjection,
): Promise<Map<string, Set<string>> | null> {
  const out = new Map<string, Set<string>>();
  for (const [table, columns] of Object.entries(projection)) {
    const found = (await rows(
      tx,
      sql`SELECT column_name::text AS c FROM information_schema.columns
          WHERE table_schema = ${schema} AND table_name = ${table}`,
    )) as unknown as { c: string }[];
    const have = new Set(found.map((r) => r.c));
    if (!["id", ...columns].every((c) => have.has(c))) return null;
    out.set(table, have);
  }
  return out;
}

/** Whether every declared table and column exists (the admin's boot evolves them). */
async function provisioned(
  tx: ProjectionTx,
  schema: string,
  projection: VisitorProjection,
): Promise<boolean> {
  return (await provisionedColumns(tx, schema, projection)) !== null;
}

/**
 * Epic #1893 — whether the row `t` of a format-2 table is in the release
 * of run `runId`: a row no import wrote always, an imported row while its
 * import is shown in that run's build (the plugin host's
 * `importedRowShownSql` with `{ buildRunId }`, inlined: this package does
 * not depend on the host). The build stamped its imports in the
 * transaction that freezes it (deploy.start_trigger), so the release
 * carries exactly the imports the build does.
 */
function importedRowInRun(runId: string): SQL {
  const start = sql`(SELECT r.started_at FROM deploy_runs r WHERE r.id = ${runId}::uuid)`;
  return sql`(t."caelo_import_id" IS NULL OR EXISTS (
    SELECT 1 FROM data_imports di WHERE di.id = t."caelo_import_id"
      AND di.staged_since <= ${start}
      AND (di.undo_staged_since IS NULL OR di.undo_staged_since > ${start})))`;
}

async function readPluginRows(
  tx: ProjectionTx,
  plugin: ActivePlugin,
  projection: VisitorProjection,
  runId: string,
): Promise<Row[] | null> {
  assertVisitorProjection(plugin.slug, projection);
  const schema = `plugin_${plugin.slug.replace(/-/g, "_")}`;
  const columnsOf = await provisionedColumns(tx, schema, projection);
  if (columnsOf === null) return null;
  // The plugin's private tables are RLS-scoped to its id.
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${plugin.id}, true)`);
  const out: Row[] = [];
  for (const [table, columns] of Object.entries(projection)) {
    const imports = columnsOf.get(table)?.has("caelo_import_id")
      ? sql`AND ${importedRowInRun(runId)}`
      : sql``;
    const found = await rows(
      tx,
      sql`SELECT t.id::text AS row_id, ${projectedRowJson(columns)} AS row
          FROM ${sql.raw(`"${schema}"."${table}"`)} t
          WHERE t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL ${imports}`,
    );
    for (const r of found) out.push({ plugin_id: plugin.id, table_name: table, ...r });
  }
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
  return out;
}

/**
 * #1654 — the paths of a manifest's visitor-visible config leaves (the
 * plugin SDK's `visitorVisibleLeaves`, read from the stored manifest: this
 * package does not depend on the SDK). Only a scalar leaf with scope
 * `release` can be marked; the manifest lint refuses anything else.
 */
export function visitorVisiblePaths(manifest: unknown): string[] {
  const config = (manifest as { config?: unknown } | null)?.config;
  const out: string[] = [];
  const walk = (fields: unknown, prefix: string, depth: number): void => {
    if (depth > 3 || fields === null || typeof fields !== "object") return;
    for (const [name, field] of Object.entries(fields as Record<string, unknown>)) {
      if (!IDENT_RE.test(name) || field === null || typeof field !== "object") continue;
      const f = field as { type?: unknown; fields?: unknown; visitorVisible?: unknown };
      const path = prefix ? `${prefix}.${name}` : name;
      if (f.type === "group") walk(f.fields, path, depth + 1);
      else if (f.visitorVisible === true) out.push(path);
    }
  };
  walk(config, "", 1);
  return out;
}

/** The value at `path` (dot-separated) of a nested config value, or undefined. */
function valueAt(values: unknown, path: string): unknown {
  let at: unknown = values;
  for (const part of path.split(".")) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/**
 * #1654 — a plugin's visitor-visible configuration on the main line: its
 * configuration rows (`caelo_config`, plugin-config.ts; one per scope, each
 * holding its own top-level fields) merged, and the marked leaves taken
 * out. Null when the table is not provisioned or holds no row yet.
 */
async function readVisitorConfig(
  tx: ProjectionTx,
  plugin: ActivePlugin,
  paths: readonly string[],
): Promise<Row | null> {
  const schema = `plugin_${plugin.slug.replace(/-/g, "_")}`;
  if (!(await provisioned(tx, schema, { caelo_config: ["values"] }))) return null;
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${plugin.id}, true)`);
  const found = (await rows(
    tx,
    sql`SELECT t."values" AS v FROM ${sql.raw(`"${schema}"."caelo_config"`)} t
        WHERE t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL`,
  )) as unknown as { v: Record<string, unknown> | null }[];
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
  if (found.length === 0) return null;
  const merged: Record<string, unknown> = {};
  for (const r of found) Object.assign(merged, r.v ?? {});
  const values: Record<string, unknown> = {};
  for (const path of paths) {
    const v = valueAt(merged, path);
    if (v !== undefined) values[path] = v;
  }
  return { plugin_id: plugin.id, values };
}

/** Why the current main line cannot be frozen in this process. */
export class ReleaseFreezeError extends Error {
  override readonly name = "ReleaseFreezeError";
}

/**
 * How {@link freezeRelease} treats an active plugin it cannot read the rows
 * of (not loaded in this process, or its declared tables not provisioned):
 *
 *   - `required` refuses (ReleaseFreezeError) — the bootstrap, whose state
 *     goes straight to live;
 *   - `as-loaded` leaves that plugin's rows out — a Stage or a production
 *     build, which record the plugin as not running (#1008) and which
 *     Publish live therefore refuses; staging shows the plugin as not
 *     published, which is what its build shows too.
 */
export type FreezeCompleteness = "required" | "as-loaded";

/** The release sections of the current main line, read in `tx`. */
async function readCurrentRelease(
  tx: ProjectionTx,
  declarations: VisitorProjectionDeclarations,
  completeness: FreezeCompleteness,
  runId: string,
): Promise<ReleaseState> {
  const active = await readActivePlugins(tx);
  const plugins = await rows(
    tx,
    // #1267 — a release-signed plugin's approved capability set goes with
    // it: the gateway refuses to attach one that asks for more
    // (gateway-attach.ts), as the admin host does (loader.ts). Recorded for
    // the frozen state's completeness; every publish replaces it with the
    // current approval (#1587, narrowRelease).
    //
    // #1587 — no actor here: a Stage freezes in the transaction of the
    // person or AI who asked for it, and `actors` shows a session only its
    // own row, so a join froze every plugin without one. The publisher adds
    // it ({@link narrowRelease}).
    sql`SELECT p.id::text AS id, p.slug, p.tier, p.version,
               CASE WHEN p.tier = 2 THEN p.manifest_json END AS manifest_json,
               CASE WHEN p.tier = 2 THEN p.source_code END AS source_code,
               CASE WHEN p.tier = 1 THEN to_jsonb(p.approved_capabilities) END
                 AS approved_capabilities,
               CASE WHEN p.tier = 1 THEN p.approved_manifest_digest END
                 AS approved_manifest_digest
        FROM plugins p
        WHERE p.status = 'active'
        ORDER BY p.slug`,
  );
  const grants = await rows(
    tx,
    sql`SELECT g.id::text AS id, g.plugin_id::text AS plugin_id, g.artifact_digest,
               g.capability
        FROM plugin_capability_grants g
        JOIN plugin_installation_versions v
          ON v.plugin_id = g.plugin_id AND v.artifact_digest = g.artifact_digest
        JOIN plugins p ON p.id = g.plugin_id
        WHERE g.revoked_at IS NULL AND v.status = 'active' AND p.status = 'active'
        ORDER BY g.id`,
  );
  const pluginRows: Row[] = [];
  const projected: string[] = [];
  // #1654 — what each plugin marks visitor-visible, from its stored
  // manifest (the admin's own record of what the Owner approved).
  const manifests = (await rows(
    tx,
    sql`SELECT id::text AS id, manifest_json FROM plugins WHERE status = 'active' ORDER BY slug`,
  )) as unknown as { id: string; manifest_json: unknown }[];
  const visitorConfig: Row[] = [];
  for (const plugin of active) {
    const paths = visitorVisiblePaths(manifests.find((m) => m.id === plugin.id)?.manifest_json);
    if (paths.length === 0) continue;
    const found = await readVisitorConfig(tx, plugin, paths);
    if (found === null) {
      if (completeness === "as-loaded") continue;
      throw new ReleaseFreezeError(
        `plugin "${plugin.slug}" marks configuration visitor-visible but has no configuration stored yet, so it cannot be frozen; reload it (activation stores its defaults)`,
      );
    }
    visitorConfig.push(found);
  }
  for (const plugin of active) {
    if (!declarations.has(plugin.slug)) {
      if (completeness === "as-loaded") continue;
      throw new ReleaseFreezeError(
        `plugin "${plugin.slug}" is active but not loaded in this admin instance, so its published rows cannot be frozen; load it (Settings → Plugins shows why it is not running)`,
      );
    }
    const projection = declarations.get(plugin.slug);
    if (!projection || Object.keys(projection).length === 0) continue;
    const found = await readPluginRows(tx, plugin, projection, runId);
    if (found === null) {
      if (completeness === "as-loaded") continue;
      throw new ReleaseFreezeError(
        `plugin "${plugin.slug}" declares tables that are not provisioned yet, so its published rows cannot be frozen; reload it`,
      );
    }
    pluginRows.push(...found);
    projected.push(plugin.id);
  }
  // Epic #1893 part C — the mail design: templates, team addresses, frame.
  const mail = await readMailRelease(
    tx,
    active.map((p) => ({ ...p, manifest: manifests.find((m) => m.id === p.id)?.manifest_json })),
    (slug, table) => {
      if (completeness === "as-loaded") return;
      throw new ReleaseFreezeError(
        `plugin "${slug}" declares mails but its table "${table}" is not provisioned yet, so its mail design cannot be frozen; reload it`,
      );
    },
  );
  pluginRows.push(...mail.pluginRows);
  return { version: 1, plugins, grants, pluginRows, projected, visitorConfig, mail: mail.mail };
}

/** Why a frozen release state was taken. */
export type ReleaseReason = "stage" | "production-build" | "bootstrap";

/**
 * Freeze the release sections of the current main line under `runId`, in
 * the caller's cms_admin transaction (deploy.start_trigger for a Stage or
 * an Owner's production build; the bootstrap). Nothing is published: the
 * state reaches a public database when a pointer names it.
 *
 * @throws ReleaseFreezeError when `completeness` is `required` and an
 *   active plugin's rows cannot be read here.
 */
export async function freezeRelease(
  tx: ProjectionTx,
  input: {
    readonly runId: string;
    readonly reason: ReleaseReason;
    readonly declarations: VisitorProjectionDeclarations;
    readonly completeness: FreezeCompleteness;
  },
): Promise<void> {
  if (!UUID_RE.test(input.runId)) throw new Error(`freezeRelease: run id ${input.runId}`);
  const state = await readCurrentRelease(tx, input.declarations, input.completeness, input.runId);
  await tx.execute(sql`
    INSERT INTO projection_releases (run_id, reason, state)
    VALUES (${input.runId}::uuid, ${input.reason}, (${JSON.stringify(state)}::text)::jsonb)
    ON CONFLICT (run_id) DO NOTHING
  `);
}

/**
 * Point the staging database at the state `runId` froze — a Stage's
 * finish. The pointer move marks the release sections stale (0531), so
 * the drain after the commit publishes them to cms_public_staging.
 *
 * @throws when `runId` froze nothing.
 */
export async function pointStagingRelease(tx: ProjectionTx, runId: string): Promise<void> {
  await pointRelease(tx, "staging", runId);
}

/**
 * Point the LIVE database at the state `runId` froze. Only a human's
 * release may call it — Publish live, an Owner's production build and a
 * rollback (scripts/no-automatic-production-deploy.test.ts pins the
 * callers); nothing else moves what live visitors are served.
 *
 * @throws when `runId` froze nothing.
 */
export async function pointLiveRelease(tx: ProjectionTx, runId: string): Promise<void> {
  await pointRelease(tx, "live", runId);
}

/** Whether `runId` froze a release state. */
export async function hasFrozenRelease(tx: ProjectionTx, runId: string): Promise<boolean> {
  const found = await rows(
    tx,
    sql`SELECT 1 AS ok FROM projection_releases WHERE run_id = ${runId}::uuid`,
  );
  return found.length > 0;
}

async function pointRelease(tx: ProjectionTx, env: PublicTarget, runId: string): Promise<void> {
  if (!(await hasFrozenRelease(tx, runId))) {
    throw new Error(`run ${runId} froze no projection release state`);
  }
  await tx.execute(sql`
    INSERT INTO projection_release_pointers (environment, run_id, pointed_at)
    VALUES (${env}, ${runId}::uuid, now())
    ON CONFLICT (environment) DO UPDATE SET run_id = EXCLUDED.run_id, pointed_at = now()
  `);
}

/** The state each environment's pointer names, or null for one without a pointer. */
async function readPointedReleases(
  tx: ProjectionTx,
): Promise<Record<PublicTarget, ReleaseState | null>> {
  const found = (await rows(
    tx,
    sql`SELECT p.environment, r.state FROM projection_release_pointers p
        JOIN projection_releases r ON r.run_id = p.run_id`,
  )) as unknown as { environment: PublicTarget; state: unknown }[];
  const out: Record<PublicTarget, ReleaseState | null> = { live: null, staging: null };
  for (const r of found) out[r.environment] = releaseState.parse(r.state);
  return out;
}

/**
 * What the Owner approved of a release-signed plugin (cms_admin `plugins`):
 * its capability set and the digest of its manifest, each null when nothing
 * is approved.
 */
export interface ReleaseSignedApproval {
  readonly capabilities: readonly string[] | null;
  readonly manifestDigest: string | null;
}

/** What the main line says now, for narrowing a frozen state. */
export interface CurrentNarrowing {
  readonly activePluginIds: ReadonlySet<string>;
  readonly liveGrantIds: ReadonlySet<string>;
  /** Each active release-signed plugin's approval now, by plugin id. */
  readonly releaseSignedApprovals: ReadonlyMap<string, ReleaseSignedApproval>;
  /** Each active plugin's own actor (`actors.plugin_id`), by plugin id (#1587). */
  readonly pluginActorIds: ReadonlyMap<string, string>;
}

async function readNarrowing(tx: ProjectionTx): Promise<CurrentNarrowing> {
  const active = (await rows(
    tx,
    sql`SELECT id::text AS id, tier,
               to_jsonb(approved_capabilities) AS approved_capabilities,
               approved_manifest_digest
        FROM plugins WHERE status = 'active'`,
  )) as unknown as {
    id: string;
    tier: number;
    approved_capabilities: string[] | null;
    approved_manifest_digest: string | null;
  }[];
  const grants = (await rows(
    tx,
    sql`SELECT id::text AS id FROM plugin_capability_grants WHERE revoked_at IS NULL`,
  )) as unknown as { id: string }[];
  // #1587 — read here, by the publisher (a `system` session, which sees
  // every actor), never in a freeze: a freeze runs as whoever asked for
  // the Stage, and `actors` shows them only their own row.
  const actors = (await rows(
    tx,
    sql`SELECT a.plugin_id::text AS plugin_id, a.id::text AS actor_id
        FROM actors a JOIN plugins p ON p.id = a.plugin_id
        WHERE p.status = 'active'`,
  )) as unknown as { plugin_id: string; actor_id: string }[];
  return {
    activePluginIds: new Set(active.map((p) => p.id)),
    liveGrantIds: new Set(grants.map((g) => g.id)),
    releaseSignedApprovals: new Map(
      active
        .filter((p) => Number(p.tier) === 1)
        .map((p) => [
          p.id,
          { capabilities: p.approved_capabilities, manifestDigest: p.approved_manifest_digest },
        ]),
    ),
    pluginActorIds: new Map(actors.map((a) => [a.plugin_id, a.actor_id])),
  };
}

/**
 * A frozen plugin row with a release-signed plugin's approval as the Owner
 * holds it now (#1587); any other row as it was frozen. An active plugin
 * without a recorded approval publishes none, so a gateway refuses it.
 */
function withCurrentApproval(row: Row, now: CurrentNarrowing): Row {
  if (Number(row.tier) !== 1) return row;
  const approval = now.releaseSignedApprovals.get(String(row.id));
  return {
    ...row,
    approved_capabilities: approval?.capabilities ?? null,
    approved_manifest_digest: approval?.manifestDigest ?? null,
  };
}

/**
 * A frozen plugin row with the plugin's actor as the main line has it
 * (#1587). The actor is the plugin's identity, one per plugin and never
 * replaced, so this is no release content leaking ahead of Publish live.
 * An active plugin with no actor row at all gets none: no admin host of
 * this release has loaded it (the loader writes the actor with the plugin
 * row), so Settings → Plugins already shows it as not running and Publish
 * live refuses, and a gateway refuses it too ("active but has no actor
 * row").
 */
function withPluginActor(row: Row, now: CurrentNarrowing): Row {
  return { ...row, actor_id: now.pluginActorIds.get(String(row.id)) ?? null };
}

/**
 * A frozen release state as it may be published now: only what the main
 * line still allows. A plugin deactivated (or uninstalled) since the
 * freeze, with its grants and rows, and every grant revoked since are left
 * out. Nothing is added: an activation, a runtime-authored plugin's new
 * version with its grants, and new plugin content follow the next release.
 *
 * A release-signed plugin's approval is published as the Owner holds it
 * now, narrower or wider than at the freeze (#1587). Its code is not in the
 * frozen state: each gateway runs the release in its own image, which a
 * Caelo update has replaced already, so the approval frozen with the last
 * Stage names a manifest that no longer runs anywhere. Publishing that one
 * kept a plugin the Owner had approved again after an update detached on
 * the live gateway — every visitor operation of it a 404 — until the next
 * Publish live, and nothing said so. The approval is the Owner's own grant
 * (Settings → Plugins, "Approve this release"): it decides whether the code
 * already in a gateway's image may run, never which plugins, data or
 * settings live visitors get.
 *
 * Each published plugin carries its actor as the main line has it, so a
 * state frozen without one (every Stage before #1587) heals with the next
 * publish, the admin's boot included.
 *
 * @example
 *   narrowRelease(frozen, {
 *     activePluginIds: new Set(), liveGrantIds: new Set(), releaseSignedApprovals: new Map(),
 *     pluginActorIds: new Map(),
 *   })
 *   // → no plugin, grant or row published
 */
export function narrowRelease(state: ReleaseState, now: CurrentNarrowing): ReleaseState {
  const active = (pluginId: unknown) => now.activePluginIds.has(String(pluginId));
  return {
    version: 1,
    plugins: state.plugins
      .filter((p) => active(p.id))
      .map((p) => withPluginActor(withCurrentApproval(p, now), now)),
    grants: state.grants.filter((g) => active(g.plugin_id) && now.liveGrantIds.has(String(g.id))),
    pluginRows: state.pluginRows.filter((r) => active(r.plugin_id)),
    projected: state.projected.filter((id) => active(id)),
    visitorConfig: (state.visitorConfig ?? []).filter((c) => active(c.plugin_id)),
    ...(state.mail ? { mail: state.mail } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reading the immediate sections from cms_admin (the declared projection).
// ---------------------------------------------------------------------------

/** The settings row of each environment. */
type SettingsRows = Record<PublicTarget, Row[]>;

interface Snapshot {
  settings?: SettingsRows;
  /** #1654 — each environment's visitor-AI row; published with `settings`. */
  visitorAi?: SettingsRows;
  staging?: Row[];
  /** #1330 — the staging gateway's row: the gate and the served build (staging database only). */
  stagingSite?: Row[];
  rateLimits?: Row[];
  redirects?: Row[];
  /** #1550 — the shared draft's Staged redirect changes (staging database only). */
  redirectChanges?: Row[];
  /** Each target's release state to publish, narrowed; absent: not wanted. */
  releases?: Record<PublicTarget, ReleaseState | null>;
  /**
   * #1648 — each target's collections: the ready collection releases of the
   * run its pointer names, of active plugins only. Published with the release.
   */
  collections?: Record<PublicTarget, Row[]>;
  /** Full comment resync. */
  allComments?: Row[];
  /** Per-entity comment changes: archive id → approved row, or null to remove. */
  commentChanges: Map<string, Row | null>;
}

const COMMENT_COLUMNS =
  "id, public_row_id, page_id, parent_id, author_name, content, submitted_at, archived_at";

/**
 * Whether the import of comment `ca` is shown in `env`: its pointer's run
 * started at or after the run that stamped the import, and before the one
 * that stamped its undo (docs/data-imports.md; the same rule as the plugin
 * host's `importShownSql`). Comments not from an import are always shown.
 */
function commentShownIn(env: PublicTarget): SQL {
  const start = sql`(SELECT r.started_at FROM projection_release_pointers p
                     JOIN deploy_runs r ON r.id = p.run_id WHERE p.environment = ${env})`;
  return sql`(ca.data_import_id IS NULL OR EXISTS (
    SELECT 1 FROM data_imports di WHERE di.id = ca.data_import_id
      AND di.staged_since <= ${start}
      AND (di.undo_staged_since IS NULL OR di.undo_staged_since > ${start})))`;
}

/**
 * The timestamps travel as text: the rows are written through JSON, a driver
 * `Date` would cut them to milliseconds, and the thread's cursor (#1169) has
 * to find the same microsecond on both sides. `shown_live` / `shown_staging`
 * say which public databases get the row; the writer drops it from the
 * others.
 */
function commentQuery(where: SQL): SQL {
  return sql`
    SELECT ca.id::text AS id, ca.public_row_id::text AS public_row_id,
           ca.page_id::text AS page_id, ca.parent_id::text AS parent_id, ca.author_name,
           ca.content, ca.submitted_at::text AS submitted_at,
           ca.archived_at::text AS archived_at,
           ${commentShownIn("live")} AS shown_live, ${commentShownIn("staging")} AS shown_staging
    FROM comment_archive ca WHERE ca.status = 'approved' AND ${where}
  `;
}

async function readSettings(tx: ProjectionTx): Promise<SettingsRows> {
  const found = (await rows(
    tx,
    sql`SELECT gateway_cookie_secret, gateway_staging_cookie_secret,
               gateway_max_body_bytes AS max_body_bytes, captcha_provider,
               captcha_pow_target_prefix, mail_link_key, mail_link_staging_key
        FROM site_settings WHERE id = 1`,
  )) as unknown as {
    gateway_cookie_secret: string | null;
    gateway_staging_cookie_secret: string | null;
    max_body_bytes: number;
    captcha_provider: string;
    captcha_pow_target_prefix: string;
    mail_link_key: string | null;
    mail_link_staging_key: string | null;
  }[];
  const stagingHost = (
    (await rows(tx, sql`SELECT staging_host FROM staging_access WHERE id = 1`))[0] as
      | { staging_host: string | null }
      | undefined
  )?.staging_host;
  const baseUrl = (
    (await rows(tx, sql`SELECT site_base_url FROM site_defaults WHERE id = 1`))[0] as
      | { site_base_url: string | null }
      | undefined
  )?.site_base_url;
  const origins = liveSiteOrigins({
    baseUrl,
    publicHosts: (
      (await rows(tx, sql`SELECT hostname FROM domains WHERE kind = 'public'`)) as {
        hostname: string;
      }[]
    ).map((d) => d.hostname),
    stagingHost,
  });
  const row = found[0];
  // Epic #1893 part C — each environment's mail settings (cms_admin 1057).
  const mail = await readGatewayMailSettings(tx, {
    live: liveSiteOrigins({ baseUrl: baseUrl, publicHosts: [], stagingHost: null })[0] ?? null,
    staging: stagingSiteOrigins(stagingHost)[0] ?? null,
  });
  // A secret not set up yet leaves the section unpublished (the gateway
  // answers ProjectionNotPublished), never a shared or empty one.
  const of = (
    secret: string | null | undefined,
    allowed: readonly string[],
    mailLinkKey: string | null | undefined,
    mailSettings: Row,
  ): Row[] =>
    row && secret
      ? [
          {
            cookie_secret: secret,
            max_body_bytes: row.max_body_bytes,
            captcha_provider: row.captcha_provider,
            captcha_pow_target_prefix: row.captcha_pow_target_prefix,
            live_origins: allowed,
            mail_link_key: mailLinkKey ?? null,
            ...mailSettings,
          },
        ]
      : [];
  return {
    live: of(row?.gateway_cookie_secret, origins, row?.mail_link_key, mail.live),
    // #1330 — the staging gateway takes plugin posts only from the staging
    // site's own pages; a live page must never write into staging data.
    staging: of(
      row?.gateway_staging_cookie_secret,
      stagingSiteOrigins(stagingHost),
      row?.mail_link_staging_key,
      mail.staging,
    ),
  };
}

/**
 * #1654 — the visitor AI's row of each environment: the Owner's settings
 * (cms_admin `visitor_ai_settings`), staging with its own small daily
 * budget, and every `ai_pricing` candidate of the model, which the gateway
 * picks the row in force from at call time (shared `pickPricingRow`), so a
 * price window that starts later needs no publish. Which provider each
 * environment's key is for, never the key: the admin cannot read it.
 */
async function readVisitorAi(tx: ProjectionTx): Promise<SettingsRows> {
  const found = (await rows(
    tx,
    sql`SELECT enabled, provider, model, daily_budget_microcents::text AS daily,
               monthly_budget_microcents::text AS monthly,
               conversation_budget_microcents::text AS conversation,
               staging_daily_budget_microcents::text AS staging_daily, max_concurrent,
               max_turns, max_question_chars, max_answer_tokens,
               live_key_provider, staging_key_provider
        FROM visitor_ai_settings WHERE id = 1`,
  )) as unknown as {
    enabled: boolean;
    provider: string;
    model: string;
    daily: string;
    monthly: string;
    conversation: string;
    staging_daily: string;
    max_concurrent: number;
    max_turns: number | null;
    max_question_chars: number | null;
    max_answer_tokens: number | null;
    live_key_provider: string | null;
    staging_key_provider: string | null;
  }[];
  const s = found[0];
  if (!s) return { live: [], staging: [] };
  const pricing = await rows(
    tx,
    sql`SELECT model, input_microcents::float8 AS "inputMicrocents",
               output_microcents::float8 AS "outputMicrocents",
               cached_microcents::float8 AS "cachedMicrocents",
               cache_creation_microcents::float8 AS "cacheCreationMicrocents",
               long_prompt_threshold_tokens AS "longPromptThresholdTokens",
               long_prompt_multiplier AS "longPromptMultiplier",
               (extract(epoch from effective_from) * 1000)::float8 AS "effectiveFromMs",
               (extract(epoch from valid_from) * 1000)::float8 AS "validFromMs",
               (extract(epoch from valid_to) * 1000)::float8 AS "validToMs"
        FROM ai_pricing
        WHERE provider = ${s.provider} AND model IN (${s.model}, '*') AND operation_type = 'text'
        ORDER BY model, effective_from`,
  );
  const n = (v: string) => Number(v);
  const row = (daily: number, monthly: number, conversation: number, key: string | null): Row => ({
    enabled: s.enabled,
    provider: s.provider,
    model: s.model,
    pricing,
    daily_cap_microcents: daily,
    monthly_cap_microcents: monthly,
    conversation_cap_microcents: conversation,
    max_concurrent: s.max_concurrent,
    max_turns: s.max_turns,
    max_question_chars: s.max_question_chars,
    max_answer_tokens: s.max_answer_tokens,
    key_provider: key,
  });
  const stagingDaily = n(s.staging_daily);
  return {
    live: [row(n(s.daily), n(s.monthly), n(s.conversation), s.live_key_provider)],
    // Staging spends its own small budget, never the live one's.
    staging: [
      row(
        stagingDaily,
        Math.min(n(s.monthly), stagingDaily * 30),
        Math.min(n(s.conversation), stagingDaily),
        s.staging_key_provider,
      ),
    ],
  };
}

async function readSnapshot(
  tx: ProjectionTx,
  want: ReadonlySet<ProjectionSection>,
  fullComments: boolean,
  commentIds: ReadonlySet<string>,
): Promise<Snapshot> {
  const snap: Snapshot = { commentChanges: new Map() };
  if (want.has("settings")) {
    snap.settings = await readSettings(tx);
    snap.visitorAi = await readVisitorAi(tx);
  }
  if (want.has("staging")) {
    snap.staging = await rows(
      tx,
      sql`SELECT staging_host, cookie_enabled, basic_auth_enabled, basic_auth_user,
                 basic_auth_nonce, header_enabled, header_name, header_nonce,
                 to_jsonb(ip_allowlist) AS ip_allowlist, origin_url
          FROM staging_access WHERE id = 1`,
    );
    // #1330 — the served build is published only once its slot is complete
    // (`served_location` is set by the Stage that filled it), with the origin
    // its run rendered (the live site's), which the gateway rewrites.
    snap.stagingSite = await rows(
      tx,
      sql`SELECT s.staging_host, s.cookie_enabled, s.basic_auth_enabled, s.basic_auth_user,
                 s.basic_auth_nonce, s.header_enabled, s.header_name, s.header_nonce,
                 to_jsonb(s.ip_allowlist) AS ip_allowlist,
                 CASE WHEN s.served_location IS NULL THEN NULL ELSE s.origin_run_id::text END
                   AS served_run_id,
                 s.served_location,
                 CASE WHEN s.served_location IS NULL THEN NULL
                      ELSE substring(r.site_url FROM '^(https?://[^/[:space:]]+)') END AS build_origin
          FROM staging_access s LEFT JOIN deploy_runs r ON r.id = s.origin_run_id
          WHERE s.id = 1`,
    );
  }
  if (want.has("rate_limits")) {
    snap.rateLimits = await rows(
      tx,
      sql`SELECT o.plugin_slug, o.operation,
                 CASE WHEN p.name IS NOT NULL THEN p.per_visitor_max ELSE o.per_visitor_max END
                   AS per_visitor_max,
                 CASE WHEN p.name IS NOT NULL THEN p.window_seconds ELSE o.window_seconds END
                   AS window_seconds
          FROM plugin_rate_limit_overrides o
          LEFT JOIN rate_limit_profiles p ON p.name = o.profile_name`,
    );
  }
  if (want.has("redirects")) {
    // #1550 — the staging view: the live rows with the Staged changes of the
    // shared draft (main and the site draft; an isolated branch's changes
    // join at its Stage merge; Draft changes are served nowhere). Read in ONE
    // statement: under READ COMMITTED a second read could already see a
    // release the first did not, and publish a pairing the admin never held
    // (a loop staging would answer with an error until the next projection).
    const both = await rows(
      tx,
      sql`SELECT 'live' AS kind, id::text AS id, NULL::text AS address, from_path, to_path,
                 status_code, NULL::boolean AS automatic, from_path AS sort_key
          FROM redirects
          UNION ALL
          SELECT 'staged', id::text, address, from_path, to_path, status_code,
                 origin <> 'manual', address
          FROM pending_redirects
          WHERE state = 'staged'
            AND (chat_branch_id IS NULL
                 OR chat_branch_id = (SELECT branch_id FROM site_draft WHERE id = 1))
          ORDER BY kind, sort_key`,
    );
    snap.redirects = both
      .filter((r) => r.kind === "live")
      .map(({ id, from_path, to_path, status_code }) => ({ id, from_path, to_path, status_code }));
    snap.redirectChanges = both
      .filter((r) => r.kind === "staged")
      .map(({ id, address, from_path, to_path, status_code, automatic }) => ({
        id,
        address,
        from_path,
        to_path,
        status_code,
        automatic,
      }));
  }
  if (want.has("plugins")) {
    const pointed = await readPointedReleases(tx);
    const now = await readNarrowing(tx);
    snap.releases = {
      live: pointed.live && narrowRelease(pointed.live, now),
      staging: pointed.staging && narrowRelease(pointed.staging, now),
    };
    // #1648 — the ready collection releases of each pointed run: a collection
    // goes live exactly with its Stage, and a deactivated plugin's at once not.
    const collections = (await rows(
      tx,
      sql`SELECT p.environment, c.plugin_id::text AS plugin_id, c.collection, c.release_key
          FROM projection_release_pointers p
          JOIN collection_releases c ON c.run_id = p.run_id AND c.state = 'ready'
          ORDER BY c.plugin_id, c.collection`,
    )) as unknown as {
      environment: PublicTarget;
      plugin_id: string;
      collection: string;
      release_key: string;
    }[];
    const of = (env: PublicTarget): Row[] =>
      collections
        .filter((c) => c.environment === env && now.activePluginIds.has(c.plugin_id))
        .map(({ plugin_id, collection, release_key }) => ({ plugin_id, collection, release_key }));
    snap.collections = { live: of("live"), staging: of("staging") };
  }
  if (fullComments) {
    snap.allComments = await rows(tx, commentQuery(sql`true`));
  } else if (commentIds.size > 0) {
    const ids = [...commentIds];
    const found = await rows(tx, commentQuery(sql`ca.id = ANY(${uuidArray(ids)})`));
    const byId = new Map(found.map((r) => [String(r.id), r]));
    for (const id of ids) snap.commentChanges.set(id, byId.get(id) ?? null);
  }
  return snap;
}

// ---------------------------------------------------------------------------
// Writing a snapshot into one public database.
// ---------------------------------------------------------------------------

const COMMENT_RECORDSET =
  "id uuid, public_row_id uuid, page_id uuid, parent_id uuid, author_name text, content text, submitted_at timestamptz, archived_at timestamptz";

async function writeRelease(
  tx: ProjectionTx,
  release: ReleaseState,
  collections: readonly Row[],
  target: PublicTarget,
): Promise<ProjectionSection[]> {
  // Epic #1893 part C — the mail frame, and staging's team list.
  await writeMailRelease(tx, release.mail, target);
  await replaceAll(
    tx,
    "published_collections",
    "plugin_id, collection, release_key",
    "plugin_id uuid, collection text, release_key text",
    collections,
  );
  await replaceAll(
    tx,
    "published_plugins",
    "id, slug, tier, version, actor_id, manifest_json, source_code, approved_capabilities, approved_manifest_digest",
    "id uuid, slug text, tier smallint, version text, actor_id uuid, manifest_json jsonb, source_code text, approved_capabilities text[], approved_manifest_digest text",
    release.plugins,
  );
  await replaceAll(
    tx,
    "published_plugin_grants",
    "id, plugin_id, artifact_digest, capability",
    "id bigint, plugin_id uuid, artifact_digest text, capability text",
    release.grants,
  );
  await replaceAll(
    tx,
    "published_plugin_rows",
    "plugin_id, table_name, row_id, row",
    "plugin_id uuid, table_name text, row_id uuid, row jsonb",
    release.pluginRows,
  );
  // #1654 — the released visitor-visible configuration (ai-chat prompts).
  await replaceAll(
    tx,
    "published_plugin_visitor_config",
    'plugin_id, "values"',
    'plugin_id uuid, "values" jsonb',
    release.visitorConfig ?? [],
  );
  // A plugin the release no longer publishes loses its section, so the
  // gateway cannot keep serving it.
  await tx.execute(
    release.projected.length === 0
      ? sql`DELETE FROM published_projection_sections WHERE section LIKE 'plugin:%'`
      : sql`DELETE FROM published_projection_sections WHERE section LIKE 'plugin:%'
              AND section <> ALL(${textArray(release.projected.map((id) => `plugin:${id}`))})`,
  );
  return ["plugins", ...release.projected.map((id) => `plugin:${id}` as const)];
}

const STAGING_SITE_COLUMNS =
  "staging_host, cookie_enabled, basic_auth_enabled, basic_auth_user, basic_auth_nonce, header_enabled, header_name, header_nonce, ip_allowlist, served_run_id, served_location, build_origin";
const STAGING_SITE_RECORDSET =
  "staging_host text, cookie_enabled boolean, basic_auth_enabled boolean, basic_auth_user text, basic_auth_nonce text, header_enabled boolean, header_name text, header_nonce text, ip_allowlist jsonb, served_run_id uuid, served_location text, build_origin text";

/**
 * #1330 — write the staging gateway's row. An upsert, not a replace: a
 * publisher that does not hold the gate key (the migration job) leaves the
 * published key as it is instead of clearing it, without reading it back.
 */
async function writeStagingSite(
  tx: ProjectionTx,
  data: readonly Row[],
  gateSecret: string | null,
): Promise<void> {
  const row = data[0];
  if (!row) {
    await tx.execute(sql`DELETE FROM published_staging_site`);
    return;
  }
  const updates = STAGING_SITE_COLUMNS.split(", ")
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(", ");
  const json = JSON.stringify([{ ...row, gate_secret: gateSecret }]);
  await tx.execute(sql`
    INSERT INTO published_staging_site (id, ${sql.raw(STAGING_SITE_COLUMNS)}, gate_secret)
    SELECT 1, ${sql.raw(STAGING_SITE_COLUMNS)}, gate_secret
    FROM jsonb_to_recordset((${json}::text)::jsonb) AS x(${sql.raw(STAGING_SITE_RECORDSET)}, gate_secret text)
    ON CONFLICT (id) DO UPDATE SET ${sql.raw(updates)},
      gate_secret = COALESCE(EXCLUDED.gate_secret, published_staging_site.gate_secret)
  `);
}

/**
 * #1594 — write the comments `snap` carries, each only where no publish of
 * a later read wrote that comment (`published_comment_generations`, one
 * row per comment, raised only). Comments are published one by one as
 * moderation changes them, so a later publish does not cover an earlier
 * one: it may carry other comments. A full resync claims every comment it
 * knows and every one published now.
 *
 * Previous-release publishers keep no generations; under the marker's
 * lock, a mark later than both this read and the newest current publisher's
 * read is theirs, and the comments are left to the next drain (the caller
 * keeps their outbox rows).
 *
 * @returns how many comments a per-entity publish changed (0 for a full
 *   resync), or null when the comments were left alone.
 */
async function writeComments(
  tx: ProjectionTx,
  target: PublicTarget,
  snap: Snapshot,
  gen: Generation,
): Promise<number | null> {
  const marked = await lockMarker(tx, "comments", gen);
  const [current] = (await rows(
    tx,
    sql`SELECT read_at::text AS at FROM published_projection_generations
        WHERE unit = 'comments' FOR UPDATE`,
  )) as unknown as { at: string }[];
  if (
    marked !== null &&
    (await later(tx, marked, gen.readAt)) &&
    (current === undefined || (await later(tx, marked, current.at)))
  ) {
    return null;
  }
  await tx.execute(sql`
    INSERT INTO published_projection_generations (unit, generation, read_at)
    VALUES ('comments', ${gen.generation}::bigint, ${gen.readAt}::timestamptz)
    ON CONFLICT (unit) DO UPDATE SET
      generation = GREATEST(published_projection_generations.generation, EXCLUDED.generation),
      read_at = GREATEST(published_projection_generations.read_at, EXCLUDED.read_at)
  `);
  const carried = snap.allComments
    ? new Map(snap.allComments.map((r) => [String(r.id), r] as const))
    : snap.commentChanges;
  const candidates = snap.allComments
    ? sql`SELECT id FROM unnest(${uuidArray([...carried.keys()])}) AS c(id)
          UNION SELECT id FROM published_comments`
    : sql`SELECT id FROM unnest(${uuidArray([...carried.keys()])}) AS c(id)`;
  const claimed = (await rows(
    tx,
    sql`
      INSERT INTO published_comment_generations (id, generation)
      SELECT id, ${gen.generation}::bigint FROM (${candidates}) AS candidates ORDER BY id
      ON CONFLICT (id) DO UPDATE SET generation = EXCLUDED.generation
        WHERE published_comment_generations.generation < EXCLUDED.generation
      RETURNING id::text AS id
    `,
  )) as unknown as { id: string }[];
  const ids = claimed.map((r) => r.id);
  if (ids.length > 0) {
    await tx.execute(sql`DELETE FROM published_comments WHERE id = ANY(${uuidArray(ids)})`);
    const shown = target === "live" ? "shown_live" : "shown_staging";
    const approved = ids
      .map((id) => carried.get(id) ?? null)
      .filter((r): r is Row => r !== null && r[shown] === true);
    await insertRows(tx, "published_comments", COMMENT_COLUMNS, COMMENT_RECORDSET, approved);
  }
  return snap.allComments ? 0 : snap.commentChanges.size;
}

async function writeSnapshot(
  tx: ProjectionTx,
  target: PublicTarget,
  snap: Snapshot,
  gateSecret: string | null,
  gen: Generation,
): Promise<{ sections: ProjectionSection[]; comments: number; skipped: ProjectionUnit[] }> {
  const sections: ProjectionSection[] = [];
  const skipped: ProjectionUnit[] = [];
  /** Claim `unit` when the snapshot carries it (see {@link claimUnit}). */
  const may = async (
    unit: Exclude<ProjectionUnit, "comments">,
    carried: boolean,
  ): Promise<boolean> => {
    if (!carried) return false;
    if (await claimUnit(tx, unit, gen)) return true;
    skipped.push(unit);
    return false;
  };
  const settings = snap.settings?.[target];
  const claimedSettings = await may("settings", settings !== undefined);
  if (claimedSettings) {
    // #1654 — independent of the cookie secret: an environment without
    // visitor-AI settings has no row, and its gateway refuses every chat.
    await replaceAll(
      tx,
      "published_visitor_ai",
      "enabled, provider, model, pricing, daily_cap_microcents, monthly_cap_microcents, conversation_cap_microcents, max_concurrent, max_turns, max_question_chars, max_answer_tokens, key_provider",
      "enabled boolean, provider text, model text, pricing jsonb, daily_cap_microcents bigint, monthly_cap_microcents bigint, conversation_cap_microcents bigint, max_concurrent int, max_turns int, max_question_chars int, max_answer_tokens int, key_provider text",
      snap.visitorAi?.[target] ?? [],
    );
  }
  if (!claimedSettings) {
    // Not carried, or a newer publish wrote it.
  } else if (settings && settings.length > 0) {
    await replaceAll(
      tx,
      "published_gateway_settings",
      `cookie_secret, max_body_bytes, captcha_provider, captcha_pow_target_prefix, live_origins, mail_link_key, ${GATEWAY_MAIL_SETTINGS_COLUMNS}`,
      `cookie_secret text, max_body_bytes int, captcha_provider text, captcha_pow_target_prefix text, live_origins text[], mail_link_key text, ${GATEWAY_MAIL_SETTINGS_RECORDSET}`,
      settings,
    );
    sections.push("settings");
  } else if (settings) {
    // The secret is gone: the old row must not keep the gateway accepting
    // cookies signed with it, so the section becomes unpublished again.
    await tx.execute(sql`DELETE FROM published_gateway_settings`);
    await tx.execute(sql`DELETE FROM published_projection_sections WHERE section = 'settings'`);
  }
  if (await may("staging", snap.staging !== undefined)) {
    await replaceAll(
      tx,
      "published_staging_access",
      "staging_host, cookie_enabled, basic_auth_enabled, basic_auth_user, basic_auth_nonce, header_enabled, header_name, header_nonce, ip_allowlist, origin_url",
      "staging_host text, cookie_enabled boolean, basic_auth_enabled boolean, basic_auth_user text, basic_auth_nonce text, header_enabled boolean, header_name text, header_nonce text, ip_allowlist jsonb, origin_url text",
      snap.staging ?? [],
    );
    sections.push("staging");
  }
  if (snap.stagingSite && (await may("staging_site", target === "staging"))) {
    await writeStagingSite(tx, snap.stagingSite, gateSecret);
    sections.push("staging_site");
  }
  if (snap.rateLimits && (await may("rate_limits", true))) {
    await replaceAll(
      tx,
      "published_rate_limits",
      "plugin_slug, operation, per_visitor_max, window_seconds",
      "plugin_slug text, operation text, per_visitor_max int, window_seconds int",
      snap.rateLimits,
    );
    sections.push("rate_limits");
  }
  // #1157 — the live site gets its redirects from the hosting provider;
  // the staging gateway serves them itself, from here: the live rows and
  // (#1550) the Staged changes it applies against the staged build.
  if (snap.redirects && (await may("redirects", target === "staging"))) {
    await replaceAll(
      tx,
      "published_redirects",
      "id, from_path, to_path, status_code",
      "id uuid, from_path text, to_path text, status_code int",
      snap.redirects,
    );
    await replaceAll(
      tx,
      "published_redirect_changes",
      "id, address, from_path, to_path, status_code, automatic",
      "id uuid, address text, from_path text, to_path text, status_code int, automatic boolean",
      snap.redirectChanges ?? [],
    );
    sections.push("redirects");
  }
  const release = snap.releases?.[target];
  if (release && (await may("plugins", true))) {
    sections.push(...(await writeRelease(tx, release, snap.collections?.[target] ?? [], target)));
  }
  let comments = 0;
  if (snap.allComments !== undefined || snap.commentChanges.size > 0) {
    const written = await writeComments(tx, target, snap, gen);
    if (written === null) {
      skipped.push("comments");
    } else {
      comments = written;
      sections.push("comments");
    }
  }
  for (const s of sections) await markPublished(tx, s, gen);
  return { sections, comments, skipped };
}

/** Write `snap` to every public database and collect what was published. */
async function writeAll(
  dbs: ProjectionDatabases,
  snap: Snapshot,
  gen: Generation,
): Promise<{
  sections: PublishReport["sections"];
  comments: number;
  superseded: PublishReport["superseded"];
}> {
  const sections: Record<PublicTarget, ProjectionSection[]> = { live: [], staging: [] };
  const superseded: Record<PublicTarget, string[]> = { live: [], staging: [] };
  let comments = 0;
  for (const target of PUBLIC_TARGETS) {
    await dbs.writePublic(target, async (ptx) => {
      const written = await writeSnapshot(ptx, target, snap, dbs.stagingGateSecret ?? null, gen);
      sections[target] = written.sections;
      superseded[target] = written.skipped;
      comments = Math.max(comments, written.comments);
    });
  }
  return { sections, comments, superseded };
}

function unreleasedOf(snap: Snapshot): PublicTarget[] {
  if (!snap.releases) return [];
  return PUBLIC_TARGETS.filter((t) => snap.releases?.[t] === null);
}

const ALL_SECTIONS: readonly ProjectionSection[] = [
  "settings",
  "staging",
  "rate_limits",
  "redirects",
  "plugins",
];

/**
 * An install from before #1329 has no frozen release state: freeze the
 * current main line once as the state both environments serve (the state
 * the live gateway was already serving), when this process can. A process
 * that cannot (an active plugin is not loaded here, or `declarations` is
 * null as in the migration job) leaves it to the admin's boot.
 */
async function bootstrapPointers(
  tx: ProjectionTx,
  declarations: VisitorProjectionDeclarations | null,
): Promise<void> {
  if (declarations === null) return;
  const pointed = (await rows(
    tx,
    sql`SELECT environment FROM projection_release_pointers`,
  )) as unknown as { environment: PublicTarget }[];
  const missing = PUBLIC_TARGETS.filter((t) => !pointed.some((p) => p.environment === t));
  if (missing.length === 0) return;
  const runId = crypto.randomUUID();
  try {
    await freezeRelease(tx, { runId, reason: "bootstrap", declarations, completeness: "required" });
  } catch (e) {
    if (e instanceof ReleaseFreezeError) return;
    throw e;
  }
  for (const env of missing) await pointRelease(tx, env, runId);
}

/**
 * #1633 — what an admin's full publish adds over the migration job's, as
 * one sha256: the visitor projections of the plugins it loaded (a
 * runtime-installed plugin's included; the migration job knows only the
 * shipped ones) and the staging gate key, which only an admin holds. The
 * key enters as its own sha256, so the stored digest reveals nothing of it.
 */
export function bootPublishInputsDigest(
  declarations: VisitorProjectionDeclarations,
  stagingGateSecret: string | null,
): string {
  const plugins = [...declarations]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, projection]) => [
      slug,
      projection === null
        ? null
        : Object.entries(projection)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([table, columns]) => [table, [...columns].sort()]),
    ]);
  const gateKey =
    stagingGateSecret === null
      ? null
      : createHash("sha256").update(stagingGateSecret).digest("hex");
  return createHash("sha256").update(JSON.stringify({ plugins, gateKey })).digest("hex");
}

/**
 * #1633 — whether an admin's boot must publish everything: when an
 * environment has no frozen release state yet (the first one needs every
 * active plugin loaded) or when the last full publish of an admin covered
 * other inputs ({@link bootPublishInputsDigest}). Otherwise the migration
 * job's publish after the last migration, the post-write drains and the
 * tick's backstop already published what a full publish would.
 *
 * Read without the projection lock: a publisher that published meanwhile
 * makes the full publish a repeat, never a mistake.
 */
export async function bootPublishDue(
  dbs: ProjectionDatabases,
  inputsDigest: string,
): Promise<boolean> {
  return dbs.readAdmin(async (tx) => {
    const pointed = (await rows(
      tx,
      sql`SELECT environment FROM projection_release_pointers`,
    )) as unknown as { environment: PublicTarget }[];
    if (PUBLIC_TARGETS.some((t) => !pointed.some((p) => p.environment === t))) return true;
    const last = (await rows(
      tx,
      sql`SELECT inputs_digest FROM projection_boot_publish WHERE id = 1`,
    )) as unknown as { inputs_digest: string }[];
    return last[0]?.inputs_digest !== inputsDigest;
  });
}

/** #1633 — record the inputs a full publish of an admin covered ({@link bootPublishDue}). */
export async function recordBootPublish(
  dbs: ProjectionDatabases,
  inputsDigest: string,
): Promise<void> {
  await dbs.readAdmin(async (tx) => {
    await tx.execute(sql`
      INSERT INTO projection_boot_publish (id, inputs_digest) VALUES (1, ${inputsDigest})
      ON CONFLICT (id) DO UPDATE
        SET inputs_digest = EXCLUDED.inputs_digest, published_at = now()
    `);
  });
}

/**
 * Publish everything to both public databases: the immediate sections, the
 * release sections each environment's pointer names, and — with
 * `comments: true` — a full resync of the approved comments (the migration
 * job; the admin's boot drains comment changes instead). Also consumes the
 * outbox it covers.
 *
 * `declarations` (the loaded plugins' projections) lets an install from
 * before #1329 bootstrap its frozen state; the migration job passes null
 * and leaves that to the admin.
 */
export async function publishPublicProjection(
  dbs: ProjectionDatabases,
  declarations: VisitorProjectionDeclarations | null,
  opts: { readonly comments: boolean; readonly lockWait?: ProjectionLockWait },
): Promise<PublishReport> {
  const read = await withProjectionLock(dbs, opts.lockWait ?? {}, async (tx) => {
    const gen = await readGeneration(tx);
    await bootstrapPointers(tx, declarations);
    const outbox = await readOutbox(tx);
    const commentIds = opts.comments ? new Set<string>() : outbox.commentIds;
    const snap = await readSnapshot(tx, new Set(ALL_SECTIONS), opts.comments, commentIds);
    return { gen, outbox, snap };
  });
  return writeAndConsume(dbs, read);
}

/** The write units an outbox section feeds ({@link readSnapshot}); a plugin's own rows feed none. */
function unitsOfSection(section: string): readonly string[] {
  if (section === "staging") return ["staging", "staging_site"];
  if (section.startsWith("plugin:")) return [];
  return [section];
}

/** What a publisher read under the projection lock (#1594). */
interface PublishRead {
  readonly gen: Generation;
  readonly outbox: OutboxBatch;
  readonly snap: Snapshot;
}

/**
 * #1594 — write what was read to both public databases, then consume the
 * outbox rows the read covered, in a short admin transaction of its own.
 * No admin transaction is open while the public databases are written:
 * the read committed (releasing the lock) before, and {@link claimUnit}
 * keeps an older read from overwriting a newer publish. A failed write
 * consumes nothing, so the next drain publishes the same changes again.
 */
async function writeAndConsume(
  dbs: ProjectionDatabases,
  read: PublishRead,
): Promise<PublishReport> {
  const written = await writeAll(dbs, read.snap, read.gen);
  // A unit left alone in either database keeps its outbox rows: the next
  // drain publishes it again from the state then (a newer publish usually
  // covered it already, and then that is a cheap repeat).
  const leftAlone = new Set([...written.superseded.live, ...written.superseded.staging]);
  const consumed = read.outbox.rows
    .filter((r) => !unitsOfSection(r.section).some((u) => leftAlone.has(u)))
    .map((r) => r.id);
  await dbs.readAdmin((tx) => consumeOutbox(tx, consumed));
  return {
    sections: written.sections,
    comments: written.comments,
    drained: read.outbox.count,
    unreleased: unreleasedOf(read.snap),
    superseded: written.superseded,
  };
}

interface OutboxBatch {
  /** Exactly the outbox ids read (and only those are consumed). */
  readonly ids: readonly string[];
  /** The same rows with the section each names. */
  readonly rows: readonly { readonly id: string; readonly section: string }[];
  readonly count: number;
  readonly sections: Set<ProjectionSection>;
  readonly commentIds: Set<string>;
}

const OUTBOX_BATCH = 5000;

/**
 * How long a publisher keeps asking for the projection lock while another
 * publisher holds it. Every pause is spent without a connection.
 */
export interface ProjectionLockWait {
  /** Give up after this long (default 15 s, the 0392 `lock_timeout` it replaces). */
  readonly waitMs?: number;
  /** Pause between two attempts (default 200 ms, jittered ±50 %). */
  readonly retryMs?: number;
  /** Overrides for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const DEFAULT_LOCK_WAIT_MS = 15_000;
const DEFAULT_LOCK_RETRY_MS = 200;

/**
 * Another publisher held the projection lock for the whole wait. Nothing
 * was published or consumed; the outbox keeps every change for the next
 * drain.
 */
export class ProjectionBusyError extends Error {
  override readonly name = "ProjectionBusyError";
  constructor(readonly waitedMs: number) {
    super(
      `another publisher held the gateway projection lock for ${waitedMs} ms; nothing was published and the outbox keeps the changes — the next drain publishes them`,
    );
  }
}

/**
 * Run `fn` in an admin transaction that holds the projection lock. When
 * another publisher holds it, the transaction ends at once (releasing its
 * connection) and a new one asks again after a pause, until
 * `wait.waitMs` has passed.
 *
 * @throws ProjectionBusyError when the lock never became free in time.
 */
export async function withProjectionLock<T>(
  dbs: ProjectionDatabases,
  wait: ProjectionLockWait,
  fn: (tx: ProjectionTx) => Promise<T>,
): Promise<T> {
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = wait.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const retryMs = wait.retryMs ?? DEFAULT_LOCK_RETRY_MS;
  const started = now();
  for (;;) {
    const attempt = await dbs.readAdmin(async (tx) => {
      const [row] = await rows(tx, PROJECTION_TRY_LOCK);
      if (row?.locked !== true) return { locked: false as const };
      const value = await fn(tx);
      // #1633 — what this read marked stale itself (the first frozen
      // release's pointers mark `plugins`) is in the outbox it read, or
      // stays there for the next drain. Asking the admin for a drain after
      // this commit would queue that drain behind this very publish, which
      // waits for this transaction: the boot hung for good.
      await tx.execute(sql`SELECT set_config('caelo.projection_dirty', 'off', true)`);
      return { locked: true as const, value };
    });
    if (attempt.locked) return attempt.value;
    const waited = now() - started;
    if (waited >= waitMs) throw new ProjectionBusyError(waited);
    // Jitter so publishers of several instances do not retry in lockstep.
    await sleep(Math.min(retryMs * (0.5 + Math.random()), Math.max(0, waitMs - waited)));
  }
}

async function readOutbox(tx: ProjectionTx): Promise<OutboxBatch> {
  const found = (await rows(
    tx,
    sql`SELECT id::text AS id, section, entity_id::text AS entity_id
        FROM public_projection_outbox ORDER BY id LIMIT ${OUTBOX_BATCH}`,
  )) as unknown as { id: string; section: string; entity_id: string | null }[];
  const sections = new Set<ProjectionSection>();
  const commentIds = new Set<string>();
  for (const r of found) {
    if (r.section === "comments") {
      if (r.entity_id && UUID_RE.test(r.entity_id)) commentIds.add(r.entity_id);
    } else if (!r.section.startsWith("plugin:")) {
      // A plugin's own rows changed in the admin: its published rows
      // follow the next frozen release, so the row is only consumed.
      sections.add(r.section as ProjectionSection);
    }
  }
  return {
    ids: found.map((r) => r.id),
    rows: found.map((r) => ({ id: r.id, section: r.section })),
    count: found.length,
    sections,
    commentIds,
  };
}

/**
 * Delete exactly the outbox rows this publish read — never a range. Ids
 * come from a sequence at INSERT time but become visible at COMMIT, so a
 * long transaction can commit a LOWER id while this publish runs; a range
 * delete (`id <= max`) would remove that row without its section ever
 * being republished. A row not read here stays for the next drain.
 *
 * Why reading then deleting by id is enough: an outbox row is written in
 * the same transaction as the source change, so once the row is visible
 * the change is committed, and the snapshot read that follows (later
 * statements, READ COMMITTED) sees it. A row that commits after the
 * outbox read is not deleted, so its section is published again later.
 */
async function consumeOutbox(tx: ProjectionTx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(
    sql`DELETE FROM public_projection_outbox
        WHERE id = ANY(string_to_array(${ids.join(",")}, ',')::bigint[])`,
  );
}

/**
 * Tests and test fixtures only — scripts/no-automatic-production-deploy.test.ts
 * fails on any other caller: freeze the current main line and point BOTH
 * environments at it, then publish everything, as a Stage followed by
 * Publish live would. Lets a test that changes plugin data see it on the
 * public side without running a build.
 *
 * `completeness` defaults to `required`; a fixture that shares its
 * database with suites activating other plugins passes `as-loaded`, which
 * is what a Stage freezes ({@link FreezeCompleteness}).
 *
 * The freeze runs as a person, like a Stage's (`deploy.start_trigger` runs
 * in the transaction of whoever asked for it), so it sees only what row
 * security shows them. Frozen as `system`, every suite missed that a Stage
 * froze each plugin without its actor (#1587).
 */
export async function releaseMainLineForTests(
  dbs: ProjectionDatabases,
  declarations: VisitorProjectionDeclarations,
  completeness: FreezeCompleteness = "required",
): Promise<PublishReport> {
  const read = await withProjectionLock(dbs, {}, async (tx) => {
    const gen = await readGeneration(tx);
    const runId = crypto.randomUUID();
    const [session] = await rows(
      tx,
      sql`SELECT current_setting('caelo.actor_kind', true) AS kind,
                 current_setting('caelo.actor_id', true) AS id`,
    );
    await tx.execute(sql`
      SELECT set_config('caelo.actor_kind', 'human', true),
             set_config('caelo.actor_id', ${crypto.randomUUID()}, true)`);
    await freezeRelease(tx, { runId, reason: "stage", declarations, completeness });
    await tx.execute(sql`
      SELECT set_config('caelo.actor_kind', ${String(session?.kind ?? "")}, true),
             set_config('caelo.actor_id', ${String(session?.id ?? "")}, true)`);
    for (const env of PUBLIC_TARGETS) await pointRelease(tx, env, runId);
    const outbox = await readOutbox(tx);
    const snap = await readSnapshot(tx, new Set(ALL_SECTIONS), true, new Set());
    return { gen, outbox, snap };
  });
  return writeAndConsume(dbs, read);
}

/**
 * Republish to both public databases whatever the outbox says is stale,
 * then consume those rows. Cheap when the outbox is empty (one indexed
 * read under the lock). Release sections are published from each
 * environment's frozen state ({@link narrowRelease}), never the main line.
 */
export async function drainPublicProjection(
  dbs: ProjectionDatabases,
  opts: { readonly lockWait?: ProjectionLockWait } = {},
): Promise<PublishReport> {
  const empty = { live: [], staging: [] };
  const read = await withProjectionLock(
    dbs,
    opts.lockWait ?? {},
    async (tx): Promise<PublishRead | PublishReport> => {
      const gen = await readGeneration(tx);
      const outbox = await readOutbox(tx);
      if (outbox.count === 0) {
        return { sections: empty, comments: 0, drained: 0, unreleased: [], superseded: empty };
      }
      if (outbox.sections.size === 0 && outbox.commentIds.size === 0) {
        // Nothing to publish (a plugin's own rows follow the next release):
        // consumed here, nothing is written to a public database.
        await consumeOutbox(tx, outbox.ids);
        return {
          sections: empty,
          comments: 0,
          drained: outbox.count,
          unreleased: [],
          superseded: empty,
        };
      }
      const snap = await readSnapshot(tx, outbox.sections, false, outbox.commentIds);
      return { gen, outbox, snap };
    },
  );
  return "snap" in read ? writeAndConsume(dbs, read) : read;
}
