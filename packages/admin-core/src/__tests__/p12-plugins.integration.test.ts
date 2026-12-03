// SPDX-License-Identifier: MPL-2.0

/**
 * P12 PR2.7 — kitchen-sink test for the remaining format-1 plugins.
 *
 * Verifies:
 *   - Ratings: vote → re-vote → aggregate refresh worker recomputes.
 *   - Comments: submit → moderate → list_approved.
 *   - The schemas provision cleanly side-by-side.
 *
 * The newsletter and auth moved to manifest format 2 (epic #1893): their
 * end-to-end flows are `apps/api-gateway/src/{newsletter,auth}-plugin.integration.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap as bootstrapPluginHost,
  pluginToolsRegistry,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import { publicGrantTargets, schemaFromSpec } from "@caelo-cms/plugin-sandbox";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";

const LIVE_TARGET = publicGrantTargets(DEFAULT_INSTALL_NAMES.roles).live;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

// Ratings requires consent-manager, so the pair is installed together.
const ALL_SLUGS = ["consent-manager", "ratings", "comments"];

async function wipe(): Promise<void> {
  resetPluginHost();
  const adminSql = new SQL(ADMIN_URL);
  try {
    await adminSql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      // v0.2.18 — comments archive lives in cms_admin and persists
      // across test runs unless we wipe it explicitly.
      await tx`DELETE FROM comment_archive`;
      for (const s of ALL_SLUGS) {
        // v0.2.16 — clear plugin-emitted audit rows before the actor.
        await tx`DELETE FROM audit_events WHERE actor_id IN (
          SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})
        )`;
        // #635 — newsletter's send approval is a main-line private-storage
        // write, which records a snapshot under the plugin's actor.
        await tx`DELETE FROM site_snapshots WHERE actor_id IN (
          SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})
        )`;
        await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})`;
        await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})`;
        await tx`DELETE FROM plugins WHERE slug = ${s}`;
        await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${s.replace(/-/g, "_")}" CASCADE`);
      }
    });
  } finally {
    await adminSql.end();
  }
  const pub = new SQL(PUBLIC_URL);
  try {
    for (const s of ALL_SLUGS) {
      await pub.unsafe(`DROP SCHEMA IF EXISTS "plugin_${s.replace(/-/g, "_")}" CASCADE`);
    }
  } finally {
    await pub.end();
  }
}

async function provisionAll(
  plugins: ReadonlyArray<{
    slug: string;
    schema: Record<string, Record<string, string>>;
    indexes?: { schema?: Parameters<typeof schemaFromSpec>[0]["indexes"] };
  }>,
): Promise<void> {
  for (const p of plugins) {
    const id = await adapter.withAdminTransaction(
      { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "p" },
      async (tx) => {
        const rows = (await tx.execute(
          sql`SELECT id::text AS id FROM plugins WHERE slug = ${p.slug}`,
        )) as unknown as { id: string }[];
        return rows[0]?.id;
      },
    );
    if (!id) throw new Error(`provisionAll: no plugin row for ${p.slug}`);
    const emitted = schemaFromSpec({
      target: LIVE_TARGET,
      tableKinds: p.tableKinds,
      pluginId: id,
      slug: p.slug,
      schema: p.schema,
      indexes: p.indexes?.schema,
    });
    await adapter.provisionPluginPublicSchema({ pluginId: id, sql: emitted.sql });
  }
}

/**
 * Run a raw SQL query on cms_public with the plugin's session vars
 * set, so plugin-RLS-scoped rows are visible. Test-only — production
 * code never bypasses ctx.query.
 */
async function pluginScopedQuery<T>(slug: string, fragment: ReturnType<typeof sql>): Promise<T[]> {
  // Look up plugin id from cms_admin.
  const id = await adapter.withAdminTransaction(
    { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "lookup" },
    async (tx) => {
      const rows = (await tx.execute(
        sql`SELECT id::text AS id FROM plugins WHERE slug = ${slug}`,
      )) as unknown as { id: string }[];
      return rows[0]?.id;
    },
  );
  if (!id) throw new Error(`pluginScopedQuery: no plugin row for ${slug}`);
  return adapter.public.transaction(async (tx) => {
    await tx.execute(sql.raw("SELECT set_config('caelo.actor_kind', 'system', true)"));
    await tx.execute(sql.raw(`SELECT set_config('caelo.plugin_id', '${id}', true)`));
    return (await tx.execute(fragment)) as unknown as T[];
  });
}

async function bootstrapAll(): Promise<void> {
  await bootstrapPluginHost({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [
      { definition: consentPlugin },
      { definition: ratingsPlugin },
      { definition: commentsPlugin },
    ],
  });
  await provisionAll([ratingsPlugin, commentsPlugin]);
}

// Stale-comment fix (#387): these ops do NOT spawn Deno subprocesses —
// Tier-1 plugins run in-process and the Tier-2 Deno runtime is a stub
// (Tier2RuntimePending). The raised budget is still needed for the real
// reason: under the full `bun test --isolate` run the many parallel
// real-Postgres fixtures contend for CPU/connections and the default 30s
// per-test budget can be exceeded even though these tests finish quickly
// in isolation.
setDefaultTimeout(120_000);

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  // v0.2.18 — comments.moderate now drains to cms_admin via
  // ctx.cms.call("comment_archive.insert"); register the archive ops
  // here so the test bypassing register.ts still resolves them.
  const { commentArchiveInsertOp } = await import("../ops/plugins/comment_archive.js");
  const { commentArchiveListForPageOp } = await import("@caelo-cms/plugin-host");
  registry.register(commentArchiveInsertOp);
  registry.register(commentArchiveListForPageOp);
});

afterEach(async () => {
  await wipe();
});

