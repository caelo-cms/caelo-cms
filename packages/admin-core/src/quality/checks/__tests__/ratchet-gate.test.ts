// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  formatCheckNotes,
  formatCheckProblem,
  formatChecksSummary,
} from "../../../ai/tools/quality-check-format.js";
import { measuredCheckIdsFor } from "../../../ops/quality/record-checks.js";
import { chatFeedbackFor } from "../../chat-feedback.js";
import { CURRENT_GATE_RULES, checkKey, decideGate, type GateAudit } from "../../gate.js";
import { groupOpenProblems } from "../../problem-groups.js";
import { type CheckRuleProblem, evaluateCheckFindings, tightenedAcceptances } from "../evaluate.js";
import type { Finding } from "../findings.js";

const P = "00000000-0000-4000-8000-000000000001";

function err(ruleId: string, message = "Missing alt: img 1"): Finding {
  return {
    ruleId,
    severity: "error",
    pageId: P,
    message,
    fix: { tool: "set_media_alt_many", hint: "describe it" },
  };
}

describe("evaluateCheckFindings (the per-rule ratchet)", () => {
  it("every error counts without an acceptance; warnings and info never do", () => {
    const problems = evaluateCheckFindings(
      [err("img/alt"), err("img/alt"), { ...err("img/size"), severity: "warning" }],
      new Map(),
    );
    expect(problems).toEqual([
      expect.objectContaining({
        kind: "check_rule",
        checkId: "img",
        ruleId: "img/alt",
        count: 2,
        allowed: 0,
      }),
    ]);
    expect(problems[0]?.findings[0]?.fix?.tool).toBe("set_media_alt_many");
  });

  // #727 — accepted rules stay recorded as problems (with the count the
  // acceptance allowed, for the record); the gate applies the live
  // acceptance, so a revoke blocks again at once.
  it("records an accepted rule as a problem with its allowed count", () => {
    expect(
      evaluateCheckFindings([err("img/alt"), err("img/alt")], new Map([["img/alt", 2]])),
    ).toEqual([expect.objectContaining({ ruleId: "img/alt", count: 2, allowed: 2 })]);
    const over = evaluateCheckFindings(
      [err("img/alt"), err("img/alt"), err("img/alt")],
      new Map([["img/alt", 2]]),
    );
    expect(over[0]).toMatchObject({ count: 3, allowed: 2 });
  });

  it("keeps at most five example findings per problem", () => {
    const many = Array.from({ length: 9 }, (_, i) => err("img/alt", `Missing alt: ${i}`));
    expect(evaluateCheckFindings(many, new Map())[0]?.findings).toHaveLength(5);
  });

  it("tightens acceptances to what was measured — only for checks that measured", () => {
    const accepted = new Map([
      ["img/alt", 3],
      ["img/size", 2],
      ["broken/x", 4],
    ]);
    const next = tightenedAcceptances(accepted, [err("img/alt")], new Set(["img"]));
    expect([...next]).toEqual([
      ["img/alt", 1],
      ["img/size", 0],
    ]);
  });

  it("a page whose rendered text could not be read moves no structure acceptance (#1886)", () => {
    const pageId = "00000000-0000-4000-8000-000000001886";
    const checks = {
      ran: [
        {
          id: "structure",
          title: "Structure",
          scope: "site" as const,
          source: { kind: "core" as const },
        },
      ],
      pages: [{ pageId, url: "https://s.test/" }],
      findings: [],
      errors: [
        {
          checkId: "structure",
          pageId,
          code: "rendered-text-unread",
          message: "the text of https://s.test/ after its scripts ran could not be read: timeout",
        },
      ],
    };
    const measured = measuredCheckIdsFor(checks, pageId);
    expect(measured.has("structure")).toBe(false);
    const next = tightenedAcceptances(
      new Map([["structure/rendered-text-differs", 1]]),
      [],
      measured,
    );
    expect([...next]).toEqual([]);
  });

  describe("#1885 review — what a check that did not see every page measured", () => {
    const Q = "00000000-0000-4000-8000-000000001885";
    const ran = [
      { id: "links", title: "Links", scope: "site" as const, source: { kind: "core" as const } },
      { id: "jsonld", title: "JSON-LD", scope: "page" as const, source: { kind: "core" as const } },
    ];

    it("a check whose facts step threw measured nothing, on no page and not site-wide", () => {
      const checks = {
        ran,
        pages: [
          { pageId: P, url: "https://s.test/" },
          { pageId: Q, url: "https://s.test/q/" },
        ],
        findings: [],
        errors: [
          // run-staged.ts: the error of a facts step names no page.
          { checkId: "links", code: "check-failed", message: "check 'links' on /q/ failed: boom" },
        ],
      };
      for (const at of [P, Q, null])
        expect(measuredCheckIdsFor(checks, at).has("links")).toBe(false);
      expect(measuredCheckIdsFor(checks, P).has("jsonld")).toBe(true);
    });

    it("a page not read leaves a check across pages unmeasured everywhere", () => {
      const checks = {
        ran,
        pages: [{ pageId: P, url: "https://s.test/" }],
        findings: [],
        errors: [
          { checkId: null, code: "page-fetch-deadline", message: "1 of 2 pages were not fetched" },
        ],
      };
      expect([...measuredCheckIdsFor(checks, P)]).toEqual(["jsonld"]);
      expect([...measuredCheckIdsFor(checks, null)]).toEqual([]);
    });
  });

  it("leaves a rule its check did not measure here alone (#1886: a browser-measured rule)", () => {
    const accepted = new Map([
      ["structure/rendered-text-differs", 2],
      ["structure/js-rendered-content", 1],
    ]);
    const next = tightenedAcceptances(
      accepted,
      [],
      new Set(["structure"]),
      new Set(["structure/rendered-text-differs"]),
    );
    expect([...next]).toEqual([["structure/js-rendered-content", 0]]);
  });
});

