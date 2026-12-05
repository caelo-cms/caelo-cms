// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — reading a batch ahead never costs a batch its plugin errors
 * or its real failure (review of PR #1948), against a real Postgres and
 * the real plugin host:
 *
 * - a list overlay entry the render of a batch's LATER chunk refuses is
 *   attributed to the plugin that sent it, although the next batch's
 *   overlays were asked in the meantime: the plugin's error row is written
 *   (#1008: a plugin failure is recorded, never dropped);
 * - a statement of the read ahead that fails aborts the build's
 *   transaction; the build fails with that statement's error, not with the
 *   `25P02 current transaction is aborted` the written batch meets next.
 *
 * The plugin answers come from a stand-in for the admin's plugin services
 * (link variants, list overlays, public URLs), so each test steers exactly
 * when the next batch's answer arrives. Page 1 has its canonical URL set:
 * the SEO pass asks for its own URL once its chunk is composed (seo-pass.ts
 * `entriesOf`), which is how a test holds batch 0's first chunk in its
 * passes.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAdminOps } from "@caelo-cms/admin-core";
import {
  type BuildPluginServices,
  bootstrap,
  localBuildPluginServices,
  type ResolvedListOverlays,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import {
  DatabaseAdapter,
  execute,
  extractPgFields,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext, ListOverlayScope } from "@caelo-cms/shared";
import { SQL } from "bun";
import { type SQL as DrizzleSql, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { withChunkTransactions } from "./chunk-transactions.js";
import { BuildStopped, generateSite } from "./generate.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "read-ahead-batches-test",
};

const PFX = `rabb-${Date.now().toString(36)}`;
/** The plugin that answers list overlays (its error row is what the first test reads). */
const OVERLAYS = `${PFX}-overlays`;
const PAGES = 4;
const BATCH = 2;
/** An entry no stored list has: the render refuses an overlay value for it. */
const GHOST_ITEM = "00000000-0000-4000-9000-0000000000ff";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const pageIds: string[] = [];
/** Per page (in build order), the content instance of its chips list. */
const chipInstances: string[] = [];
let settingsBefore: { site_base_url: string | null; site_language: string | null } | null = null;
const roots: string[] = [];

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx);
    });
  } finally {
    await db.end();
  }
}

async function call<T>(name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYSTEM, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function wipe(): Promise<void> {
  await asSystem(async (tx) => {
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
    await tx`DELETE FROM plugin_errors WHERE plugin_slug LIKE ${`${PFX}%`}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  resetPluginHost();
  await wipe();
  const row = (await asSystem(
    (tx) => tx`SELECT site_base_url, site_language FROM site_defaults WHERE id = 1`,
  )) as { site_base_url: string | null; site_language: string | null }[];
  settingsBefore = row[0] ?? null;
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = 'https://read-ahead.example', site_language = 'en' WHERE id = 1`,
  );
  const { templateId } = await call<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<body><caelo-slot name="content">_</caelo-slot></body>`,
  });
  await call("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  for (let n = 1; n <= PAGES; n += 1) {
    const r = await call<{ pageId: string }>("pages.build_page", {
      page: { slug: `${PFX}-p${n}`, title: `${PFX} page ${n}`, templateId },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} Chips ${n}`,
          description: "A few chips.",
          kind: "content",
          html: `<section><ul>{{#chips}}<li>{{text}}</li>{{/chips}}</ul></section>`,
          fields: [{ name: "chips", kind: "list", label: "Chips", listType: "texts" }],
          content: {
            source: "inline",
            values: {
              chips: [
                {
                  id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
                  node: "text",
                  values: { text: `Chip ${n}` },
                },
              ],
            },
          },
        },
      ],
    });
    pageIds.push(r.pageId);
  }
  const placed = (await asSystem(
    (tx) =>
      tx`SELECT pm.page_id::text AS page_id, pm.content_instance_id::text AS ci FROM page_modules pm WHERE pm.page_id = ANY(${pageIds}::uuid[])`,
  )) as { page_id: string; ci: string }[];
  for (const id of pageIds) chipInstances.push(placed.find((p) => p.page_id === id)?.ci ?? "");
  // Page 1's canonical points elsewhere (see the file header).
  await asSystem(
    (tx) =>
      tx`INSERT INTO pages_seo (page_id, canonical_url) VALUES (${pageIds[0]}::uuid, 'https://read-ahead.example/elsewhere')
         ON CONFLICT (page_id) DO UPDATE SET canonical_url = EXCLUDED.canonical_url`,
  );
  // The plugin host's infra, so a reported overlay issue writes its error row.
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
}, 120_000);

