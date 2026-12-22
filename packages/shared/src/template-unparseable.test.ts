// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 review (CLAUDE.md §2, #1604) — a module template Mustache cannot
 * parse is the site's content: it renders as a loud comment with a render
 * failure, and neither the build nor the reference check stops on it.
 */

import { describe, expect, it } from "bun:test";
import { dispatchedNestedRefs } from "./nested-module-render.js";
import { renderTemplate, TEMPLATE_UNPARSEABLE } from "./template-engine.js";

const card = {
  moduleId: "11111111-1111-4111-8111-111111111111",
  contentInstanceId: "22222222-2222-4222-8222-222222222222",
};

describe("an unparseable template (#1875)", () => {
  it("renders as a caelo:missing comment with a template-unparseable failure", () => {
    const r = renderTemplate({
      html: "<section><h2>{{title}}</h2>{{#open}}<p>never closed</p></section>",
      fields: [{ name: "title", kind: "text" }],
      contentValues: { title: "T" },
    });
    expect(r.html).toBe(`<!-- caelo:missing reason=${TEMPLATE_UNPARSEABLE} -->`);
    const marker = r.missingSlots.find((m) => m.startsWith(`${TEMPLATE_UNPARSEABLE}:`));
    expect(marker).toBeDefined();
    expect(marker).toContain("open");
    expect(r.pluginValues).toBe(false);
  });

  it("an unclosed tag fails the same way", () => {
    const r = renderTemplate({ html: "<p>{{title</p>{{x}}", fields: [] });
    expect(r.missingSlots.some((m) => m.startsWith(`${TEMPLATE_UNPARSEABLE}:`))).toBe(true);
  });

  it("the reference check reads the refs it dispatches instead of throwing", () => {
    const html = "<div>{{#cards}}{{>.}}{{/cards}}{{#broken}}</div>";
    expect(() =>
      dispatchedNestedRefs(html, [{ name: "cards", kind: "module-list" }], { cards: [card] }),
    ).not.toThrow();
    expect(
      dispatchedNestedRefs(html, [{ name: "cards", kind: "module-list" }], { cards: [card] }),
    ).toEqual([{ ...card, field: "cards" }]);
  });
});
