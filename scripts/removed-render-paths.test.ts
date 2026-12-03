// SPDX-License-Identifier: MPL-2.0

/**
 * #1895 (epic #1893) — the format-1 render paths stay removed. A plugin's
 * data reaches a page as a declared list source over its own tables, shown
 * by a module template, and the plugin-data build re-renders its page-data
 * regions (docs/plugin-page-data.md). Gone with that: the static render
 * (`staticRender`, `metaSignature`, `hasStaticRender`), baked data and its
 * visitor hints, the bake cache (`static_bakes`), the generator's plugin
 * pass and bake regions, `add_plugin_to_page`, and core's comment path
 * (the `comment_archive.*` operations, the `published_comments` projection
 * and the `comment-thread.read` block).
 *
 * This scan fails when one of those names reappears in source (code and
 * JSON under apps/, packages/ and scripts/; migration SQL and Markdown are
 * history and prose). The names that must stay are listed in
 * {@link ALLOWED} with the reason; an allowance whose name no longer occurs
 * in its file fails too, so the list stays the truth.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SELF = "scripts/removed-render-paths.test.ts";

/** Each removed name, as the scan matches it. */
const REMOVED: Readonly<Record<string, RegExp>> = {
  staticRender: /\bstaticRender\b/,
  hasStaticRender: /hasStaticRender/,
  metaSignature: /metaSignature/,
  bakedData: /bakedData/,
  static_bakes: /static_bakes/,
  "visitor-hints": /visitor-hints|visitorHints|visitor_event_watermark/,
  "op-event page hints": /emitPublicPluginOpEvent/,
  "plugin pass": /plugin-pass\b|runPluginRenderPass|BakeStore/,
  "bake regions": /bake-regions|caelo-bake|findBakeRegions|renderPluginOnLiveBuild/,
  add_plugin_to_page: /add_plugin_to_page|addPluginToPage|add-plugin-to-page/,
  "comment_archive.": /comment_archive\./,
  published_comments: /published_comments/,
  "comment-thread": /comment-thread\.|COMMENT_THREAD_BLOCKS|commentArchive/,
  "gateway core operations": /registerGatewayOperations|gateway-ops\b/,
};

type RemovedName = keyof typeof REMOVED;

/** Files that must still name a removed thing, by name, and why. */
const ALLOWED: Readonly<Record<string, Partial<Record<RemovedName, string>>>> = {
  "packages/plugin-sdk/src/index.ts": {
    hasStaticRender: "the manifest refuses the field with its next step (z.never)",
    bakedData: "the manifest refuses the field with its next step (z.never)",
    staticRender: "the hasStaticRender refusal names the definition functions to drop",
    metaSignature: "the hasStaticRender refusal names the definition functions to drop",
  },
  "packages/plugin-sdk/src/removed-render-fields.test.ts": {
    hasStaticRender: "tests that the manifest refuses it, whatever its value",
    bakedData: "tests that the manifest refuses it",
  },
  "packages/plugin-sdk/src/public-run.ts": {
    "comment-thread": "the run schema refuses the removed block with its next step",
  },
  "packages/plugin-sdk/src/public-run-tables.test.ts": {
    "comment-thread": "tests that the run schema refuses the removed block",
  },
  "packages/admin-core/src/ops/plugins/manifest-changes.ts": {
    hasStaticRender:
      "a key of the manifest type (refused), labelled so an older approved manifest's diff names it",
    bakedData:
      "a key of the manifest type (refused), labelled so an older approved manifest's diff names it",
  },
  "packages/admin-core/src/__tests__/external-removed-render-refusal.integration.test.ts": {
    hasStaticRender: "tests that staging and the next load refuse an artifact naming it",
  },
  "packages/shared/src/change-journal.ts": {
    static_bakes: "every cms_admin table is journaled or exempt until a contract release drops it",
  },
  "scripts/query-index-gate/fk-index-lint.ts": {
    static_bakes: "its foreign key's allowlist entry, until a contract release drops the table",
  },
};

const ROOTS = ["apps", "packages", "scripts"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".svelte-kit", "test-results"]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else out.push(path);
  }
  return out;
}

const SCANNED = ROOTS.flatMap((root) => sources(resolve(REPO_ROOT, root)))
  .map((path) => relative(REPO_ROOT, path))
  .filter((path) => /\.(ts|js|mjs|cjs|svelte|json)$/.test(path) && !path.endsWith(".d.ts"))
  .filter((path) => !path.startsWith("packages/migrations/migrations/") && path !== SELF)
  .map((path) => ({ path, text: readFileSync(resolve(REPO_ROOT, path), "utf8") }));

/** Every (file, removed name) the scan finds. */
function hits(): { path: string; name: RemovedName }[] {
  const out: { path: string; name: RemovedName }[] = [];
  for (const { path, text } of SCANNED) {
    for (const [name, re] of Object.entries(REMOVED) as [RemovedName, RegExp][]) {
      if (re.test(text)) out.push({ path, name });
    }
  }
  return out;
}

describe("the format-1 render paths stay removed (#1895)", () => {
  it("scans the real sources", () => {
    expect(SCANNED.length).toBeGreaterThan(2000);
    expect(SCANNED.some((s) => s.path === "packages/plugin-sdk/src/index.ts")).toBe(true);
    expect(SCANNED.some((s) => s.path === "packages/mcp-server/power-catalogue.json")).toBe(true);
  });

  it("names a removed thing only where an allowance says why", () => {
    const found = hits()
      .filter(({ path, name }) => ALLOWED[path]?.[name] === undefined)
      .map(({ path, name }) => `${path}: ${name}`)
      .sort();
    expect(found).toEqual([]);
  });

  it("keeps no allowance whose name is gone from its file", () => {
    const present = new Set(hits().map(({ path, name }) => `${path}: ${name}`));
    const stale = Object.entries(ALLOWED)
      .flatMap(([path, names]) => Object.keys(names).map((name) => `${path}: ${name}`))
      .filter((entry) => !present.has(entry))
      .sort();
    expect(stale).toEqual([]);
  });

  it("recognises the names it guards against", () => {
    const named = (text: string) =>
      (Object.entries(REMOVED) as [RemovedName, RegExp][])
        .filter(([, re]) => re.test(text))
        .map(([name]) => name);
    expect(named("staticRender: async (ctx) => ''")).toEqual(["staticRender"]);
    expect(named("operation === '$staticRender'")).toEqual(["staticRender"]);
    expect(named('ctx.cms.call("comment_archive.list_for_page", {})')).toEqual([
      "comment_archive.",
    ]);
    expect(named('{ action: "block", block: "comment-thread.read" }')).toEqual(["comment-thread"]);
    expect(named("SELECT * FROM published_comments")).toEqual(["published_comments"]);
    // The site importer's prose about a crawled page's comment threads is
    // not the removed block.
    expect(named("comment-thread subtrees the extractor removed")).toEqual([]);
    expect(named("the comment archive")).toEqual([]);
  });
});
