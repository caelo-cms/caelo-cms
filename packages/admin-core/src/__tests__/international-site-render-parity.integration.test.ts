// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4) — what international-site renders did not change with its
 * move onto the content feed.
 *
 * A site in two languages with a translated menu list, a language switch,
 * translated chrome, shared content per language and local lists
 * (fixtures/bilingual-site.ts) is rendered both ways the product renders:
 * the editor preview of seven pages (both homes, a translated pair, a page
 * whose translation is missing, a page with the shared block, a page in
 * one language) and a Stage of every page with its sitemap. Each document
 * is compared, byte for byte after its ids are numbered in order of
 * appearance, with `international-site-render-parity.golden.json`: the
 * digests of the same documents rendered on main before the move, at
 * {@link RENDERED_FROM}. The theme's style block is left out of the
 * comparison (the seeded theme is another file's to change).
 *
 * #1845 — the file is reproducible: `scripts/international-site-render-golden.ts`
 * runs this file on a checkout of main with `CAELO_WRITE_RENDER_GOLDEN=1`,
 * copies the digests back and records the commit here.
 *
 * `CAELO_RENDER_PARITY_DUMP=<dir>` writes the normalized documents, to
 * diff a mismatch against a dump of the other tree.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  drainChangeConsumers,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { pageOutputPath } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import {
  type BilingualSite,
  scriptedTranslator,
  seedBilingualSite,
  wipeBilingualSite,
} from "./fixtures/bilingual-site.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tir" };
const PFX = "tir";
const GOLDEN = join(import.meta.dir, "international-site-render-parity.golden.json");
/** The main commit the golden digests were rendered on (scripts/international-site-render-golden.ts). */
const RENDERED_FROM = "404a9564e05d71e941514c6e8547bf5d21854297";
const WRITE = process.env.CAELO_WRITE_RENDER_GOLDEN === "1";
const DUMP = process.env.CAELO_RENDER_PARITY_DUMP;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let site: BilingualSite;
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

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

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/**
 * The site settings that render into every page, set to a known state for
 * this file and put back after it: the shared test database keeps whatever
 * another file left in `site_defaults`, and a site name or an organization
 * there would change every document compared here.
 */
async function pinRenderedSettings(): Promise<() => Promise<void>> {
  const columns = "site_name, organization_json, seo_title_template, feed_enabled, sitemap_enabled";
  const [before] = await sqlSystem(async (tx) => {
    const rows = (await tx.unsafe(
      `SELECT site_name, organization_json::text AS organization_json, seo_title_template,
              feed_enabled, sitemap_enabled FROM site_defaults WHERE id = 1`,
    )) as Record<string, unknown>[];
    await tx.unsafe(
      `UPDATE site_defaults SET site_name = NULL, organization_json = '{}'::jsonb,
              seo_title_template = '{page_title}', feed_enabled = false, sitemap_enabled = true
       WHERE id = 1`,
    );
    return rows;
  });
  return () =>
    sqlSystem(async (tx) => {
      await tx.unsafe(
        `UPDATE site_defaults SET (${columns}) =
           ($1, $2::text::jsonb, $3, $4, $5) WHERE id = 1`,
        [
          before?.site_name ?? null,
          before?.organization_json ?? "{}",
          before?.seo_title_template ?? "{page_title}",
          before?.feed_enabled ?? false,
          before?.sitemap_enabled ?? true,
        ],
      );
    });
}

/**
 * A document with what differs between two runs of the same site taken
 * out: every id numbered in order of its first appearance, and the time
 * of the build. Everything else stays byte for byte.
 */
function normalized(text: string): string {
  const seen = new Map<string, string>();
  return (
    text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
        const name = seen.get(id) ?? `<id ${seen.size + 1}>`;
        seen.set(id, name);
        return name;
      })
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g, "<time>")
      .replace(/<lastmod>[^<]*<\/lastmod>/g, "<lastmod><day></lastmod>")
      // The seeded theme's tokens are not this plugin's to render, and another
      // file changes them for good (stage-chats-open-changes stages a body
      // font on `site-default`): which file ran first must not decide here.
      .replace(
        /<style data-source="theme">[\s\S]*?<\/style>/g,
        '<style data-source="theme"></style>',
      )
  );
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Takes a document into `docs` under `name` (and into the dump directory). */
async function take(docs: Record<string, string>, name: string, text: string): Promise<void> {
  const body = normalized(text);
  docs[name] = digest(body);
  if (DUMP) {
    await mkdir(DUMP, { recursive: true });
    await writeFile(join(DUMP, `${name.replace(/[^a-z0-9]+/gi, "_")}.txt`), body);
  }
}