afterAll(async () => {
  await adapter.close();
});

describe("Ratings plugin", () => {
  it("each vote is a new inbox row; the recompute keeps the visitor's newest (#1333)", async () => {
    await bootstrapAll();
    for (const score of [4, 5]) {
      const r = await runPluginOperation({
        invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
        pluginSlug: "ratings",
        operationName: "submit",
        args: { pageId: "page-1", score },
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value).toMatchObject({ recorded: true });
    }
    const votes = await pluginScopedQuery<{ score: number }>(
      "ratings",
      sql`SELECT score FROM plugin_ratings.ratings WHERE page_id = 'page-1' ORDER BY created_at`,
    );
    expect(votes.map((v) => v.score)).toEqual([4, 5]);
    const refresh = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "ratings",
      operationName: "_refresh",
      args: {},
    });
    expect(refresh.ok && refresh.value).toMatchObject({ refreshed: 1, pruned: 1 });
    const left = await pluginScopedQuery<{ score: number }>(
      "ratings",
      sql`SELECT score FROM plugin_ratings.ratings WHERE page_id = 'page-1'`,
    );
    expect(left.map((v) => v.score)).toEqual([5]);
  });

  it("worker _refresh recomputes aggregates", async () => {
    await bootstrapAll();
    await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "ratings",
      operationName: "submit",
      args: { pageId: "p", score: 4 },
    });
    await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "ratings",
      operationName: "submit",
      args: { pageId: "p", score: 5 },
    });
    const refresh = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "ratings",
      operationName: "_refresh",
      args: {},
    });
    expect(refresh.ok).toBe(true);
    const list = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "ratings",
      operationName: "list_aggregates",
      args: { pageId: "p" },
    });
    if (!list.ok) return;
    const aggs = (
      list.value as { aggregates: Array<{ count: number; sum: number; average: number }> }
    ).aggregates;
    expect(aggs).toHaveLength(1);
    // One visitor (per-(visitor,page,locale) dedup), latest score=5.
    expect(aggs[0]?.count).toBe(1);
    expect(aggs[0]?.sum).toBe(5);
  });
});

describe("Ratings refresh upserts", () => {
  it("repeated refreshes keep one aggregate per page and drop pages without votes", async () => {
    await bootstrapAll();
    const sys = { origin: "system" as const, actorId: "00000000-0000-0000-0000-000000000000" };
    await runPluginOperation({
      invocation: sys,
      pluginSlug: "ratings",
      operationName: "submit",
      args: { pageId: "keep", score: 3 },
    });
    await pluginScopedQuery<unknown>(
      "ratings",
      sql`INSERT INTO plugin_ratings.rating_aggregates (page_id, count, sum, average) VALUES ('gone', 1, 5, 500), ('keep', 9, 9, 100)`,
    );
    for (let i = 0; i < 2; i++) {
      const r = await runPluginOperation({
        invocation: sys,
        pluginSlug: "ratings",
        operationName: "_refresh",
        args: {},
      });
      expect(r.ok).toBe(true);
    }
    const aggs = await pluginScopedQuery<{ page_id: string; count: number }>(
      "ratings",
      sql`SELECT page_id, count FROM plugin_ratings.rating_aggregates ORDER BY page_id`,
    );
    expect(aggs).toEqual([{ page_id: "keep", count: 1 }]);
  });
});

describe("Owner-panel actions are AI tools too", () => {
  it("ratings registers its tools", async () => {
    await bootstrapAll();
    const byName = new Map(pluginToolsRegistry.list().map((t) => [t.spec.name, t]));
    for (const name of ["list_rating_aggregates", "refresh_rating_aggregates"]) {
      expect(byName.has(name)).toBe(true);
    }
    expect(byName.get("refresh_rating_aggregates")?.spec.operationName).toBe("_refresh");
  });
});

describe("Comments plugin", () => {
  it("submit pending → moderate approved → list_approved returns it", async () => {
    await bootstrapAll();
    const submit = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "comments",
      operationName: "submit",
      args: {
        pageId: "11111111-1111-4111-8111-111111111111",
        authorName: "Alice",
        content: "Great post!",
      },
    });
    expect(submit.ok).toBe(true);
    if (!submit.ok) return;
    const id = (submit.value as { commentId: string }).commentId;

    const before = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "comments",
      operationName: "list_approved",
      args: { pageId: "11111111-1111-4111-8111-111111111111" },
    });
    if (!before.ok) return;
    expect((before.value as { comments: unknown[] }).comments).toHaveLength(0);

    const moderate = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "comments",
      operationName: "moderate",
      args: { commentId: id, decision: "approved" },
    });
    expect(moderate.ok).toBe(true);

    const after = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "comments",
      operationName: "list_approved",
      args: { pageId: "11111111-1111-4111-8111-111111111111" },
    });
    if (!after.ok) return;
    expect((after.value as { comments: Array<{ status: string }> }).comments).toHaveLength(1);
    expect((after.value as { comments: Array<{ status: string }> }).comments[0]?.status).toBe(
      "approved",
    );
  });

  it("bulk_moderate flips multiple comments at once", async () => {
    await bootstrapAll();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await runPluginOperation({
        invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
        pluginSlug: "comments",
        operationName: "submit",
        args: {
          pageId: "22222222-2222-4222-8222-222222222222",
          authorName: "A",
          content: `c${i}`,
        },
      });
      if (!r.ok) throw new Error("submit failed");
      ids.push((r.value as { commentId: string }).commentId);
    }
    const bulk = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "comments",
      operationName: "bulk_moderate",
      args: { commentIds: ids, decision: "spam" },
    });
    expect(bulk.ok).toBe(true);
    if (!bulk.ok) return;
    expect((bulk.value as { updated: number }).updated).toBe(3);
  });
});
