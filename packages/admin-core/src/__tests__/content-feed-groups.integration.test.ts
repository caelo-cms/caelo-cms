// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4) — own rows of a group, and of linked pages, on the
 * content feed (docs/content-feed.md "Groups" and "Linked pages").
 *
 * A subscription whose `ownRows` table names a `group` column gets the
 * pages of one group together: a page that comes again brings the others
 * the build ships, from the same chunk or from the staged page store, each
 * with the group's rows, in one call, and the findings of all of them are
 * replaced. `linked` hands the plugin's rows of the pages a call's pages
 * link to with the call. Here, on real Postgres:
 *
 * - a full pass delivers every group once and whole, however its pages
 *   fall into the walk's chunks, and reads the grouped table twice per
 *   chunk (by page, by group), never per page;
 * - a Stage that changes one page of a group gives the plugin the whole
 *   group again and replaces the findings of both pages;
 * - a call carries the rows keyed to the pages its pages link to;
 * - a manifest that declares a group or linked rows where they mean
 *   nothing is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  applyStageRows,
  bootstrap,
  localBuildPluginServices,
  resetPluginHost,
  resetPluginHostSync,
  runContentFeedPasses,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedArgs,
  contentFeedManifest,
  definePlugin,
  type PageOutputFacts,
  type PluginAuditFinding,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry, type TransactionRunner } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { commitContentFeedRun } from "../ops/content_feed_commit.js";
import { registerAdminOps } from "../register.js";
import { emptyAuditFacts } from "./fixtures/audit-facts.js";
import {
  clearStagedPageStore,
  seedStageRun,
  seedStoredPages,
} from "./fixtures/staged-page-store.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1843-feed-groups",
};
const SLUG = "t1843g-groups";
const SCHEMA = "plugin_t1843g_groups";

/** The `terms` table's own allowance as a run input. */
const TERMS_ALLOWANCE = 8 * 1024 * 1024;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const feedCalls: ContentFeedArgs[] = [];
/** Storage operations the host ran for the plugin, by name and table. */
let storageReads: string[] = [];

/**
 * A plugin whose pages belong to families (`members.family`): its one
 * finding per page names the titles of the page's family, so a finding is
 * right only when the whole family was judged together.
 */
const groupsPlugin = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    members: {
      description: "members.",
      columns: { page_id: "uuid", family: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"], ["family"]],
    },
    terms: {
      description: "terms.",
      columns: { word: "string", note: "text" },
      direction: { adminOnly: { draft: true } },
      indexes: [["word"]],
    },
  },
  requestedCapabilities: ["page_output"],
  contentFeed: {
    operation: "feed",
    subscriptions: [
      {
        name: "pages",
        feed: "stage",
        items: "pages",
        details: ["output", "audit"],
        ownRows: [{ table: "members", key: "page_id", group: "family", linked: true }],
      },
    ],
    runInputs: { ownTables: [{ table: "terms", maxBytes: TERMS_ALLOWANCE }] },
  },
  operations: {
    feed: async (_ctx, args) => {
      const a = args as ContentFeedArgs;
      feedCalls.push(a);
      const title = new Map(a.pages.map((p) => [p.pageId, p.output?.title ?? ""] as const));
      const findings: (PluginAuditFinding & { pageId: string })[] = [];
      for (const p of a.pages) {
        const family = (p.ownRows.members ?? []).map((r) => String(r.page_id));
        if (family.length < 2) continue;
        findings.push({
          pageId: p.pageId,
          rule: "family",
          severity: "info",
          message: `Family: ${family
            .map((id) => title.get(id) ?? "(not given)")
            .sort()
            .join(", ")}.`,
        });
      }
      return findings.length > 0 ? { findings } : undefined;
    },
  },
});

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

function factsOf(pageId: string, title: string, linksTo: readonly string[] = []): PageOutputFacts {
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
    links: linksTo.map((targetPageId) => ({
      href: `/to/${targetPageId}`,
      path: `/to/${targetPageId}`,
      targetPageId,
      text: "more",
      moduleId: null,
      contentInstanceId: null,
      zone: null,
      pluginSlug: null,
      pluginSource: null,
    })),
  };
  return { ...body, outputHash: hex(JSON.stringify(body)) } as unknown as PageOutputFacts;
}

/** The store's pages (ids sorted) by title, and which pages each links to. */
let ids: string[] = [];
const idOf = (title: string) => ids[TITLES.indexOf(title)] as string;
let TITLES = ["a1", "b1", "solo", "a2", "b2", "b3"];
let FAMILIES: Readonly<Record<string, string>> = {
  a1: "a",
  a2: "a",
  b1: "b",
  b2: "b",
  b3: "b",
};

