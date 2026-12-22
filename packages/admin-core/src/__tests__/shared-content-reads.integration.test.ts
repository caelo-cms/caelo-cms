// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — `pages.list_shared_content` answers from the placements it
 * names, by index: the synced ones (partial index 1111) and those of
 * modules with a local list field. It returns what the reads before #1882
 * returned, for every input and on the main line and a chat branch, and on
 * a site with many plain placements it reads few of them.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "shared-content-reads",
};
const TAG = `t1882s-${crypto.randomUUID().slice(0, 8)}`;
/** Plain placements: the site the reads must not follow. */
const PLAIN_PAGES = 120;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let branch: ExecutionContext;
const ids: Record<string, string> = {};

interface Answer {
  readonly shared: ReadonlyMap<string, string>;
  readonly lists: ReadonlyMap<string, string>;
}

type Input = Record<string, unknown>;

/** The op's answer as instance → its pages (and module, values for shared ones). */
async function viaOp(ctx: ExecutionContext, input: Input): Promise<Answer> {
  const r = await execute(registry, adapter, ctx, "pages.list_shared_content", input);
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  const v = r.value as {
    sharedInstances: {
      contentInstanceId: string;
      moduleSlug: string;
      values: unknown;
      pageIds: string[];
    }[];
    listInstances: { contentInstanceId: string; pageIds: string[] }[];
  };
  return {
    shared: new Map(
      v.sharedInstances.map((s) => [
        s.contentInstanceId,
        `${s.moduleSlug} ${JSON.stringify(s.values)} ${[...s.pageIds].sort().join(",")}`,
      ]),
    ),
    lists: new Map(
      v.listInstances.map((l) => [l.contentInstanceId, [...l.pageIds].sort().join(",")]),
    ),
  };
}

/** The reads before #1882, as SQL: every placement of the site, filtered and grouped. */
async function before(tx: TransactionRunner, branchId: string | null, input: Input) {
  const visible = (alias: string): SQL =>
    branchId
      ? sql`(${sql.raw(alias)}.chat_branch_id IS NULL OR ${sql.raw(alias)}.chat_branch_id = ${branchId}::uuid)`
      : sql`${sql.raw(alias)}.chat_branch_id IS NULL`;
  const uuids = (v: unknown) => sql`${`{${(v as string[]).join(",")}}`}::uuid[]`;
  const onPages = input.onPageIds ? sql`AND pm.page_id = ANY(${uuids(input.onPageIds)})` : sql``;
  const shared =
    input.listInstanceIds || input.listPageIds
      ? []
      : ((await tx.execute(sql`
          SELECT ci.id::text AS id, m.slug AS module_slug,
                 array_agg(DISTINCT pm.page_id::text) AS page_ids
          FROM page_modules pm
          JOIN content_instances ci ON ci.id = pm.content_instance_id
          JOIN modules m ON m.id = ci.module_id
          JOIN pages p ON p.id = pm.page_id
          WHERE pm.sync_mode = 'synced' ${onPages}
            AND ci.deleted_at IS NULL AND ${visible("ci")}
            AND p.deleted_at IS NULL AND ${visible("p")}
          GROUP BY ci.id, ci.slug, ci."values", m.id, m.slug, m.display_name, m.fields
        `)) as unknown as { id: string; module_slug: string; page_ids: string[] }[]);
  const scope = input.listInstanceIds
    ? sql`AND pm.content_instance_id = ANY(${uuids(input.listInstanceIds)})`
    : input.listPageIds
      ? sql`AND pm.content_instance_id IN (
          SELECT on_page.content_instance_id FROM page_modules on_page
          WHERE on_page.page_id = ANY(${uuids(input.listPageIds)})
            AND on_page.content_instance_id IS NOT NULL)`
      : sql``;
  const lists = input.onPageIds
    ? []
    : ((await tx.execute(sql`
        SELECT pm.content_instance_id::text AS id, array_agg(DISTINCT pm.page_id::text) AS page_ids
        FROM page_modules pm
        JOIN content_instances ci ON ci.id = pm.content_instance_id
        JOIN modules m ON m.id = ci.module_id
        JOIN pages p ON p.id = pm.page_id
        WHERE ci.deleted_at IS NULL AND ${visible("ci")}
          AND p.deleted_at IS NULL AND ${visible("p")}
          ${scope}
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(m.fields) = 'array' THEN m.fields ELSE '[]'::jsonb END
            ) f
            WHERE f->>'kind' = 'list' AND COALESCE(f->>'bind', 'local') = 'local')
        GROUP BY pm.content_instance_id
      `)) as unknown as { id: string; page_ids: string[] }[]);
  return {
    shared: new Map(
      shared.map((r) => [r.id, `${r.module_slug} ${[...r.page_ids].sort().join(",")}`]),
    ),
    lists: new Map(lists.map((r) => [r.id, [...r.page_ids].sort().join(",")])),
  };
}

