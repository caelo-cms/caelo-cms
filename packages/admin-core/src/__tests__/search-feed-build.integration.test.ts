// SPDX-License-Identifier: MPL-2.0

/**
 * A real build and the live record (docs/dev/search-engine-feed.md): the
 * build writes /feed.xml, the IndexNow key file, the feed's robots.txt line
 * and link on every page; a page's date moves when the text of its own body
 * changes, never when only the layout around it does; and the sitemap shows
 * the same date as the feed.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBuildPluginServices } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry, SYSTEM_ACTOR_ID } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import {
  type GenerateResult,
  generateSite,
  parseAtomFeed,
  updateAtomFeed,
} from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { applyLiveChanges, applyPluginDataChanges } from "../search-feed/live-versions.js";
import { wholeSitemap } from "./fixtures/sitemap.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "search-feed-build-test",
};
const BASE = "https://feed-build.example.org";
const PFX = `sfb-${Date.now().toString(36)}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let saved: {
  site_base_url: string | null;
  site_language: string | null;
  feed_enabled: boolean;
  indexnow_enabled: boolean;
  indexnow_key: string;
};
let pageId = "";
let instanceId = "";
let layoutId = "";
let layoutHtmlBefore = "";
const runs: string[] = [];

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx as unknown as SQL);
    });
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  await asSystem(async (tx) => {
    await tx`DELETE FROM search_engine_notifications`;
    await tx`DELETE FROM live_page_versions`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
  });
}

/** Build every page (a dev build renders drafts too); `publishAt` dates its changes. */
async function build(publishAt: string): Promise<{ dir: string; result: GenerateResult }> {
  const runId = crypto.randomUUID();
  const root = mkdtempSync(join(tmpdir(), "caelo-search-feed-build-"));
  const result = await adapter.withAdminTransaction(SYSTEM, (tx) =>
    generateSite({
      publishAt,
      tx,
      plugins: localBuildPluginServices,
      target: {
        id: "00000000-0000-0000-0000-0000000000a9",
        name: "dev",
        env: "dev",
        outDir: "out",
        baseUrl: BASE,
        robotsDefault: "index",
      },
      runId,
      repoRoot: root,
    }),
  );
  return { dir: join(root, "out", "builds", runId), result };
}