afterAll(async () => {
  await wipe();
  resetPluginHost();
  if (settingsBefore) {
    await asSystem(
      (tx) =>
        tx`UPDATE site_defaults SET site_base_url = ${settingsBefore?.site_base_url ?? null}, site_language = ${settingsBefore?.site_language ?? null} WHERE id = 1`,
    );
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  await adapter.close();
});

/** A promise and the function that resolves it. */
function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * The public URLs answer, held while batch 0's first chunk is in its
 * passes: the SEO pass asks for page 1's own URL alone, after the chunk is
 * composed. `held.done` says the hold was reached.
 */
function holdFirstChunk(until: Promise<void>, held: { done: boolean }) {
  return async (
    ...[pages, urlContext]: Parameters<BuildPluginServices["resolvePublicPageUrls"]>
  ): Promise<Map<string, string>> => {
    if (pages.length === 1 && pages[0]?.id === pageIds[0] && pages[0].canonicalOverride === null) {
      held.done = true;
      await until;
    }
    return localBuildPluginServices.resolvePublicPageUrls(pages, urlContext);
  };
}

/** The admin's plugin services with some answers replaced (see the file header). */
function pluginsWith(overrides: Partial<Record<keyof BuildPluginServices, unknown>>) {
  return new Proxy(localBuildPluginServices, {
    get(target, method: string) {
      if (Object.hasOwn(overrides, method)) return overrides[method as keyof BuildPluginServices];
      const fn = (target as unknown as Record<string, unknown>)[method];
      return typeof fn === "function" ? fn.bind(target) : fn;
    },
  }) as BuildPluginServices;
}

/** A statement of the build to send in place of another, and what to do once it failed. */
interface Replacement {
  readonly query: DrizzleSql;
  readonly failed: () => void;
}

/**
 * A full build of the test's pages in batches of {@link BATCH}, each page
 * a chunk of its own, on a pool of its own as in production (the plugin
 * host's error writes go through the test's adapter meanwhile).
 *
 * @param replace a statement to send instead of the build's (null: the build's own).
 */
async function build(
  plugins: BuildPluginServices,
  replace?: (text: string, params: string) => Replacement | null,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "caelo-read-ahead-batches-"));
  roots.push(root);
  const dialect = new PgDialect();
  const buildAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
  });
  const before = {
    CAELO_PAGE_BATCH: process.env.CAELO_PAGE_BATCH,
    CAELO_CHUNK_HTML_CHARS: process.env.CAELO_CHUNK_HTML_CHARS,
  };
  process.env.CAELO_PAGE_BATCH = String(BATCH);
  process.env.CAELO_CHUNK_HTML_CHARS = "1";
  try {
    await buildAdapter.withAdminTransaction(
      SYSTEM,
      (tx) => {
        const steered = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop !== "execute") return Reflect.get(target, prop, receiver);
            return (query: DrizzleSql) => {
              const q = dialect.sqlToQuery(query);
              const instead = replace?.(q.sql, JSON.stringify(q.params)) ?? null;
              if (instead === null) return target.execute(query);
              // drizzle's query runs at every `then`: settle it once.
              const sent = Promise.resolve(target.execute(instead.query));
              sent.catch(instead.failed);
              return sent;
            };
          },
        }) as TransactionRunner;
        return generateSite({
          publishAt: "2026-12-05T00:00:00.000Z",
          tx: steered,
          plugins,
          target: {
            id: "00000000-0000-0000-0000-0000000018a6",
            name: "dev",
            env: "dev",
            outDir: "out",
            baseUrl: "https://read-ahead.example",
            robotsDefault: "noindex",
          },
          runId: `${PFX}-run`,
          repoRoot: root,
          retainBuilds: 1,
        });
      },
      { holder: "static-generator.build" },
    );
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await buildAdapter.close();
  }
}

