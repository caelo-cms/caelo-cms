// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin contributions to the Stage audit: each contributing plugin
 * becomes a `plugin.<slug>` site check next to core's, its findings land
 * as `plugin.<slug>/<rule>` through the same runner validation, and a
 * failing plugin fails its check loudly. Since #1843 the check reads the
 * plugin's stored feed findings and makes one whole-site call: never a
 * page call.
 */

import { describe, expect, it } from "bun:test";
import type { PluginAuditFinding } from "@caelo-cms/plugin-sdk";
import type { StagedPage } from "../check.js";
import {
  createFeedAuditCheck,
  type FeedAuditSource,
  fileOnce,
  type PluginAuditAnswer,
  withPluginAuditChecks,
} from "../plugin-findings.js";
import { CheckRegistry } from "../registry.js";
import { MAX_CHECK_CALL_TIMEOUT_MS, MAX_FINDINGS_PER_CALL, runFindingChecks } from "../runner.js";
import { NO_PROBE_BUILD } from "./fixtures/test-checks.js";

const PAGE = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const pages: StagedPage[] = [{ pageId: PAGE, path: "/docs", url: "http://s.test/docs/", html: "" }];

const MISSING: PluginAuditFinding = {
  rule: "translation-missing",
  severity: "error",
  pageId: PAGE,
  message: 'Translation missing: menu entry "Docs" has no German label.',
  fix: { tool: "translate_variant", hint: "translate the entry, then Stage again" },
};