/** The op's shared instances without their values: what the SQL alone decides. */
function withoutValues(a: Answer): Answer {
  return {
    shared: new Map(
      [...a.shared].map(([id, v]) => {
        const [slug, , pages] = v.split(" ");
        return [id, `${slug} ${pages}`];
      }),
    ),
    lists: a.lists,
  };
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const chat = await execute(registry, adapter, SYS, "chat.create_session", {
    isolation: "experiment",
    title: TAG,
  });
  if (!chat.ok) throw new Error(JSON.stringify(chat.error));
  const branchId = (chat.value as { chatBranchId: string }).chatBranchId;
  branch = { ...SYS, chatBranchId: branchId };
  const tpl = await execute(registry, adapter, SYS, "templates.create", {
    pageType: "home",
    slug: `${TAG}-tpl`,
    displayName: "Shared Template",
    html: `<main><caelo-slot name="content">_</caelo-slot></main>`,
  });
  if (!tpl.ok) throw new Error(JSON.stringify(tpl.error));
  const templateId = (tpl.value as { templateId: string }).templateId;

  await adapter.withAdminTransaction(SYS, async (tx) => {
    const one = async (q: SQL) =>
      ((await tx.execute(q)) as unknown as { id: string }[])[0]?.id as string;
    const page = (name: string, extra: SQL = sql``) =>
      one(sql`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                           current_path, status, chat_branch_id, deleted_at)
        SELECT ${`${TAG}-${name}`}, ${name}, ${name}, ${templateId}::uuid, id, true,
               ${`/${TAG}-${name}`}, 'published', ${extra}
          FROM page_types WHERE slug = 'home' AND deleted_at IS NULL AND chat_branch_id IS NULL
        RETURNING id::text AS id`);
    const module = (name: string, fields: unknown) =>
      one(sql`INSERT INTO modules (slug, display_name, type, html, fields)
              VALUES (${`${TAG}-${name}`}, ${name}, 'content', '<div></div>',
                      (${JSON.stringify(fields)}::text)::jsonb)
              RETURNING id::text AS id`);
    const instance = (moduleId: string, values: unknown, extra: SQL = sql`NULL, NULL`) =>
      one(sql`INSERT INTO content_instances (module_id, "values", chat_branch_id, deleted_at)
              VALUES (${moduleId}::uuid, (${JSON.stringify(values)}::text)::jsonb, ${extra})
              RETURNING id::text AS id`);
    const place = (pageId: string, position: number, moduleId: string, ci: string, mode: string) =>
      tx.execute(sql`
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        VALUES (${pageId}::uuid, 'content', ${position}, ${moduleId}::uuid, ${ci}::uuid, ${mode})`);

    for (const p of ["p1", "p2", "p3", "p4", "p5", "p6"]) ids[p] = await page(p, sql`NULL, NULL`);
    ids.gone = await page("gone", sql`NULL, now()`);
    ids.onBranch = await page("on-branch", sql`${branch.chatBranchId}::uuid, NULL`);
    ids.plain = await module("plain", [{ name: "cta", kind: "url" }]);
    ids.listy = await module("listy", [{ name: "items", kind: "list", listType: "links" }]);
    ids.bound = await module("bound", [
      { name: "menu", kind: "list", listType: "links", bind: "shared" },
    ]);
    ids.s1 = await instance(ids.plain, { cta: "/one" });
    ids.s2 = await instance(ids.plain, { cta: "/two" });
    ids.sGone = await instance(ids.plain, { cta: "/gone" }, sql`NULL, now()`);
    ids.sBranch = await instance(
      ids.plain,
      { cta: "/branch" },
      sql`${branch.chatBranchId}::uuid, NULL`,
    );
    ids.l1 = await instance(ids.listy, { items: [] });
    ids.l2 = await instance(ids.listy, { items: [] });
    ids.b1 = await instance(ids.bound, {});
    await place(ids.p1, 0, ids.plain, ids.s1, "synced");
    await place(ids.p2, 0, ids.plain, ids.s1, "synced");
    await place(ids.gone, 0, ids.plain, ids.s1, "synced");
    await place(ids.onBranch, 0, ids.plain, ids.s1, "synced");
    await place(ids.p3, 0, ids.plain, ids.s2, "synced");
    await place(ids.p4, 0, ids.plain, ids.sGone, "synced");
    await place(ids.p2, 1, ids.plain, ids.sBranch, "synced");
    await place(ids.p1, 1, ids.listy, ids.l1, "unsynced");
    await place(ids.p5, 0, ids.listy, ids.l1, "unsynced");
    await place(ids.onBranch, 1, ids.listy, ids.l2, "unsynced");
    await place(ids.p6, 0, ids.bound, ids.b1, "unsynced");
    // The rest of the site: plain content, one placement per page.
    await tx.execute(sql`
      WITH p AS (
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                           current_path, status)
        SELECT ${`${TAG}-n`} || i, 'n', 'n', ${templateId}::uuid, pt.id, true, ${`/${TAG}-n`} || i, 'published'
          FROM generate_series(1, ${PLAIN_PAGES}) i,
               (SELECT id FROM page_types WHERE slug = 'home' AND deleted_at IS NULL
                  AND chat_branch_id IS NULL) pt
        RETURNING id),
      ci AS (
        INSERT INTO content_instances (module_id, "values")
        SELECT ${ids.plain}::uuid, '{}'::jsonb FROM p RETURNING id),
      pairs AS (
        SELECT p.id AS page_id, ci.id AS ci_id
          FROM (SELECT id, row_number() OVER () AS n FROM p) p
          JOIN (SELECT id, row_number() OVER () AS n FROM ci) ci USING (n))
      INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
      SELECT page_id, 'content', 0, ${ids.plain}::uuid, ci_id, 'unsynced' FROM pairs`);
    await tx.execute(sql`ANALYZE page_modules, content_instances, pages, modules`);
  });
});

