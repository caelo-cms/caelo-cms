// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1886 — a module's words in the browser against its words in the
 * HTML source. Pure: both documents are given as the browser serialises
 * them (rendered-text-capture.ts); the live-browser half is
 * rendered-text-capture.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { findingSchema } from "../checks/findings.js";
import {
  MAX_LISTED_WORDS,
  moduleTextDifferences,
  moduleWords,
  RENDERED_TEXT_RULE_ID,
  renderedTextFindings,
} from "../rendered-text.js";

const BOARD = "11111111-1111-4111-8111-111111111111";
const HEADER = "22222222-2222-4222-8222-222222222222";
const CARD = "33333333-3333-4333-8333-333333333333";
const PAGE = "44444444-4444-4444-8444-444444444444";

const page = (body: string) =>
  `<html><head><title>Board</title><style>.x{}</style></head><body>${body}</body></html>`;

const flaps = (word: string) =>
  [...word]
    .map(
      (c) =>
        `<span class="flap"><span class="top">${c}</span><span class="bottom">${c}</span></span>`,
    )
    .join("");

const SOURCE = page(
  `<header data-caelo-module-id="${HEADER}"><nav><a href="/">Home</a> <a href="/about/">About</a></nav></header>` +
    `<section data-caelo-module-id="${BOARD}"><h2>Departures</h2><table><tbody>` +
    `<tr><td>Sparring session</td><td>B1</td><td>Boarding</td></tr>` +
    `<tr><td>Retainers</td><td>B2</td><td>Gate closed</td></tr>` +
    `</tbody></table></section><p>Outside every module</p>`,
);

describe("moduleWords", () => {
  it("files each word under the innermost module root around it", () => {
    const words = moduleWords(
      page(
        `<div data-caelo-module-id="${BOARD}"><p>Outer words</p>` +
          `<article data-caelo-module-id="${CARD}"><p>Inner card</p></article><p>after</p></div>`,
      ),
    );
    expect([...(words.get(BOARD) ?? [])].sort()).toEqual(["after", "outer", "words"]);
    expect([...(words.get(CARD) ?? [])].sort()).toEqual(["card", "inner"]);
  });

  it("joins inline elements into one word and separates blocks", () => {
    const words = moduleWords(
      page(
        `<div data-caelo-module-id="${BOARD}"><span>Sp</span><b>lit</b><td>SEO</td><td>LANDED</td></div>`,
      ),
    );
    expect([...(words.get(BOARD) ?? [])].sort()).toEqual(["landed", "seo", "split"]);
  });

  it("skips scripts, styles, templates, the head, Web Components and plugin regions", () => {
    const words = moduleWords(
      page(
        `<div data-caelo-module-id="${BOARD}"><p>Kept</p>` +
          `<script>var Hidden = "script";</script><template><p>Template</p></template>` +
          `<site-search><b>Component</b></site-search>` +
          `<div data-caelo-plugin="comments"><p>Plugin</p></div>` +
          `<div data-caelo-deferred="consent-manager"><p>Deferred</p></div></div>`,
      ),
    );
    expect([...(words.get(BOARD) ?? [])]).toEqual(["kept"]);
  });

  it("counts no numbers and no single characters as words, and lower-cases the rest", () => {
    const words = moduleWords(
      page(`<p data-caelo-module-id="${BOARD}">Gate A 2026 EH301 Überblick</p>`),
    );
    expect([...(words.get(BOARD) ?? [])].sort()).toEqual(["eh301", "gate", "überblick"]);
  });
});