/** What a Publish live of `result` records (the build is not uploaded anywhere). */
async function publishLive(result: GenerateResult, at: string): Promise<void> {
  const runId = crypto.randomUUID();
  runs.push(runId);
  await asSystem(
    (tx) => tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
               SELECT ${runId}::uuid, id, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', ${at}::timestamptz
               FROM deploy_targets WHERE name = 'production'`,
  );
  await adapter.withAdminTransaction(SYSTEM, (tx) =>
    applyLiveChanges(tx, { runId, feed: result.searchFeed, shippedAt: at }),
  );
}

const pageUrl = () => `${BASE}/${PFX}-a/`;
/** A moment just ahead: a build's start after every write before it. */
const soon = () => new Date(Date.now() + 1000).toISOString();
/** The page ids of a build's feed, in its order. */
async function feedIds(dir: string): Promise<string[]> {
  const xml = await readFile(join(dir, "feed.xml"), "utf8");
  return [...xml.matchAll(/<id>urn:uuid:([0-9a-f-]+)<\/id>/g)].map((m) => m[1] as string);
}
/** The id of the page with `slug`. */
async function idOf(slug: string): Promise<string> {
  const [row] = (await asSystem(
    (tx) => tx`SELECT id::text AS id FROM pages WHERE slug = ${slug}`,
  )) as { id: string }[];
  if (!row) throw new Error(`no page ${slug}`);
  return row.id;
}
const mine = (result: GenerateResult) =>
  result.searchFeed.changes.filter((c) => c.pageId === pageId);

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  saved = (
    (await asSystem(
      (tx) => tx`SELECT site_base_url, site_language, feed_enabled, indexnow_enabled, indexnow_key
                 FROM site_defaults WHERE id = 1`,
    )) as (typeof saved)[]
  )[0] as typeof saved;
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = ${BASE}, site_language = 'en',
           feed_enabled = true, indexnow_enabled = true WHERE id = 1`,
  );
  const tpl = await execute(registry, adapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  const templateId = (tpl.value as { templateId: string }).templateId;
  await execute(registry, adapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const page = await execute(registry, adapter, SYSTEM, "pages.build_page", {
    page: { slug: `${PFX}-a`, title: `${PFX} A`, templateId, status: "published" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Body`,
        description: "Page body text.",
        kind: "content",
        html: '<div class="sfb"><p>{{body_text}}</p></div>',
        fields: [{ name: "body_text", kind: "text", label: "Body" }],
        content: { source: "inline", values: { body_text: "Prices from 10 EUR" } },
      },
    ],
  });
  if (!page.ok) throw new Error(`build_page: ${JSON.stringify(page.error)}`);
  const [row] = (await asSystem(
    (tx) => tx`SELECT p.id::text AS page_id, pm.content_instance_id::text AS instance_id,
                      t.layout_id::text AS layout_id, l.html AS layout_html
               FROM pages p
               JOIN page_modules pm ON pm.page_id = p.id
               JOIN templates t ON t.id = p.template_id
               JOIN layouts l ON l.id = t.layout_id
               WHERE p.slug = ${`${PFX}-a`}`,
  )) as { page_id: string; instance_id: string; layout_id: string; layout_html: string }[];
  if (!row) throw new Error("seeded page not found");
  pageId = row.page_id;
  instanceId = row.instance_id;
  layoutId = row.layout_id;
  layoutHtmlBefore = row.layout_html;
});

afterAll(async () => {
  await asSystem(async (tx) => {
    await tx`UPDATE layouts SET html = ${layoutHtmlBefore} WHERE id = ${layoutId}::uuid`;
    await tx`UPDATE site_defaults SET site_base_url = ${saved.site_base_url},
               site_language = ${saved.site_language}, feed_enabled = ${saved.feed_enabled},
               indexnow_enabled = ${saved.indexnow_enabled} WHERE id = 1`;
  });
  await wipe();
  await asSystem((tx) => tx`DELETE FROM deploy_runs WHERE id = ANY(${runs}::uuid[])`);
  await adapter.close();
});

describe("a build with the feed and IndexNow on", () => {
  const first = "2026-11-20T08:00:00.000Z";

  it("writes the feed, the key file, the robots.txt line and the link on every page", async () => {
    const { dir, result } = await build(first);
    const xml = await readFile(join(dir, "feed.xml"), "utf8");
    expect(xml).toContain(`<id>${BASE}/feed.xml</id>`);
    expect(xml).toContain("<title>feed-build.example.org</title>");
    expect(xml).toContain('<link rel="hub" href="https://pubsubhubbub.appspot.com/"/>');
    expect(xml).toContain(`<id>urn:uuid:${pageId}</id>`);
    expect(xml).toContain(`href="${pageUrl()}"`);
    expect(await readFile(join(dir, `${saved.indexnow_key}.txt`), "utf8")).toBe(saved.indexnow_key);
    expect(await readFile(join(dir, "robots.txt"), "utf8")).toContain(`Sitemap: ${BASE}/feed.xml`);
    const html = await readFile(join(dir, `${PFX}-a`, "index.html"), "utf8");
    expect(html).toContain(
      `<link rel="alternate" type="application/atom+xml" title="feed-build.example.org" href="${BASE}/feed.xml" />`,
    );
    expect(result.searchFeed.feedUrl).toBe(`${BASE}/feed.xml`);
    expect(result.searchFeed.indexNowKey).toBe(saved.indexnow_key);
    // Never published and the record is empty: a new page, dated by the build.
    expect(mine(result).map((c) => [c.kind, c.url, c.changedAt])).toEqual([
      ["added", pageUrl(), first],
    ]);
    await publishLive(result, first);
  });

  it("a layout change around the page leaves its date alone", async () => {
    await asSystem(
      (tx) => tx`UPDATE layouts SET html = replace(html, '</body>', '<p>Footer 2027</p></body>')
                 WHERE id = ${layoutId}::uuid`,
    );
    const { dir, result } = await build("2026-11-20T09:00:00.000Z");
    expect(await readFile(join(dir, `${PFX}-a`, "index.html"), "utf8")).toContain("Footer 2027");
    expect(mine(result)).toEqual([]);
    const sitemap = (await wholeSitemap(dir)) ?? "";
    expect(sitemap).toContain(`<loc>${pageUrl()}</loc>\n    <lastmod>${first}</lastmod>`);
  });

  it("{{page.updated_at}} shows the date the page changed live, as the sitemap does (#1900)", async () => {
    await asSystem(
      (
        tx,
      ) => tx`UPDATE modules SET html = ${'<nav class="crumbs"><a href="/">Start</a></nav><div class="sfb"><p>{{body_text}}</p><p>Updated <time datetime="{{page.updated_at}}">{{page.updated_at.formatted}}</time></p></div>'}
                 WHERE display_name = ${`${PFX} Body`}`,
    );
    const at = "2026-11-20T09:30:00.000Z";
    const { dir, result } = await build(at);
    // The new "Updated" line is a change of the body: the page is dated now.
    expect(mine(result).map((c) => [c.kind, c.changedAt])).toEqual([["changed", at]]);
    const html = await readFile(join(dir, `${PFX}-a`, "index.html"), "utf8");
    expect(html).toContain(`Updated <time datetime="${at}">November 20, 2026</time>`);
    await publishLive(result, at);
  });

  it("navigation in the body and a title moved under the same <title> leave the date alone (#1900)", async () => {
    await asSystem(async (tx) => {
      await tx`UPDATE modules SET html = replace(html, '>Start<', '>Home page<')
               WHERE display_name = ${`${PFX} Body`}`;
      // The page title becomes the heading text; the old one stays the <title>.
      await tx`UPDATE pages SET title = ${`${PFX} A, the heading`} WHERE id = ${pageId}::uuid`;
    });
    const seo = await execute(registry, adapter, SYSTEM, "pages_seo.set", {
      pageId,
      seoTitle: `${PFX} A`,
    });
    expect(seo.ok).toBe(true);
    const { dir, result } = await build("2026-11-20T09:45:00.000Z");
    const html = await readFile(join(dir, `${PFX}-a`, "index.html"), "utf8");
    expect(html).toContain(">Home page<");
    expect(html).toContain(`<title>${PFX} A</title>`);
    expect(mine(result)).toEqual([]);
    // The date stays the live one: in the page, in the sitemap and in the feed.
    const live = "2026-11-20T09:30:00.000Z";
    expect(html).toContain(`Updated <time datetime="${live}">November 20, 2026</time>`);
    const sitemap = (await wholeSitemap(dir)) ?? "";
    expect(sitemap).toContain(`<loc>${pageUrl()}</loc>\n    <lastmod>${live}</lastmod>`);
    // The editor preview shows the same: the date the page has live.
    const preview = await execute(registry, adapter, SYSTEM, "pages.render_preview", { pageId });
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    expect((preview.value as { html: string }).html).toContain(
      `Updated <time datetime="${live}">November 20, 2026</time>`,
    );
  });

  it("a text change in the page's own body moves its date in the feed and the sitemap", async () => {
    const edit = await execute(registry, adapter, SYSTEM, "content_instances.set_values", {
      id: instanceId,
      values: { body_text: "Prices from 12 EUR" },
    });
    expect(edit.ok).toBe(true);
    const third = "2026-11-20T10:00:00.000Z";
    const { dir, result } = await build(third);
    expect(mine(result).map((c) => [c.kind, c.prevUrl, c.changedAt])).toEqual([
      ["changed", pageUrl(), third],
    ]);
    const xml = await readFile(join(dir, "feed.xml"), "utf8");
    expect(xml).toContain(`<updated>${third}</updated>`);
    const sitemap = (await wholeSitemap(dir)) ?? "";
    expect(sitemap).toContain(`<loc>${pageUrl()}</loc>\n    <lastmod>${third}</lastmod>`);
  });

  it("with the feed and IndexNow off, writes neither and links nothing", async () => {
    await asSystem(
      (tx) =>
        tx`UPDATE site_defaults SET feed_enabled = false, indexnow_enabled = false WHERE id = 1`,
    );
    const { dir, result } = await build("2026-11-20T11:00:00.000Z");
    expect(existsSync(join(dir, "feed.xml"))).toBe(false);
    expect(existsSync(join(dir, `${saved.indexnow_key}.txt`))).toBe(false);
    expect(await readFile(join(dir, "robots.txt"), "utf8")).not.toContain("feed.xml");
    expect(await readFile(join(dir, `${PFX}-a`, "index.html"), "utf8")).not.toContain(
      "application/atom+xml",
    );
    expect(result.searchFeed.feedUrl).toBeNull();
    expect(result.searchFeed.indexNowKey).toBeNull();
  });
});

describe("review of #1972 — a module edit that changes many live pages, whose own rows did not move", () => {
  const COUNT = 150;

  it("dates them by the module, keeps those dates at the next build, and leaves the build's new page in the feed", async () => {
    await asSystem(
      (tx) =>
        tx`UPDATE site_defaults SET feed_enabled = true, indexnow_enabled = true WHERE id = 1`,
    );
    // 150 more pages showing the seeded page's module and content.
    await asSystem(async (tx) => {
      await tx`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, status, current_path)
        SELECT ${`${PFX}-m`} || g, ${`${PFX} M `} || g, 'm' || g, p.template_id, p.page_type_id,
               'published', ${`/${PFX}-m`} || g
        FROM pages p, generate_series(1, ${COUNT}) g WHERE p.id = ${pageId}::uuid`;
      await tx`
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT n.id, pm.block_name, pm.position, pm.module_id, pm.content_instance_id, 'synced'
        FROM page_modules pm, pages n
        WHERE pm.page_id = ${pageId}::uuid AND n.slug LIKE ${`${PFX}-m%`}`;
    });
    const many = (result: GenerateResult) =>
      result.searchFeed.changes.filter((c) => c.url?.startsWith(`${BASE}/${PFX}-m`));
    const now = () => new Date(Date.now() + 1000).toISOString();
    const live = now();
    const first = await build(live);
    expect(many(first.result)).toHaveLength(COUNT);
    await publishLive(first.result, live);
    await Bun.sleep(20);
    // A page written now, published with the next build.
    await asSystem(
      (tx) => tx`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, status, current_path)
        SELECT ${`${PFX}-new`}, ${`${PFX} New`}, 'new', template_id, page_type_id, 'published',
               ${`/${PFX}-new`}
        FROM pages WHERE id = ${pageId}::uuid`,
    );
    await asSystem(
      (tx) => tx`
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT n.id, pm.block_name, pm.position, pm.module_id, pm.content_instance_id, 'synced'
        FROM page_modules pm, pages n
        WHERE pm.page_id = ${pageId}::uuid AND n.slug = ${`${PFX}-new`}`,
    );
    await Bun.sleep(20);
    // Then the module's markup changes: no page row moves.
    const [edited] = (await asSystem(
      (tx) => tx`UPDATE modules SET html = replace(html, '</div>', '<p>Since 2027</p></div>'),
                   updated_at = clock_timestamp()
                 WHERE display_name = ${`${PFX} Body`}
                 RETURNING updated_at`,
    )) as { updated_at: Date }[];
    const moduleAt = new Date(edited?.updated_at as Date).toISOString();
    const second = await build(now());
    const changed = many(second.result);
    expect(changed).toHaveLength(COUNT);
    // Each is dated when its module changed, not with the build's start.
    expect([...new Set(changed.map((c) => [c.kind, c.changedAt].join(" ")))]).toEqual([
      `changed ${moduleAt}`,
    ]);
    // The new page leads the feed, though it was written before the edit.
    const xml = await readFile(join(second.dir, "feed.xml"), "utf8");
    const ids = [...xml.matchAll(/<id>urn:uuid:([0-9a-f-]+)<\/id>/g)].map((m) => m[1]);
    const [newPage] = (await asSystem(
      (tx) => tx`SELECT id::text AS id FROM pages WHERE slug = ${`${PFX}-new`}`,
    )) as { id: string }[];
    expect(ids).toHaveLength(100);
    expect(ids[0]).toBe(newPage?.id);
    // The next build dates them the same: they are no clock pages.
    const third = await build(now());
    expect([...new Set(many(third.result).map((c) => c.changedAt))]).toEqual([moduleAt]);

    // The reviewer's case on a real build: the new page, written before the
    // module edit, goes live with the 150 pages; a plugin-data release then
    // changes five other live pages. The live feed it updates and the next
    // build from the record keep the new page first among the pages that
    // went live with it. A re-sort by content date dropped it (its date is
    // older than the module's).
    await publishLive(second.result, now());
    const release = crypto.randomUUID();
    runs.push(release);
    await asSystem(
      (tx) => tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, build_kind)
                 SELECT ${release}::uuid, id, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', now(),
                        'plugin_data'
                 FROM deploy_targets WHERE name = 'production'`,
    );
    const bakedIds = await Promise.all([1, 2, 3, 4, 5].map((i) => idOf(`${PFX}-m${i}`)));
    const bakedAt = now();
    await adapter.withAdminTransaction(SYSTEM, (tx) =>
      applyPluginDataChanges(tx, {
        runId: release,
        digests: bakedIds.map((id) => ({ pageId: id, pluginFingerprint: "c".repeat(64) })),
        changedAt: bakedAt,
      }),
    );
    const shipped = second.result.searchFeed.changes;
    const baked = bakedIds.map((id) => {
      const c = shipped.find((x) => x.pageId === id);
      if (!c?.url || c.title === null || c.summary === null) throw new Error(`no change of ${id}`);
      return {
        pageId: id,
        url: c.url,
        title: c.title,
        summary: c.summary,
        changedAt: bakedAt,
        publishedAt: c.changedAt,
      };
    });
    const liveFeed = await readFile(join(second.dir, "feed.xml"), "utf8");
    const released = parseAtomFeed(updateAtomFeed(liveFeed, baked, bakedAt));
    const bakedInOrder = [...baked].sort((a, b) => (a.url < b.url ? -1 : 1)).map((b) => b.pageId);
    expect(released.entries.slice(0, 6).map((e) => e.pageId)).toEqual([
      ...bakedInOrder,
      newPage?.id as string,
    ]);
    expect(released.updated >= parseAtomFeed(liveFeed).updated).toBe(true);
    // The next build: the five pages show no plugin content in a dev build,
    // so it changes them again; the new page still leads the pages of its
    // Publish live.
    const fourth = await build(now());
    const fourthIds = await feedIds(fourth.dir);
    expect(fourthIds.slice(0, 6)).toEqual([...bakedInOrder, newPage?.id as string]);
    await publishLive(fourth.result, now());
  }, 300_000);
});

