// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the review fix round of PR #1845, X7: one plugin's large groups
 * fail no other plugin of the chunk. A plugin given more pages in a chunk
 * than one findings write takes (two groups of 1,000 and one more) has its
 * findings written in parts; a plugin whose group ties more pages than one
 * call carries is refused alone, with the next step; a plain plugin of the
 * same chunk is untouched.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  bootstrap,
  resetPluginHost,
  resetPluginHostSync,
  runContentFeedPasses,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedArgs,
  definePlugin,
  type PageOutputFacts,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { emptyAuditFacts } from "./fixtures/audit-facts.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const GROUPED = "t1845z-grouped";
const HUGE = "t1845z-huge";
const PLAIN = "t1845z-plain";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

/** A plugin whose pages come with their group (`table`.`column`), or none; one finding per page. */
function plugin(slug: string, group: { table: string; column: string } | null) {
  return definePlugin<PluginContextTier1>({
    slug,
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: group
      ? {
          [group.table]: {
            description: "One finding per page, with its group.",
            columns: { page_id: "uuid", [group.column]: "text" },
            direction: { adminOnly: { draft: false } },
            indexes: [["page_id"], [group.column]],
          },
        }
      : {},
    requestedCapabilities: ["page_output", ...(group ? ([] as const) : [])],
    contentFeed: {
      operation: "feed",
      subscriptions: [
        {
          name: "pages",
          feed: "stage",
          items: "pages",
          details: ["output"],
          ...(group
            ? { ownRows: [{ table: group.table, key: "page_id", group: group.column }] }
            : {}),
        },
      ],
    },
    operations: {
      seed: async (ctx, args) => {
        const a = args as { table: string; rows: Record<string, unknown>[] };
        return ctx.adminQuery?.insertMany(a.table, a.rows);
      },
      feed: async (_ctx, args) => {
        const a = args as ContentFeedArgs;
        return {
          findings: a.pages.map((p) => ({
            pageId: p.pageId,
            rule: "seen",
            severity: "info" as const,
            message: "Seen: the page came.",
          })),
        };
      },
    },
  });
}

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

function factsOf(pageId: string, title: string): PageOutputFacts {
  const body = {
    pageId,
    url: `https://example.com/${title}/`,
    path: `/${title}`,
    lang: "en",
    title,
    shortTitle: null,
    metaDescription: null,
    pageType: null,
    properties: {},
    terms: {},
    breadcrumb: [],
    noindex: false,
    notFoundPage: false,
    hasDeferredContent: false,
    truncated: false,
    modules: [],
    texts: [],
    links: [],
  };
  return { ...body, outputHash: hex(JSON.stringify(body)) } as unknown as PageOutputFacts;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    for (const t of [
      "plugin_feed_findings",
      "plugin_feed_deliveries",
      "plugin_feed_states",
      "stage_page_facts",
      "stage_page_store",
    ])
      await tx.unsafe(`DELETE FROM ${t}`);
    for (const slug of [GROUPED, HUGE, PLAIN]) {
      const p = "SELECT id FROM plugins WHERE slug = $1";
      const actors = `SELECT id FROM actors WHERE plugin_id IN (${p})`;
      await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`, [slug]);
      await tx.unsafe(`DELETE FROM plugin_row_snapshots WHERE plugin_id IN (${p})`, [slug]);
      await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`, [slug]);
      await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${p})`, [slug]);
      await tx.unsafe("DELETE FROM plugins WHERE slug = $1", [slug]);
      await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug.replace(/-/g, "_")}" CASCADE`);
    }
  });
}

/** 2,005 staged pages: groups a and b of 1,000 and c of 5, the first three ids one of each. */
const ids = Array.from({ length: 2005 }, () => crypto.randomUUID()).sort();
const groupOf = (i: number) => (i < 3 ? ["a", "b", "c"][i] : i < 1002 ? "a" : i < 2001 ? "b" : "c");

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const rows = ids.map((id, i) => {
    const title = `g${i}`;
    const facts = factsOf(id, title);
    const audit = emptyAuditFacts(id, `/${title}`, { title });
    return {
      page_id: id,
      source_hash: hex(`html ${title}`),
      facts_hash: facts.outputHash,
      facts,
      audit_hash: hex(JSON.stringify(audit)),
      audit_facts: audit,
    };
  });
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO stage_page_facts (page_id, source_hash, facts_hash, facts, audit_hash, audit_facts)
             SELECT x.page_id, x.source_hash, x.facts_hash, x.facts, x.audit_hash, x.audit_facts
             FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
               AS x(page_id uuid, source_hash text, facts_hash text, facts jsonb, audit_hash text, audit_facts jsonb)`;
    await tx`INSERT INTO stage_page_store (id, page_count, module_counts) VALUES (true, ${ids.length}, '{}'::jsonb)`;
  });
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [
      { definition: plugin(GROUPED, { table: "variants", column: "group_id" }) },
      { definition: plugin(HUGE, { table: "families", column: "family" }) },
      { definition: plugin(PLAIN, null) },
    ],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  const seed = async (slug: string, table: string, rows: Record<string, unknown>[]) => {
    for (let i = 0; i < rows.length; i += 1000) {
      const r = await runPluginOperation({
        pluginSlug: slug,
        operationName: "seed",
        args: { table, rows: rows.slice(i, i + 1000) },
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    }
  };
  await seed(
    GROUPED,
    "variants",
    ids.map((id, i) => ({ page_id: id, group_id: groupOf(i) })),
  );
  await seed(
    HUGE,
    "families",
    ids.map((id) => ({ page_id: id, family: "all" })),
  );
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("large groups in one chunk (#1845 review, X7)", () => {
  it("writes a plugin's findings in parts, refuses an oversized group for its plugin only", async () => {
    const slice = await runContentFeedPasses({ deadline: Date.now() + 300_000 });
    expect(slice.failed[HUGE]).toContain("ties 2005 pages together");
    expect(slice.failed[GROUPED]).toBeUndefined();
    expect(slice.failed[PLAIN]).toBeUndefined();
    expect([...slice.finished].sort()).toEqual([GROUPED, PLAIN].sort());
    const counts = (await sqlSystem(
      async (tx) => tx`SELECT p.slug, count(*)::int AS n FROM plugin_feed_findings f
                       JOIN plugins p ON p.id = f.plugin_id GROUP BY p.slug`,
    )) as { slug: string; n: number }[];
    expect(Object.fromEntries(counts.map((c) => [c.slug, c.n]))).toEqual({
      [GROUPED]: ids.length,
      [PLAIN]: ids.length,
    });
  });
});