describe("moduleTextDifferences", () => {
  it("reports a split-flap rewrite: the letters it doubles and the words it took apart", () => {
    const rendered = SOURCE.replace("<td>Retainers</td>", `<td>${flaps("RETAINERS")}</td>`).replace(
      "<h2>Departures</h2>",
      `<h2>Departures</h2><div><span>Flight</span> <span>Destination</span></div>`,
    );
    expect(moduleTextDifferences(SOURCE, rendered)).toEqual([
      {
        moduleId: BOARD,
        added: ["flight", "destination", "rreettaaiinneerrss"],
        addedCount: 3,
        lost: ["retainers"],
        lostCount: 1,
      },
    ]);
  });

  it("reports rows a script builds from fetched data (#1844)", () => {
    const source = page(
      `<table data-caelo-module-id="${CARD}"><tbody class="pt-body"></tbody></table>`,
    );
    const rendered = source.replace(
      '<tbody class="pt-body"></tbody>',
      '<tbody class="pt-body"><tr><td>Starter plan</td></tr><tr><td>Agency plan</td></tr></tbody>',
    );
    expect(moduleTextDifferences(source, rendered)).toEqual([
      {
        moduleId: CARD,
        added: ["starter", "plan", "agency"],
        addedCount: 3,
        lost: [],
        lostCount: 0,
      },
    ]);
  });

  it("reports nothing for scripts that only show, hide, reorder, clone or count", () => {
    const rendered = SOURCE
      // reordered rows
      .replace(
        "<tr><td>Sparring session</td><td>B1</td><td>Boarding</td></tr><tr><td>Retainers</td><td>B2</td><td>Gate closed</td></tr>",
        '<tr hidden=""><td>Retainers</td><td>B2</td><td>Gate closed</td></tr><tr><td>Sparring session</td><td>B1</td><td>Boarding</td></tr>',
      )
      // a cloned slide, an upper-cased label and a changed counter
      .replace(
        "<h2>Departures</h2>",
        '<h2 class="open">DEPARTURES</h2><h2 aria-hidden="true">Departures</h2><output>42</output>',
      )
      // text outside every module is not module JS's doing
      .replace("<p>Outside every module</p>", "<div>Cookie banner text</div>");
    expect(moduleTextDifferences(SOURCE, rendered)).toEqual([]);
  });

  it("caps the listed words and keeps the counts", () => {
    const many = Array.from(
      { length: 30 },
      (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`,
    );
    const source = page(`<p data-caelo-module-id="${CARD}">Base</p>`);
    const rendered = page(`<p data-caelo-module-id="${CARD}">Base ${many.join(" ")}</p>`);
    const [d] = moduleTextDifferences(source, rendered);
    expect(d?.added).toHaveLength(MAX_LISTED_WORDS);
    expect(d?.addedCount).toBe(30);
  });

  it("ignores a module root whose stamp is not a module id", () => {
    const source = page(`<p data-caelo-module-id="{{id}}">One</p>`);
    expect(moduleTextDifferences(source, page(`<p data-caelo-module-id="{{id}}">Two</p>`))).toEqual(
      [],
    );
  });
});

describe("renderedTextFindings", () => {
  it("files one blocking error per module on the page, named when the audit knows the name", () => {
    const findings = renderedTextFindings(
      PAGE,
      [
        { moduleId: BOARD, added: ["flight"], addedCount: 1, lost: ["retainers"], lostCount: 1 },
        { moduleId: CARD, added: ["starter"], addedCount: 14, lost: [], lostCount: 0 },
      ],
      (id) => (id === BOARD ? "Departure board" : undefined),
    );
    expect(findings.map((f) => [f.ruleId, f.severity, f.pageId, f.fix?.tool])).toEqual([
      [RENDERED_TEXT_RULE_ID, "error", PAGE, "update_modules_many"],
      [RENDERED_TEXT_RULE_ID, "error", PAGE, "update_modules_many"],
    ]);
    expect(findings[0]?.message).toStartWith("Text changed by JavaScript: ");
    expect(findings[0]?.message).toContain(`"Departure board" (${BOARD})`);
    expect(findings[0]?.message).toContain('"flight"');
    expect(findings[0]?.message).toContain('"retainers"');
    expect(findings[1]?.message).toContain(`module ${CARD}`);
    expect(findings[1]?.message).toContain("(+13 more words)");
    expect(findings[1]?.message).not.toContain("no longer reads");
  });
});

describe("renderedTextFindings — message length (Codex on #1914)", () => {
  it("stays within the finding schema with the longest words on both sides and a long name", () => {
    const words = (c: string) =>
      Array.from({ length: MAX_LISTED_WORDS }, (_, i) => `${c.repeat(38)}${i}x`);
    const [finding] = renderedTextFindings(
      PAGE,
      [{ moduleId: BOARD, added: words("a"), addedCount: 400, lost: words("b"), lostCount: 300 }],
      () => "N".repeat(300),
    );
    expect(finding?.message.length).toBeLessThanOrEqual(1000);
    expect(finding?.message).toContain(BOARD);
    expect(() => findingSchema.parse(finding)).not.toThrow();
  });
});
