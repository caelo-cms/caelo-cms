// SPDX-License-Identifier: MPL-2.0

import { describe, expect, test } from "bun:test";
import {
  type LoadedAmong,
  MAX_WORKFLOW_CHIPS,
  NEW_WORKFLOW_DAYS,
  newPluginWorkflows,
  offeredPluginWorkflows,
  pluginWorkflowSuggestions,
  USAGE_BATCH,
} from "./plugin-workflows.js";

const NOW = new Date("2026-12-01T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
/** An activation `days` before NOW, as skills.list reports it. */
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();
const NONE = new Set<string>();

const labels = (s: { label: string }[]) => s.map((x) => x.label);

/** skill slug → plugin slug, as the edit loader builds it from the running plugins. */
const ownedBy = (entries: Record<string, string[]>) =>
  new Map(
    Object.entries(entries).flatMap(([plugin, slugs]) =>
      slugs.map((slug) => [slug, plugin] as const),
    ),
  );

/** A loader that reports these slugs as loaded and records what it was asked. */
function loader(loaded: readonly string[]) {
  const asked: { slugs: string[]; since: string }[] = [];
  const loadedAmong: LoadedAmong = async (slugs, since) => {
    asked.push({ slugs, since });
    return slugs.filter((slug) => loaded.includes(slug));
  };
  return { asked, loadedAmong };
}

describe("plugin workflow chips (#519)", () => {
  test("only a running plugin's skill is offered, never a standalone or inactive one", () => {
    const visible = [
      { slug: "book-authoring", displayName: "Picture books", activatedAt: daysAgo(1) },
      { slug: "standalone", displayName: "Standalone instruction", activatedAt: daysAgo(1) },
      { slug: "never-active", displayName: "Never active", activatedAt: null },
    ];
    const plugins = ownedBy({ books: ["book-authoring", "revoked-guide", "never-active"] });
    expect(pluginWorkflowSuggestions(visible, plugins, NONE, NOW)).toEqual([
      {
        kind: "workflow",
        label: "Picture books",
        message: "Help me with “Picture books”. First ask what I want to achieve.",
      },
    ]);
    expect(pluginWorkflowSuggestions([], plugins, NONE, NOW)).toEqual([]);
    expect(pluginWorkflowSuggestions(visible, new Map(), NONE, NOW)).toEqual([]);
  });

  test(`a plugin active longer than ${NEW_WORKFLOW_DAYS} days offers nothing`, () => {
    const skills = [
      { slug: "fresh", displayName: "Fresh", activatedAt: daysAgo(NEW_WORKFLOW_DAYS - 1) },
      { slug: "edge", displayName: "Edge", activatedAt: daysAgo(NEW_WORKFLOW_DAYS) },
      { slug: "old", displayName: "Old", activatedAt: daysAgo(NEW_WORKFLOW_DAYS + 1) },
      { slug: "ancient", displayName: "Ancient", activatedAt: daysAgo(400) },
    ];
    const plugins = ownedBy({ a: ["fresh"], b: ["edge"], c: ["old"], d: ["ancient"] });
    expect(labels(pluginWorkflowSuggestions(skills, plugins, NONE, NOW))).toEqual([
      "Fresh",
      "Edge",
    ]);
    // The maintainer's site: every plugin long active — a new chat has no chips.
    const longActive = skills.filter((s) => s.slug === "old" || s.slug === "ancient");
    expect(pluginWorkflowSuggestions(longActive, plugins, NONE, NOW)).toEqual([]);
  });

  test("once a chat used any workflow of a plugin, none of its workflows is offered", async () => {
    const skills = [
      { slug: "seo-audit", displayName: "SEO audit", activatedAt: daysAgo(2) },
      { slug: "seo-authors", displayName: "Author pages", activatedAt: daysAgo(2) },
      { slug: "search", displayName: "Site search", activatedAt: daysAgo(5) },
    ];
    const plugins = ownedBy({ seo: ["seo-audit", "seo-authors"], "site-search": ["search"] });
    expect(labels(pluginWorkflowSuggestions(skills, plugins, new Set(["seo"]), NOW))).toEqual([
      "Site search",
    ]);
    const { loadedAmong } = loader(["seo-authors"]);
    expect(labels(await offeredPluginWorkflows(skills, plugins, NOW, loadedAmong))).toEqual([
      "Site search",
    ]);
  });

  test("a load of the plugin's older skill counts too, asked since that skill went active", async () => {
    // A release brought a new skill to a plugin the operator has used for a month.
    const skills = [
      { slug: "forms-new", displayName: "Form reports", activatedAt: daysAgo(1) },
      { slug: "forms-old", displayName: "Forms on pages", activatedAt: daysAgo(30) },
    ];
    const plugins = ownedBy({ forms: ["forms-new", "forms-old"] });
    const used = loader(["forms-old"]);
    expect(await offeredPluginWorkflows(skills, plugins, NOW, used.loadedAmong)).toEqual([]);
    expect(used.asked).toEqual([{ slugs: ["forms-new", "forms-old"], since: daysAgo(30) }]);
    // Never used: the new workflow is offered, the old one is not new.
    const unused = loader([]);
    expect(labels(await offeredPluginWorkflows(skills, plugins, NOW, unused.loadedAmong))).toEqual([
      "Form reports",
    ]);
  });

  test(`at most ${MAX_WORKFLOW_CHIPS} chips, the newest activation first`, async () => {
    // Five skills of one plugin (one activation, one stamp) between an older
    // and a newer plugin — the seo plugin's five skills filled the menu.
    const seo = ["audit", "crawlers", "schema", "authors", "topics"].map((s) => ({
      slug: `seo-${s}`,
      displayName: `SEO ${s}`,
      activatedAt: daysAgo(3),
    }));
    const older = { slug: "comments", displayName: "Comments", activatedAt: daysAgo(10) };
    const newest = { slug: "search", displayName: "Search", activatedAt: daysAgo(0.5) };
    const skills = [older, ...seo, newest];
    const plugins = ownedBy({
      seo: seo.map((s) => s.slug),
      comments: ["comments"],
      "site-search": ["search"],
    });
    const shown = labels(pluginWorkflowSuggestions(skills, plugins, NONE, NOW));
    expect(shown).toEqual(["Search", "SEO audit", "SEO crawlers"]);
    expect(shown).toHaveLength(MAX_WORKFLOW_CHIPS);
    // The newest plugin used: the next ones fill up, still capped.
    const afterSearch = loader(["search"]);
    expect(
      labels(await offeredPluginWorkflows(skills, plugins, NOW, afterSearch.loadedAmong)),
    ).toEqual(["SEO audit", "SEO crawlers", "SEO schema"]);
    // SEO used through one of its workflows: all five go, Comments shows.
    const afterSeo = loader(["search", "seo-topics"]);
    expect(
      labels(await offeredPluginWorkflows(skills, plugins, NOW, afterSeo.loadedAmong)),
    ).toEqual(["Comments"]);
  });

  test("one chip per display name", () => {
    const skills = [
      { slug: "a-guide", displayName: "Guide", activatedAt: daysAgo(1) },
      { slug: "b-guide", displayName: "Guide", activatedAt: daysAgo(2) },
    ];
    const plugins = ownedBy({ a: ["a-guide"], b: ["b-guide"] });
    expect(labels(pluginWorkflowSuggestions(skills, plugins, NONE, NOW))).toEqual(["Guide"]);
    // Plugin a was used: plugin b's skill of that name still offers it.
    expect(labels(pluginWorkflowSuggestions(skills, plugins, new Set(["a"]), NOW))).toEqual([
      "Guide",
    ]);
  });

  test("the usage question covers only plugins with a new workflow", async () => {
    const skills = [
      { slug: "old", displayName: "Old", activatedAt: daysAgo(30) },
      { slug: "mid", displayName: "Mid", activatedAt: daysAgo(5) },
      { slug: "new", displayName: "New", activatedAt: daysAgo(1) },
      { slug: "standalone", displayName: "Standalone", activatedAt: daysAgo(1) },
    ];
    const plugins = ownedBy({ legacy: ["old"], p: ["mid"], q: ["new"] });
    expect(newPluginWorkflows(skills, plugins, NOW).map((s) => s.slug)).toEqual(["new", "mid"]);
    const { asked, loadedAmong } = loader([]);
    await offeredPluginWorkflows(skills, plugins, NOW, loadedAmong);
    expect(asked).toEqual([{ slugs: ["new", "mid"], since: daysAgo(5) }]);
    // Nothing new: no read at all.
    const none = loader([]);
    expect(
      await offeredPluginWorkflows(skills.slice(0, 1), plugins, NOW, none.loadedAmong),
    ).toEqual([]);
    expect(none.asked).toHaveLength(0);
  });

  test("asks in batches, newest first, and skips plugins already known to be used", async () => {
    // One plugin with more skills than one read takes; only its oldest was
    // loaded, which a cut after the first batch would miss.
    const big = Array.from({ length: USAGE_BATCH + 5 }, (_, i) => ({
      slug: `big-${i}`,
      displayName: `Big ${i}`,
      activatedAt: daysAgo(1 + i / 100),
    }));
    const small = { slug: "small", displayName: "Small", activatedAt: daysAgo(4) };
    const skills = [...big, small];
    const plugins = ownedBy({ big: big.map((s) => s.slug), small: ["small"] });
    const oldestBig = big[big.length - 1]?.slug ?? "";
    const { asked, loadedAmong } = loader([oldestBig]);
    expect(labels(await offeredPluginWorkflows(skills, plugins, NOW, loadedAmong))).toEqual([
      "Small",
    ]);
    expect(asked.map((a) => a.slugs.length)).toEqual([USAGE_BATCH, 6]);
    expect(asked[0]?.since).toBe(big[USAGE_BATCH - 1]?.activatedAt);

    // Loaded in the first batch: the rest of that plugin is not asked about.
    const early = loader(["big-0"]);
    expect(labels(await offeredPluginWorkflows(skills, plugins, NOW, early.loadedAmong))).toEqual([
      "Small",
    ]);
    expect(early.asked.map((a) => a.slugs)).toEqual([
      big.slice(0, USAGE_BATCH).map((s) => s.slug),
      ["small"],
    ]);
  });
});
