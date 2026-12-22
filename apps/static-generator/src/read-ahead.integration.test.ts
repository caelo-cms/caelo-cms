// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — what a build reads per batch, against a real Postgres:
 *
 * - a module's code (HTML, CSS, JS, fields) is read once while it stays
 *   the same, however many pages and batches place it; a placement row
 *   carries the module's id and version only;
 * - the next batch's reads start while the batch before it is in its
 *   passes: its placements are asked before that batch's first chunk has
 *   gone through them (the build's progress report after each chunk);
 * - batches of 3 pages, each page a chunk of its own, build the same bytes
 *   as one batch (review of PR #1948);
 * - a module a chat changes in the middle of a build renders at its new
 *   version with the values of that moment, never its old code with new
 *   values (review of PR #1948).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { type BuildPluginServices, localBuildPluginServices } from "@caelo-cms/plugin-host";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import type { SQL as DrizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { generateSite, pageOutputPath } from "./generate.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "read-ahead-build-test",
};

const PFX = `rab-${Date.now().toString(36)}`;
const PAGES = 7;
const BATCH = 2;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let sharedModuleId = "";
const pageIds: string[] = [];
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
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
  });
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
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
  const { moduleId } = await call<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-banner`,
    displayName: `${PFX} Banner`,
    description: "A banner every page of the test shows.",
    html: '<aside class="banner">{{note}}</aside>',
    css: ".banner{color:red}",
    fields: [{ name: "note", kind: "text", label: "Note" }],
  });
  sharedModuleId = moduleId;
  for (let n = 1; n <= PAGES; n += 1) {
    const r = await call<{ pageId: string }>("pages.build_page", {
      page: { slug: `${PFX}-p${n}`, title: `${PFX} page ${n}`, templateId },
      modules: [
        {
          blockName: "content",
          moduleId: sharedModuleId,
          content: { source: "inline", values: { note: `Note ${n}` } },
        },
        {
          blockName: "content",
          displayName: `${PFX} Copy ${n}`,
          description: "A paragraph of copy.",
          kind: "content",
          html: "<p>{{body}}</p>",
          fields: [{ name: "body", kind: "text", label: "Body" }],
          content: { source: "inline", values: { body: `Copy ${n}` } },
        },
        // Every other page: a card nested through a `module` field and a
        // short local list, so the parity build covers nested modules and lists.
        ...(n % 2 === 0
          ? [
              {
                ref: "card",
                displayName: `${PFX} Card ${n}`,
                description: "A card inside the page's section.",
                kind: "content",
                html: '<div class="card">{{label}}</div>',
                fields: [{ name: "label", kind: "text", label: "Label" }],
                content: { source: "inline", values: { label: `Card ${n}` } },
              },
              {
                blockName: "content",
                displayName: `${PFX} Section ${n}`,
                description: "A section with a card and a few chips.",
                kind: "content",
                html: "<section><h2>{{heading}}</h2>{{>card}}<ul>{{#chips}}<li>{{text}}</li>{{/chips}}</ul></section>",
                fields: [
                  { name: "heading", kind: "text", label: "Heading" },
                  { name: "card", kind: "module", label: "Card" },
                  { name: "chips", kind: "list", label: "Chips", listType: "texts" },
                ],
                content: {
                  source: "inline",
                  values: {
                    heading: `Section ${n}`,
                    card: { $ref: "card" },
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
            ]
          : []),
      ],
    });
    pageIds.push(r.pageId);
  }
}, 120_000);

afterAll(async () => {
  await wipe();
  if (settingsBefore) {
    await asSystem(
      (tx) =>
        tx`UPDATE site_defaults SET site_base_url = ${settingsBefore?.site_base_url ?? null}, site_language = ${settingsBefore?.site_language ?? null} WHERE id = 1`,
    );
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  await adapter.close();
});

/** Run `fn` with the build's batch and chunk sizes set (`CAELO_PAGE_BATCH`, `CAELO_CHUNK_HTML_CHARS`). */
async function withSizes<T>(
  sizes: { pageBatch?: number; chunkChars?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const before = {
    CAELO_PAGE_BATCH: process.env.CAELO_PAGE_BATCH,
    CAELO_CHUNK_HTML_CHARS: process.env.CAELO_CHUNK_HTML_CHARS,
  };
  if (sizes.pageBatch !== undefined) process.env.CAELO_PAGE_BATCH = String(sizes.pageBatch);
  else delete process.env.CAELO_PAGE_BATCH;
  if (sizes.chunkChars !== undefined) process.env.CAELO_CHUNK_HTML_CHARS = String(sizes.chunkChars);
  else delete process.env.CAELO_CHUNK_HTML_CHARS;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** The batch (of {@link BATCH} pages) that holds the first of `ids` the build pages; -1 for none. */
function batchOf(ids: readonly unknown[] | string): number {
  const at = pageIds.findIndex((id) => ids.includes(id));
  return at === -1 ? -1 : Math.floor(at / BATCH);
}

/**
 * A build of every page, its statements and plugin calls recorded.
 * `beforeStatement` runs before each statement goes to the database.
 */
async function recordedBuild(
  opts: {
    pageBatch?: number;
    chunkChars?: number;
    runId?: string;
    beforeStatement?: (text: string, params: string) => Promise<void>;
  } = {},
): Promise<{ statements: { text: string; params: string }[]; trace: string[]; root: string }> {
  const statements: { text: string; params: string }[] = [];
  /** Plugin calls, placement reads and finished chunks, in the order they happened. */
  const trace: string[] = [];
  const dialect = new PgDialect();
  const plugins = new Proxy(localBuildPluginServices, {
    get(target, method: string) {
      const fn = (target as unknown as Record<string, unknown>)[method];
      if (typeof fn !== "function") return fn;
      return (...args: unknown[]) => {
        const batch = batchOf(Array.isArray(args[0]) ? (args[0] as unknown[]) : []);
        trace.push(batch === -1 ? method : `${method}:${batch}`);
        return (fn as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as BuildPluginServices;
  const root = mkdtempSync(join(tmpdir(), "caelo-read-ahead-"));
  roots.push(root);
  await withSizes(opts, () =>
    adapter.withAdminTransaction(SYSTEM, (tx) => {
      const recording = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== "execute") return Reflect.get(target, prop, receiver);
          return async (query: DrizzleSql | string) => {
            const q =
              typeof query === "string" ? { sql: query, params: [] } : dialect.sqlToQuery(query);
            const params = JSON.stringify(q.params);
            statements.push({ text: q.sql, params });
            if (q.sql.includes("FROM page_modules pm")) trace.push(`placements:${batchOf(params)}`);
            await opts.beforeStatement?.(q.sql, params);
            return target.execute(query as DrizzleSql);
          };
        },
      }) as TransactionRunner;
      return generateSite({
        publishAt: "2026-12-05T00:00:00.000Z",
        tx: recording,
        plugins,
        target: {
          id: "00000000-0000-0000-0000-0000000000a8",
          name: "dev",
          env: "dev",
          outDir: "out",
          baseUrl: "https://read-ahead.example",
          robotsDefault: "noindex",
        },
        runId: opts.runId ?? `${PFX}-run`,
        repoRoot: root,
        retainBuilds: 1,
        // After each chunk's passes and writes.
        onProgress: ({ pagesDone }) => {
          if (pagesDone > 0) trace.push("chunk-done");
        },
      });
    }),
  );
  return { statements, trace, root };
}

/**
 * Every file of a build, by path. Two things differ between two builds of
 * the same state by design and are taken out: the manifest's build time,
 * and the build directory in the asset references (the stores' absolute
 * paths, under each build's own root).
 */
async function filesOf(root: string, runId: string): Promise<Map<string, string>> {
  const dir = join(root, "out", "builds", runId);
  const out = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    let body = (await readFile(path)).toString("base64");
    if (entry.name === "routing-manifest.json") {
      const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      delete manifest.builtAt;
      body = JSON.stringify(manifest);
    }
    if (entry.name === "_caelo-asset-references.json") {
      body = (await readFile(path, "utf8")).split(root).join("<root>");
    }
    out.set(relative(dir, path), body);
  }
  return out;
}

/** A page's HTML in a build. */
function pageHtml(root: string, runId: string, n: number): Promise<string> {
  return readFile(join(root, "out", "builds", runId, pageOutputPath(`/${PFX}-p${n}`)), "utf8");
}

/** The columns a definition read selects (module code). */
const DEFINITION_READ = "slug, display_name, html, css, js, fields::text AS fields";

describe("#1876 S3: what a build reads per batch", () => {
  it("reads a module's code once and the next batch while the last one is in its passes", async () => {
    const { statements, trace } = await recordedBuild({ pageBatch: BATCH });
    // Placements carry module ids and versions; no placement read selects module code.
    const placementReads = statements.filter((q) => q.text.includes("FROM page_modules pm"));
    expect(placementReads.length).toBe(Math.ceil(PAGES / BATCH));
    for (const q of placementReads) {
      expect(q.text).not.toContain("m.html");
      expect(q.text).toContain("m.xmin::text AS module_version");
    }
    // The definitions: at most one code read per batch, and the module
    // every page places is read in one of them only.
    const definitionReads = statements.filter((q) => q.text.includes(DEFINITION_READ));
    expect(definitionReads.length).toBeGreaterThan(0);
    expect(definitionReads.length).toBeLessThanOrEqual(Math.ceil(PAGES / BATCH));
    expect(definitionReads.filter((q) => q.params.includes(sharedModuleId))).toHaveLength(1);
    // Batch 1's placements were asked for before batch 0's first chunk
    // was through its passes (they run after the chunk's pages are composed).
    const nextRead = trace.indexOf("placements:1");
    const firstPasses = trace.indexOf("chunk-done", trace.indexOf("placements:0"));
    expect(nextRead).toBeGreaterThan(-1);
    expect(firstPasses).toBeGreaterThan(-1);
    expect(nextRead).toBeLessThan(firstPasses);
  }, 120_000);

  it("builds the same bytes in batches of 3 pages, each page a chunk, as in one batch", async () => {
    // One run id: the build's manifests name it.
    const runId = `${PFX}-parity`;
    const one = await recordedBuild({ runId });
    const many = await recordedBuild({ runId, pageBatch: 3, chunkChars: 1 });
    // The small batches really read ahead: one placement read per batch.
    expect(many.statements.filter((q) => q.text.includes("FROM page_modules pm")).length).toBe(
      Math.ceil(PAGES / 3),
    );
    const a = await filesOf(one.root, runId);
    const b = await filesOf(many.root, runId);
    expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
    const differing = [...a].filter(([path, body]) => b.get(path) !== body).map(([p]) => p);
    expect(differing).toEqual([]);
    // The parity covers what the batches read: nested cards and list chips.
    const p2 = await pageHtml(one.root, runId, 2);
    expect(p2).toMatch(/<div class="card"[^>]*>Card 2<\/div>/);
    expect(p2).toContain("Chip 2");
  }, 180_000);

  it("renders a module a chat changes mid-build at its new version, with the values of that moment", async () => {
    const runId = `${PFX}-moved`;
    let changed = false;
    try {
      const { root } = await recordedBuild({
        runId,
        pageBatch: BATCH,
        // Before batch 1's placements are read, a chat merges: the banner's
        // template changes and its content is migrated, in one commit.
        beforeStatement: async (text, params) => {
          if (changed || !text.includes("FROM page_modules pm") || batchOf(params) !== 1) return;
          changed = true;
          await asSystem(async (tx) => {
            await tx`UPDATE modules SET html = '<aside class="banner2">{{note}}</aside>' WHERE id = ${sharedModuleId}`;
            await tx`UPDATE content_instances SET values = jsonb_set(values, '{note}', '"Migrated"') WHERE module_id = ${sharedModuleId}`;
          });
        },
      });
      expect(changed).toBe(true);
      // Batch 0 was read before the merge: the old template, the old values.
      expect(await pageHtml(root, runId, 1)).toMatch(/<aside class="banner"[^>]*>Note 1<\/aside>/);
      // Every later batch: the new template with the migrated values.
      for (let n = BATCH + 1; n <= PAGES; n += 1) {
        const html = await pageHtml(root, runId, n);
        expect(html).toMatch(/<aside class="banner2"[^>]*>Migrated<\/aside>/);
        expect(html).not.toContain('class="banner"');
      }
    } finally {
      await asSystem(async (tx) => {
        await tx`UPDATE modules SET html = '<aside class="banner">{{note}}</aside>' WHERE id = ${sharedModuleId}`;
      });
    }
  }, 120_000);
});
