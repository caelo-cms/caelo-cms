// SPDX-License-Identifier: MPL-2.0

/**
 * What each flow of a working day costs the database, one flow at a time
 * against a running admin on the seeded fixture: an editor's page load, a
 * preview, an AI agent's edit turn, a Stage, the scheduler tick, and the
 * background work that follows (the plugins' change consumers).
 *
 * The scale gate (run.ts) measures latency under 25 concurrent clients;
 * this measures the database work behind one flow, so a statement whose
 * cost follows the site or the edit history shows by name. Before each
 * flow it vacuums the site's databases, resets `pg_stat_statements` and the
 * table statistics, runs the flow alone, waits for the admin to go quiet
 * and reads: statements, rows returned, buffers touched, temp bytes
 * written, execution time, the statements with the most buffers and the
 * tables read sequentially.
 *
 * #1853 — a flow's buffers are the blocks of the site's own tables,
 * indexes and TOAST it read or wrote, in all three databases
 * (`pg_statio_user_tables`), not the statements' buffers: those also count
 * the system catalog a connection reads when it first opens a table or runs
 * a function (a cold pooled connection cost `caelo_branch_visible` 200
 * buffers a call, a warm one 64), so the same code measured 24 % apart from
 * run to run. And every database is vacuumed before each flow (autovacuum is
 * off in the job), so the dead rows earlier flows and the plugin heartbeats
 * left do not make a later flow read more. `statementBuffers` keeps the
 * statements' count, for reading a profile.
 *
 * And each flow starts on new connections (the admin's pool is closed
 * before it, `freshConnections` below): those blocks include the
 * index metapages a connection reads the first time it plans a table, and
 * which of the pool's connections had planned which table before the flow
 * was chance (docs/dev/scale-gate.md, "Determinism").
 *
 *   bun scripts/scale-gate/profile-flows.ts --fixture fixture.json \
 *     --base-url http://localhost:4391 --out flows.json [--baseline before.json] \
 *     [--undeclared-reads <the admin's CAELO_UNDECLARED_READS_FILE>]
 *
 * Needs `PG_SUPERUSER_URL` (resets and reads the statistics) and
 * `CAELO_INTERNAL_SECRET` (the tick), and `pg_stat_statements` preloaded.
 * Wall time on a laptop says little about a db-f1-micro: compare
 * statements, rows and buffers.
 */

import { SQL } from "bun";
import { mintTickToken } from "../../packages/admin-core/src/scheduler/clock.ts";
import { JOURNAL_CHANNEL } from "../../packages/shared/src/change-journal.ts";
import type { ScaleGateFixture } from "./fixture.ts";
import { CHANGE_CONSUMER_SLUGS } from "./plugins.ts";
import { WHOLE_READ_MIN_ROWS, type WholeIndexRead, wholeReadsOf } from "./whole-reads.ts";

/** One statement of a flow, by its normalised text. */
export interface FlowStatement {
  readonly calls: number;
  readonly rows: number;
  readonly buffers: number;
  readonly tempBytes: number;
  readonly ms: number;
  readonly query: string;
}

/**
 * A flow's top-level statements by what they are, so a flow's size can be
 * read as scaffolding, repetition and work:
 *
 * - `transactions`: BEGIN, COMMIT and ROLLBACK;
 * - `settings`: the per-transaction settings (`set_config`, `SET LOCAL`);
 * - `access`: the branch and permission checks every operation makes
 *   (`caelo_branch_visible`, the caller's permissions, the session);
 * - `audit`: audit log inserts;
 * - `journal`: journal-mark checks and change polls (cache freshness);
 * - `repeats`: calls of a statement text beyond its first in the flow,
 *   not counted in the kinds above (the same read asked again, or the same
 *   write once per row);
 * - `distinct`: the statement texts left, each counted once.
 *
 * `nested` is not part of the sum: calls of statements run inside
 * triggers and SQL functions (`pg_stat_statements.track = all`), which
 * cost the database work without a round trip.
 */
export interface FlowBreakdown {
  readonly transactions: number;
  readonly settings: number;
  readonly access: number;
  readonly audit: number;
  readonly journal: number;
  readonly repeats: number;
  readonly distinct: number;
  readonly nested: number;
}

/** One flow's database cost. */
export interface FlowCost {
  /** Wall time of the flow's requests, milliseconds. */
  readonly wallMs: number;
  readonly statements: number;
  readonly rows: number;
  /**
   * Blocks of the site's tables, indexes and TOAST the flow read or wrote,
   * in all three databases (`pg_statio_user_tables`): its data work, without
   * the system catalog a cold connection reads.
   */
  readonly buffers: number;
  /** The statements' own buffers (`pg_stat_statements`), catalog reads included. */
  readonly statementBuffers: number;
  /**
   * Every table (with its indexes and TOAST) the flow touched, the most
   * blocks first, so two runs' {@link buffers} can be compared table by
   * table: the eight largest alone hid what moved.
   */
  readonly bufferTables: Readonly<Record<string, number>>;
  readonly tempBytes: number;
  readonly execMs: number;
  /** Rows read by sequential scans, per table (the five largest). */
  readonly seqRows: Readonly<Record<string, number>>;
  /**
   * Tables the flow read whole: at least a table's worth of rows through
   * sequential scans, or an index's worth of entries through one of its
   * indexes (#1853: a partial index read whole), for tables and indexes of
   * {@link WHOLE_READ_MIN_ROWS} rows or more (`whole-reads.ts`). The budget
   * names the ones each flow may read whole.
   */
  readonly wholeReads: readonly string[];
  /**
   * The indexes one scan of which read (nearly) every entry, the evidence
   * for their tables in {@link wholeReads}: entries read, scans, and the
   * index's entries counted before the flows (`whole-reads.ts`).
   */
  readonly wholeReadIndexes?: readonly WholeIndexRead[];
  /**
   * Per table read whole, the statements that name it, the most rows
   * first (five): which one read it is in their plans (`plan-scans.ts`),
   * but a cheap scan of a small table is never among {@link top}.
   */
  readonly wholeReadStatements?: Readonly<
    Record<string, readonly { calls: number; rows: number; buffers: number; query: string }[]>
  >;
  readonly top: readonly FlowStatement[];
  /** What the statements are, by kind ({@link FlowBreakdown}). */
  readonly breakdown: FlowBreakdown;
  /** The statements sent most often (the thirty with the most calls). */
  readonly topByCalls: readonly { readonly calls: number; readonly query: string }[];
  /**
   * #1853 — operations of the flow whose transaction wrote nothing and that
   * are not declared `readOnly`, from the admin's `CAELO_UNDECLARED_READS_FILE`
   * (`--undeclared-reads`); absent without it.
   */
  readonly undeclaredReads?: readonly string[];
  /**
   * Statements whose planned cost is above `jit_above_cost` (100,000 by
   * default): with `jit = on` Postgres compiles each execution of them.
   * From `EXPLAIN (GENERIC_PLAN)` of the flow's statements, as a superuser
   * (so without the RLS filters, a little below the real cost).
   */
  readonly jit: {
    readonly statements: number;
    readonly calls: number;
    readonly costliest: readonly string[];
  };
  readonly note?: string;
}

