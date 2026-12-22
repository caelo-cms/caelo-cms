// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the entity change journal against real Postgres
 * (docs/dev/state-and-changes.md, migration 0430).
 *
 * Every committed change to a journaled table leaves journal rows, and a
 * rolled-back one leaves none, on every path that writes: an op, a Stage
 * (merge to main), an undo, a lock takeover, a discard, the layout
 * modules' child snapshots inserted outside the snapshot emitter, media,
 * settings, and a direct SQL update with no actor at all (a migration).
 * Two transactions writing different rows never wait on each other
 * through the journal; a cursor never skips a transaction that committed
 * late; a deactivated plugin's cursor is dropped and holds nothing back;
 * and a write on one admin instance reaches the live stream of another.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  checkJournalMark,
  collectJournalGarbage,
  commitChanges,
  DatabaseAdapter,
  execute,
  finishConsumerRebuild,
  type JournalChange,
  type JournalMark,
  OperationRegistry,
  pollChanges,
  readChanges,
  registerConsumer,
  snapshotFollows,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext, LiveTopic } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  type LiveFanOut,
  startLiveFanOut,
  subscribeEntityChanges,
  subscribeLiveTopics,
} from "../live-events.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const PFX = "t1267-";
const ACTOR = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: ACTOR, actorKind: "system", requestId: "t1267" };

const dialect = new PgDialect();

let adapter: DatabaseAdapter;
let otherAdapter: DatabaseAdapter;
let registry: OperationRegistry;

interface JournalRow {
  table_name: string;
  row_id: string;
  kind: string;
  op: string;
  changed_columns: string[] | null;
  chat_branch_id: string | null;
  owner_chat_session_id: string | null;
  site_snapshot_id: string | null;
  prev_snapshot_id: string | null;
  op_name: string | null;
}

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

/**
 * The journal rows of one entity, oldest transaction first. Table names in
 * byte order: the database's collation would order `modules` before
 * `module_snapshots` on glibc (Debian's postgres, Cloud SQL) and after it on
 * musl (the Alpine image CI runs).
 */
async function journalOf(rowId: string): Promise<JournalRow[]> {
  return asSystem(
    (tx) =>
      tx`
      SELECT table_name, row_id, kind, op, changed_columns, chat_branch_id::text AS chat_branch_id,
             owner_chat_session_id::text AS owner_chat_session_id,
             site_snapshot_id::text AS site_snapshot_id, prev_snapshot_id::text AS prev_snapshot_id,
             op_name
        FROM entity_changes WHERE row_id = ${rowId}
       ORDER BY xid, table_name COLLATE "C"` as Promise<JournalRow[]>,
  );
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function createModule(slug: string, ctx: ExecutionContext = SYS): Promise<string> {
  const v = await op<{ moduleId: string }>(ctx, "modules.create", {
    slug: `${PFX}${slug}`,
    displayName: slug,
    html: `<p>${slug}</p>`,
  });
  return v.moduleId;
}

/**
 * Garbage collection until a batch comes back short, as the GC worker runs
 * it (`more`): one batch is the oldest 10,000 rows, which on a journal other
 * tests filled need not reach a row this test wrote.
 */
async function collectAllGarbage(opts: Parameters<typeof collectJournalGarbage>[1]) {
  for (;;) {
    const deleted = await adapter.withAdminTransaction(SYS, (tx) =>
      collectJournalGarbage(tx, opts),
    );
    if (deleted < 10_000) return;
  }
}

/** A journal kind no table writes: the cost tests' asked kind (#1269). */
const PROBE_KIND = "t1269_probe";

/** One journal row of {@link PROBE_KIND}, in a transaction of its own; returns its row id. */
async function writeProbeRow(op: "insert" | "update" = "insert"): Promise<string> {
  const rowId = crypto.randomUUID();
  await adapter.withAdminTransaction(SYS, (tx) =>
    tx.execute(sql`
      INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
      VALUES (pg_current_xact_id(), 't1269_probe', ${rowId}, ${PROBE_KIND}, ${op})`),
  );
  return rowId;
}

/**
 * Fresh statistics for the journal, as autovacuum keeps them in production:
 * which index the planner takes depends on how large a share of the
 * journal the asked kind is, and a test database's statistics are whatever
 * an earlier run left (rows of truncated tests, or none of the flood).
 */
async function analyzeJournal(): Promise<void> {
  await asSystem((tx) => tx`ANALYZE entity_changes`);
}

/**
 * #2043 — the planner's worst case for a read of in-flight rows: journal
 * statistics of an older journal that holds no row of the kind read
 * (20,000 rows of other kinds over 1,000 earlier transactions, analyzed),
 * on a journal truncated since, as the per-file reset leaves it. On
 * Postgres 16 an `xid = ANY(…)` under the kind filter
 * then became a filter of a `(kind, xid)` scan by the kind alone, which
 * read every row of the kind (68 and 129 buffers in the tests below; 70
 * and 133 in the release gate of v0.12.38-rc.1). 17 takes both as index
 * conditions either way.
 */
async function statisticsWithoutTheKind(): Promise<void> {
  await adapter.withAdminTransaction(SYS, (tx) =>
    tx.execute(sql`
      INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
      SELECT (pg_current_xact_id()::text::bigint - 1000 + i / 20)::text::xid8, 't2043_stats',
             i::text, (ARRAY['t2043_page', 't2043_module', 't2043_content'])[1 + i % 3], 'update'
        FROM generate_series(1, 20000) i`),
  );
  await analyzeJournal();
  await asSystem((tx) => tx`TRUNCATE entity_changes`);
}

/** Sequential scans of the journal so far in `tx`'s transaction. */
async function journalSeqScans(tx: TransactionRunner): Promise<number> {
  const [row] = (await tx.execute(sql`
    SELECT seq_scan FROM pg_stat_xact_user_tables WHERE relid = 'entity_changes'::regclass
  `)) as unknown as { seq_scan: number | string }[];
  return Number(row?.seq_scan ?? 0);
}

/**
 * Plans Postgres made so far on `tx`'s connection for the prepared
 * statements that read the journal through its unseen-row ranges (the
 * freshness check and the consumer read), generic and custom (#1667).
 */
async function journalReadPlans(
  tx: TransactionRunner,
): Promise<{ generic: number; custom: number }> {
  const [row] = (await tx.execute(sql`
    SELECT COALESCE(sum(generic_plans), 0)::int AS generic, COALESCE(sum(custom_plans), 0)::int AS custom
      FROM pg_prepared_statements
     WHERE statement LIKE '%FROM entity_changes WHERE xid >= %'
  `)) as unknown as { generic: number; custom: number }[];
  return { generic: Number(row?.generic ?? 0), custom: Number(row?.custom ?? 0) };
}

/** Removes the probe rows again (system may delete journal rows, as GC does). */
async function dropProbeRows(): Promise<void> {
  await asSystem((tx) => tx`DELETE FROM entity_changes WHERE kind = ${PROBE_KIND}`);
}

async function chat(
  title: string,
  isolation?: "experiment",
): Promise<{ id: string; branch: string; ctx: ExecutionContext }> {
  const v = await op<{ chatSessionId: string; chatBranchId: string }>(SYS, "chat.create_session", {
    title: `${PFX}${title}`,
    ...(isolation ? { isolation } : {}),
  });
  return {
    id: v.chatSessionId,
    branch: v.chatBranchId,
    ctx: {
      actorId: ACTOR,
      actorKind: "ai",
      requestId: `t1267-${title}`,
      chatBranchId: v.chatBranchId,
      chatTaskId: v.chatSessionId,
    },
  };
}

beforeAll(() => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  otherAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
  });
  registry = new OperationRegistry();
  registerAdminOps(registry);
});

