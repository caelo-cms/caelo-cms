// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 — the build reads each page a bounded number of times. Every
 * complete read or copy of a page costs time proportional to the page; a
 * pass added to the build multiplies by 50,000 pages. This test counts them
 * on the Stage's path and fails when the count grows.
 *
 * The build is a staging build (the Stage's), with a theme and an active
 * plugin in a known state the test sets up and restores: the plugin ships a
 * script and a stylesheet (injected into every page), observes page output
 * (every page's facts are delivered) and switches llms.txt on. So what an
 * earlier test left switched on cannot move the count.
 *
 * What counts: a call that takes the whole page (or its whole body, or a
 * text holding either) as its subject or argument — a string method on it
 * (`replace`, `replaceAll`, `match`, `matchAll`, `split`, `search`,
 * `includes`, `indexOf`, `lastIndexOf`, `toLowerCase`, `trim`), a regex
 * run over it (`exec`, `test`), an htmlparser2 write of it, a hash update
 * with it, a `TextEncoder` encode of it — or one whose result is it (a
 * `slice`, `substring` or `concat` that copies it, a `JSON.stringify`
 * holding it). A call made inside a counted call is part of it. Calls
 * count in the build's per-page steps and in its per-build steps after the
 * pages (`batches`, `finish-pages`, `manifests`, `sync-current`); the
 * loading steps before them read no page.
 *
 * What it cannot see: parse5 (it reads a string without calling these
 * methods), `Bun.gzipSync`, native writes, and string concatenation with
 * `+` or a template literal (no call to intercept). A pass of those kinds
 * needs a review, not this count.
 *
 * The budget is the count today: when a change removes passes, lower it;
 * it never rises without a reviewed reason.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { type BuildPluginServices, localBuildPluginServices } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, PhaseTimer } from "@caelo-cms/shared";
import { SQL } from "bun";
import { Parser } from "htmlparser2";
import { storeVerdicts } from "./check-verdicts.js";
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
 * Complete passes over one page in a Stage today (#1875; 78 on main at
 * c4844a3e9). Lower it when a change removes passes; a change that adds
 * one must remove another. CI runs the branch merged with main, so record
 * it on a branch that has main merged in.
 *
 * 71 since #1875 D2 and the #1929 review, counted on a Stage after
 * another (the steady state): the build hashes the page's rich text once to
 * look its stored verdict up (`Hash#update`, counted for Bun's hasher too)
 * instead of parsing it, and the page's body is cut from the template's own
 * structure (`templateBodyRegion`) instead of two regex scans and a copy of
 * the rendered page. The 73 before counted a build whose rich text this test
 * process had just checked when the page was written, so the check's
 * in-process memo answered it; a Stage's own generator process has no such
 * memo and parsed it, six passes more (79).
 *
 * 72 with the third #1929 review: the plugin scripts and data go at the
 * composer's mark of the layout's own body end, and only where every part
 * of the page ends in content there. Inserting the mark is one pass (this
 * page has no module script to share the insertion with), reading each
 * part's end is one stored-verdict lookup (a hash of the module's render),
 * and the search for the page's last `</body>` (two regex scans) became one
 * search for the mark.
 *
 * 59 with #1845 (merged into #1929 at fc59474c9): a Stage no plugin
 * subscribes to has no content feed, so the page-output pass (three
 * hashes, two serialisations, a parse) and the placement stamps it needed
 * (put on in compose, stripped in compose and before the write) are gone.
 *
 * 58 with epic #1893 B (PR #1944): the plugin pass and its bake markers are
 * gone; a page's own marker-shaped comments are neutralised once (one
 * pass), and a page without a page-data region is read for regions neither
 * in its body digest nor in its plugin fingerprint.
 */
const PAGE_PASS_BUDGET = 58;

const PFX = `ppass-${Date.now().toString(36)}`;
/**
 * The build's steps whose calls count: the per-page ones (`timer.measure`
 * in generate.ts) and the per-build ones after the pages (`timer.lap`).
 */