function arg(flag: string, fallback?: string): string {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v !== undefined) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`${flag} is required`);
}

/**
 * The superuser URL of each of the site's databases (cms_admin, cms_public,
 * cms_public_staging): `superUrl` with the database of each admin URL.
 */
function siteDatabases(superUrl: string): string[] {
  return [
    "ADMIN_DATABASE_URL",
    "PUBLIC_ADMIN_DATABASE_URL",
    "PUBLIC_STAGING_ADMIN_DATABASE_URL",
  ].map((name) => {
    const from = process.env[name];
    if (!from) throw new Error(`${name} is required: the profile reads each site database`);
    const url = new URL(superUrl);
    url.pathname = new URL(from).pathname;
    return url.toString();
  });
}

const BLOCK_BYTES = 8192;
/** What starts a flow's marker statement in the server log (plan-scans.ts). */
export const FLOW_MARKER = "caelo-flow: ";

/** Tables below this many pages are rewritten compactly before the first flow. */
const SMALL_TABLE_PAGES = 128;
/** The plugin host renews its runtime heartbeat at a request's start once it is this old. */
const HEARTBEAT_REFRESH_SECONDS = 30;
/**
 * A flow's requests are done within this many seconds of its start (all
 * but the Stages of the larger site): it starts with a heartbeat young
 * enough that none comes due in that time.
 */
const FLOW_WINDOW_SECONDS = 10;
/**
 * How long the admin is quiet before table statistics are reset or read.
 * A backend sends its table counters (`pg_stat_user_tables`) at most once
 * a second; what it counted after its last send goes out once it has been
 * idle for 10 s (`PGSTAT_IDLE_INTERVAL`, pgstat.c). So the last whole
 * reads of a busy flow arrived after the profiler had read that flow, and
 * landed in the next one: in run 46751395833 the undo at 3,620 pages
 * "read" `pages` and `page_terms` whole, which the Stage before it does
 * and the undo does not. Measured on Postgres 17: a backend that ran
 * reads for 1.5 s had the last third of them counted 9.6 s after it went
 * idle. `pg_stat_statements` counts at each statement's end, without lag.
 */
const STATS_FLUSH_MS = 11_000;
/** How long the admin is quiet before the next write of a flow that settles between its writes. */
const STEP_QUIET_MS = 1500;
/** A Stage that has not finished after this long fails the profile. */
const STAGE_TIMEOUT_MS = 20 * 60 * 1000;
/** The draft feed's first full passes that have not ended after this long fail the profile. */
const DRAFT_PASS_TIMEOUT_MS = 20 * 60 * 1000;
/** Postgres's default `jit_above_cost`. */
const JIT_ABOVE_COST = 100_000;
/**
 * How long the admin keeps a resolved AI provider (`TTL_MS` of
 * packages/admin-core/src/ai/provider-resolver.ts). An MCP request reads
 * the provider's key again (a transaction of four statements) once the
 * entry is older; no flow starts sooner after the last tool call.
 */
const PROVIDER_CACHE_MS = 60_000;
/**
 * The least time between the starts of two of the profiler's requests. A
 * request's start reads the plugin rows (`syncPluginHost`) unless one did
 * within the last two seconds (`CHECK_INTERVAL_MS` of
 * packages/plugin-host/src/reconcile.ts, five statements), so whether a
 * request paid the read followed how long the one before it took: the
 * agent reads measured 562 or 567 statements on the same code. Spaced,
 * every request reads them once.
 */
const REQUEST_GAP_MS = 2_500;

