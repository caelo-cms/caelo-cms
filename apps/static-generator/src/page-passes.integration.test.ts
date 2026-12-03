// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 — the build reads each page a bounded number of times. Every
 * complete read or copy of a page costs time proportional to the page; a
 * pass added after compose (a scan, a rewrite, a parse, a hash) multiplies
 * by 50,000 pages. This test counts them and fails when the count grows.
 *
 * A pass is a call that takes the whole page (or its whole body) as its
 * subject or argument (a string method on it, a regex run over it, an
 * htmlparser2 write of it, a hash update with it), or one that copies it
 * (a slice that holds it, a JSON text holding it). Only calls made in the
 * build's per-page steps count ({@link PAGE_PHASES}): the site-level files
 * (llms.txt, the theme's font usage) read every page once per build when
 * the site's settings ask for them, and what an earlier test left switched
 * on must not change this count.
 * The page is made far larger than anything else the build handles, and
 * carries a marker no other text holds, so only its passes count; a call
 * made inside a counted call is part of it. The budget is the count today:
 * when a change removes passes, lower it; it never rises without a
 * reviewed reason.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { localBuildPluginServices } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, PhaseTimer } from "@caelo-cms/shared";
import { SQL } from "bun";
import { Parser } from "htmlparser2";
import { generateSite } from "./generate.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "page-passes-test",
};

/**
 * Complete passes over one page in a build today (#1875; 47 before it). Lower
 * it when a change removes passes; a change that adds one must remove
 * another.
 */
const PAGE_PASS_BUDGET = 42;

const PFX = `ppass-${Date.now().toString(36)}`;
/** The build's steps that hold the page (`timer.measure` in generate.ts). */
const PAGE_PHASES: ReadonlySet<string> = new Set([
  "compose",
  "media",
  "seo",
  "plugin-render",
  "plugin-assets",
  "minify",
  "page-scripts",
  "csp-scan",
  "write",
  "page-output",
]);

/** Only the measured page holds this. */
const MARKER = `qzpass${Math.random().toString(36).slice(2, 12)}zq`;
/** Shorter than the measured page's body, longer than any other text of the build. */
const PAGE_CHARS = 150_000;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let templateId = "";
let baseBefore: string | null = null;
let languageBefore: string | null = null;
/** Themes active before the test, switched back on after it. */
let activeThemes: string[] = [];

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx);
    });
  } finally {
    await sql.end();
  }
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
  const row = await asSystem(
    (tx) => tx`SELECT site_base_url, site_language FROM site_defaults WHERE id = 1`,
  );
  const settings = row[0] as { site_base_url: string | null; site_language: string | null };
  baseBefore = settings.site_base_url;
  languageBefore = settings.site_language;
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = 'https://passes.example', site_language = 'en' WHERE id = 1`,
  );
  // No active theme: a theme with web fonts reads every content instance
  // of the site once per build (`font-usage-sources.ts`), a site-level read
  // whose count would depend on what an earlier test left active, not a
  // pass over the page.
  const themes = (await asSystem(
    (tx) => tx`SELECT id::text AS id FROM themes WHERE is_active`,
  )) as unknown as { id: string }[];
  activeThemes = themes.map((t) => t.id);
  await asSystem((tx) => tx`UPDATE themes SET is_active = false WHERE is_active`);
  const tpl = await execute(registry, adapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  templateId = (tpl.value as { templateId: string }).templateId;
  await execute(registry, adapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
});

afterAll(async () => {
  await wipe();
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = ${baseBefore}, site_language = ${languageBefore} WHERE id = 1`,
  );
  for (const id of activeThemes) {
    await asSystem((tx) => tx`UPDATE themes SET is_active = true WHERE id = ${id}::uuid`);
  }
  await adapter.close();
});

type Method = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Run `fn` counting the calls whose subject or an argument is the measured
 * page (a string of at least {@link PAGE_CHARS} holding {@link MARKER}).
 */
