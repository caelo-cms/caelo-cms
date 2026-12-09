// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedArgs,
  FEED_FINDINGS_PER_PAGE,
  manifestFromDefinition,
  type PageOutputFacts,
  type PluginAuditPageFacts,
  type PluginContextTier1,
  pluginManifest,
  pluginSiteAuditAnswer,
} from "@caelo-cms/plugin-sdk";
import {
  boundedMessage,
  type FeedRunContext,
  pageAuditFindings,
  type SeoAuditRule,
  seoSiteAudit,
} from "./checks/index.js";
import { seoFeed } from "./feed.js";
import { type SeoWriteHintRule, seoWriteHints } from "./hints/index.js";
import seo from "./index.js";

// The runners never touch the context; the rules under test do not either.
const ctx = {} as PluginContextTier1;

const pages = Array.from({ length: 450 }, (_, i) => ({
  pageId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  path: `/p${i}`,
}));

describe("seo plugin definition", () => {
  it("projects onto a manifest the SDK accepts", () => {
    const manifest = pluginManifest.parse(manifestFromDefinition(seo));
    expect(manifest.slug).toBe("seo");
    // #1843 — page checks come from the content feed; the whole-site call once.
    expect(manifest.auditFindingsOperation).toBeUndefined();
    expect(manifest.siteAuditOperation).toBe("audit");
    expect(manifest.contentFeed?.subscriptions[0]?.details).toEqual(["output", "audit"]);
    expect(manifest.writeHintsOperation).toBe("write_hints");
    // Every operation a hook or tool names exists.
    for (const op of [
      manifest.siteAuditOperation,
      manifest.writeHintsOperation,
      manifest.contentFeed?.operation,
    ]) {
      expect(manifest.operations).toContain(op as string);
    }
    for (const tool of manifest.tools ?? [])
      expect(manifest.operations).toContain(tool.operationName);
  });

  it("is manifest format 2 with admin-only tables (epic #1893)", () => {
    const manifest = pluginManifest.parse(manifestFromDefinition(seo));
    expect(manifest.manifestFormat).toBe(2);
    const tables = Object.entries(manifest.tables ?? {});
    expect(tables.map(([name]) => name).sort()).toEqual([
      "author_refs",
      "feed_marks",
      "page_index",
      "type_mappings",
    ]);
    // Unchanged behaviour: every table keeps its draft, as before #1893.
    for (const [, decl] of tables) expect(decl.direction).toEqual({ adminOnly: { draft: true } });
  });

  it("has no visitor-facing surface", () => {
    const manifest = manifestFromDefinition(seo);
    expect(manifest.publicOperations ?? []).toEqual([]);
    expect(manifest.listSources ?? []).toEqual([]);
  });
});

const site = { runId: "00000000-0000-4000-8000-00000000aaaa", pageUrlStyle: "directory" as const };
const noRun: FeedRunContext = { mappings: new Map(), topics: new Map() };

function feedPage(pageId: string, path: string) {
  const audit = { pageId, path, links: [] } as unknown as PluginAuditPageFacts;
  const output = {
    pageId,
    path,
    terms: {},
    links: [],
    pageType: null,
    noindex: false,
  } as unknown as PageOutputFacts;
  return { audit, output };
}