describe("plugin checks on the content feed (#1843)", () => {
  const feedSource = (
    stored: Awaited<ReturnType<FeedAuditSource["storedFindings"]>>,
    site: PluginAuditAnswer,
  ): FeedAuditSource & { calls: { label: string; args: unknown }[] } => {
    const calls: { label: string; args: unknown }[] = [];
    return {
      calls,
      contributors: [{ slug: "seo", feed: true, siteAudit: true }],
      storedFindings: async () => stored,
      call: () => async (args, label) => {
        calls.push({ label, args });
        return site;
      },
      pageUrlStyle: "no-extension",
    };
  };
  const SITE_ONLY = { slug: "seo", feed: false, siteAudit: true };
  const run = async (check: ReturnType<typeof createFeedAuditCheck>) => {
    const registry = new CheckRegistry();
    registry.register(check, { kind: "plugin", slug: "seo" });
    const out = await runFindingChecks(registry.findingChecks(), pages, NO_PROBE_BUILD);
    return { findings: out.findings, failed: out.errors.map((e) => ({ error: e.message })) };
  };

  it("adds one check per contributor next to core's, leaving the base registry untouched", () => {
    const base = new CheckRegistry();
    base.registerLighthouse(async () => {
      throw new Error("not run");
    });
    const of = (slugs: string[]): FeedAuditSource => ({
      contributors: slugs.map((slug) => ({ slug, feed: true, siteAudit: false })),
      storedFindings: async () => ({ state: "ready", findings: [], total: 0 }),
      call: () => async () => ({ findings: [] }),
      pageUrlStyle: "directory",
    });
    expect(withPluginAuditChecks(base, of([]))).toBe(base);
    const extended = withPluginAuditChecks(base, of(["a", "b-plugin"]));
    expect(extended.list().map((e) => [e.id, e.source])).toEqual([
      ["lighthouse", { kind: "core" }],
      ["plugin.a", { kind: "plugin", slug: "a" }],
      ["plugin.b-plugin", { kind: "plugin", slug: "b-plugin" }],
    ]);
    expect(base.list()).toHaveLength(1);
    // A 55-character slug still makes a valid check id.
    expect(() => withPluginAuditChecks(base, of(["x".repeat(55)]))).not.toThrow();
  });

  it("a failing whole-site call, or one past its budget, fails the check loudly", async () => {
    const broken = feedSource({ state: "ready", findings: [], total: 0 }, { findings: [] });
    broken.call = () => async () => {
      throw new Error("storage unreachable");
    };
    expect((await run(createFeedAuditCheck(SITE_ONLY, broken))).failed[0]?.error).toContain(
      "storage unreachable",
    );
    const hung = feedSource({ state: "ready", findings: [], total: 0 }, { findings: [] });
    hung.call = () => () => new Promise<PluginAuditAnswer>(() => {});
    const timedOut = await run(createFeedAuditCheck(SITE_ONLY, { ...hung, callTimeoutMs: 50 }));
    expect(timedOut.failed[0]?.error).toContain('plugin "seo" (site) did not finish within 50 ms');
    // The check as a whole runs under the runner's ceiling, not one call's budget.
    expect(createFeedAuditCheck(SITE_ONLY, hung).timeoutMs).toBe(MAX_CHECK_CALL_TIMEOUT_MS);
  });

  it("files the stored page findings and the one whole-site call, with no page call", async () => {
    const src = feedSource(
      { state: "ready", findings: [{ ...MISSING, pageId: PAGE }], total: 1 },
      { findings: [{ rule: "site-wide", severity: "warning", message: "Site: one." }] },
    );
    const outcome = await run(
      createFeedAuditCheck({ slug: "seo", feed: true, siteAudit: true }, src),
    );
    expect(outcome.failed).toEqual([]);
    expect(outcome.findings.map((f) => f.ruleId).sort()).toEqual([
      "plugin.seo/site-wide",
      "plugin.seo/translation-missing",
    ]);
    // One call, labelled `site`, with the pages and the URL style: never facts.
    expect(src.calls).toEqual([
      {
        label: "site",
        args: { pages: [{ pageId: PAGE, path: "/docs" }], pageUrlStyle: "no-extension" },
      },
    ]);
  });

  it("fails loudly when the stored findings are not complete, and leaves out other builds' pages", async () => {
    const missing = feedSource(
      { state: "missing", message: "seo is re-checking 3 pages as it asked, 1 done: …" },
      { findings: [] },
    );
    const failed = await run(
      createFeedAuditCheck({ slug: "seo", feed: true, siteAudit: false }, missing),
    );
    expect(failed.failed[0]?.error).toContain("seo is re-checking 3 pages");
    const stale = feedSource(
      { state: "ready", findings: [{ ...MISSING, pageId: OTHER }], total: 1 },
      { findings: [] },
    );
    const ok = await run(
      createFeedAuditCheck({ slug: "seo", feed: true, siteAudit: false }, stale),
    );
    expect(ok.failed).toEqual([]);
    expect(ok.findings).toEqual([]);
    expect(stale.calls).toEqual([]);
  });

  it("says what a capped set of stored findings left out", () => {
    const filed = fileOnce("plugin.seo", [MISSING], MAX_FINDINGS_PER_CALL);
    expect(filed.at(-1)?.ruleId).toBe("plugin.seo/limit-reached");
    expect(filed.at(-1)?.message).toContain(`reported ${MAX_FINDINGS_PER_CALL + 1} findings`);
  });
  it("files an identical finding once, and caps a flood with a note", () => {
    const shared: PluginAuditFinding = {
      rule: "hardcoded-language-link",
      severity: "error",
      message: "Hardcoded language link: the footer link English → /en/ is fixed.",
    };
    expect(fileOnce("plugin.international-site", [shared, shared, MISSING])).toHaveLength(2);

    const flood: PluginAuditFinding[] = Array.from(
      { length: MAX_FINDINGS_PER_CALL + 10 },
      (_, i) => ({
        rule: "content-mixed-language",
        severity: i === MAX_FINDINGS_PER_CALL + 9 ? "error" : "warning",
        message: `Untranslated text: example ${i}.`,
      }),
    );
    const filed = fileOnce("plugin.international-site", flood);
    expect(filed).toHaveLength(MAX_FINDINGS_PER_CALL);
    // The error survives the cut; the note says what was left out.
    expect(filed[0]?.severity).toBe("error");
    expect(filed.at(-1)?.ruleId).toBe("plugin.international-site/limit-reached");
  });
});