async function countPagePasses(fn: () => Promise<void>): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const includes = String.prototype.includes;
  const isPage = (x: unknown): boolean =>
    typeof x === "string" && x.length >= PAGE_CHARS && includes.call(x, MARKER);
  let depth = 0;
  const restore: (() => void)[] = [];
  // The build's current step: the generator awaits each one before the next.
  let phase: string | null = null;
  const measure = PhaseTimer.prototype.measure;
  PhaseTimer.prototype.measure = function (into, name, fn) {
    return measure.call(this, into, name, async () => {
      phase = name;
      try {
        return await fn();
      } finally {
        phase = null;
      }
    });
  } as typeof measure;
  restore.push(() => {
    PhaseTimer.prototype.measure = measure;
  });
  /**
   * `copy`: the call counts when its result is the page (a copy of it, or
   * a JSON text holding it); else when the page is its subject or an
   * argument (a scan, a parse, a hash).
   */
  const wrap = (owner: object, name: string | symbol, label: string, copy = false): void => {
    const original = (owner as Record<string | symbol, Method>)[name] as Method;
    const wrapped: Method = function (this: unknown, ...args: unknown[]) {
      if (depth > 0) return original.apply(this, args);
      depth += 1;
      try {
        const result = original.apply(this, args);
        const hit =
          phase !== null &&
          PAGE_PHASES.has(phase) &&
          (copy ? isPage(result) : isPage(this) || args.some(isPage));
        if (hit) {
          const key = `${phase}:${label}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return result;
      } finally {
        depth -= 1;
      }
    };
    (owner as Record<string | symbol, Method>)[name] = wrapped;
    restore.push(() => {
      (owner as Record<string | symbol, Method>)[name] = original;
    });
  };
  for (const name of [
    "replace",
    "replaceAll",
    "match",
    "matchAll",
    "split",
    "search",
    "includes",
    "indexOf",
    "lastIndexOf",
    "toLowerCase",
    "trim",
  ]) {
    wrap(String.prototype, name, `String#${name}`);
  }
  // A slice of the page is a pass only when it copies the page (a parser
  // slices out every token it reads).
  for (const name of ["slice", "substring", "concat"]) {
    wrap(String.prototype, name, `String#${name}`, true);
  }
  wrap(RegExp.prototype, "exec", "RegExp#exec");
  wrap(RegExp.prototype, "test", "RegExp#test");
  wrap(Parser.prototype, "write", "htmlparser2.write");
  wrap(Object.getPrototypeOf(createHash("sha256")) as object, "update", "Hash#update");
  wrap(TextEncoder.prototype, "encode", "TextEncoder#encode");
  wrap(JSON, "stringify", "JSON.stringify", true);
  try {
    await fn();
  } finally {
    for (const r of restore.reverse()) r();
  }
  return counts;
}

describe("complete passes over a page (#1875)", () => {
  it(`stay within the budget of ${PAGE_PASS_BUDGET}`, async () => {
    const paragraph = `<p>${MARKER} A site migration moves URLs, templates and content at once; every redirect has to land.</p>`;
    const body = paragraph.repeat(Math.ceil((PAGE_CHARS * 1.2) / paragraph.length));
    const built = await execute(registry, adapter, SYSTEM, "pages.build_page", {
      page: { slug: `${PFX}-page`, title: `${PFX} page`, templateId, status: "published" },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} Body`,
          description: "Page body text.",
          kind: "content",
          html: '<section class="body">{{{body_html}}}</section>',
          fields: [{ name: "body_html", kind: "richtext", label: "Body" }],
          content: { source: "inline", values: { body_html: body } },
        },
      ],
    });
    if (!built.ok) throw new Error(`build_page: ${JSON.stringify(built.error)}`);

    const root = mkdtempSync(join(tmpdir(), "caelo-page-passes-"));
    try {
      const counts = await countPagePasses(async () => {
        await adapter.withAdminTransaction(SYSTEM, (tx) =>
          generateSite({
            publishAt: new Date().toISOString(),
            tx,
            plugins: localBuildPluginServices,
            target: {
              id: "00000000-0000-0000-0000-0000000000a9",
              name: "dev",
              env: "dev",
              outDir: "out",
              baseUrl: "https://passes.example",
              robotsDefault: "noindex",
            },
            runId: `${PFX}-run`,
            repoRoot: root,
          }),
        );
      });
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      console.log(
        `[t1875] complete passes over a page: ${total} ${JSON.stringify(Object.fromEntries([...counts].sort()))}`,
      );
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThanOrEqual(PAGE_PASS_BUDGET);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