describe("seo audit runner", () => {
  it("answers no findings without rules", async () => {
    expect(await seoSiteAudit(ctx, { pages, ...site }, [])).toEqual({ findings: [] });
  });

  it("runs only the site parts in the whole-site call, never the page parts", async () => {
    const seen: number[] = [];
    let pageCalls = 0;
    const rule: SeoAuditRule = {
      name: "probe",
      site: async (_ctx, input) => {
        seen.push(input.pages.length);
        return [{ rule: "probe", severity: "warning", message: "Probe: site." }];
      },
      page: () => {
        pageCalls++;
        return [];
      },
    };
    const r = await seoSiteAudit(ctx, { pages, ...site }, [rule]);
    expect(seen).toEqual([450]);
    expect(pageCalls).toBe(0);
    expect(r.findings).toHaveLength(1);
    expect(pluginSiteAuditAnswer.safeParse(r).success).toBe(true);
  });

  it("refuses an argument core does not send", async () => {
    await expect(seoSiteAudit(ctx, { pages: [], ...site, extra: 1 }, [])).rejects.toThrow();
  });

  it("answers errors first and at most 499 findings", async () => {
    const many: SeoAuditRule = {
      name: "many",
      site: async () =>
        Array.from({ length: 600 }, (_, i) => ({
          rule: "many",
          severity: i === 599 ? ("error" as const) : ("info" as const),
          message: `Many: ${i}.`,
        })),
    };
    const r = await seoSiteAudit(ctx, { pages: [], ...site }, [many]);
    expect(r.findings).toHaveLength(499);
    expect(r.findings[0]?.severity).toBe("error");
  });

  it("keeps every message within the SDK's 1,000 characters", async () => {
    const long: SeoAuditRule = {
      name: "long",
      site: async () => [
        { rule: "long", severity: "error" as const, message: `Long: ${"/deep".repeat(300)}.` },
      ],
    };
    const r = await seoSiteAudit(ctx, { pages: [], ...site }, [long]);
    expect(r.findings[0]?.message).toHaveLength(1000);
    expect(pluginSiteAuditAnswer.safeParse(r).success).toBe(true);
  });

  it("names the page on every page finding, errors first, at most the feed's cap", () => {
    const noisy: SeoAuditRule = {
      name: "noisy",
      page: () =>
        Array.from({ length: FEED_FINDINGS_PER_PAGE + 10 }, (_, i) => ({
          rule: "noisy",
          severity: i === FEED_FINDINGS_PER_PAGE + 9 ? ("error" as const) : ("info" as const),
          message: `Noisy: ${i}.`,
        })),
    };
    const page = feedPage(pages[0]?.pageId as string, "/p0");
    const r = pageAuditFindings(page, noRun, [noisy]);
    expect(r).toHaveLength(FEED_FINDINGS_PER_PAGE);
    expect(r[0]?.severity).toBe("error");
    expect(new Set(r.map((f) => f.pageId))).toEqual(new Set([pages[0]?.pageId]));
  });
});