describe("the gate with page-check problems", () => {
  const problem: CheckRuleProblem = {
    kind: "check_rule",
    checkId: "img",
    ruleId: "img/alt",
    count: 2,
    allowed: 0,
    findings: [{ message: "Missing alt: logo" }],
  };
  const audit: GateAudit = {
    id: "a1",
    gateRules: CURRENT_GATE_RULES,
    status: "problems",
    errorCode: null,
    errorMessage: null,
    publishOverride: null,
    pages: [
      {
        pageId: P,
        pagePath: "/team",
        pageUrl: "https://staging.example.test/team",
        problems: [problem],
      },
    ],
    siteProblems: [{ ...problem, ruleId: "robots/blocked", checkId: "robots", count: 1 }],
  };
  const none = {
    findings: new Map<string, number | null>(),
    scores: new Map<string, number>(),
    resources: new Map<string, number>(),
  };

  it("blocks on page and site-wide problems, naming both", () => {
    const d = decideGate(audit, { ...none, checks: new Map() });
    expect(d).toMatchObject({ open: false, state: "problems" });
    expect(d.openProblems.map((p) => p.pageId)).toEqual([P, null]);
    expect(d.message).toContain("/team: img/alt (2×)");
    expect(d.message).toContain("site-wide: robots/blocked (1×)");
  });

  it("acceptances count per page/site and only up to their count", () => {
    const partial = decideGate(audit, {
      ...none,
      checks: new Map([
        [checkKey(P, "img/alt"), 1],
        [checkKey(null, "robots/blocked"), 1],
      ]),
    });
    expect(partial.openProblems.map((p) => p.pagePath)).toEqual(["/team"]);
    const all = decideGate(audit, {
      ...none,
      checks: new Map([
        [checkKey(P, "img/alt"), 2],
        [checkKey(null, "robots/blocked"), 1],
      ]),
    });
    expect(all).toMatchObject({ open: true, state: "accepted" });
    // A site-wide acceptance never covers a page, nor the other way round.
    const crossed = decideGate(audit, {
      ...none,
      checks: new Map([
        [checkKey(null, "img/alt"), 9],
        [checkKey(P, "robots/blocked"), 9],
      ]),
    });
    expect(crossed.openProblems).toHaveLength(2);
  });

  it("the chat and the AI get labels, counts and the fix hint", () => {
    expect(groupOpenProblems([{ pageId: P, pagePath: "/team", problem }])[0]).toMatchObject({
      key: "img/alt",
      title: "Missing alt",
      pages: [{ pagePath: "/team", detail: "2×" }],
    });
    const lines = formatCheckProblem({
      ...problem,
      allowed: 1,
      findings: [
        { message: "Missing alt: logo", fix: { tool: "set_media_alt_many", hint: "describe" } },
      ],
    });
    expect(lines[0]).toBe("- PROBLEM page check `img/alt` — 2 error(s)");
    expect(formatCheckProblem(problem, true)[0]).toContain("ACCEPTED by an editor (does not block");
    expect(lines).toContain("  - … and 1 more of this rule");
    expect(lines).toContain("  fix: `set_media_alt_many` — describe");
    expect(formatCheckNotes([{ ...err("img/size"), severity: "info" }])[0]).toContain(
      "hint `img/size` (does not block)",
    );
    const summary = formatChecksSummary({
      ran: [{ id: "img", title: "Images", scope: "page", source: { kind: "core" } }],
      pagesChecked: 4,
      findingCounts: { error: 2, warning: 0, info: 0 },
      siteFindings: [],
      siteProblems: [],
      errors: [{ checkId: null, code: "page-status", message: "staging answered 404 for /x" }],
    });
    expect(summary[0]).toContain("img — 4 page(s) read; 2 error(s)");
    expect(summary[1]).toBe("- CHECK FAILED: staging answered 404 for /x");
  });

  it("names a rendered check apart, never as a check of every page", () => {
    const summary = formatChecksSummary({
      ran: [
        { id: "img", title: "Images", scope: "page", source: { kind: "core" } },
        {
          id: "layout",
          title: "Layout",
          scope: "rendered",
          source: { kind: "core" },
          pageIds: [P],
        },
      ],
      pagesChecked: 4,
      findingCounts: { error: 0, warning: 0, info: 0 },
      siteFindings: [],
      siteProblems: [],
      errors: [],
    });
    expect(summary[0]).toContain("page checks (every page, every Stage): img — 4 page(s) read");
    expect(summary[1]).toBe(
      "rendered checks (on the pages Lighthouse audited, at 412 and 1280px): layout",
    );
  });

  it("says no page check is installed instead of reporting 0 pages read", () => {
    const [line] = formatChecksSummary({
      ran: [],
      pagesChecked: 0,
      findingCounts: { error: 0, warning: 0, info: 0 },
      siteFindings: [],
      siteProblems: [],
      errors: [],
    });
    expect(line).toContain("none installed");
    expect(line).not.toContain("page(s) read");
  });

  it("a passed Stage without Lighthouse says so in the chat", () => {
    const base = {
      status: "passed" as const,
      fixRound: 0,
      groups: [],
      stagedBy: null,
      errorCode: null,
      errorMessage: null,
      skippedBecause: ["field values: hero"],
      fixChain: null,
    };
    expect(chatFeedbackFor({ ...base, lighthouse: false })?.text).toContain(
      "page checks on every page; no Lighthouse audit needed: field values: hero",
    );
    expect(chatFeedbackFor({ ...base, lighthouse: true })?.text).toContain(
      "Lighthouse: Performance",
    );
  });
});
