// SPDX-License-Identifier: MPL-2.0

import { describe, expect, test } from "bun:test";
import {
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

describe("plugin workflow chips (#519)", () => {
  test("only a running plugin's skill is offered, never a standalone or inactive one", () => {
    const visible = [
      { slug: "book-authoring", displayName: "Picture books", activatedAt: daysAgo(1) },
      { slug: "standalone", displayName: "Standalone instruction", activatedAt: daysAgo(1) },
      { slug: "never-active", displayName: "Never active", activatedAt: null },
    ];
    const plugins = new Set(["book-authoring", "revoked-guide", "never-active"]);
    expect(pluginWorkflowSuggestions(visible, plugins, NONE, NOW)).toEqual([
      {
        kind: "workflow",
        label: "Picture books",
        message: "Help me with “Picture books”. First ask what I want to achieve.",
      },
    ]);
    expect(pluginWorkflowSuggestions([], plugins, NONE, NOW)).toEqual([]);
    expect(pluginWorkflowSuggestions(visible, new Set(), NONE, NOW)).toEqual([]);
  });

  test(`a plugin active longer than ${NEW_WORKFLOW_DAYS} days offers nothing`, () => {
    const skills = [
      { slug: "fresh", displayName: "Fresh", activatedAt: daysAgo(NEW_WORKFLOW_DAYS - 1) },
      { slug: "edge", displayName: "Edge", activatedAt: daysAgo(NEW_WORKFLOW_DAYS) },
      { slug: "old", displayName: "Old", activatedAt: daysAgo(NEW_WORKFLOW_DAYS + 1) },
      { slug: "ancient", displayName: "Ancient", activatedAt: daysAgo(400) },
    ];
    const plugins = new Set(skills.map((s) => s.slug));
    expect(labels(pluginWorkflowSuggestions(skills, plugins, NONE, NOW))).toEqual([
      "Fresh",
      "Edge",
    ]);
    // The maintainer's site: every plugin long active — a new chat has no chips.
    const longActive = skills.filter((s) => s.slug === "old" || s.slug === "ancient");
    expect(pluginWorkflowSuggestions(longActive, plugins, NONE, NOW)).toEqual([]);
  });

  test("a workflow a chat already used is not offered again", () => {
    const skills = [
      { slug: "seo-audit", displayName: "SEO audit", activatedAt: daysAgo(2) },
      { slug: "seo-authors", displayName: "Author pages", activatedAt: daysAgo(2) },
    ];
    const plugins = new Set(skills.map((s) => s.slug));
    expect(labels(pluginWorkflowSuggestions(skills, plugins, new Set(["seo-audit"]), NOW))).toEqual(
      ["Author pages"],
    );
    expect(
      pluginWorkflowSuggestions(skills, plugins, new Set(["seo-audit", "seo-authors"]), NOW),
    ).toEqual([]);
  });

  test(`at most ${MAX_WORKFLOW_CHIPS} chips, the newest activation first`, () => {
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
    const plugins = new Set(skills.map((s) => s.slug));
    const shown = labels(pluginWorkflowSuggestions(skills, plugins, NONE, NOW));
    expect(shown).toEqual(["Search", "SEO audit", "SEO crawlers"]);
    expect(shown).toHaveLength(MAX_WORKFLOW_CHIPS);
    // Used ones make room for the next newest, still capped.
    const afterUse = pluginWorkflowSuggestions(
      skills,
      plugins,
      new Set(["search", "seo-audit", "seo-crawlers", "seo-schema"]),
      NOW,
    );
    expect(labels(afterUse)).toEqual(["SEO authors", "SEO topics", "Comments"]);
  });

  test("one chip per display name", () => {
    const skills = [
      { slug: "a-guide", displayName: "Guide", activatedAt: daysAgo(1) },
      { slug: "b-guide", displayName: "Guide", activatedAt: daysAgo(2) },
    ];
    const plugins = new Set(skills.map((s) => s.slug));
    expect(labels(pluginWorkflowSuggestions(skills, plugins, NONE, NOW))).toEqual(["Guide"]);
    // The newer one was used: the other skill of that name still offers it.
    expect(labels(pluginWorkflowSuggestions(skills, plugins, new Set(["a-guide"]), NOW))).toEqual([
      "Guide",
    ]);
  });

  test("the usage question covers only the new workflows, newest first", () => {
    const skills = [
      { slug: "old", displayName: "Old", activatedAt: daysAgo(30) },
      { slug: "mid", displayName: "Mid", activatedAt: daysAgo(5) },
      { slug: "new", displayName: "New", activatedAt: daysAgo(1) },
      { slug: "standalone", displayName: "Standalone", activatedAt: daysAgo(1) },
    ];
    const plugins = new Set(["old", "mid", "new"]);
    const fresh = newPluginWorkflows(skills, plugins, NOW);
    expect(fresh.map((s) => s.slug)).toEqual(["new", "mid"]);
    // The caller asks about loads since the oldest of them went active.
    expect(fresh.at(-1)?.activatedAt).toBe(daysAgo(5));
  });

  test("asks about usage in batches, newest first, until three unused are found", async () => {
    // More new workflows than one usage read takes, the newest batch all used.
    const count = USAGE_BATCH + 5;
    const skills = Array.from({ length: count }, (_, i) => ({
      slug: `w-${i}`,
      displayName: `Workflow ${i}`,
      // i = 0 is the newest.
      activatedAt: daysAgo(1 + i / 100),
    }));
    const plugins = new Set(skills.map((s) => s.slug));
    const asked: { slugs: string[]; since: string }[] = [];
    const usedNewest = new Set(skills.slice(0, USAGE_BATCH).map((s) => s.slug));
    const shown = await offeredPluginWorkflows(skills, plugins, NOW, async (slugs, since) => {
      asked.push({ slugs, since });
      return slugs.filter((slug) => usedNewest.has(slug));
    });
    expect(labels(shown)).toEqual([
      `Workflow ${USAGE_BATCH}`,
      `Workflow ${USAGE_BATCH + 1}`,
      `Workflow ${USAGE_BATCH + 2}`,
    ]);
    expect(asked.map((a) => a.slugs.length)).toEqual([USAGE_BATCH, 5]);
    // Each batch asks since its own oldest workflow went active.
    expect(asked[0]?.since).toBe(skills[USAGE_BATCH - 1]?.activatedAt);

    // The common case: three unused in the first batch, one read.
    asked.length = 0;
    const first = await offeredPluginWorkflows(skills, plugins, NOW, async (slugs, since) => {
      asked.push({ slugs, since });
      return [];
    });
    expect(labels(first)).toEqual(["Workflow 0", "Workflow 1", "Workflow 2"]);
    expect(asked).toHaveLength(1);

    // Nothing new: no read at all.
    asked.length = 0;
    expect(
      await offeredPluginWorkflows([], plugins, NOW, async (slugs, since) => {
        asked.push({ slugs, since });
        return [];
      }),
    ).toEqual([]);
    expect(asked).toHaveLength(0);
  });
});