describe("seo content-feed handler", () => {
  const args = (over: Partial<ContentFeedArgs>): ContentFeedArgs => ({
    feed: "stage",
    subscription: "pages",
    runId: site.runId,
    pass: null,
    pages: [],
    removed: [],
    placementChanges: [],
    final: false,
    publishedPageCount: 1,
    run: { lists: {}, listsByRole: {}, ownTables: {} },
    more: null,
    chrome: {},
    chromeChanges: [],
    ...over,
  });

  it("asks for every page again on a Stage whose topic pages or mappings changed, never in a pass", async () => {
    const vocab = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        slug: "topics",
        name: "Topics",
        items: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            node: "term",
            values: { name: "Search", landing_page: { href: "/topics/search" } },
            children: [],
          },
        ],
      },
    ];
    const article = (roles: Record<string, string>) => ({
      id: "33333333-3333-4333-8333-333333333333",
      page_type: "news",
      schema_type: "Article",
      roles,
    });
    const run = (
      marks: Record<string, string>,
      mapping: Record<string, unknown> = article({ authors: "prop:author", headline: "title" }),
    ) => ({
      lists: {},
      listsByRole: { vocabulary: vocab },
      ownTables: {
        feed_marks: Object.entries(marks).map(([key, value]) => ({ key, value })),
        type_mappings: [mapping],
      },
    });
    const marksOf = (a: { rows?: { feed_marks?: { upsert?: unknown[] } } }) =>
      Object.fromEntries(
        (
          (a.rows?.feed_marks?.upsert ?? []) as {
            key: { key: string };
            values: { value: string };
          }[]
        ).map((u) => [u.key.key, u.values.value]),
      );
    // First run: the marks are stored, no pass asked for.
    const first = await seoFeed(ctx, args({ final: true, run: run({}) }));
    expect(first.requestFullPass).toBeUndefined();
    const marks = marksOf(first);
    expect(Object.keys(marks).sort()).toEqual(["mappings", "topics"]);
    // Unchanged: nothing.
    const same = await seoFeed(ctx, args({ final: true, run: run(marks) }));
    expect(same.rows?.feed_marks).toBeUndefined();
    expect(same.requestFullPass).toBeUndefined();
    // The topic pages changed on a Stage: a pass; in a pass: only the new mark.
    const topics = await seoFeed(
      ctx,
      args({ final: true, run: run({ ...marks, topics: "0000000000000000" }) }),
    );
    expect(topics.requestFullPass).toBe(true);
    expect(Object.keys(marksOf(topics))).toEqual(["topics"]);
    const inPass = await seoFeed(
      ctx,
      args({
        final: true,
        runId: null,
        pass: { id: "pass:x", reason: "request", done: 1, total: 1 },
        run: run({ ...marks, topics: "0000000000000000" }),
      }),
    );
    expect(inPass.requestFullPass).toBeUndefined();
    expect(inPass.rows?.feed_marks?.upsert).toHaveLength(1);
    // Codex on #1845: a mapping changed on a Stage (a role mapped to another
    // property: the JSON-LD of a page that leaves both empty is the same,
    // its findings are not): a pass.
    const mapping = await seoFeed(
      ctx,
      args({
        final: true,
        run: run(marks, article({ authors: "prop:writer", headline: "title" })),
      }),
    );
    expect(mapping.requestFullPass).toBe(true);
    expect(Object.keys(marksOf(mapping))).toEqual(["mappings"]);
    // The same mapping read back with its roles in another order: no change.
    const reordered = await seoFeed(
      ctx,
      args({
        final: true,
        run: run(marks, article({ headline: "title", authors: "prop:author" })),
      }),
    );
    expect(reordered.requestFullPass).toBeUndefined();
  });

  it("removes the pages gone on every call that names them, not only the final one", async () => {
    const gone = [pages[0]?.pageId as string, pages[1]?.pageId as string];
    for (const final of [false, true]) {
      const r = await seoFeed(ctx, args({ final, removed: gone }));
      expect(r.rows?.page_index?.delete).toEqual(gone.map((page_id) => ({ page_id })));
      expect(r.rows?.author_refs?.delete).toEqual(gone.map((page_id) => ({ page_id })));
    }
  });
});

describe("seo messages", () => {
  it("never leaves half of a character in a message (Postgres refuses it in jsonb)", () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // A cap that falls inside an emoji, and a rule's own cut that split one.
    const atCap = boundedMessage(`${"x".repeat(998)}😀 tail`);
    expect(atCap.length).toBeLessThanOrEqual(1000);
    expect(lone.test(atCap)).toBe(false);
    const split = boundedMessage(`Quoted: "${"😀".slice(0, 1)}" here.`);
    expect(lone.test(split)).toBe(false);
    expect(split).toBe('Quoted: "" here.');
    expect(boundedMessage("Keeps 😀 whole.")).toBe("Keeps 😀 whole.");
  });
});

describe("seo write hints runner", () => {
  it("joins the families' sentences, each once", async () => {
    const a: SeoWriteHintRule = { name: "a", hints: async () => ["Link X?", "Shorter title?"] };
    const b: SeoWriteHintRule = { name: "b", hints: async () => ["Link X?"] };
    const writes = [{ kind: "values", moduleId: null, values: { title: "x" } }];
    expect(await seoWriteHints(ctx, { writes }, [a, b])).toEqual({
      hints: ["Link X?", "Shorter title?"],
    });
    expect(await seoWriteHints(ctx, { writes })).toEqual({ hints: [] });
  });
});