afterAll(async () => {
  await adapter.close();
  await otherAdapter.close();
});

/**
 * `tx` with every statement also run under `EXPLAIN (ANALYZE, BUFFERS)`:
 * the buffers each statement read land in `buffers` (#1392 cost tests).
 */
function measuring(tx: TransactionRunner, buffers: number[]): TransactionRunner {
  return new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== "execute") return Reflect.get(target, prop, receiver);
      return async (q: Parameters<TransactionRunner["execute"]>[0]) => {
        // A `SET LOCAL` around a read (the custom-plan switch, #1667) reads
        // nothing and cannot be explained.
        if (typeof q !== "string" && /^\s*SET\s/i.test(dialect.sqlToQuery(q).sql)) {
          return target.execute(q);
        }
        const plan = (await target.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q}`,
        )) as unknown as {
          "QUERY PLAN": [{ Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number } }];
        }[];
        const top = plan[0]?.["QUERY PLAN"][0]?.Plan;
        buffers.push((top?.["Shared Hit Blocks"] ?? 0) + (top?.["Shared Read Blocks"] ?? 0));
        return target.execute(q);
      };
    },
  }) as TransactionRunner;
}

describe("#1267 — every committed change, on every path, is journaled", () => {
  it("an op write: the live row, its snapshot and the header, attributed to the op", async () => {
    const moduleId = await createModule("op-write");
    const rows = await journalOf(moduleId);
    expect(rows.map((r) => [r.table_name, r.kind, r.op])).toEqual([
      ["module_snapshots", "module", "insert"],
      ["modules", "module", "insert"],
    ]);
    for (const r of rows) expect(r.op_name).toBe("modules.create");
    const snap = rows.find((r) => r.table_name === "module_snapshots");
    expect(snap?.site_snapshot_id).not.toBeNull();
    const header = await journalOf(snap?.site_snapshot_id ?? "");
    expect(header.map((r) => [r.table_name, r.kind, r.op])).toEqual([
      ["site_snapshots", "snapshot", "insert"],
    ]);

    await op(SYS, "modules.update", { moduleId, html: "<p>changed</p>" });
    const after = await journalOf(moduleId);
    const live = after.filter((r) => r.table_name === "modules").at(-1);
    expect(live?.op).toBe("update");
    expect(live?.changed_columns).toContain("html");
    // The new snapshot names the one it replaced, so a consumer can diff.
    const snaps = after.filter((r) => r.table_name === "module_snapshots");
    expect(snaps.at(-1)?.prev_snapshot_id).toBe(snaps[0]?.site_snapshot_id ?? "missing");
  });

  it("a rolled-back write leaves no row; an update that changed nothing leaves none", async () => {
    const id = crypto.randomUUID();
    await adapter
      .withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`
          INSERT INTO redirects (id, from_path, to_path, created_by)
          VALUES (${id}::uuid, ${`/${PFX}rollback`}, '/x', ${ACTOR}::uuid)`);
        throw new Error("roll back");
      })
      .catch(() => undefined);
    expect(await journalOf(id)).toEqual([]);

    const moduleId = await createModule("noop");
    const before = (await journalOf(moduleId)).length;
    await asSystem((tx) => tx`UPDATE modules SET html = html WHERE id = ${moduleId}::uuid`);
    await asSystem((tx) => tx`UPDATE modules SET updated_at = now() WHERE id = ${moduleId}::uuid`);
    expect((await journalOf(moduleId)).length).toBe(before);
  });

  it("a chat's write is on its branch and names its owner chat", async () => {
    const moduleId = await createModule("branch-write");
    const a = await chat("branch-write");
    await op(a.ctx, "modules.update", { moduleId, html: "<p>draft</p>" });
    const snap = (await journalOf(moduleId))
      .filter((r) => r.table_name === "module_snapshots")
      .at(-1);
    expect(snap?.chat_branch_id).toBe(a.branch);
    expect(snap?.owner_chat_session_id).toBe(a.id);
    expect(snap?.op_name).toBe("modules.update");
  });

  it("Stage (merge to main), undo, lock takeover and discard are journaled", async () => {
    // Stage: an isolated chat's change lands on the live row.
    const staged = await createModule("staged");
    const s = await chat("stage", "experiment");
    await op(s.ctx, "modules.update", { moduleId: staged, html: "<p>staged</p>" });
    await op(SYS, "chat.merge_to_main", { chatSessionId: s.id });
    const live = (await journalOf(staged)).filter((r) => r.table_name === "modules").at(-1);
    expect(live?.op).toBe("update");
    expect(live?.chat_branch_id).toBeNull();
    expect(live?.op_name).toBe("chat.merge_to_main");

    // Undo: the chat's headers are marked undone.
    const undone = await createModule("undone");
    const u = await chat("undo");
    await op(u.ctx, "modules.update", { moduleId: undone, html: "<p>to undo</p>" });
    const undoSnap = (await journalOf(undone))
      .filter((r) => r.table_name === "module_snapshots")
      .at(-1);
    await op(SYS, "chat.undo_changes", { chatSessionId: u.id, confirmOverlap: true });
    const undoHeader = (await journalOf(undoSnap?.site_snapshot_id ?? "")).at(-1);
    expect(undoHeader?.op).toBe("update");
    expect(undoHeader?.changed_columns).toContain("undone_at");
    expect(undoHeader?.op_name).toBe("chat.undo_changes");

    // Takeover: B adopts A's unstaged change — A's snapshot is re-pointed
    // to a header on B's branch (an UPDATE outside the emitter).
    const taken = await createModule("taken");
    const ta = await chat("take-a", "experiment");
    const tb = await chat("take-b", "experiment");
    await op(ta.ctx, "modules.update", { moduleId: taken, html: "<p>from A</p>" });
    await op(tb.ctx, "modules.update", { moduleId: taken, displayName: "B" });
    const moved = (await journalOf(taken)).find(
      (r) => r.table_name === "module_snapshots" && r.op === "update",
    );
    // Merged with B's own snapshot of the same transaction, it stays an
    // update: the branch it left can tell its state changed.
    expect(moved?.chat_branch_id).toBe(tb.branch);
    expect(moved?.op_name).toBe("modules.update");

    // Discard: the chat's branch-created module is dropped.
    const d = await chat("discard", "experiment");
    const created = await createModule("discarded", d.ctx);
    await op(SYS, "chat.discard_branch", { chatSessionId: d.id });
    const dropped = (await journalOf(created)).filter((r) => r.table_name === "modules").at(-1);
    expect(dropped?.op).toBe("update");
    expect(dropped?.changed_columns).toContain("deleted_at");
    expect(dropped?.chat_branch_id).toBe(d.branch);
  });

  it("child snapshots outside the emitter, media, settings and a direct SQL update", async () => {
    const { layoutId } = await op<{ layoutId: string }>(SYS, "layouts.create", {
      slug: `${PFX}layout-${crypto.randomUUID().slice(0, 8)}`,
      displayName: "Journal layout",
      html: `<!doctype html><html><head><title>L</title></head><body><caelo-slot name="header">_</caelo-slot><caelo-slot name="content">_</caelo-slot></body></html>`,
      css: "",
      blocks: [
        { name: "header", displayName: "Header", position: 0 },
        { name: "content", displayName: "Content", position: 1 },
      ],
    });
    const headerModule = await createModule("layout-header");
    await op(SYS, "layout_modules.set", {
      layoutId,
      blockName: "header",
      moduleIds: [headerModule],
    });
    const layoutRows = await journalOf(layoutId);
    expect(layoutRows.some((r) => r.table_name === "layout_module_snapshots")).toBe(true);
    expect(
      layoutRows.some((r) => r.table_name === "layout_modules" && r.kind === "layout_module"),
    ).toBe(true);

    const assetId = crypto.randomUUID();
    await asSystem(
      (tx) => tx`
        INSERT INTO media_assets (id, sha256, original_name, mime, size_bytes, storage_key, created_by, slug, alt)
        VALUES (${assetId}::uuid, ${"a".repeat(64)}, 'a.png', 'image/png', 1, ${`k-${assetId}`},
                ${ACTOR}::uuid, ${`${PFX}asset-${assetId.slice(0, 8)}`}, '')`,
    );
    await op(SYS, "media.update_alt", { assetId, alt: "A journal" });
    const media = (await journalOf(assetId)).at(-1);
    // Review of #1972 — an alt edit also dates the image (migration 1193).
    expect([media?.kind, media?.op, media?.changed_columns]).toEqual([
      "media",
      "update",
      ["alt", "updated_at"],
    ]);
    expect(media?.op_name).toBe("media.update_alt");

    const defaults = await asSystem(
      (tx) =>
        tx`SELECT default_layout_id::text AS l FROM site_defaults WHERE id = 1` as Promise<
          { l: string }[]
        >,
    );
    await op(SYS, "site_defaults.set", { defaultLayoutId: layoutId });
    const settings = (await journalOf("1")).filter((r) => r.table_name === "site_defaults").at(-1);
    expect(settings?.changed_columns).toContain("default_layout_id");
    await op(SYS, "site_defaults.set", { defaultLayoutId: defaults[0]?.l ?? "" });

    // A migration: plain SQL as the migrations run it (system, no op).
    const raw = new SQL(ADMIN_URL as string);
    try {
      await raw.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx`UPDATE modules SET html = '<p>by migration</p>' WHERE id = ${headerModule}::uuid`;
      });
    } finally {
      await raw.end();
    }
    const direct = (await journalOf(headerModule)).filter((r) => r.table_name === "modules").at(-1);
    expect(direct?.changed_columns).toContain("html");
    expect(direct?.op_name).toBeNull();
  });
});

describe("#1267 — the journal never serialises writers and its cursor never skips", () => {
  it("a cache check under a human's identity sees another transaction's committed change", async () => {
    const HUMAN: ExecutionContext = {
      actorId: ACTOR,
      actorKind: "human",
      requestId: "t1267-human",
    };
    const filter = { kinds: ["module"] };
    const first = await adapter.withAdminTransaction(HUMAN, (tx) =>
      checkJournalMark(tx, null, filter),
    );
    expect(first.fresh).toBe(false);
    const unchanged = await adapter.withAdminTransaction(HUMAN, (tx) =>
      checkJournalMark(tx, first.mark, filter),
    );
    expect(unchanged.fresh).toBe(true);
    await createModule("seen-by-human");
    const after = await adapter.withAdminTransaction(HUMAN, (tx) =>
      checkJournalMark(tx, first.mark, filter),
    );
    expect(after.fresh).toBe(false);
  });

  it("a check and a read of the journal give the reader no transaction id (#1672)", async () => {
    const filter = { kinds: ["module"] };
    for (const actorKind of ["human", "ai", "system"] as const) {
      const ctx: ExecutionContext = { actorId: ACTOR, actorKind, requestId: "t1672-reader" };
      const seen = await adapter.withAdminTransaction(ctx, async (tx) => {
        const first = await checkJournalMark(tx, null, filter);
        await checkJournalMark(tx, first.mark, filter);
        await readChanges(tx, {
          cursor: first.mark.snapshot,
          target: null,
          after: null,
          filter,
          limit: 10,
        });
        const rows = (await tx.execute(
          sql`SELECT pg_current_xact_id_if_assigned()::text AS own`,
        )) as unknown as { own: string | null }[];
        const row = rows[0];
        if (!row) throw new Error("no row");
        return { markOwn: first.mark.ownXid, own: row.own };
      });
      // The read policy's "own rows" term assigned one while planning (0750).
      expect({ actorKind, ...seen }).toEqual({ actorKind, markOwn: null, own: null });
    }
  });

  it("a mark of a transaction with an xid stays fresh for a reader beside it (#1672)", async () => {
    const filter = { kinds: ["redirect"] };
    const HUMAN: ExecutionContext = { actorId: ACTOR, actorKind: "human", requestId: "t1672" };
    let started!: () => void;
    const hasStarted = new Promise<void>((r) => {
      started = r;
    });
    let go!: () => void;
    const mayMark = new Promise<void>((r) => {
      go = r;
    });
    let marked!: (mark: JournalMark) => void;
    const hasMarked = new Promise<JournalMark>((r) => {
      marked = r;
    });
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    const later = crypto.randomUUID();
    // A writer that reads a cached view (an op, a plugin's write then list):
    // it holds an xid when it takes the mark, and writes after its read.
    const holder = adapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`SELECT pg_current_xact_id()`);
      started();
      await mayMark;
      marked((await checkJournalMark(tx, null, filter)).mark);
      await released;
      await tx.execute(sql`
        INSERT INTO redirects (id, from_path, to_path, created_by)
        VALUES (${later}::uuid, ${`/${PFX}after-mark`}, '/x', ${ACTOR}::uuid)`);
    });
    try {
      await hasStarted;
      // A later xid commits first, so the holder's own xid lies below its
      // mark's xmax, outside its in-flight list: the case the follow test
      // counted as seen.
      await otherAdapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`SELECT pg_current_xact_id()`),
      );
      go();
      const mark = await hasMarked;
      const own = mark.ownXid;
      if (own === null) throw new Error("the holder had no xid at its mark");
      expect(mark.dirty).toBe(false);
      expect(BigInt(own)).toBeLessThan(BigInt(mark.snapshot.split(":")[1] ?? "0"));

      const beside = await otherAdapter.withAdminTransaction(HUMAN, (tx) =>
        checkJournalMark(tx, mark, filter),
      );
      // The holder is in flight for this reader…
      expect(beside.mark.snapshot.split(":")[2]?.split(",")).toContain(own);
      // …which has missed nothing the marked read holds.
      expect(beside.fresh).toBe(true);
      expect(snapshotFollows(mark.snapshot, beside.mark.snapshot, own)).toBe(true);

      release();
      await holder;
      // Its write after the mark still invalidates, for both marks.
      for (const m of [mark, beside.mark]) {
        const after = await otherAdapter.withAdminTransaction(HUMAN, (tx) =>
          checkJournalMark(tx, m, filter),
        );
        expect(after.fresh).toBe(false);
      }
    } finally {
      go();
      release();
      await holder;
    }
  });

  it("two transactions writing different rows never wait on each other", async () => {
    const a = await createModule("conc-a");
    const b = await createModule("conc-b");
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let wrote!: () => void;
    const hasWritten = new Promise<void>((r) => {
      wrote = r;
    });
    const holder = adapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`UPDATE modules SET html = '<p>A holds</p>' WHERE id = ${a}::uuid`);
      wrote();
      await released;
    });
    await hasWritten;
    const second = otherAdapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`UPDATE modules SET html = '<p>B</p>' WHERE id = ${b}::uuid`);
      return "done" as const;
    });
    const outcome = await Promise.race([
      second,
      new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 3000)),
    ]);
    release();
    await holder;
    expect(outcome).toBe("done");
  });

  it("a cursor delivers a transaction that committed after a later one was read (late commit)", async () => {
    const name = `test:${crypto.randomUUID()}`;
    const filter = { kinds: ["redirect"] };
    await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name));
    const early = crypto.randomUUID();
    const late = crypto.randomUUID();
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let wrote!: () => void;
    const hasWritten = new Promise<void>((r) => {
      wrote = r;
    });
    // The EARLY transaction starts first (lower xid) and commits last.
    const slow = adapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`
        INSERT INTO redirects (id, from_path, to_path, created_by)
        VALUES (${early}::uuid, ${`/${PFX}early`}, '/x', ${ACTOR}::uuid)`);
      wrote();
      await released;
    });
    await hasWritten;
    await otherAdapter.withAdminTransaction(SYS, (tx) =>
      tx.execute(sql`
        INSERT INTO redirects (id, from_path, to_path, created_by)
        VALUES (${late}::uuid, ${`/${PFX}late`}, '/x', ${ACTOR}::uuid)`),
    );
    const first = await otherAdapter.withAdminTransaction(SYS, (tx) =>
      pollChanges(tx, name, { filter, limit: 100 }),
    );
    expect(first.changes.map((c) => c.rowId)).toEqual([late]);
    await otherAdapter.withAdminTransaction(SYS, (tx) => commitChanges(tx, name, first.token));
    release();
    await slow;
    const second = await otherAdapter.withAdminTransaction(SYS, (tx) =>
      pollChanges(tx, name, { filter, limit: 100 }),
    );
    // An `id > cursor` read would have skipped it: its id is below `late`'s.
    expect(second.changes.map((c) => c.rowId)).toEqual([early]);
  });

  it("a read costs what the cursor has not seen, even while a long transaction holds xmin back (#1392)", async () => {
    const name = `test:${crypto.randomUUID()}`;
    const filter = { kinds: ["redirect"] };
    await statisticsWithoutTheKind();
    await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name));
    // A long transaction with an xid holds every later snapshot's xmin at it,
    // as a plugin's first rebuild or a build does.
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const hasStarted = new Promise<void>((r) => {
      started = r;
    });
    const long = adapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`SELECT pg_current_xact_id()`);
      started();
      await released;
    });
    await hasStarted;
    try {
      // Many changes the consumer reads and commits while xmin stays put.
      await otherAdapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO redirects (id, from_path, to_path, created_by)
          SELECT gen_random_uuid(), ${`/${PFX}bulk-`} || i, '/x', ${ACTOR}::uuid
            FROM generate_series(1, 4000) i`),
      );
      let more = true;
      while (more) {
        const batch = await otherAdapter.withAdminTransaction(SYS, (tx) =>
          pollChanges(tx, name, { filter, limit: 5000 }),
        );
        await otherAdapter.withAdminTransaction(SYS, (tx) => commitChanges(tx, name, batch.token));
        more = batch.more;
      }
      const one = crypto.randomUUID();
      await otherAdapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO redirects (id, from_path, to_path, created_by)
          VALUES (${one}::uuid, ${`/${PFX}after-bulk`}, '/x', ${ACTOR}::uuid)`),
      );
      // The next read: one new row. Measure the buffers of every statement it sends.
      const buffers: number[] = [];
      const next = await otherAdapter.withAdminTransaction(SYS, async (tx) => {
        // Planned as on a full journal: a table this small is scanned whole
        // either way (the index gate plans the same way, docs/dev/query-index-gate.md).
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return pollChanges(measuring(tx, buffers), name, { filter, limit: 100 });
      });
      expect(next.changes.map((c) => c.rowId)).toEqual([one]);
      // The 4,000 delivered rows sit between xmin and the cursor's xmax: the
      // old `xid >= xmin` scan read them all again (98 buffers here, 8 now).
      expect(Math.max(...buffers)).toBeLessThan(30);
    } finally {
      release();
      await long;
    }
  });

  it("a cache check costs what the mark has not seen; an in-flight writer's later commit invalidates it (#1392)", async () => {
    const filter = { kinds: ["redirect"] };
    await statisticsWithoutTheKind();
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let wrote!: () => void;
    const hasWritten = new Promise<void>((r) => {
      wrote = r;
    });
    // In flight when the mark is taken: its xid is in the mark's xip list
    // and holds the mark's xmin back.
    const inFlight = crypto.randomUUID();
    const long = adapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`
        INSERT INTO redirects (id, from_path, to_path, created_by)
        VALUES (${inFlight}::uuid, ${`/${PFX}in-flight`}, '/x', ${ACTOR}::uuid)`);
      wrote();
      await released;
    });
    await hasWritten;
    try {
      await otherAdapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO redirects (id, from_path, to_path, created_by)
          SELECT gen_random_uuid(), ${`/${PFX}mark-bulk-`} || i, '/x', ${ACTOR}::uuid
            FROM generate_series(1, 4000) i`),
      );
      const { mark } = await otherAdapter.withAdminTransaction(SYS, (tx) =>
        checkJournalMark(tx, null, filter),
      );
      const buffers: number[] = [];
      const check = await otherAdapter.withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return checkJournalMark(measuring(tx, buffers), mark, filter);
      });
      expect(check.fresh).toBe(true);
      // The 4,000 rows the mark has seen lie between its xmin and xmax: the
      // old `xid >= xmin` scan read them all again (103 buffers here, 11 now).
      expect(Math.max(...buffers)).toBeLessThan(30);
      release();
      await long;
      const after = await otherAdapter.withAdminTransaction(SYS, (tx) =>
        checkJournalMark(tx, mark, filter),
      );
      expect(after.fresh).toBe(false);
    } finally {
      release();
      await long;
    }
  });

  it("a stale mark's check reads only the kinds it asks for, not every row since (#1269)", async () => {
    // The site view's check behind a plugin's rebuild: thousands of rows of
    // a kind the reader does not ask for were written since its mark. The
    // asked kind is one only this test writes: as in production, where the
    // core kinds a reader asks for are a small share of a journal plugin
    // rows flood, the planner then reads them by (kind, xid). (Asking for
    // "module" here measured this file's database instead: the tests before
    // it write mostly modules, and for a kind that is most of the journal
    // the primary key reads about as much, so the planner may take it.)
    // The statistics are refreshed after the flood for the same reason:
    // the plan must follow this journal, not what an earlier run left.
    const filter = { kinds: [PROBE_KIND] };
    try {
      const { mark } = await adapter.withAdminTransaction(SYS, (tx) =>
        checkJournalMark(tx, null, filter),
      );
      await adapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO redirects (id, from_path, to_path, created_by)
          SELECT gen_random_uuid(), ${`/${PFX}other-kind-`} || i, '/x', ${ACTOR}::uuid
            FROM generate_series(1, 4000) i`),
      );
      await analyzeJournal();
      const buffers: number[] = [];
      const check = await adapter.withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return checkJournalMark(measuring(tx, buffers), mark, filter);
      });
      expect(check.fresh).toBe(true);
      // Through the primary key the check walked the 4,000 redirect rows
      // written since the mark; by (kind, xid) it reads the asked kind only.
      expect(Math.max(...buffers)).toBeLessThan(30);

      // A row of the asked kind after the mark still makes it stale.
      await writeProbeRow();
      const after = await adapter.withAdminTransaction(SYS, (tx) =>
        checkJournalMark(tx, mark, filter),
      );
      expect(after.fresh).toBe(false);
    } finally {
      await dropProbeRows();
    }
  });

  it("a check reads only the operations a kind counts, not every insert of it (#1269)", async () => {
    // The site view counts a snapshot header's updates and deletes (a
    // Stage, an undo), never its insert, and every write inserts one.
    const filter = { kinds: [PROBE_KIND], kindOps: { [PROBE_KIND]: ["update" as const] } };
    try {
      const { mark } = await adapter.withAdminTransaction(SYS, (tx) =>
        checkJournalMark(tx, null, filter),
      );
      await adapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
          SELECT pg_current_xact_id(), 't1269_probe', 'ins-' || i, ${PROBE_KIND}, 'insert'
            FROM generate_series(1, 4000) i`),
      );
      await analyzeJournal();
      const buffers: number[] = [];
      const check = await adapter.withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return checkJournalMark(measuring(tx, buffers), mark, filter);
      });
      expect(check.fresh).toBe(true);
      // Through (kind, xid) the check read the 4,000 inserts and dropped
      // them; through the non-insert partial index (0650) it reads none.
      expect(Math.max(...buffers)).toBeLessThan(30);
      await writeProbeRow("update");
      const after = await adapter.withAdminTransaction(SYS, (tx) =>
        checkJournalMark(tx, mark, filter),
      );
      expect(after.fresh).toBe(false);
    } finally {
      await dropProbeRows();
    }
  });

  it("a consumer poll reads only the kinds it asks for, not every row since its cursor (#1269)", async () => {
    // A consumer behind a plugin's rebuild: thousands of rows of another
    // kind were written since its cursor. The asked kind is this test's own,
    // a small share of the journal as in production (see the check above).
    const name = `test:${crypto.randomUUID()}`;
    const filter = { kinds: [PROBE_KIND] };
    await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name));
    try {
      await adapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO redirects (id, from_path, to_path, created_by)
          SELECT gen_random_uuid(), ${`/${PFX}poll-other-kind-`} || i, '/x', ${ACTOR}::uuid
            FROM generate_series(1, 4000) i`),
      );
      const probeId = await writeProbeRow();
      await analyzeJournal();
      const buffers: number[] = [];
      const batch = await adapter.withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return pollChanges(measuring(tx, buffers), name, { filter, limit: 100 });
      });
      expect(batch.changes.map((c) => c.rowId)).toEqual([probeId]);
      // Through the primary key the poll walked the 4,000 redirect rows
      // written since the cursor; by (kind, xid) it reads the asked kind only.
      expect(Math.max(...buffers)).toBeLessThan(30);
    } finally {
      await asSystem((tx) => tx`DELETE FROM change_consumers WHERE name = ${name}`);
      await dropProbeRows();
    }
  });

  describe("on a journal the planner sees as large, without forcing the index (#1269)", () => {
    // The scale gate's freshness check read the whole journal three times
    // per call (17,600 buffers over 328,000 rows): the snapshot bounds came
    // from a CTE column the planner could not see, so it assumed a third of
    // the journal past xmax, and under the check's EXISTS (planned for its
    // first match) a sequential scan looked cheapest. A fresh check has no
    // match. The tests above force the index (enable_seqscan off) and so
    // could not see the plan the planner chooses; these do not.
    const FLOOD_KIND = "t1269_flood";
    // As in the gate: groups of kinds by their ops, a branch, unscoped ops.
    const filter = {
      kinds: [PROBE_KIND, "t1269_probe_ops"],
      kindOps: { t1269_probe_ops: ["update" as const, "delete" as const] },
      branchId: crypto.randomUUID(),
      unscopedOps: ["update" as const, "delete" as const, "truncate" as const],
    };

    /** 40,000 rows of a kind nobody asks for, in 200 transactions, then fresh statistics. */
    async function flood(): Promise<void> {
      for (let t = 0; t < 200; t++) {
        await adapter.withAdminTransaction(SYS, (tx) =>
          tx.execute(sql`
            INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
            SELECT pg_current_xact_id(), 't1269_flood', ${`${t}-`} || i, ${FLOOD_KIND}, 'update'
              FROM generate_series(1, 200) i`),
        );
      }
      await analyzeJournal();
    }

    async function dropFlood(): Promise<void> {
      await asSystem((tx) => tx`DELETE FROM entity_changes WHERE kind = ${FLOOD_KIND}`);
      await dropProbeRows();
    }

    it("a fresh check reads by index, past xmax and through a long writer in flight at its mark", async () => {
      let release!: () => void;
      const released = new Promise<void>((r) => {
        release = r;
      });
      let wrote!: () => void;
      const hasWritten = new Promise<void>((r) => {
        wrote = r;
      });
      let long: Promise<void> | null = null;
      try {
        await flood();
        // A plugin's long rebuild: 20,000 rows of a kind the reader does not
        // ask for, still in flight when the mark is taken.
        long = adapter.withAdminTransaction(SYS, async (tx) => {
          await tx.execute(sql`
            INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
            SELECT pg_current_xact_id(), 't1269_flood', 'long-' || i, ${FLOOD_KIND}, 'update'
              FROM generate_series(1, 20000) i`);
          wrote();
          await released;
        });
        await hasWritten;
        // A later transaction commits first, so the long one is in the
        // mark's xip list (the newest in-flight xid lies at its xmax).
        await adapter.withAdminTransaction(SYS, (tx) =>
          tx.execute(sql`
            INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
            VALUES (pg_current_xact_id(), 't1269_flood', 'after-long', ${FLOOD_KIND}, 'update')`),
        );
        const { mark } = await otherAdapter.withAdminTransaction(SYS, (tx) =>
          checkJournalMark(tx, null, filter),
        );
        expect(mark.snapshot.split(":")[2]).not.toBe("");
        release();
        await long;
        await flood();
        const buffers: number[] = [];
        const check = await otherAdapter.withAdminTransaction(SYS, (tx) =>
          checkJournalMark(measuring(tx, buffers), mark, filter),
        );
        expect(check.fresh).toBe(true);
        // A sequential scan, or the primary key over the long writer's xid,
        // reads tens of thousands of flood rows (hundreds of buffers).
        expect(Math.max(...buffers)).toBeLessThan(30);
        await writeProbeRow();
        const after = await otherAdapter.withAdminTransaction(SYS, (tx) =>
          checkJournalMark(tx, mark, filter),
        );
        expect(after.fresh).toBe(false);
      } finally {
        release();
        await long;
        await dropFlood();
      }
    });

    it("a consumer poll with nothing new for it reads by index", async () => {
      const name = `test:${crypto.randomUUID()}`;
      await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name));
      try {
        await flood();
        const buffers: number[] = [];
        const batch = await adapter.withAdminTransaction(SYS, (tx) =>
          pollChanges(measuring(tx, buffers), name, { filter, limit: 100 }),
        );
        expect(batch.changes).toEqual([]);
        expect(Math.max(...buffers)).toBeLessThan(30);
        const probeId = await writeProbeRow();
        const next = await adapter.withAdminTransaction(SYS, (tx) =>
          pollChanges(tx, name, { filter, limit: 100 }),
        );
        expect(next.changes.map((c) => c.rowId)).toEqual([probeId]);
      } finally {
        await asSystem((tx) => tx`DELETE FROM change_consumers WHERE name = ${name}`);
        await dropFlood();
      }
    });

    // #1667 — Bun prepares every statement, and after five runs on one
    // connection Postgres may plan it generically, without the snapshot
    // bounds: the nightly gate's checks then read the whole journal three
    // times each (16,947 buffers per call over 315,000 rows). There most of
    // the journal is of the kinds the reader asks for, written by a few
    // large transactions (the seeded site; an import), so a generic plan
    // expects a third of it past the mark and many rows per xid. These
    // tests build that journal, force the generic plan, as a connection
    // that ran the read often has it, and count the journal's sequential
    // scans in the transaction (`measuring` would EXPLAIN a fresh,
    // custom-planned copy instead).
    async function bulkOfAskedKind(): Promise<void> {
      await adapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`
          INSERT INTO entity_changes (xid, table_name, row_id, kind, op)
          SELECT pg_current_xact_id(), 't1269_probe', 'bulk-' || i, ${PROBE_KIND}, 'insert'
            FROM generate_series(1, 20000) i`),
      );
      await analyzeJournal();
    }

    const askedFilter = { kinds: [PROBE_KIND] };

    /**
     * `fn` on a transaction that plans generically, with what its journal
     * reads cost: sequential scans of the journal, and the plans Postgres
     * made for the prepared statements that read through `unseenRows`.
     */
    const generically = <T>(fn: (tx: TransactionRunner) => Promise<T>) =>
      adapter.withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
        const scans = await journalSeqScans(tx);
        const plans = await journalReadPlans(tx);
        const result = await fn(tx);
        const after = await journalReadPlans(tx);
        return {
          result,
          seqScans: (await journalSeqScans(tx)) - scans,
          genericPlans: after.generic - plans.generic,
          customPlans: after.custom - plans.custom,
        };
      });

    it("a check reads by index also on a connection whose statement went generic (#1667)", async () => {
      try {
        await bulkOfAskedKind();
        const { mark } = await adapter.withAdminTransaction(SYS, (tx) =>
          checkJournalMark(tx, null, askedFilter),
        );
        const fresh = await generically((tx) => checkJournalMark(tx, mark, askedFilter));
        expect(fresh.result.fresh).toBe(true);
        expect(fresh.seqScans).toBe(0);
        expect(fresh.genericPlans).toBe(0);
        expect(fresh.customPlans).toBeGreaterThan(0);
        await writeProbeRow();
        const stale = await generically((tx) => checkJournalMark(tx, mark, askedFilter));
        expect(stale.result.fresh).toBe(false);
        expect(stale.seqScans).toBe(0);
        expect(stale.genericPlans).toBe(0);
        expect(stale.customPlans).toBeGreaterThan(0);
      } finally {
        await dropFlood();
      }
    });

    it("a consumer poll reads by index also on a connection whose statement went generic (#1667)", async () => {
      const name = `test:${crypto.randomUUID()}`;
      try {
        await bulkOfAskedKind();
        // Registered after the bulk rows: its cursor has seen them.
        await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name));
        const poll = (tx: TransactionRunner) =>
          pollChanges(tx, name, { filter: askedFilter, limit: 100 });
        const empty = await generically(poll);
        expect(empty.result.changes).toEqual([]);
        expect(empty.seqScans).toBe(0);
        expect(empty.genericPlans).toBe(0);
        expect(empty.customPlans).toBeGreaterThan(0);
        const probeId = await writeProbeRow();
        const next = await generically(poll);
        expect(next.result.changes.map((c) => c.rowId)).toEqual([probeId]);
        expect(next.seqScans).toBe(0);
        expect(next.genericPlans).toBe(0);
        expect(next.customPlans).toBeGreaterThan(0);
      } finally {
        await asSystem((tx) => tx`DELETE FROM change_consumers WHERE name = ${name}`);
        await dropFlood();
      }
    });
  });

  it("keeps the previous release's change signals written for one release, and trims the font log", async () => {
    const generation = async () =>
      (
        (await asSystem(
          (tx) => tx`SELECT generation::text AS g FROM site_view_generation`,
        )) as unknown as { g: string }[]
      )[0]?.g;
    const before = await generation();
    const moduleId = await createModule("legacy-signals");
    await asSystem((tx) => tx`UPDATE site_defaults SET site_base_url = site_base_url WHERE id = 1`);
    // The previous image's site view and font caches validate only through
    // these: a write must still move them (0442 drops them).
    expect(await generation()).not.toBe(before);
    const changes = (await asSystem(
      (tx) => tx`SELECT count(*)::int AS n FROM font_usage_changes WHERE kind = 'change'`,
    )) as unknown as { n: number }[];
    expect(changes[0]?.n ?? 0).toBeGreaterThan(0);
    expect(moduleId).toBeTruthy();
    // The journal's GC trims ended font-log rows and leaves a horizon, as
    // the previous image's own trimming did.
    await op(SYS, "change_journal.collect_garbage", {});
    const left = (await asSystem(
      (tx) =>
        tx`SELECT kind, count(*)::int AS n FROM font_usage_changes GROUP BY kind ORDER BY kind`,
    )) as unknown as { kind: string; n: number }[];
    expect(left).toEqual([{ kind: "horizon", n: 1 }]);
  });

  it("GC never passes a live consumer idle past the retention window; a stalled one holds nothing back", async () => {
    const name = `${PFX}idle-consumer`;
    await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name));
    await adapter.withAdminTransaction(SYS, (tx) => finishConsumerRebuild(tx, name));
    // A change the consumer has not read yet, then a "weekend": GC runs
    // with the retention window behind every row.
    const moduleId = await createModule("gc-idle-consumer");
    await collectAllGarbage({ retentionMs: 0 });
    const idle = await adapter.withAdminTransaction(SYS, (tx) =>
      pollChanges(tx, name, { filter: { kinds: ["module"] }, limit: 100 }),
    );
    expect(idle.needsRebuild).toBe(false);
    expect(idle.changes.map((c) => c.rowId)).toContain(moduleId);
    // Undelivered for longer than the stall window: it no longer holds GC.
    await collectAllGarbage({ retentionMs: 0, stalledConsumerMs: 0 });
    const stalled = await adapter.withAdminTransaction(SYS, (tx) =>
      pollChanges(tx, name, { filter: { kinds: ["module"] }, limit: 100 }),
    );
    expect(stalled.needsRebuild).toBe(true);
    await asSystem((tx) => tx`DELETE FROM change_consumers WHERE name = ${name}`);
  });

  it("drops a deactivated plugin's cursor, and GC passes a stalled cursor", async () => {
    const pluginId = crypto.randomUUID();
    await asSystem(
      (tx) => tx`
        INSERT INTO plugins (id, slug, version, tier, status, manifest_json, manifest_signature, submitted_by)
        VALUES (${pluginId}::uuid, ${`${PFX}p-${pluginId.slice(0, 6)}`}, '0.1.0', 1, 'active',
                '{}'::jsonb, 'test-signature', ${ACTOR}::uuid)`,
    );
    const name = `plugin:${pluginId}`;
    await adapter.withAdminTransaction(SYS, (tx) => registerConsumer(tx, name, pluginId));
    await createModule("gc-after-cursor");
    // GC with no retention and no stall window deletes the rows the cursor
    // has not read yet.
    await collectAllGarbage({ retentionMs: 0, stalledConsumerMs: 0 });
    const behind = await adapter.withAdminTransaction(SYS, (tx) =>
      pollChanges(tx, name, { filter: { kinds: ["module"] }, limit: 10 }),
    );
    expect(behind.needsRebuild).toBe(true);
    // The Owner disables it (a human, whom the cursor table does not admit).
    await asSystem((tx) => tx`UPDATE plugins SET status = 'disabled' WHERE id = ${pluginId}::uuid`);
    const left = await asSystem(
      (tx) =>
        tx`SELECT count(*)::int AS n FROM change_consumers WHERE plugin_id = ${pluginId}::uuid` as Promise<
          { n: number }[]
        >,
    );
    expect(left[0]?.n).toBe(0);
    await asSystem((tx) => tx`DELETE FROM plugins WHERE id = ${pluginId}::uuid`);
  });
});

describe("#1267 — live topics cross admin instances", () => {
  it("a write on instance 1 reaches the live stream of instance 2, and so do its op topics", async () => {
    const fanOut: LiveFanOut = await startLiveFanOut({ adapter, instanceId: "instance-2" });
    const heard = new Set<LiveTopic>();
    const stop = subscribeLiveTopics((topics) => {
      for (const t of topics) heard.add(t);
    });
    try {
      const session = await op<{ chatSessionId: string }>(SYS, "chat.create_session", {
        title: `${PFX}cross-instance`,
      });
      // Settle what this process itself just did before the other writes.
      await fanOut.settled();
      heard.clear();
      // Instance 1: another process, its own pools and fan-out.
      const script = resolve(import.meta.dir, "fixtures/change-journal-instance.ts");
      const child = spawn("bun", [script, session.chatSessionId], {
        env: process.env,
        stdio: ["ignore", "inherit", "inherit"],
      });
      const code = await new Promise<number | null>((r) => child.on("exit", r));
      expect(code).toBe(0);
      const deadline = Date.now() + 10_000;
      while ((!heard.has("draft") || !heard.has("agents")) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect([...heard].sort()).toEqual(["agents", "draft"]);
    } finally {
      stop();
      await fanOut.stop();
    }
  });

  // #1749 — every write wakes every instance; an idle one (no request open,
  // so no stream and no wait) opened a connection for a read nobody heard,
  // on a sliver of CPU, and logged the acquire deadline as an exhausted pool.
  it("an instance nobody listens on reads nothing, and its first listener hears what it missed", async () => {
    let reads = 0;
    const counting = new Proxy(adapter, {
      get(target, prop) {
        if (prop === "withAdminTransaction") {
          return (...args: Parameters<DatabaseAdapter["withAdminTransaction"]>) => {
            if (args[2]?.holder === "live-fan-out") reads++;
            return target.withAdminTransaction(...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const fanOut = await startLiveFanOut({ adapter: counting, instanceId: "instance-idle" });
    const write = (name: string) =>
      op(SYS, "modules.create", {
        slug: `${PFX}idle-${name}-${crypto.randomUUID().slice(0, 8)}`,
        displayName: `Idle ${name}`,
        html: "<p>idle</p>",
      });
    try {
      await fanOut.settled();
      // The start takes the cursor.
      expect(reads).toBe(1);
      await write("unheard");
      await Bun.sleep(300);
      await fanOut.settled();
      expect(reads).toBe(1);

      const heard: LiveTopic[] = [];
      const stop = subscribeLiveTopics((topics) => heard.push(...topics));
      try {
        // A bare wake-up, no new write: what is read is the change nobody heard.
        await adapter.rawAdmin()`SELECT pg_notify('caelo_entity_changes', '')`;
        const deadline = Date.now() + 10_000;
        while (!heard.includes("draft") && Date.now() < deadline) await Bun.sleep(25);
        await fanOut.settled();
        expect(heard).toContain("draft");
        expect(reads).toBeGreaterThan(1);
      } finally {
        stop();
      }
    } finally {
      await fanOut.stop();
    }
  });

  // #1749 review — with only a topic listener a read takes one row and
  // moves the cursor past the rest. An entity listener that subscribed
  // while that read waited for its connection, followed by a write, must
  // still get the write's rows: the cursor may not jump past rows it needs.
  it("an entity listener that subscribes while a one-row read waits gets every row after it", async () => {
    const write = (name: string) =>
      op<{ moduleId: string }>(SYS, "modules.create", {
        slug: `${PFX}late-${name}-${crypto.randomUUID().slice(0, 8)}`,
        displayName: `Late ${name}`,
        html: "<p>late</p>",
      });
    const batches: JournalChange[][] = [];
    let stopEntities: (() => void) | null = null;
    let lateWrite: Promise<{ moduleId: string }> | null = null;
    let armed = false;
    const hooked = new Proxy(adapter, {
      get(target, prop) {
        if (prop === "withAdminTransaction") {
          return async (...args: Parameters<DatabaseAdapter["withAdminTransaction"]>) => {
            if (args[2]?.holder === "live-fan-out" && armed) {
              armed = false;
              // While this read waits for its connection: the listener
              // subscribes, then a write commits.
              stopEntities = subscribeEntityChanges((changes) => batches.push([...changes]));
              lateWrite = write("after-subscribe");
              await lateWrite;
            }
            return target.withAdminTransaction(...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const fanOut = await startLiveFanOut({ adapter: hooked, instanceId: "instance-late" });
    const stopTopics = subscribeLiveTopics(() => undefined);
    try {
      await fanOut.settled();
      armed = true;
      // A write of several rows wakes the read the hook holds up.
      await write("before-subscribe");
      const deadline = Date.now() + 10_000;
      const late = async () => (lateWrite ? (await lateWrite).moduleId : null);
      for (;;) {
        await fanOut.settled();
        const id = await late();
        if (id && batches.flat().some((c) => c.table === "modules" && c.rowId === id)) break;
        if (Date.now() > deadline) break;
        await Bun.sleep(25);
      }
      const id = await late();
      expect(id).not.toBeNull();
      expect(batches.flat().some((c) => c.table === "modules" && c.rowId === id)).toBe(true);
    } finally {
      stopTopics();
      (stopEntities as (() => void) | null)?.();
      await fanOut.stop();
    }
  });
});