describe("review of #1972 — which rows date a change", () => {
  it("an SEO title edited on a live page dates it by its SEO row: in the feed, with that <lastmod>", async () => {
    const seo = await execute(registry, adapter, SYSTEM, "pages_seo.set", {
      pageId,
      seoTitle: `${PFX} A, retitled`,
    });
    expect(seo.ok).toBe(true);
    const [row] = (await asSystem(
      (tx) => tx`SELECT updated_at FROM pages_seo WHERE page_id = ${pageId}::uuid`,
    )) as { updated_at: Date }[];
    const seoAt = new Date(row?.updated_at as Date).toISOString();
    const { dir, result } = await build(soon());
    // Before, nothing dated the edit: it was the live date and 1 ms, out
    // of the feed, with the old <lastmod>.
    expect(mine(result).map((c) => [c.kind, c.changedAt])).toEqual([["changed", seoAt]]);
    const sitemap = (await wholeSitemap(dir)) ?? "";
    expect(sitemap).toContain(`<loc>${pageUrl()}</loc>\n    <lastmod>${seoAt}</lastmod>`);
    expect((await feedIds(dir))[0]).toBe(pageId);
    await publishLive(result, soon());
  }, 300_000);

  it("a change no dated row explains takes the run's start, at every build until Publish live: a link to a page that moved", async () => {
    const [a] = (await asSystem(
      (tx) => tx`SELECT template_id::text AS template_id FROM pages WHERE id = ${pageId}::uuid`,
    )) as { template_id: string }[];
    const target = await idOf(`${PFX}-new`);
    const built = await execute(registry, adapter, SYSTEM, "pages.build_page", {
      page: {
        slug: `${PFX}-c`,
        title: `${PFX} C`,
        templateId: a?.template_id,
        status: "published",
      },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} Link`,
          description: "A link to another page.",
          kind: "content",
          html: '<p><a href="{{more.href}}">The new page</a></p>',
          fields: [{ name: "more", kind: "link", label: "More" }],
          content: { source: "inline", values: { more: { href: `caelo:page/${target}` } } },
        },
      ],
    });
    if (!built.ok) throw new Error(`build_page: ${JSON.stringify(built.error)}`);
    const c = await idOf(`${PFX}-c`);
    const first = await build(soon());
    await publishLive(first.result, soon());
    // The linked page moves: none of C's rows does.
    const moved = await execute(registry, adapter, SYSTEM, "pages.update", {
      pageId: target,
      slug: `${PFX}-new-moved`,
    });
    expect(moved.ok).toBe(true);
    const changeOfC = (result: GenerateResult) =>
      result.searchFeed.changes.filter((x) => x.pageId === c).map((x) => [x.kind, x.changedAt]);
    const at = soon();
    const second = await build(at);
    const html = await readFile(join(second.dir, `${PFX}-c`, "index.html"), "utf8");
    expect(html).toContain(`/${PFX}-new-moved`);
    expect(changeOfC(second.result)).toEqual([["changed", at]]);
    // A clock page until Publish live: the next build dates it with its start.
    await Bun.sleep(5);
    const later = soon();
    expect(changeOfC((await build(later)).result)).toEqual([["changed", later]]);
  }, 300_000);
});