/** A fresh store of `titles` in `families`, and the plugin with nothing received. */
async function seed(
  titles: readonly string[] = TITLES,
  families: Readonly<Record<string, string>> = FAMILIES,
): Promise<void> {
  TITLES = [...titles];
  FAMILIES = families;
  ids = TITLES.map(() => crypto.randomUUID()).sort();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM plugin_feed_findings`;
    await tx`DELETE FROM plugin_feed_delivery_pending`;
    await tx`DELETE FROM plugin_feed_deliveries`;
    await tx`DELETE FROM plugin_feed_states`;
    await clearStagedPageStore(tx);
    await seedStoredPages(
      tx,
      await seedStageRun(tx, SYSTEM_ACTOR_ID),
      TITLES.map((title) => {
        const id = idOf(title);
        // `solo` links to a page of each family.
        const f = factsOf(id, title, title === "solo" ? [idOf("a2"), idOf("b3")] : []);
        const audit = emptyAuditFacts(id, `/${title}`, { title });
        return {
          pageId: id,
          sourceHash: hex(`source ${id}`),
          factsHash: f.outputHash,
          facts: f,
          auditHash: hex(JSON.stringify(audit)),
          audit,
        };
      }),
    );
    await tx`INSERT INTO stage_page_store (id, filled_run_id, parts_filled_run_id, page_count, module_counts) VALUES (true, (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), ${ids.length}, '{}'::jsonb)
             ON CONFLICT (id) DO UPDATE SET page_count = EXCLUDED.page_count, module_counts = EXCLUDED.module_counts`;
    const [plugin] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as {
      id: string;
    }[];
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin?.id}', true)`);
    await tx.unsafe(`DELETE FROM ${SCHEMA}.members`);
    for (const [title, family] of Object.entries(FAMILIES))
      await tx.unsafe(
        `INSERT INTO ${SCHEMA}.members (page_id, family) VALUES ('${idOf(title)}', '${family}')`,
      );
  });
}

/** The plugin's stored findings: page title → message. */
async function stored(): Promise<Record<string, string>> {
  const rows = (await sqlSystem(
    async (tx) => tx`
      SELECT f.page_id::text AS page_id, f.findings
      FROM plugin_feed_findings f JOIN plugins p ON p.id = f.plugin_id WHERE p.slug = ${SLUG}`,
  )) as { page_id: string; findings: { message: string }[] }[];
  return Object.fromEntries(
    rows
      .map((r) => [TITLES[ids.indexOf(r.page_id)] as string, r.findings[0]?.message ?? ""] as const)
      .sort(),
  );
}

