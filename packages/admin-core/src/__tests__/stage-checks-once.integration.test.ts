// SPDX-License-Identifier: MPL-2.0

/**
 * #1873 — the work a Stage does before its build follows what it merged.
 *
 *   - The reference check reads the site's content instances at most once
 *     per Stage: the merge the Stage flow runs no longer checks the merged
 *     state (it was most of a merge's time, and grew with every page of
 *     the site), nor does the build's start (#1926: the check runs after
 *     the Stage's drain, `links.stage_references`, from its records; a
 *     check of every page reads every instance once).
 *   - The merge of a one-list change reads the same rows at 40 and at 400
 *     pages.
 *
 * Rows read are the transaction's own counters
 * (`pg_stat_xact_user_tables`: sequential tuples read plus index fetches),
 * exact inside the transaction that runs the steps; every measured
 * transaction rolls back, so each measurement starts from the same state.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { mergeDraftToMainOp } from "../ops/chat/draft-ops.js";
import { stageReferencesOp } from "../ops/content/link-integrity.js";
import { startTriggerOp } from "../ops/deploy-trigger.js";
import { registerAdminOps } from "../register.js";
import { mergeWithReferencesLeftToBuild } from "../stage/references-checked-by-build.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const OWNER_ID = crypto.randomUUID();
const OWNER: ExecutionContext = { actorId: OWNER_ID, actorKind: "human", requestId: "t1873" };
const PFX = "t1873-";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let restoreBase: (() => Promise<void>) | null = null;
let restoreLang: (() => Promise<void>) | null = null;
let templateId = "";
let pageTypeId = "";
let moduleId = "";
let pages = 0;

async function withSql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    let out: T | undefined;
    await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      out = await fn(tx as unknown as SQL);
    });
    return out as T;
  } finally {
    await db.end();
  }
}

/** Templates survive the per-file reset (seed-bearing): drop ours and their pages. */
async function wipeTemplates(): Promise<void> {
  await withSql(async (tx) => {
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT p.id FROM pages p JOIN templates t ON t.id = p.template_id WHERE t.slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
  });
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Grow the site to `total` published pages, each with a link module placement. */
async function growTo(total: number): Promise<void> {
  await withSql(async (tx) => {
    await tx.unsafe(`
      WITH p AS MATERIALIZED (
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                           current_path, status, first_published_at)
        SELECT '${PFX}p' || i, 'Page ' || i, 'Page ' || i, '${templateId}', '${pageTypeId}', true,
               '/${PFX}p' || i, 'published', now()
        FROM generate_series(${pages + 1}, ${total}) i
        RETURNING id, slug),
      ci AS MATERIALIZED (
        SELECT p.id AS page_id, gen_random_uuid() AS id FROM p),
      ins AS (
        INSERT INTO content_instances (id, module_id, "values")
        SELECT ci.id, '${moduleId}', jsonb_build_object('cta', '/${PFX}p1') FROM ci RETURNING id)
      INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
      SELECT ci.page_id, 'content', 0, '${moduleId}', ci.id, 'unsynced' FROM ci
      WHERE EXISTS (SELECT 1 FROM ins WHERE ins.id = ci.id)`);
    await tx.unsafe(`
      INSERT INTO pages_seo (page_id, meta_description)
      SELECT id, 'About ' || title FROM pages WHERE slug LIKE '${PFX}%'
      ON CONFLICT (page_id) DO UPDATE SET meta_description = EXCLUDED.meta_description`);
    await tx.unsafe("ANALYZE pages, content_instances, page_modules");
  });
  pages = total;
}

/**
 * Fresh planner statistics for every table, taken right before a
 * measurement. The rows a statement reads follow its plan, and its plan
 * follows the statistics: the test shards run with autovacuum on, and a
 * table the per-file reset only deletes from keeps the previous files'
 * statistics until autovacuum gets to it. A refresh that lands between the
 * two measurements flips a plan on a table the page count never touches:
 * CI measured 40 pages 236 and 400 pages 196 in one run, 224 and 268 in
 * another, on the same code. Analysed first, both measurements plan from
 * the data alone.
 */
async function analyzeTables(): Promise<void> {
  await withSql(async (tx) => {
    const tables = (await tx`
      SELECT format('%I.%I', schemaname, tablename) AS name
        FROM pg_tables WHERE tableowner = current_user`) as { name: string }[];
    // An empty list would analyse the whole database, catalogs included.
    if (tables.length === 0) throw new Error("analyzeTables: the test role owns no table");
    await tx.unsafe(`ANALYZE ${tables.map((t) => t.name).join(", ")}`);
  });
}

/** Rows the transaction has read so far, per table. */
async function rowsRead(tx: TransactionRunner): Promise<Map<string, number>> {
  const rows = (await tx.execute(sql`
    SELECT relname, (COALESCE(seq_tup_read, 0) + COALESCE(idx_tup_fetch, 0))::int AS n
      FROM pg_stat_xact_user_tables
  `)) as unknown as { relname: string; n: number }[];
  return new Map(rows.map((r) => [r.relname, r.n]));
}

function readSince(
  before: Map<string, number>,
  after: Map<string, number>,
  table?: string,
): number {
  let n = 0;
  for (const [t, v] of after) if (table === undefined || t === table) n += v - (before.get(t) ?? 0);
  return n;
}

/** Thrown to roll a measured transaction back, carrying what it measured. */
class Measured<T> extends Error {
  constructor(readonly value: T) {
    super("measured");
  }
}

async function measured<T>(fn: (tx: TransactionRunner) => Promise<T>): Promise<T> {
  try {
    await adapter.withAdminTransaction(OWNER, async (tx) => {
      throw new Measured(await fn(tx));
    });
  } catch (e) {
    if (e instanceof Measured) return e.value as T;
    throw e;
  }
  throw new Error("unreachable");
}

async function openChat(title: string): Promise<{ id: string; branch: ExecutionContext }> {
  const s = await op<{ chatSessionId: string; chatBranchId: string }>(
    OWNER,
    "chat.create_session",
    {
      title: `${PFX}${title}`,
    },
  );
  return {
    id: s.chatSessionId,
    branch: { ...OWNER, chatBranchId: s.chatBranchId, chatTaskId: s.chatSessionId },
  };
}

type Result = { ok: boolean; value?: unknown; error?: unknown };

/**
 * The merge of `chatSessionId`: as `stageChatSessions` runs it (inside
 * `mergeWithReferencesLeftToBuild`), or as any other caller of the op does.
 */
async function stageMerge(
  tx: TransactionRunner,
  chatSessionId: string,
  asTheStage: boolean,
): Promise<{ linkWarnings: string[] }> {
  const merge = async () =>
    (await mergeDraftToMainOp.handler(
      OWNER,
      { chatSessionIds: [chatSessionId], deferConsume: true },
      tx,
    )) as Result;
  const r = asTheStage ? await mergeWithReferencesLeftToBuild(merge) : await merge();
  if (!r.ok) throw new Error(`merge: ${JSON.stringify(r.error)}`);
  return r.value as { linkWarnings: string[] };
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipeTemplates();
  await withSql(async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${OWNER_ID}::uuid, 'human', 't1873 owner')`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${OWNER_ID}::uuid, ${`${OWNER_ID}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${OWNER_ID}::uuid, id FROM roles WHERE name = 'owner'`;
  });
  restoreBase = await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com");
  restoreLang = await pinSiteLanguage(ADMIN_URL as string, "en");
  templateId = (
    await op<{ templateId: string }>(OWNER, "templates.create", {
      pageType: "home",
      slug: `${PFX}tpl`,
      displayName: "T",
      html: '<!doctype html><html lang="en"><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
      css: "",
    })
  ).templateId;
  await op(OWNER, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  pageTypeId = (
    await withSql(
      (tx) =>
        tx`SELECT id::text AS id FROM page_types
           WHERE slug = 'home' AND deleted_at IS NULL AND chat_branch_id IS NULL` as Promise<
          { id: string }[]
        >,
    )
  )[0]?.id as string;
  moduleId = (
    await op<{ moduleId: string }>(OWNER, "modules.create", {
      slug: `${PFX}cta`,
      displayName: "Call to action",
      html: '<a href="{{cta}}">Go</a>',
      fields: [{ name: "cta", kind: "url", label: "Link" }],
    })
  ).moduleId;
  await op(OWNER, "lists.upsert_many", {
    lists: [
      {
        slug: `${PFX}menu`,
        name: "Menu",
        purpose: "Main navigation of the test site.",
        type: "menu",
        items: [{ node: "entry", values: { label: "Home", link: { href: "/" } } }],
      },
    ],
  });
  await growTo(40);
}, 120_000);

afterAll(async () => {
  await wipeTemplates();
  await restoreBase?.();
  await restoreLang?.();
  await adapter.close();
});

describe("#1873 — the checks before a Stage's build", () => {
  it("merge a one-list change with the same reads at 40 and at 400 pages", async () => {
    const chat = await openChat("Menu label");
    const list = await op<{ list: { items: { id: string; values: Record<string, unknown> }[] } }>(
      chat.branch,
      "lists.get",
      { slug: `${PFX}menu` },
    );
    await op(chat.branch, "lists.upsert_many", {
      lists: [
        {
          slug: `${PFX}menu`,
          name: "Menu",
          purpose: "Main navigation of the test site.",
          type: "menu",
          items: list.list.items.map((it) => ({ ...it, values: { ...it.values, label: "Start" } })),
        },
      ],
    });
    const mergeReads = async () => {
      await analyzeTables();
      return measured(async (tx) => {
        const r0 = await rowsRead(tx);
        await stageMerge(tx, chat.id, true);
        return readSince(r0, await rowsRead(tx));
      });
    };
    const small = await mergeReads();
    await growTo(400);
    const large = await mergeReads();
    console.info(
      `[t1873] rows read by the merge of a one-list change: 40 pages ${small}, 400 pages ${large}`,
    );
    expect(small).toBeGreaterThan(0);
    // Ten times the pages: the merge reads what it merges (a few rows of
    // slack for a deeper index), never the site.
    expect(large).toBeLessThanOrEqual(small + 20);
  });

  // After the list test: the site has 400 pages, so every read the planner
  // can serve from an index is served from one.
  it("read the content instances once: the reference check after the drain checks, the Stage's merge and the build's start do not", async () => {
    const chat = await openChat("Broken link");
    const ids = new Map(
      (
        await withSql(
          (tx) =>
            tx`SELECT p.slug, p.id::text AS page_id, pm.content_instance_id::text AS instance_id
               FROM pages p JOIN page_modules pm ON pm.page_id = p.id
               WHERE p.slug IN (${`${PFX}p3`}, ${`${PFX}p7`})` as Promise<
              { slug: string; page_id: string; instance_id: string }[]
            >,
        )
      ).map((r) => [r.slug, r]),
    );
    const target = ids.get(`${PFX}p3`)?.page_id as string;
    // The chat links page 7 to page 3; page 3 is then deleted on main, so
    // the merged state carries a link to a deleted page.
    await op(chat.branch, "content_instances.set_values", {
      id: ids.get(`${PFX}p7`)?.instance_id as string,
      values: { cta: `/${PFX}p3` },
    });
    await withSql((tx) => tx`UPDATE pages SET deleted_at = now() WHERE id = ${target}::uuid`);
    const instances = (
      await withSql(
        (tx) =>
          tx`SELECT count(*)::int AS n FROM content_instances WHERE deleted_at IS NULL AND chat_branch_id IS NULL` as Promise<
            { n: number }[]
          >,
      )
    )[0]?.n as number;
    expect(instances).toBeGreaterThanOrEqual(40);

    const stage = await measured(async (tx) => {
      const r0 = await rowsRead(tx);
      const merged = await stageMerge(tx, chat.id, true);
      const r1 = await rowsRead(tx);
      const runId = crypto.randomUUID();
      const started = (await startTriggerOp.handler(
        OWNER,
        { targetName: "staging", runId, leaseTtlMs: 60_000 },
        tx,
      )) as Result;
      if (!started.ok) throw new Error(`start: ${JSON.stringify(started.error)}`);
      const r2 = await rowsRead(tx);
      const [staging] = (await tx.execute(
        sql`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`,
      )) as unknown as { id: string }[];
      // A check of every page: the most a Stage's check reads.
      const checked = (await stageReferencesOp.handler(
        { actorId: OWNER_ID, actorKind: "system", requestId: "t1873" },
        {
          targetId: staging?.id as string,
          runId,
          keysThrough: null,
          force: "the test checks every page",
        },
        tx,
      )) as Result;
      if (!checked.ok) throw new Error(`references: ${JSON.stringify(checked.error)}`);
      const r3 = await rowsRead(tx);
      return {
        merged,
        started: started.value as { phases: { phase: string }[] },
        checked: checked.value as { warnings: string[] },
        mergeReads: readSince(r0, r1, "content_instances"),
        startReads: readSince(r1, r2, "content_instances"),
        checkReads: readSince(r2, r3, "content_instances"),
      };
    });
    // Any other caller's merge checks, and reads every instance itself: the
    // counter sees the check (and no op input switches it off).
    const checking = await measured(async (tx) => {
      const r0 = await rowsRead(tx);
      const merged = await stageMerge(tx, chat.id, false);
      return { merged, reads: readSince(r0, await rowsRead(tx), "content_instances") };
    });
    console.info(
      `[t1873] content-instance rows read: merge ${stage.mergeReads}, build start ${stage.startReads}, check after the drain ${stage.checkReads}, a merge that checks ${checking.reads}; live instances ${instances}`,
    );
    // The merge reads what it merges, not the site.
    expect(stage.mergeReads).toBeLessThan(instances / 4);
    // #1926 — the build's start checks nothing on staging (a production
    // build's gate does, start.references)…
    expect(stage.startReads).toBe(0);
    expect(stage.started.phases.map((p) => p.phase)).toEqual(
      expect.arrayContaining(["start.seo", "start.references", "start.plugins", "start"]),
    );
    // …the check after the drain reads the instances of every live page
    // (not the deleted page's: with index scans only those are fetched),
    // each once at most…
    expect(stage.checkReads).toBeGreaterThanOrEqual(instances - 1);
    expect(stage.checkReads).toBeLessThan(2 * instances);
    // …and the check moved, it was not lost: it reports the link.
    expect(stage.merged.linkWarnings).toEqual([]);
    expect(stage.checked.warnings.join(" ")).toContain(target);

    expect(checking.reads).toBeGreaterThanOrEqual(instances);
    expect(checking.merged.linkWarnings.join(" ")).toContain(target);
  });
});