beforeAll(async () => {
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  restore.push(await pinRenderedSettings());
  root = await mkdtemp(join(tmpdir(), "caelo-tir-"));
  for (const [k, v] of Object.entries({
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    CAELO_OUTPUT_ROOT: root,
    CAELO_COLLECTIONS_STAGING_STORE: `file://${root}/collections-staging`,
    CAELO_COLLECTIONS_LIVE_STORE: `file://${root}/collections-live`,
  })) {
    envBefore[k] = process.env[k];
    process.env[k] = v;
  }
  resetCollectionStores();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  const r = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  } as Parameters<typeof bootstrap>[0]);
  expect(r.failed).toEqual([]);
  site = await seedBilingualSite({ adminUrl: ADMIN_URL as string, adapter, registry }, PFX, 20, 3);
  await syncPluginHost(true);
  const reports = await drainChangeConsumers({ adapter, registry });
  for (const report of reports) if (report.error) throw new Error(report.error);
}, 600_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetCollectionStores();
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  for (const r of restore) await r();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("what international-site renders, before and after the content feed (#1843)", () => {
  it("previews and a Stage are byte for byte what main rendered", async () => {
    const docs: Record<string, string> = {};
    const pair = (n: number) => site.pairs[n] as (typeof site.pairs)[number];
    const previews: Readonly<Record<string, string>> = {
      "the English home": pair(0).en,
      "the German home": pair(0).de,
      "an English page": pair(3).en,
      "its German version": pair(3).de,
      "a German page still in English": pair(10).de,
      "a German page with the shared block": pair(5).de,
      "a page in one language": site.loners[0]?.id as string,
    };
    for (const [name, pageId] of Object.entries(previews)) {
      const r = await ok<{ html: string; missingSlots: string[] }>("pages.render_preview", {
        pageId,
      });
      expect(r.missingSlots).toEqual([]);
      await take(docs, `preview: ${name}`, r.html);
    }

    const staged = await ok<{ runId: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: root,
    });
    const { dir, pages } = await sqlSystem(async (tx) => {
      const [run] = (await tx`SELECT status, error_message FROM deploy_runs
                              WHERE id = ${staged.runId}::uuid`) as {
        status: string;
        error_message: string | null;
      }[];
      if (run?.status !== "succeeded")
        throw new Error(`the Stage ${run?.status}: ${run?.error_message}`);
      const [target] = (await tx`SELECT out_dir FROM deploy_targets WHERE name = 'staging'`) as {
        out_dir: string;
      }[];
      const rows = (await tx.unsafe(
        `SELECT slug, current_path AS path FROM pages
         WHERE slug LIKE '${PFX}-%' AND status = 'published' AND deleted_at IS NULL ORDER BY slug`,
      )) as { slug: string; path: string }[];
      return { dir: join(root, target?.out_dir ?? "", "builds", staged.runId), pages: rows };
    });
    expect(pages).toHaveLength(site.pageIds.length);
    for (const p of pages) {
      await take(
        docs,
        `stage: ${p.slug}`,
        await readFile(join(dir, pageOutputPath(p.path)), "utf8"),
      );
    }
    // #1879 — the sitemap is an index over parts: its URLs are the parts'
    // `<urlset>` documents, one after the other (one part at this size).
    const sitemap = await readFile(join(dir, "sitemap.xml"), "utf8");
    const parts = [...sitemap.matchAll(/<loc>[^<]*\/(sitemap-pages[^<]*\.xml)<\/loc>/g)].map(
      (m) => m[1] as string,
    );
    await take(
      docs,
      "stage: sitemap.xml",
      sitemap.includes("<sitemapindex")
        ? (await Promise.all(parts.map((f) => readFile(join(dir, f), "utf8")))).join("\n")
        : sitemap,
    );

    if (WRITE) await Bun.write(GOLDEN, `${JSON.stringify(docs, null, 2)}\n`);
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as Record<string, string>;
    const differing = Object.keys({ ...golden, ...docs }).filter((k) => golden[k] !== docs[k]);
    expect(
      differing,
      `these documents differ from what main rendered at ${RENDERED_FROM} (scripts/international-site-render-golden.ts renders them again)`,
    ).toEqual([]);
    // The German pages do show German chrome and a translated menu: the
    // comparison is not one of two empty renders.
    const de = await readFile(join(dir, pageOutputPath(pair(3).dePath)), "utf8");
    expect(de).toContain("DE:Answers for every team");
    expect(de).toContain("DE:Product 1");
    expect(de).toContain('hreflang="en"');
  }, 600_000);
});