describe("#1876 S3: a batch read ahead keeps every batch's errors its own", () => {
  it("records a plugin's refused overlay entry from a batch's later chunk", async () => {
    // Page 2 is batch 0's second chunk; batch 1 (pages 3, 4) is asked
    // while batch 0's first chunk is in its passes.
    const lateInstance = chipInstances[1] as string;
    const nextBatchAnswered = signal();
    const held = { done: false };
    const plugins = pluginsWith({
      hasLinkResolveContributors: async () => true,
      resolveLinkVariants: async (ids: string[]) =>
        new Map(ids.map((id) => [id, { variant: "en", group: null }])),
      hasListResolveContributors: async () => true,
      resolveListOverlays: async (
        variants: string[],
        scope: ListOverlayScope,
      ): Promise<ResolvedListOverlays> => {
        const values: Record<string, unknown> = {};
        // An overlay for an entry page 2's chips do not have.
        if (scope.contentInstanceIds.includes(lateInstance)) {
          values[`instance/${lateInstance}/chips/item/${GHOST_ITEM}/text`] = "Geist";
        }
        if (scope.contentInstanceIds.includes(chipInstances[2] as string)) {
          // Batch 1's answer is in: let batch 0 go on to its next chunk.
          setTimeout(nextBatchAnswered.resolve, 0);
        }
        return {
          plugins: [
            { slug: OVERLAYS, overlays: { [variants[0] ?? "en"]: { values, hidden: [] } } },
          ],
        };
      },
      resolvePublicPageUrls: holdFirstChunk(nextBatchAnswered.promise, held),
    });
    await build(plugins);
    expect(held.done).toBe(true);
    const errors = (await asSystem(
      (tx) =>
        tx`SELECT message FROM plugin_errors WHERE plugin_slug = ${OVERLAYS} AND phase = 'render'`,
    )) as { message: string }[];
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain(
      `instance/${lateInstance}/chips/item/${GHOST_ITEM}/text: no such list entry`,
    );
  }, 120_000);

  it("fails with the read's own error when a statement of the read ahead fails", async () => {
    const readFailed = signal();
    let failedOnce = false;
    const held = { done: false };
    const plugins = pluginsWith({
      // Batch 0 goes on only once the next batch's read failed: what it
      // sends after that meets the aborted transaction.
      resolvePublicPageUrls: holdFirstChunk(readFailed.promise, held),
    });
    const failed = build(plugins, (text, params) => {
      // Batch 1's placement read: replaced by a statement Postgres refuses
      // while it runs (a division by zero the planner cannot fold), which
      // aborts the build's transaction.
      const batchOne = text.includes("FROM page_modules pm") && !params.includes(pageIds[0] ?? "");
      if (failedOnce || !batchOne) return null;
      failedOnce = true;
      return {
        query: sql`SELECT 1 / (SELECT count(*) FROM site_defaults WHERE id = ${-1})::int AS x`,
        failed: () => setTimeout(readFailed.resolve, 0),
      };
    });
    const error = await failed.then(
      () => null,
      (e: unknown) => e,
    );
    expect(failedOnce).toBe(true);
    expect(held.done).toBe(true);
    // division_by_zero, the read's own failure, not 25P02.
    expect(extractPgFields(error)?.code).toBe("22012");
  }, 120_000);
});

describe("#1883 with #1876 S3: a batch read ahead in a build of one transaction per chunk", () => {
  it("a stop at a chunk boundary while the next batch's read is in flight: the read ends in its chunk, which then commits, and the build stops", async () => {
    const events: string[] = [];
    const plugins = pluginsWith({
      hasLinkResolveContributors: async () => true,
      resolveLinkVariants: async (ids: string[]) =>
        new Map(ids.map((id) => [id, { variant: "en", group: null }])),
      hasListResolveContributors: async () => true,
      resolveListOverlays: async (
        _variants: string[],
        scope: ListOverlayScope,
      ): Promise<ResolvedListOverlays> => {
        // Batch 1's overlays (pages 3 and 4): the read ahead, slow enough to
        // be in flight when batch 0's chunk ends.
        if (scope.contentInstanceIds.includes(chipInstances[2] as string)) {
          events.push("read started");
          await Bun.sleep(300);
          events.push("read ended");
        }
        return { plugins: [] };
      },
    });
    const root = mkdtempSync(join(tmpdir(), "caelo-read-ahead-stop-"));
    roots.push(root);
    const buildAdapter = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
    });
    const before = process.env.CAELO_PAGE_BATCH;
    process.env.CAELO_PAGE_BATCH = String(BATCH);
    try {
      const stopped = await withChunkTransactions(
        (fn) => buildAdapter.withAdminTransaction(SYSTEM, fn, { holder: "static-generator.build" }),
        (chunks) =>
          generateSite({
            publishAt: "2026-12-05T00:00:00.000Z",
            tx: chunks.tx,
            chunkBoundary: async () => {
              events.push("commit");
              await chunks.next();
            },
            // Stop at the first boundary after batch 1's read began.
            shouldStop: () => events.includes("read started"),
            plugins,
            target: {
              id: "00000000-0000-0000-0000-0000000018a6",
              name: "dev",
              env: "dev",
              outDir: "out",
              baseUrl: "https://read-ahead.example",
              robotsDefault: "noindex",
            },
            runId: `${PFX}-stop`,
            repoRoot: root,
            retainBuilds: 1,
          }),
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(stopped).toBeInstanceOf(BuildStopped);
      // The read ended before the chunk it started in committed; the build
      // stopped at that commit, before batch 1 was built.
      const started = events.indexOf("read started");
      const ended = events.indexOf("read ended");
      const commit = events.findIndex((e, i) => i > started && e === "commit");
      expect(started).toBeGreaterThan(-1);
      expect(ended).toBeGreaterThan(started);
      expect(ended).toBeLessThan(commit);
      expect(events.slice(commit + 1)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.CAELO_PAGE_BATCH;
      else process.env.CAELO_PAGE_BATCH = before;
      await buildAdapter.close();
    }
  }, 120_000);
});