/** One Stage that rebuilt `changed` (title → new title). */
async function stage(
  changed: Readonly<Record<string, string>>,
  opts: { readonly whileCatchingUp?: boolean; readonly without?: readonly string[] } = {},
): Promise<void> {
  // The pages the build ships: every page of the store but `without` (titles).
  const gone = new Set((opts.without ?? []).map(idOf));
  const built = ids.filter((id) => !gone.has(id));
  const runId = crypto.randomUUID();
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
             SELECT ${runId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', now()
             FROM deploy_targets t WHERE t.name = 'staging'`;
  });
  const store = await sqlSystem(
    async (tx) =>
      (await tx`SELECT page_id::text AS id, source_hash FROM stage_pages`) as {
        id: string;
        source_hash: string;
      }[],
  );
  const hashOf = new Map(store.map((p) => [p.id, p.source_hash] as const));
  const newTitle = new Map(Object.entries(changed).map(([t, n]) => [idOf(t), n] as const));
  const offered = built.map((pageId) => ({
    pageId,
    htmlHash: newTitle.has(pageId)
      ? hex(`html ${newTitle.get(pageId)}`)
      : (hashOf.get(pageId) as string),
    modules: [] as [string, number][],
  }));
  const needed = await localBuildPluginServices.feedStageNeeds(runId, offered, offered.length);
  await localBuildPluginServices.feedStageDeliver(
    runId,
    needed.map((pageId) => {
      const title = newTitle.get(pageId) as string;
      const audit = emptyAuditFacts(pageId, `/${title}`, { title });
      return {
        htmlHash: hex(`html ${title}`),
        facts: factsOf(pageId, title),
        audit,
        auditHash: hex(JSON.stringify(audit)),
        chrome: { before: [], after: [] },
        placements: [],
      };
    }),
    [],
  );
  const finish = await localBuildPluginServices.feedStageFinish(runId, built, []);
  // A plugin that is catching up gets nothing of a Stage: its pass delivers it.
  if (!opts.whileCatchingUp) expect(finish.failed).toEqual([]);
  await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
    commitContentFeedRun(tx, { runId, failed: finish.failed, applyRows: applyStageRows }),
  );
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM plugin_feed_findings`;
    await tx`DELETE FROM plugin_feed_delivery_pending`;
    await tx`DELETE FROM plugin_feed_deliveries`;
    await tx`DELETE FROM plugin_feed_states`;
    await clearStagedPageStore(tx);
    await tx`DELETE FROM stage_page_store`;
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  const runOperation = adapter.runOperation.bind(adapter);
  adapter.runOperation = ((o, ctx, input) => {
    if (o.name.startsWith("plugin_storage."))
      storageReads.push(`${o.name} ${(input as { table?: string }).table ?? ""}`);
    return runOperation(o, ctx, input);
  }) as typeof adapter.runOperation;
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: groupsPlugin }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  await seed();
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

const titlesOf = (call: ContentFeedArgs) => call.pages.map((p) => p.output?.title ?? "").sort();

describe("groups and linked pages on the content feed (#1843 wave 4)", () => {
  it("a full pass gives every family whole and once, with the family's rows on each page", async () => {
    storageReads = [];
    const slice = await runContentFeedPasses({ deadline: Date.now() + 120_000 });
    expect(slice.finished).toEqual([SLUG]);
    const calls = feedCalls.filter((c) => c.pages.length > 0);
    // Every page was given exactly once: a family's later pages came with its first.
    expect(calls.flatMap(titlesOf).sort()).toEqual([...TITLES].sort());
    for (const call of calls) {
      for (const p of call.pages) {
        const family = FAMILIES[p.output?.title ?? ""];
        const expected = Object.entries(FAMILIES)
          .filter(([, f]) => f === family)
          .map(([t]) => idOf(t))
          .sort();
        expect((p.ownRows.members ?? []).map((r) => String(r.page_id)).sort()).toEqual(
          family ? expected : [],
        );
        // No family is split between two calls.
        for (const id of expected) expect(call.pages.map((x) => x.pageId)).toContain(id);
      }
    }
    expect(await stored()).toEqual({
      a1: "Family: a1, a2.",
      a2: "Family: a1, a2.",
      b1: "Family: b1, b2, b3.",
      b2: "Family: b1, b2, b3.",
      b3: "Family: b1, b2, b3.",
    });
    // Two reads of the grouped table per chunk (by page, by family) and one
    // of the linked pages' rows: six pages, one chunk.
    expect(storageReads.filter((r) => r === "plugin_storage.read_by_keys members")).toHaveLength(3);
  });

  it("a call carries the rows of the pages its pages link to", () => {
    const call = feedCalls.find((c) => c.pages.some((p) => p.output?.title === "solo"));
    expect((call?.linkedRows.members ?? []).map((r) => String(r.page_id)).sort()).toEqual(
      [idOf("a2"), idOf("b3")].sort(),
    );
    // A call of pages that link nowhere carries none.
    const other = feedCalls.find(
      (c) => c.pages.length > 0 && c.pages.every((p) => p.output?.title !== "solo"),
    );
    expect(other === undefined || (other.linkedRows.members ?? []).length === 0).toBe(true);
  });

  it("a Stage that changes one page of a family gives the family again and replaces every finding of it", async () => {
    feedCalls.length = 0;
    await stage({ b2: "b2-renamed" });
    const calls = feedCalls.filter((c) => c.pages.length > 0);
    expect(calls).toHaveLength(1);
    // The changed page, and its family from the staged page store.
    expect(titlesOf(calls[0] as ContentFeedArgs)).toEqual(["b1", "b2-renamed", "b3"]);
    expect(await stored()).toEqual({
      a1: "Family: a1, a2.",
      a2: "Family: a1, a2.",
      b1: "Family: b1, b2-renamed, b3.",
      b2: "Family: b1, b2-renamed, b3.",
      b3: "Family: b1, b2-renamed, b3.",
    });
  });

  it("a page in no family, and a Stage that changes nothing, bring nobody along", async () => {
    feedCalls.length = 0;
    await stage({ solo: "solo-renamed" });
    expect(feedCalls.filter((c) => c.pages.length > 0).map(titlesOf)).toEqual([["solo-renamed"]]);
    feedCalls.length = 0;
    await stage({});
    expect(feedCalls.filter((c) => c.pages.length > 0)).toEqual([]);
  });

  it("refuses a group or linked rows where they mean nothing", () => {
    const sub = (over: Record<string, unknown>) => ({
      operation: "feed",
      subscriptions: [{ name: "pages", feed: "stage", items: "pages", ...over }],
    });
    const messages = (m: unknown) =>
      contentFeedManifest.safeParse(m).error?.issues.map((i) => i.message) ?? [];
    expect(
      messages(
        sub({ details: ["audit"], ownRows: [{ table: "t", key: "page_id", linked: true }] }),
      ),
    ).toEqual([
      'ownRows `linked` reads the pages a page links to from its output facts — add "output" to details',
    ]);
    expect(
      messages(
        sub({
          ownRows: [
            { table: "t", key: "page_id", group: "g" },
            { table: "u", key: "page_id", group: "g" },
          ],
        }),
      ),
    ).toEqual([
      "two ownRows tables declare a `group` — one table says which pages belong together",
    ]);
    // A draft item may bring its group's rows (it comes alone); the pages
    // a built page links to are a staged page's.
    expect(
      messages(
        sub({
          feed: "draft",
          lines: "main",
          items: "modules",
          ownRows: [{ table: "t", key: "id", group: "g" }],
        }),
      ),
    ).toEqual([]);
    expect(
      messages(
        sub({
          feed: "draft",
          lines: "main",
          items: "modules",
          ownRows: [{ table: "t", key: "id", linked: true }],
        }),
      ),
    ).toContain(
      'ownRows `linked` describes staged pages (feed: "stage"): it reads the pages a built page links to',
    );
    // A draft subscription names its lines; the stage feed has one.
    expect(messages(sub({ feed: "draft", items: "modules" }))[0]).toContain(
      "a draft subscription names the lines it follows",
    );
    expect(messages(sub({ lines: "main" }))).toEqual([
      "the stage feed has one line, the staged build: drop lines",
    ]);
    // Details belong to one kind of item each.
    expect(
      messages(sub({ feed: "draft", lines: "main", items: "modules", details: ["content"] })),
    ).toEqual(['draft modules do not carry "content" — they carry "layoutPlacements"']);
    expect(messages(sub({ details: ["shownOn"] }))[0]).toContain(
      '"shownOn" is a detail of draft items',
    );
    // Own rows as items name their tables, and only they do.
    expect(messages(sub({ feed: "draft", lines: "main", items: "ownRows" }))[0]).toContain(
      "names their tables",
    );
    expect(
      messages(sub({ feed: "draft", lines: "main", items: "ownRows", tables: ["t"] })),
    ).toEqual([]);
  });
});

describe("a family across the chunks of an interrupted pass (#1843 wave 4)", () => {
  // 130 pages, 65 families of two: page n with page n + 65. The walk's
  // first chunk is the first hundred pages, so thirty families have their
  // second page in the next chunk.
  const N = 130;
  const titles = Array.from({ length: N }, (_, n) => `p${String(n).padStart(3, "0")}`);
  const families = Object.fromEntries(titles.map((t, n) => [t, `f${n % 65}`]));
  const partner = (n: number) => titles[(n + 65) % N] as string;

  it("gives every family whole in the first slice, resumes without a second delivery, and follows a version that changed meanwhile", async () => {
    await seed(titles, families);
    feedCalls.length = 0;
    // The slice ends once the first chunk was delivered.
    const cut = await runContentFeedPasses({
      deadline: 1000,
      now: () => (feedCalls.some((c) => c.pages.length > 0) ? 2000 : 0),
    });
    expect(cut.finished).toEqual([]);
    const first = feedCalls.flatMap((c) => c.pages.map((p) => p.output?.title ?? ""));
    // The first hundred pages, and the thirty partners the store held.
    expect([...first].sort()).toEqual([...titles].sort());
    for (const call of feedCalls.filter((c) => c.pages.length > 0)) {
      const given = new Set(call.pages.map((p) => p.output?.title));
      for (const t of given) expect(given.has(partner(titles.indexOf(t as string)))).toBe(true);
    }
    expect(Object.keys(await stored())).toHaveLength(N);

    // While the pass waits for its next slice, a Stage changes a page of
    // the second chunk whose partner was delivered in the first.
    await stage({ p120: "p120-renamed" }, { whileCatchingUp: true });
    feedCalls.length = 0;
    const rest = await runContentFeedPasses({ deadline: Date.now() + 120_000 });
    expect(rest.finished).toEqual([SLUG]);
    // Only the changed page comes again, with its partner; nobody else twice.
    expect(feedCalls.filter((c) => c.pages.length > 0).map(titlesOf)).toEqual([
      ["p055", "p120-renamed"],
    ]);
    const found = await stored();
    expect(found.p055).toBe("Family: p055, p120-renamed.");
    expect(found.p120).toBe("Family: p055, p120-renamed.");
    expect(found.p000).toBe("Family: p000, p065.");
  });

  it("a page that leaves the build: its family is judged again without it", async () => {
    feedCalls.length = 0;
    // p055 is unpublished. Nothing else changed, so no page would come
    // again by itself, and the staged page store holds p055 until the
    // Stage commits.
    await stage({}, { without: ["p055"] });
    const calls = feedCalls.filter((c) => c.pages.length > 0);
    expect(calls.map(titlesOf)).toEqual([["p120-renamed"]]);
    const last = feedCalls.at(-1) as ContentFeedArgs;
    expect(last.final).toBe(true);
    expect(last.removed).toEqual([idOf("p055")]);
    const found = await stored();
    // Its row still names the page that left; the page itself was not given.
    expect(found.p120).toBe("Family: (not given), p120-renamed.");
    expect(found.p055).toBeUndefined();
  });
});

describe("a run-input table with its own allowance (#1843 wave 4)", () => {
  /** `count` rows of the plugin's `terms` table, in bulk. */
  async function terms(count: number): Promise<void> {
    await sqlSystem(async (tx) => {
      const [plugin] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as {
        id: string;
      }[];
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin?.id}', true)`);
      await tx.unsafe(`DELETE FROM ${SCHEMA}.terms`);
      await tx.unsafe(
        `INSERT INTO ${SCHEMA}.terms (word, note)
         SELECT 'term-' || i, 'the note of term ' || i || ', a line of context as a glossary carries it'
         FROM generate_series(1, ${count}) i`,
      );
    });
  }

  it("a table of 20,000 rows reaches every call whole, read once per run, and the pages still travel together", async () => {
    await seed(["a1", "b1", "solo", "a2", "b2", "b3"], {
      a1: "a",
      a2: "a",
      b1: "b",
      b2: "b",
      b3: "b",
    });
    await terms(20_000);
    feedCalls.length = 0;
    storageReads = [];
    const slice = await runContentFeedPasses({ deadline: Date.now() + 120_000 });
    expect(slice.failed).toEqual({});
    expect(slice.finished).toEqual([SLUG]);
    const withPages = feedCalls.filter((c) => c.pages.length > 0);
    // About 2.5 MB of rows: ten times the limit the run's inputs share.
    const bytes = Buffer.byteLength(JSON.stringify(withPages[0]?.run.ownTables.terms ?? []));
    expect(bytes).toBeGreaterThan(2 * 1024 * 1024);
    for (const call of feedCalls) expect(call.run.ownTables.terms).toHaveLength(20_000);
    // Handed over by reference in this process: the call keeps its pages.
    expect(withPages).toHaveLength(1);
    expect(withPages[0]?.pages).toHaveLength(6);
    // One read of the table for the whole run, whatever the number of calls.
    expect(storageReads.filter((r) => r === "plugin_storage.read_all terms")).toHaveLength(1);
  });

  it("a table past its allowance fails the run with the next step", async () => {
    await seed(["a1", "a2"], { a1: "a", a2: "a" });
    // 64 KB of note per row: 200 rows pass the 8 MB the plugin declares.
    await sqlSystem(async (tx) => {
      const [plugin] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as {
        id: string;
      }[];
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin?.id}', true)`);
      await tx.unsafe(`DELETE FROM ${SCHEMA}.terms`);
      await tx.unsafe(
        `INSERT INTO ${SCHEMA}.terms (word, note)
         SELECT 'big-' || i, repeat('x', 65536) FROM generate_series(1, 200) i`,
      );
    });
    const slice = await runContentFeedPasses({ deadline: Date.now() + 120_000 });
    expect(slice.failed[SLUG]).toContain('its run input table "terms" takes');
    expect(slice.failed[SLUG]).toContain("a release that declares a larger allowance");
    await terms(0);
  });

  it("the manifest takes a table by name or with an allowance of at most 32 MB", () => {
    const feed = (ownTables: unknown) => ({
      operation: "feed",
      subscriptions: [{ name: "pages", feed: "stage", items: "pages" }],
      runInputs: { ownTables },
    });
    expect(contentFeedManifest.safeParse(feed(["a", { table: "b", maxBytes: 4096 }])).success).toBe(
      true,
    );
    expect(
      contentFeedManifest.safeParse(feed([{ table: "b", maxBytes: 64 * 1024 * 1024 }])).success,
    ).toBe(false);
  });
});