afterAll(async () => {
  await adapter.withAdminTransaction(SYS, async (tx) => {
    await tx.execute(sql`UPDATE templates SET deleted_at = now() WHERE slug LIKE ${`${TAG}%`}`);
  });
  await adapter.close();
});

describe("#1882 — pages.list_shared_content by index", () => {
  it("answers as the reads before it did, for every input, on main and on a branch", async () => {
    const inputs: Input[] = [
      {},
      { onPageIds: [ids.p1, ids.p3, ids.onBranch] },
      { listPageIds: [ids.p1, ids.onBranch, ids.p6] },
      { listInstanceIds: [ids.l1, ids.l2, ids.s1] },
    ];
    for (const ctx of [SYS, branch]) {
      for (const input of inputs) {
        const got = await viaOp(ctx, input);
        const want = await adapter.withAdminTransaction(SYS, (tx) =>
          before(tx, ctx.chatBranchId ?? null, input),
        );
        expect({ branch: ctx.chatBranchId ?? null, input, answer: withoutValues(got) }).toEqual({
          branch: ctx.chatBranchId ?? null,
          input,
          answer: want,
        });
      }
    }
    // The fixture says something: shared content on several pages, the
    // branch's own rows only on the branch, list instances on their pages.
    const main = await viaOp(SYS, {});
    expect(main.shared.get(ids.s1)).toContain([ids.p1, ids.p2].sort().join(","));
    expect(main.shared.has(ids.sGone)).toBe(false);
    expect(main.shared.has(ids.sBranch)).toBe(false);
    expect(main.lists.get(ids.l1)).toBe([ids.p1, ids.p5].sort().join(","));
    expect(main.lists.has(ids.b1)).toBe(false);
    const onBranch = await viaOp(branch, {});
    expect(onBranch.shared.has(ids.sBranch)).toBe(true);
    expect(onBranch.lists.get(ids.l2)).toBe(ids.onBranch);
  });

  it("reads the placements it answers about, not every placement of the site", async () => {
    const read = await adapter.withAdminTransaction(SYS, async (tx) => {
      // A test site is small enough that Postgres scans a table rather than
      // walk an index; with scans off it shows what the indexes serve, as
      // on a site of 50,000 pages (the index gate runs the same way).
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const r0 = (await tx.execute(sql`
        SELECT COALESCE(sum(COALESCE(seq_tup_read, 0) + COALESCE(idx_tup_fetch, 0)), 0)::int AS n
          FROM pg_stat_xact_user_tables WHERE relname = 'page_modules'`)) as unknown as {
        n: number;
      }[];
      const { listSharedContentOp } = await import("../ops/content/shared-content.js");
      const r = (await listSharedContentOp.handler(SYS, {}, tx)) as { ok: boolean };
      if (!r.ok) throw new Error("list_shared_content failed");
      const r1 = (await tx.execute(sql`
        SELECT COALESCE(sum(COALESCE(seq_tup_read, 0) + COALESCE(idx_tup_fetch, 0)), 0)::int AS n
          FROM pg_stat_xact_user_tables WHERE relname = 'page_modules'`)) as unknown as {
        n: number;
      }[];
      return (r1[0]?.n ?? 0) - (r0[0]?.n ?? 0);
    });
    console.info(
      `[t1882] page_modules rows read by list_shared_content {}: ${read} (site: ${PLAIN_PAGES + 12} placements)`,
    );
    // The synced (7) and list-bearing (4) placements, not the site's.
    expect(read).toBeLessThan(40);
  });

  it("answers a scoped call from its own placements, reading no other module of the site", async () => {
    const { listSharedContentOp } = await import("../ops/content/shared-content.js");
    /** Rows of `modules` one call reads, with scans off (as at 50,000 pages). */
    const modulesRead = (input: Record<string, unknown>) =>
      adapter.withAdminTransaction(SYS, async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        const read = async () =>
          (
            (await tx.execute(sql`
            SELECT COALESCE(sum(COALESCE(seq_tup_read, 0) + COALESCE(idx_tup_fetch, 0)), 0)::int AS n
              FROM pg_stat_xact_user_tables WHERE relname = 'modules'`)) as unknown as {
              n: number;
            }[]
          )[0]?.n ?? 0;
        const before = await read();
        const r = (await listSharedContentOp.handler(SYS, input, tx)) as { ok: boolean };
        if (!r.ok) throw new Error("list_shared_content failed");
        return (await read()) - before;
      });
    const scoped = [{ listPageIds: [ids.p1, ids.p5] }, { listInstanceIds: [ids.l1, ids.s1] }];
    const small = await Promise.all(scoped.map(modulesRead));
    // A site with a larger design: 200 more modules, none of them placed.
    await adapter.withAdminTransaction(SYS, async (tx) => {
      await tx.execute(sql`
        INSERT INTO modules (slug, display_name, type, html, fields)
        SELECT ${`${TAG}-more-`} || i, 'More', 'content', '<div></div>',
               '[{"name":"items","kind":"list","listType":"links"}]'::jsonb
          FROM generate_series(1, 200) i`);
      await tx.execute(sql`ANALYZE modules`);
    });
    const large = await Promise.all(scoped.map(modulesRead));
    console.info(`[t1882] modules rows read by scoped calls: ${small} → ${large}`);
    // The modules of the placements the call names, the same with 200 more.
    expect(large).toEqual(small);
    for (const n of large) expect(n).toBeLessThan(10);
  });
});
