// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — what a build reads per batch, against a real Postgres:
 *
 * - a module's code (HTML, CSS, JS, fields) is read once per build, however
 *   many pages and batches place it; a placement row carries the module's
 *   id only;
 * - the next batch's reads start while the batch before it is in its
 *   passes: its list sources are asked before that batch's plugin render
 *   pass runs (`staticRenderPlugins`, once per chunk, after compose).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { type SQL as DrizzleSql, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { generateSite } from "./generate.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "read-ahead-build-test",
};

const PFX = `rab-${Date.now().toString(36)}`;
const PAGES = 5;
const BATCH = 2;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let sharedModuleId = "";
const pageIds: string[] = [];
let settingsBefore: { site_base_url: string | null; site_language: string | null } | null = null;
const root = mkdtempSync(join(tmpdir(), "caelo-read-ahead-"));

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
  rmSync(root, { recursive: true, force: true });
  await adapter.close();
});

/** A build of every page in batches of {@link BATCH}, its statements and plugin calls recorded. */
async function recordedBuild(): Promise<{
  statements: { text: string; params: string }[];
  trace: string[];
}> {
  const statements: { text: string; params: string }[] = [];
  /** Plugin calls and placement reads, in the order they were issued. */
  const trace: string[] = [];
  const batchOf = (ids: readonly unknown[] | string): number => {
    const at = pageIds.findIndex((id) => ids.includes(id));
    return at === -1 ? -1 : Math.floor(at / BATCH);
  };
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
  await adapter.withAdminTransaction(SYSTEM, (tx) => {
    const recording = new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== "execute") return Reflect.get(target, prop, receiver);
        return (query: DrizzleSql | string) => {
          const q =
            typeof query === "string" ? { sql: query, params: [] } : dialect.sqlToQuery(query);
          const params = JSON.stringify(q.params);
          statements.push({ text: q.sql, params });
          if (q.sql.includes("FROM page_modules pm")) trace.push(`placements:${batchOf(params)}`);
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
      runId: `${PFX}-run`,
      repoRoot: root,
      retainBuilds: 1,
      pageBatch: BATCH,
    });
  });
  return { statements, trace };
}

describe("#1876 S3: what a build reads per batch", () => {
  it("reads a module's code once per build and the next batch while the last one is in its passes", async () => {
    const { statements, trace } = await recordedBuild();
    // Placements carry module ids; no placement read selects module code.
    const placementReads = statements.filter((q) => q.text.includes("FROM page_modules pm"));
    expect(placementReads.length).toBe(Math.ceil(PAGES / BATCH));
    for (const q of placementReads) expect(q.text).not.toContain("m.html");
    // The definitions: at most one read per batch, and the module every
    // page places is read in one of them only.
    const definitionReads = statements.filter((q) =>
      q.text.includes(
        "SELECT id::text AS id, slug, display_name, html, css, js, fields::text AS fields",
      ),
    );
    expect(definitionReads.length).toBeGreaterThan(0);
    expect(definitionReads.length).toBeLessThanOrEqual(Math.ceil(PAGES / BATCH));
    expect(definitionReads.filter((q) => q.params.includes(sharedModuleId))).toHaveLength(1);
    // Batch 1's placements were asked for before batch 0's plugin render
    // pass ran (it runs after the batch's pages are composed).
    const nextRead = trace.indexOf("placements:1");
    const firstPasses = trace.indexOf("staticRenderPlugins", trace.indexOf("placements:0"));
    expect(nextRead).toBeGreaterThan(-1);
    expect(firstPasses).toBeGreaterThan(-1);
    expect(nextRead).toBeLessThan(firstPasses);
  }, 120_000);
});