const COUNTED_STEPS: ReadonlySet<string> = new Set([
  "batches",
  "finish-pages",
  "manifests",
  "sync-current",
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

/** The plugin the build runs with, in a known state (no plugin row needed). */
const PLUGIN = "ppass";
const knownPlugin: BuildPluginServices = {
  ...localBuildPluginServices,
  collectBuildAssets: async () => [
    {
      pluginSlug: PLUGIN,
      fileName: "runtime.js",
      kind: "js",
      content: "document.documentElement.dataset.ppass = '1';",
      relPath: `_caelo/plugin/${PLUGIN}/runtime.0f0f0f0f.js`,
      publicPath: `/_caelo/plugin/${PLUGIN}/runtime.0f0f0f0f.js`,
    },
    {
      pluginSlug: PLUGIN,
      fileName: "style.css",
      kind: "css",
      content: ".ppass{color:#123}",
      relPath: `_caelo/plugin/${PLUGIN}/style.0e0e0e0e.css`,
      publicPath: `/_caelo/plugin/${PLUGIN}/style.0e0e0e0e.css`,
    },
  ],
  resolveAgentFiles: async () => ({ llmsTxt: true, llmsTxtBy: [PLUGIN] }),
  hasPageOutputObservers: async () => true,
  pageOutputNeeds: async (_runId, pages) => pages.map((p) => p.pageId),
  observePageOutputs: async () => {},
  finishPageOutput: async () => ({ failed: [] }),
};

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
  // The test's own theme, active: whatever an earlier test left active is
  // switched off and back on after.
  const themes = (await asSystem(
    (tx) => tx`SELECT id::text AS id FROM themes WHERE is_active`,
  )) as unknown as { id: string }[];
  activeThemes = themes.map((t) => t.id);
  await asSystem(async (tx) => {
    await tx`UPDATE themes SET is_active = false WHERE is_active`;
    await tx`INSERT INTO themes (slug, display_name, description, is_active, tokens)
             VALUES (${`${PFX}-theme`}, ${`${PFX} theme`}, 'Pass-count test theme.', true,
                     ${JSON.stringify({ color: { primary: { $type: "color", $value: "#123456" } } })}::jsonb)`;
  });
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
  await asSystem((tx) => tx`DELETE FROM themes WHERE slug = ${`${PFX}-theme`}`);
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
async function countPagePasses(
  fn: () => Promise<void>,
): Promise<{ readonly counts: Map<string, number>; readonly where: readonly string[] }> {
  const counts = new Map<string, number>();
  /** Per counted call, where it was made: printed when the budget is exceeded. */
  const where: string[] = [];
  /** The few frames above a counted call, inside the repository. */
  const callers = (): string =>
    (new Error().stack ?? "")
      .split("\n")
      .filter((l) => l.includes("/src/") && !l.includes("page-passes.integration.test"))
      .slice(0, 3)
      .map((l) =>
        l
          .trim()
          .replace(/^at /, "")
          .replace(/\(.*\/(apps|packages)\//, "($1/"),
      )
      .join(" < ");
  const includes = String.prototype.includes;
  const isPage = (x: unknown): boolean =>
    typeof x === "string" && x.length >= PAGE_CHARS && includes.call(x, MARKER);
  let depth = 0;
  const restore: (() => void)[] = [];
  // The build's current step: the generator awaits each one before the
  // next. Inside `timer.measure` it is that step; between laps the calls
  // wait in `pending` until the lap that ends their step names it.
  let phase: string | null = null;
  let pending = new Map<string, number>();
  let pendingWhere: string[] = [];
  const lapped = (name: string): void => {
    if (COUNTED_STEPS.has(name)) {
      for (const [label, n] of pending) {
        const key = `${name}:${label}`;
        counts.set(key, (counts.get(key) ?? 0) + n);
      }
      for (const w of pendingWhere) where.push(`${name}:${w}`);
    }
    pending = new Map();
    pendingWhere = [];
  };
  const lap = PhaseTimer.prototype.lap;
  PhaseTimer.prototype.lap = function (name) {
    lapped(name);
    return lap.call(this, name);
  } as typeof lap;
  const lapParts = PhaseTimer.prototype.lapParts;
  PhaseTimer.prototype.lapParts = function (parts, rest) {
    lapped(rest);
    return lapParts.call(this, parts, rest);
  } as typeof lapParts;
  restore.push(() => {
    PhaseTimer.prototype.lap = lap;
    PhaseTimer.prototype.lapParts = lapParts;
  });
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
        const hit = copy ? isPage(result) : isPage(this) || args.some(isPage);
        if (hit && phase !== null) {
          const key = `${phase}:${label}`;
          if (COUNTED_STEPS.has(phase)) {
            counts.set(key, (counts.get(key) ?? 0) + 1);
            where.push(`${key} ${callers()}`);
          }
        } else if (hit) {
          pending.set(label, (pending.get(label) ?? 0) + 1);
          pendingWhere.push(`${label} ${callers()}`);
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
  // #1875 D2 — the key of a check's stored verdict (check-verdicts.ts).
  wrap(Bun.CryptoHasher.prototype, "update", "Hash#update");
  wrap(TextEncoder.prototype, "encode", "TextEncoder#encode");
  wrap(JSON, "stringify", "JSON.stringify", true);
  try {
    await fn();
  } finally {
    for (const r of restore.reverse()) r();
  }
  return { counts, where };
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
    // A Stage needs a page at the site's root.
    const home = await execute(registry, adapter, SYSTEM, "pages.set_home_page", {
      pageId: (built.value as { pageId: string }).pageId,
    });
    if (!home.ok) throw new Error(`set_home_page: ${JSON.stringify(home.error)}`);

    const root = mkdtempSync(join(tmpdir(), "caelo-page-passes-"));
    const stage = (runId: string) =>
      adapter.withAdminTransaction(SYSTEM, (tx) =>
        generateSite({
          publishAt: new Date().toISOString(),
          tx,
          plugins: knownPlugin,
          target: {
            id: "00000000-0000-0000-0000-0000000000a9",
            name: "staging",
            env: "staging",
            outDir: "out",
            baseUrl: "https://passes.example",
            robotsDefault: "noindex",
          },
          runId,
          repoRoot: root,
        }),
      );
    try {
      // #1875 D2 — a Stage after another: what the first one checked is
      // stored (check-verdicts.ts), as on every Stage but a site's first.
      const first = await stage(`${PFX}-first`);
      // As the generator does after its build (check-verdicts.ts).
      await storeVerdicts((fn) => adapter.withAdminTransaction(SYSTEM, fn), first.verdicts);
      const { counts, where } = await countPagePasses(async () => {
        await stage(`${PFX}-run`);
      });
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      console.log(
        `[t1875] complete passes over a page: ${total} ${JSON.stringify(Object.fromEntries([...counts].sort()))}`,
      );
      expect(total).toBeGreaterThan(0);
      // Over budget: say where every counted pass was made.
      if (total > PAGE_PASS_BUDGET) console.log(`[t1875] the passes:\n${where.join("\n")}`);
      expect(total).toBeLessThanOrEqual(PAGE_PASS_BUDGET);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