async function main(): Promise<void> {
  const fixture = (await Bun.file(arg("--fixture")).json()) as ScaleGateFixture;
  const baseUrl = arg("--base-url").replace(/\/$/, "");
  const out = arg("--out", "");
  const baselinePath = arg("--baseline", "");
  const quietMs = Number(arg("--quiet-ms", "3000"));
  // #1853 — the file the admin appends undeclared reads to
  // (CAELO_UNDECLARED_READS_FILE): emptied before each flow, read after it.
  const undeclaredFile = arg("--undeclared-reads", "");
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error(
      "profile-flows.ts resets the server's statistics as a superuser, writes through MCP and runs real Stages: point it at the seeded throwaway install and set CAELO_SCALE_GATE_THROWAWAY_DB=1",
    );
  }
  const superUrl = process.env.PG_SUPERUSER_URL;
  const secret = process.env.CAELO_INTERNAL_SECRET;
  if (!superUrl || !secret)
    throw new Error("PG_SUPERUSER_URL and CAELO_INTERNAL_SECRET are required");
  const pg = new SQL(superUrl, { max: 1 });
  await pg.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  // #1853 — the site's three databases, as a superuser: each is vacuumed
  // before a flow, and its table statistics are reset and read around it.
  const databases = siteDatabases(superUrl).map((url) => new SQL(url, { max: 1 }));
  /** Send this connection's pending statistics now, not when it next idles. */
  const flushStats = async (db: SQL): Promise<void> => {
    await db`SELECT pg_stat_force_next_flush()`;
    await db`SELECT 1`;
  };
  // The profiler's own statements (its waits, its checks, this role's) are
  // no part of any flow: only what the admin's roles sent is counted.
  const own = (await pg`SELECT oid::text AS oid FROM pg_roles WHERE rolname = current_user`) as {
    oid: string;
  }[];
  const ownRole = Number(own[0]?.oid ?? 0);
  // Rows per table, counted once: what "read whole" is measured against.
  const tableRows = new Map<string, number>();
  for (const t of (await pg`
    SELECT schemaname || '.' || relname AS t FROM pg_stat_user_tables`) as { t: string }[]) {
    const [schema, name] = t.t.split(".") as [string, string];
    const n = (await pg.unsafe(`SELECT count(*)::bigint AS n FROM "${schema}"."${name}"`)) as {
      n: string;
    }[];
    tableRows.set(t.t, Number(n[0]?.n ?? 0));
  }
  // Entries per index of those tables, counted once the same way: what an
  // index "read whole" is measured against. Not `pg_class.reltuples`:
  // VACUUM leaves that at ANALYZE's sample estimate when it skips vacuuming
  // an index (few dead rows), and at 3,620 pages the estimate sat above the
  // live count. A partial index holds the rows that meet its predicate.
  const indexEntries = new Map<string, number>();
  for (const i of (await pg`
    SELECT n.nspname || '.' || t.relname AS t, n.nspname || '.' || c.relname AS i,
           pg_get_expr(x.indpred, x.indrelid) AS pred
      FROM pg_index x
      JOIN pg_class c ON c.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`) as {
    t: string;
    i: string;
    pred: string | null;
  }[]) {
    const rows = tableRows.get(i.t) ?? 0;
    if (rows < WHOLE_READ_MIN_ROWS) continue;
    if (i.pred === null) {
      indexEntries.set(i.i, rows);
      continue;
    }
    const [schema, name] = i.t.split(".") as [string, string];
    const n = (await pg.unsafe(
      `SELECT count(*)::bigint AS n FROM "${schema}"."${name}" WHERE ${i.pred}`,
    )) as { n: string }[];
    indexEntries.set(i.i, Number(n[0]?.n ?? 0));
  }

  const editor = fixture.editors[0];
  const token = fixture.mcpTokens[0];
  if (!editor || !token) throw new Error("the fixture has no editor or no MCP token");
  const cookie = { cookie: `caelo_session=${editor.sessionToken}` };
  const mcp = { "content-type": "application/json", "x-caelo-mcp-token": token };
  /** When the profiler last sent the admin a request. */
  let lastRequestAt = 0;
  /** Wait until {@link REQUEST_GAP_MS} has passed since the last request started. */
  const pace = async (): Promise<void> => {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    lastRequestAt = Date.now();
  };
  const get = async (path: string): Promise<string> => {
    await pace();
    const res = await fetch(`${baseUrl}${path}`, { headers: cookie });
    const text = await res.text();
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return text;
  };
  let chatSessionId = "";
  /** When the last MCP tool call answered, measured or not. */
  let lastToolAt = 0;
  const tool = async (toolName: string, args: unknown): Promise<string> => {
    for (;;) {
      await pace();
      const res = await fetch(`${baseUrl}/api/mcp/tool`, {
        method: "POST",
        headers: mcp,
        body: JSON.stringify({ toolName, args, chatSessionId }),
      });
      const text = await res.text();
      if (res.status === 429) {
        await Bun.sleep(2000);
        continue;
      }
      if (!res.ok) throw new Error(`${toolName}: HTTP ${res.status} ${text.slice(0, 400)}`);
      const body = JSON.parse(text) as { ok: boolean; content: string };
      if (!body.ok) throw new Error(`${toolName}: ${body.content.slice(0, 600)}`);
      lastToolAt = Date.now();
      return body.content;
    }
  };

  // The admin's statement count as last seen, and when it last changed:
  // kept across waits, so a wait for a quiet the admin has already kept
  // since an earlier one costs nothing.
  let seenCalls = -1;
  let seenChangeAt = Date.now();
  /** Wait until no statement of the admin has run for `ms` (default `quietMs`). */
  const quiet = async (ms = quietMs): Promise<void> => {
    for (;;) {
      const r = (await pg`
        SELECT COALESCE(sum(calls), 0)::bigint AS n FROM pg_stat_statements
         WHERE userid <> ${ownRole}`) as { n: string }[];
      const n = Number(r[0]?.n ?? 0);
      if (n !== seenCalls) {
        seenCalls = n;
        seenChangeAt = Date.now();
      } else if (Date.now() - seenChangeAt >= ms) return;
      await Bun.sleep(250);
    }
  };

  /**
   * Keep the plugin host's heartbeat out of the flow. Every admin request
   * starts by confirming the plugin runtime rows once they are 30 s old
   * (plugin-host `refreshRuntimeHeartbeat`, 7 statements), so the refresh
   * lands in whichever flow is running when it comes due. A flow starts
   * with a heartbeat that stays younger than 30 s for the next
   * {@link FLOW_WINDOW_SECONDS}: when it would not, wait until it is due,
   * let an unmeasured request renew it, and let that request's table
   * statistics arrive before the flow's are reset. A flow longer than
   * that (a Stage of the larger site) still holds one; that is the flow's
   * own time, not chance.
   */
  const settleHeartbeat = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) {
      const r = (await pg`
        SELECT extract(epoch FROM now() - max(heartbeat_at))::float8 AS age
          FROM plugin_runtime`) as { age: number | null }[];
      const age = r[0]?.age;
      if (age === null || age === undefined) return;
      if (age + FLOW_WINDOW_SECONDS < HEARTBEAT_REFRESH_SECONDS) return;
      if (age < HEARTBEAT_REFRESH_SECONDS + 0.5) {
        await Bun.sleep((HEARTBEAT_REFRESH_SECONDS + 0.5 - age) * 1000);
      }
      await get("/api/notifications");
      await quiet(STATS_FLUSH_MS);
    }
    throw new Error("the plugin runtime heartbeat did not renew: is the plugin host running?");
  };

  /**
   * #1843 — every draft-feed subscriber's first full pass ends before the
   * first flow. The fixture activates the shipped plugins, and a plugin
   * that follows the draft feed passes every module, instance, list and
   * page of main once after activation, ten chunks per drain. Until it
   * ends, each drain a flow's write wakes runs ten more chunks of it, and
   * the flow measures the plugin's activation instead of its own work (run
   * 46954845786: an edit turn of 6,041 statements, 80 chunks of the pass,
   * where the turn itself is about 855). Each drain is woken as a journal
   * write wakes it (NOTIFY on the journal's channel), never by the tick,
   * so the tick flows still find their tasks due.
   */
  const settleDraftPasses = async (): Promise<void> => {
    const started = Date.now();
    for (let drains = 0; ; drains += 1) {
      const [state] = (await pg.begin(async (tx) => {
        // change_consumers is system-scoped (RLS, migration 0430).
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        return tx`
          SELECT count(*)::int AS registered,
                 count(*) FILTER (WHERE rebuild_pending OR page_target IS NOT NULL)::int AS passing
            FROM change_consumers WHERE name LIKE 'feed:%'`;
      })) as { registered: number; passing: number }[];
      if (state && state.registered >= CHANGE_CONSUMER_SLUGS.length && state.passing === 0) {
        console.log(
          `[flow] the draft feed's first passes ended after ${drains} drains, ${Math.round((Date.now() - started) / 1000)} s (not a flow)`,
        );
        return;
      }
      if (Date.now() - started > DRAFT_PASS_TIMEOUT_MS)
        throw new Error(
          `the draft feed's first passes did not end within ${DRAFT_PASS_TIMEOUT_MS / 60_000} min: ${state?.registered ?? 0} of ${CHANGE_CONSUMER_SLUGS.length} subscribers registered, ${state?.passing ?? 0} still passing`,
        );
      await pg.unsafe(`NOTIFY ${JOURNAL_CHANNEL}`);
      await quiet(STEP_QUIET_MS);
    }
  };

  /** The heartbeat stays younger than its refresh age for the next flow window. */
  const heartbeatStaysYoung = async (): Promise<boolean> => {
    const r = (await pg`
      SELECT extract(epoch FROM now() - max(heartbeat_at))::float8 AS age
        FROM plugin_runtime`) as { age: number | null }[];
    const age = r[0]?.age;
    return (
      age === null || age === undefined || age + FLOW_WINDOW_SECONDS < HEARTBEAT_REFRESH_SECONDS
    );
  };
  /**
   * Keep the MCP tokens' last-use renewal out of the flow. A tool call
   * writes its token's `last_used_at` once that is a minute old
   * (`LAST_USED_STALE_SECONDS`, mcp_principal.ts), in a transaction of
   * five statements, so the renewal landed in whichever MCP flow started a
   * minute after the last one had: the link check measured 128 or 133
   * statements on the same code. Marked used right before the vacuum that
   * removes the old row version, no flow shorter than a minute renews it.
   * `mcp_tokens` is outside the change journal (`change-journal.ts`), so
   * the write wakes no consumer.
   */
  const markMcpTokensUsed = async (): Promise<void> => {
    await pg`UPDATE mcp_tokens SET last_used_at = now() WHERE revoked_at IS NULL`;
  };
  /**
   * Vacuum every site database once no other backend holds a snapshot:
   * row versions a snapshot can still see are not removed, and a later
   * lookup then reads the page they sit on too (one block more per read of
   * `plugins` in one run of five).
   */
  const vacuumAll = async (): Promise<void> => {
    for (const db of databases) {
      for (let waited = 0; ; waited += 100) {
        const r = (await db`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid()
             AND backend_xmin IS NOT NULL`) as { n: number }[];
        if ((r[0]?.n ?? 0) === 0) break;
        if (waited >= 30_000)
          throw new Error("a backend held a snapshot for 30 s: nothing to vacuum against");
        await Bun.sleep(100);
      }
      await db.unsafe("VACUUM");
      await flushStats(db);
    }
  };

  /**
   * Rewrite every table of the site's databases smaller than
   * {@link SMALL_TABLE_PAGES} pages (`VACUUM (FULL)`: the table and its
   * indexes rebuilt compactly), so their layout does not depend on the
   * boot's history. Larger tables are left to the vacuum before each flow.
   */
  const compactSmallTables = async (): Promise<void> => {
    for (const db of databases) {
      const small = (await db`
        SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS t
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r' AND c.relpersistence = 'p'
           AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
           AND c.relpages < ${SMALL_TABLE_PAGES}
         ORDER BY 1`) as { t: string }[];
      for (const r of small) await db.unsafe(`VACUUM (FULL) ${r.t}`);
      await flushStats(db);
    }
  };

  /**
   * Close the admin's pooled connections in every site database, so each
   * flow starts on new ones and its blocks do not depend on what the pool
   * served before it.
   *
   * A connection keeps per-table state the flow's blocks count. The first
   * time it plans a table it reads the metapage of each of the table's
   * B-tree indexes (`_bt_getrootheight`), and keeps it until the index's
   * cache entry is invalidated, which the vacuum before each flow and the
   * compaction before the first do; and it plans a prepared statement for
   * its parameters on its first five runs. Bun hands each transaction the
   * connection that has been idle the longest, so a flow's transactions go
   * round all of the pool's connections, and which of them already knew a
   * table was chance: on the same code, the first preview measured 4,482
   * to 4,529 blocks in CI, and two runs differed by one block on every
   * index of one table at a time. New connections at every flow's start
   * are the same in every run; they are also what production runs on after
   * each pool lifetime and after every pause past the idle time (#1971).
   *
   * Not the LISTEN connection (the journal's wake-ups, whose last statement
   * is its LISTEN): closing it would tell the subscribers the stream had a
   * gap. Only once no admin connection is busy (the vacuum before has
   * waited for every snapshot). The pool opens the new ones at the flow's
   * first statement; the settings they start with travel in the startup
   * message, so opening them adds no statement.
   */
  const freshConnections = async (): Promise<void> => {
    for (const db of databases) {
      for (let waited = 0; ; waited += 100) {
        const busy = (await db`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid()
             AND backend_type = 'client backend' AND usename <> current_user
             AND state <> 'idle'`) as { n: number }[];
        if ((busy[0]?.n ?? 0) === 0) break;
        if (waited >= 30_000)
          throw new Error("an admin connection stayed busy for 30 s: cannot close the pool");
        await Bun.sleep(100);
      }
      const closed = (await db`
        SELECT pid, pg_terminate_backend(pid, 10000) AS gone FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND backend_type = 'client backend' AND usename <> current_user
           AND query !~* '^\\s*(un)?listen\\M'`) as { pid: number; gone: boolean }[];
      const left = closed.filter((c) => !c.gone).map((c) => c.pid);
      if (left.length > 0)
        throw new Error(`admin connections ${left.join(", ")} did not close within 10 s`);
    }
  };

  const flows: Record<string, FlowCost> = {};
  const flow = async (name: string, run: () => Promise<string | undefined>): Promise<void> => {
    // The provider the last tool call resolved has expired, so every flow
    // that makes MCP calls reads it once, at its first: within a minute of
    // the previous flow's calls (or of the write a Stage ships, made just
    // before it) it was a matter of how long the waits below took, and the
    // link check measured 128 or 132 statements on the same code.
    const sinceTool = Date.now() - lastToolAt;
    if (sinceTool <= PROVIDER_CACHE_MS) await Bun.sleep(PROVIDER_CACHE_MS + 1000 - sinceTool);
    // Everything before the flow has sent its table statistics, so none
    // of it is counted after the reset.
    await quiet(STATS_FLUSH_MS);
    // No dead rows of earlier flows or heartbeats left to read (autovacuum
    // is off in the job): vacuumed last, after the heartbeat's own request,
    // and checked again in case the vacuum took up the heartbeat's window.
    for (let attempt = 0; ; attempt += 1) {
      await settleHeartbeat();
      await markMcpTokensUsed();
      await vacuumAll();
      if (await heartbeatStaysYoung()) break;
      if (attempt === 3)
        throw new Error("the vacuum keeps outlasting the plugin heartbeat's window");
    }
    // The terminated backends send their table statistics as they exit,
    // before the reset below.
    await freshConnections();
    await flushStats(pg);
    await pg`SELECT pg_stat_statements_reset()`;
    // The reset is not the admin's doing: the wait after the flow starts
    // from the admin's own last statement.
    seenCalls = 0;
    for (const db of databases) await db`SELECT pg_stat_reset()`;
    if (undeclaredFile) await Bun.write(undeclaredFile, "");
    // A marker in the server log: with auto_explain on, plan-scans.ts
    // reads which flow each logged plan belongs to from it.
    await pg.unsafe(`SELECT '${FLOW_MARKER}${name.replace(/'/g, "")}' AS flow`);
    const t0 = performance.now();
    let note: string | undefined;
    try {
      note = await run();
    } catch (e) {
      note = `failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    }
    const wallMs = Math.round(performance.now() - t0);
    // The change consumers the flow woke are done, and every backend has
    // sent the table statistics of the flow.
    await quiet(STATS_FLUSH_MS);
    const total = (await pg`
      SELECT COALESCE(sum(calls) FILTER (WHERE toplevel), 0)::bigint AS statements,
             COALESCE(sum(rows) FILTER (WHERE toplevel), 0)::bigint AS rows,
             COALESCE(sum(shared_blks_hit + shared_blks_read) FILTER (WHERE toplevel), 0)::bigint AS buffers,
             COALESCE(sum(temp_blks_written) FILTER (WHERE toplevel), 0)::bigint AS temp,
             COALESCE(sum(total_exec_time) FILTER (WHERE toplevel), 0)::float8 AS ms
        FROM pg_stat_statements WHERE userid <> ${ownRole}`) as Record<string, string | number>[];
    // Per table, with its indexes and TOAST, in every site database.
    const blocksByTable = new Map<string, number>();
    for (const db of databases) {
      const rows = (await db`
        SELECT current_database() || ':' || schemaname || '.' || relname AS t,
               (COALESCE(heap_blks_hit, 0) + COALESCE(heap_blks_read, 0)
                + COALESCE(idx_blks_hit, 0) + COALESCE(idx_blks_read, 0)
                + COALESCE(toast_blks_hit, 0) + COALESCE(toast_blks_read, 0)
                + COALESCE(tidx_blks_hit, 0) + COALESCE(tidx_blks_read, 0))::bigint AS b
          FROM pg_statio_user_tables`) as { t: string; b: string }[];
      for (const r of rows) if (Number(r.b) > 0) blocksByTable.set(r.t, Number(r.b));
    }
    const dataBuffers = [...blocksByTable.values()].reduce((sum, b) => sum + b, 0);
    const top = (await pg`
      SELECT calls::bigint AS calls, rows::bigint AS rows,
             (shared_blks_hit + shared_blks_read)::bigint AS buffers,
             temp_blks_written::bigint AS temp, total_exec_time::float8 AS ms,
             left(regexp_replace(query, '\\s+', ' ', 'g'), 400) AS query
        FROM pg_stat_statements
       WHERE toplevel AND userid <> ${ownRole}
       ORDER BY shared_blks_hit + shared_blks_read DESC LIMIT 8`) as Record<
      string,
      string | number
    >[];
    const kinds = (await pg`
      WITH st AS (
        SELECT toplevel, calls,
               CASE
                 WHEN query ~* '^\\s*(begin|commit|rollback|start transaction)' THEN 'transactions'
                 WHEN query ~* '^\\s*select\\s+set_config' OR query ~* '^\\s*set\\s+local' THEN 'settings'
                 WHEN query ~* 'caelo_branch_visible|FROM user_roles ur|FROM sessions s' THEN 'access'
                 WHEN query ~* '^\\s*insert into audit_events' THEN 'audit'
                 WHEN query ~* 'pg_current_snapshot|FROM entity_changes' THEN 'journal'
                 ELSE 'other'
               END AS kind
          FROM pg_stat_statements WHERE userid <> ${ownRole})
      SELECT COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'transactions'), 0)::bigint AS transactions,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'settings'), 0)::bigint AS settings,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'access'), 0)::bigint AS access,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'audit'), 0)::bigint AS audit,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'journal'), 0)::bigint AS journal,
             COALESCE(sum(calls - 1) FILTER (WHERE toplevel AND kind = 'other'), 0)::bigint AS repeats,
             COALESCE(count(*) FILTER (WHERE toplevel AND kind = 'other'), 0)::bigint AS distinct_statements,
             COALESCE(sum(calls) FILTER (WHERE NOT toplevel), 0)::bigint AS nested
        FROM st`) as Record<string, string>[];
    const byCalls = (await pg`
      SELECT calls::bigint AS calls, left(regexp_replace(query, '\\s+', ' ', 'g'), 300) AS query
        FROM pg_stat_statements
       WHERE toplevel AND userid <> ${ownRole}
       ORDER BY calls DESC, query LIMIT 30`) as { calls: string; query: string }[];
    const seqAll = (await pg`
      SELECT schemaname || '.' || relname AS t, seq_tup_read::bigint AS n
        FROM pg_stat_user_tables WHERE seq_tup_read > 0 ORDER BY seq_tup_read DESC`) as {
      t: string;
      n: string;
    }[];
    const seq = seqAll.slice(0, 5);
    const indexReads = (await pg`
      SELECT schemaname || '.' || relname AS t, schemaname || '.' || indexrelname AS i,
             idx_tup_read::bigint AS n, idx_scan::bigint AS scans
        FROM pg_stat_user_indexes WHERE idx_tup_read > 0`) as {
      t: string;
      i: string;
      n: string;
      scans: string;
    }[];
    const { tables: wholeReads, indexes: wholeReadIndexes } = wholeReadsOf(
      seqAll.map((r) => ({ table: r.t, rows: Number(r.n) })),
      tableRows,
      indexReads.map((r) => ({
        table: r.t,
        index: r.i,
        entriesRead: Number(r.n),
        scans: Number(r.scans),
      })),
      indexEntries,
    );
    const wholeReadStatements: Record<
      string,
      { calls: number; rows: number; buffers: number; query: string }[]
    > = {};
    for (const table of wholeReads) {
      const name = table.split(".").at(-1) as string;
      const named = (await pg`
        SELECT calls::bigint AS calls, rows::bigint AS rows,
               (shared_blks_hit + shared_blks_read)::bigint AS buffers,
               left(regexp_replace(query, '\\s+', ' ', 'g'), 300) AS query
          FROM pg_stat_statements
         WHERE userid <> ${ownRole} AND query ~* ${`\\m${name}\\M`}
         ORDER BY rows DESC LIMIT 5`) as Record<string, string | number>[];
      wholeReadStatements[table] = named.map((n) => ({
        calls: Number(n.calls),
        rows: Number(n.rows),
        buffers: Number(n.buffers),
        query: String(n.query),
      }));
    }
    const planned = (await pg`
      SELECT calls::bigint AS calls, query FROM pg_stat_statements
       WHERE toplevel AND userid <> ${ownRole}
         AND query ~* '^\\s*(select|with|insert|update|delete)'`) as {
      calls: string;
      query: string;
    }[];
    const overJit: { cost: number; calls: number; query: string }[] = [];
    for (const st of planned) {
      try {
        const plan = (await pg.unsafe(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${st.query}`)) as {
          "QUERY PLAN": { Plan: { "Total Cost": number } }[];
        }[];
        const cost = plan[0]?.["QUERY PLAN"]?.[0]?.Plan?.["Total Cost"] ?? 0;
        if (cost > JIT_ABOVE_COST) overJit.push({ cost, calls: Number(st.calls), query: st.query });
      } catch {
        // A statement EXPLAIN cannot plan without its parameter types: not counted.
      }
    }
    overJit.sort((a, b) => b.cost - a.cost);
    const undeclaredReads = undeclaredFile
      ? [
          ...new Set(
            (await Bun.file(undeclaredFile).text()).split("\n").filter((l) => l.length > 0),
          ),
        ].sort()
      : undefined;
    const t = total[0] ?? {};
    const k = kinds[0] ?? {};
    flows[name] = {
      breakdown: {
        transactions: Number(k.transactions ?? 0),
        settings: Number(k.settings ?? 0),
        access: Number(k.access ?? 0),
        audit: Number(k.audit ?? 0),
        journal: Number(k.journal ?? 0),
        repeats: Number(k.repeats ?? 0),
        distinct: Number(k.distinct_statements ?? 0),
        nested: Number(k.nested ?? 0),
      },
      topByCalls: byCalls.map((c) => ({ calls: Number(c.calls), query: c.query })),
      ...(undeclaredReads ? { undeclaredReads } : {}),
      jit: {
        statements: overJit.length,
        calls: overJit.reduce((sum, o) => sum + o.calls, 0),
        costliest: overJit
          .slice(0, 5)
          .map(
            (o) =>
              `${Math.round(o.cost)} x${o.calls}: ${o.query.replace(/\s+/g, " ").slice(0, 160)}`,
          ),
      },
      wallMs,
      statements: Number(t.statements ?? 0),
      rows: Number(t.rows ?? 0),
      buffers: dataBuffers,
      statementBuffers: Number(t.buffers ?? 0),
      bufferTables: Object.fromEntries(
        [...blocksByTable.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      ),
      tempBytes: Number(t.temp ?? 0) * BLOCK_BYTES,
      execMs: Math.round(Number(t.ms ?? 0)),
      seqRows: Object.fromEntries(seq.map((s) => [s.t.replace(/^public\./, ""), Number(s.n)])),
      wholeReads,
      ...(wholeReadIndexes.length > 0 ? { wholeReadIndexes } : {}),
      ...(wholeReads.length > 0 ? { wholeReadStatements } : {}),
      top: top.map((s) => ({
        calls: Number(s.calls),
        rows: Number(s.rows),
        buffers: Number(s.buffers),
        tempBytes: Number(s.temp) * BLOCK_BYTES,
        ms: Math.round(Number(s.ms) * 10) / 10,
        query: String(s.query),
      })),
      ...(note ? { note } : {}),
    };
    const f = flows[name];
    console.log(
      `[flow] ${name}: ${f?.statements} statements, ${f?.rows} rows, ${f?.buffers} buffers ` +
        `(${f?.statementBuffers} by the statements), ` +
        `${f?.tempBytes} temp bytes, ${f?.execMs} ms in the database, ${wallMs} ms wall, ` +
        `${f?.jit.statements} statements planned above the JIT threshold (${f?.jit.calls} calls)` +
        `${f?.undeclaredReads?.length ? `, undeclared reads: ${f.undeclaredReads.join(", ")}` : ""}${note ? ` — ${note}` : ""}`,
    );
  };

  const pages = fixture.editorPages;
  const page = (i: number) => {
    const p = pages[(i * 7) % pages.length];
    if (!p) throw new Error("the fixture has no editor pages");
    return p;
  };

  // The boot's own writes (every plugin's load, the draft feed's first
  // passes) end before the warm-up below fills the admin's caches. A cached
  // read is checked against the journal rows written since it was filled
  // (and those of the transactions running then), so caches filled while
  // the boot still wrote made the first flow read the boot's rows: the
  // editor's page load fetched 1,456 to 2,430 journal rows in its 51
  // checks on the same code, and none once the boot had ended first.
  await quiet(STATS_FLUSH_MS);
  await settleDraftPasses();
  await quiet(STATS_FLUSH_MS);
  // The admin's first requests warm its caches: not a flow.
  await get(`/edit?page=${page(0).id}&chat=${editor.chatSessionId}`);
  await pace();
  const opened = await fetch(`${baseUrl}/api/mcp/session`, {
    method: "POST",
    headers: mcp,
    body: JSON.stringify({ newSession: true, title: "Flow profile" }),
  });
  if (!opened.ok) throw new Error(`MCP session: HTTP ${opened.status} ${await opened.text()}`);
  chatSessionId = ((await opened.json()) as { chatSessionId: string }).chatSessionId;
  await tool("list_plugins", {});
  // Small tables rewritten compactly once, before the first flow: how many
  // times the boot rewrote a small table's rows (every plugin load updates
  // its `plugins` row) decides how many pages and index levels a lookup
  // walks, and one run of seven read `plugins` at 4 blocks a lookup where
  // the others read 2. The flows themselves do not write those tables.
  await quiet(STATS_FLUSH_MS);
  await compactSmallTables();
  await settleDraftPasses();

  await flow("editor page load (3 pages)", async () => {
    for (let i = 1; i <= 3; i += 1)
      await get(`/edit?page=${page(i).id}&chat=${editor.chatSessionId}`);
    return undefined;
  });
  await flow("notifications and open changes (the editor's side panels)", async () => {
    await get("/api/notifications");
    await get("/content/changes");
    return undefined;
  });
  await flow("preview on the draft (3 pages, first render)", async () => {
    for (let i = 1; i <= 3; i += 1) {
      await get(`/edit/preview-by-path${page(i).path}?branch=${fixture.draftBranchId}`);
    }
    return undefined;
  });
  await flow("preview on the draft (the same 3 pages again)", async () => {
    for (let i = 1; i <= 3; i += 1) {
      await get(`/edit/preview-by-path${page(i).path}?branch=${fixture.draftBranchId}`);
    }
    return undefined;
  });
  await flow("agent reads (context, page list, one page)", async () => {
    // The agent's first call: the site model, playbook and skills index
    // (`caelo_get_context` of the MCP server is this endpoint, not a tool).
    await pace();
    const context = await fetch(`${baseUrl}/api/mcp/context`, {
      method: "POST",
      headers: mcp,
      body: "{}",
    });
    if (!context.ok) {
      throw new Error(`context: HTTP ${context.status} ${(await context.text()).slice(0, 300)}`);
    }
    await context.text();
    await tool("list_pages", { limit: 50 });
    await tool("inspect_page_render", { pageId: page(4).id });
    // One page of the content library, as an agent asks before it mints a
    // shared instance. It read every instance of the site before and failed
    // on the 3,620-page fixture (#1853); a page reads what it returns.
    await tool("list_content_instances", {});
    await tool("list_lists", {});
    return undefined;
  });
  const edited: string[] = [];
  await flow("agent edit turn (3 content writes, 1 page write)", async () => {
    for (let i = 5; i <= 7; i += 1) {
      await tool("set_page_module_content_many", {
        items: [
          {
            pageId: page(i).id,
            blockName: "content",
            position: 0,
            contentValues: {
              heading: `Edited by the flow profile ${i}`,
              body: `<p>${"A rewritten paragraph. ".repeat(20)}</p>`,
            },
          },
        ],
      });
      edited.push(page(i).id);
      // Each write's change consumers finish before the next write: how
      // many drain rounds four quick writes share is a matter of timing
      // (six to eight, 65 statements apart), and one round per write is
      // what the flow costs at most.
      await quiet(STEP_QUIET_MS);
    }
    await tool("update_pages_many", {
      items: [{ pageId: page(5).id, title: "Retitled by the flow profile" }],
    });
    return undefined;
  });
  await flow("agent translation step (create_variant + content)", async () => {
    const source = fixture.untranslated[0];
    if (!source) throw new Error("the fixture has no untranslated page");
    const slug = `${source.path.replace(/^\//, "")}-de`;
    const created = await tool("create_variant", {
      sourcePageId: source.id,
      localeCode: "de",
      slug,
    });
    const variantId = /"(?:pageId|variantPageId|newPageId)"\s*:\s*"([0-9a-f-]{36})"/.exec(
      created,
    )?.[1];
    if (!variantId) {
      throw new Error(`create_variant answered without a page id: ${created.slice(0, 200)}`);
    }
    // As in the edit turn: the variant's change consumers finish before
    // the content write, so the two writes never share drain rounds.
    await quiet(STEP_QUIET_MS);
    await tool("set_page_module_content_many", {
      items: [
        {
          pageId: variantId,
          blockName: "content",
          position: 0,
          contentValues: { heading: `Übersetzt: ${slug}`, body: "<p>Auf Deutsch.</p>" },
        },
      ],
    });
    return undefined;
  });
  let lastTickKeys: string[] = [];
  const tick = async (): Promise<string> => {
    await pace();
    const res = await fetch(`${baseUrl}/api/internal/scheduler/tick`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await mintTickToken(secret)}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`tick answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    const ran = (JSON.parse(text) as { ran?: { key: string; outcome: string }[] }).ran ?? [];
    lastTickKeys = ran.map((r) => r.key).sort();
    const failed = ran.filter((r) => r.outcome !== "ok");
    if (failed.length > 0) {
      throw new Error(`tick: ${failed.map((f) => `${f.key} ${f.outcome}`).join(", ")}`);
    }
    return `${ran.length} tasks`;
  };
  await flow("scheduler tick", tick);
  // The idle tick: only the tasks that run on every tick. Which those are
  // is what three ticks in a row all ran (a cron worker's minute cannot
  // turn three times in a few seconds). Every other task is then put an
  // hour off in the due-table and those are made due, so the measured
  // tick finds the same due set whatever the clock says: without that, a
  // per-minute plugin worker coming due between the last unmeasured tick
  // and the measured one made the flow cost 57 statements more, about
  // once in nine runs.
  let everyTick: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    await tick();
    everyTick = i === 0 ? lastTickKeys : everyTick.filter((k) => lastTickKeys.includes(k));
  }
  if (everyTick.length === 0) throw new Error("no task ran on three ticks in a row");
  await quiet();
  const everyTickLiteral = `{${everyTick.map((k) => `"${k.replace(/(["\\])/g, "\\$1")}"`).join(",")}}`;
  await pg`
    UPDATE scheduled_tasks
       SET lease_holder = NULL, lease_until = NULL,
           next_due_at = CASE WHEN task_key = ANY(${everyTickLiteral}::text[])
                              THEN now() - interval '1 second'
                              ELSE now() + interval '1 hour' END`;
  await flow("scheduler tick with nothing due", async () => {
    const answer = await tick();
    if (lastTickKeys.join() !== everyTick.join()) {
      throw new Error(
        `the idle tick ran ${lastTickKeys.join(", ")}; expected ${everyTick.join(", ")}`,
      );
    }
    return answer;
  });
  // A Stage counts when it has finished. `stage_changes` answers "still
  // running" after about a minute, and the build may pause the database
  // for longer than the quiet wait: the build order and the run it built
  // say when the Stage is done and how it ended.
  const stage = async (): Promise<string> => {
    const before = (await pg`SELECT clock_timestamp() AS t`) as { t: Date }[];
    const since = before[0]?.t ?? new Date(0);
    const answer = await tool("stage_changes", {});
    const deadline = Date.now() + STAGE_TIMEOUT_MS;
    for (;;) {
      const orders = (await pg`
        SELECT count(*)::int AS n, count(*) FILTER (WHERE state <> 'done')::int AS open
          FROM build_orders WHERE created_at >= ${since}`) as { n: number; open: number }[];
      const runs = (await pg`
        SELECT status, page_count, error_message FROM deploy_runs
         WHERE build_kind = 'site' AND started_at >= ${since}
         ORDER BY started_at DESC LIMIT 1`) as {
        status: string;
        page_count: number | null;
        error_message: string | null;
      }[];
      const run = runs[0];
      if (
        run &&
        (orders[0]?.open ?? 0) === 0 &&
        run.status !== "pending" &&
        run.status !== "running"
      ) {
        if (run.status !== "succeeded") {
          throw new Error(
            `the Stage's build ${run.status}: ${run.error_message ?? "no reason recorded"}`,
          );
        }
        if ((run.page_count ?? 0) < fixture.pages) {
          throw new Error(`the Stage built ${run.page_count} pages; the site has ${fixture.pages}`);
        }
        return `${run.page_count} pages; ${answer.replace(/\s+/g, " ").slice(0, 200)}`;
      }
      if (Date.now() > deadline) {
        throw new Error(`the Stage did not finish within ${STAGE_TIMEOUT_MS / 60_000} minutes`);
      }
      await Bun.sleep(500);
    }
  };
  await flow("Stage (the first after seeding: merge, staging build, finish)", stage);
  // The change is written outside the measured flow, and the plugins'
  // change consumers settle before the Stage starts (`flow` waits).
  await tool("set_page_module_content_many", {
    items: [
      {
        pageId: page(8).id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "One page changed", body: "<p>Only this page changed.</p>" },
      },
    ],
  });
  await flow("Stage (one page changed)", stage);
  const articleModule = (await pg`
    SELECT id::text AS id FROM modules WHERE slug = 'sg-article' AND deleted_at IS NULL`) as {
    id: string;
  }[];
  const moduleId = articleModule[0]?.id;
  if (!moduleId) throw new Error("the fixture has no sg-article module");
  await tool("update_modules_many", {
    items: [
      {
        moduleId,
        html: '<article class="changed"><h1>{{heading}}</h1><div class="body">{{body}}</div></article>',
      },
    ],
  });
  await flow("Stage (one shared module changed, used on every page)", stage);
  // Undo: one unstaged change of this chat (written outside the measured
  // flow), taken back. What it reads of the draft is this chat's pending
  // work, not the branch's history.
  await tool("set_page_module_content_many", {
    items: [
      {
        pageId: page(9).id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "To be undone", body: "<p>This change is undone.</p>" },
      },
    ],
  });
  await flow("undo (this chat's one unstaged change)", async () => {
    const answer = await tool("undo_this_chat", {});
    return answer.replace(/\s+/g, " ").slice(0, 200);
  });
  // Third review of #1926 — the link check of the draft after a one-page
  // edit (written outside the flow): it compares the faces of what the
  // draft changed with the records the Stages above kept (the editor's
  // Publish click and set_pages_status_many ask the same). Its readers of
  // the reached keys still read every record of the target (#1964).
  await tool("set_page_module_content_many", {
    items: [
      {
        pageId: page(10).id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "Checked on the draft", body: "<p>One page changed.</p>" },
      },
    ],
  });
  await flow("link check on the draft (one page changed)", async () => {
    const answer = await tool("check_links", {});
    return answer.replace(/\s+/g, " ").slice(0, 200);
  });

  const lines = [
    "| flow | statements | rows | buffers | temp bytes | db ms | calls above the JIT cost |",
    "|---|---|---|---|---|---|---|",
  ];
  const baseline = baselinePath
    ? ((await Bun.file(baselinePath).json()) as Record<string, FlowCost>)
    : null;
  const cell = (
    name: string,
    field: "statements" | "rows" | "buffers" | "tempBytes" | "execMs",
  ) => {
    const now = flows[name]?.[field] ?? 0;
    const was = baseline?.[name]?.[field];
    return was === undefined ? `${now}` : `${was} → ${now}`;
  };
  for (const name of Object.keys(flows)) {
    lines.push(
      `| ${name} | ${cell(name, "statements")} | ${cell(name, "rows")} | ${cell(name, "buffers")} | ${cell(name, "tempBytes")} | ${cell(name, "execMs")} | ${baseline?.[name] ? `${baseline[name]?.jit?.calls ?? "?"} → ` : ""}${flows[name]?.jit.calls ?? 0} |`,
    );
  }
  console.log(lines.join("\n"));
  if (out) await Bun.write(out, JSON.stringify(flows, null, 2));
  await pg.end();
  for (const db of databases) await db.end();
  // A failed step makes its flow cheaper: the profile is written for the
  // record and the run fails.
  const failed = Object.entries(flows).filter(([, f]) => f.note?.startsWith("failed"));
  if (failed.length > 0) {
    throw new Error(
      `${failed.length} flow(s) failed:\n${failed.map(([name, f]) => `${name}: ${f.note}`).join("\n")}`,
    );
  }
}

if (import.meta.main) {
  await main();
  process.exit(0);
}
