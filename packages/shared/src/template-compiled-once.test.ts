// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 — each distinct module template is read once per build: its tags
 * and sections (the section pass) and its Mustache tokens (the parse
 * cache), however many placements render it and with whatever values.
 */

import { describe, expect, it } from "bun:test";
import { fixtureData, PAGE } from "./lists/list-fixtures.test.js";
import { createListRenderContext } from "./lists/resolve.js";
import { renderTemplate } from "./template-engine.js";
import { templateParseCacheStats } from "./template-parse-cache.js";
import { sectionCompileStats } from "./template-sections.js";

const lists = createListRenderContext(fixtureData({})).forPage(PAGE.home, {});

describe("a module template is read once (#1875)", () => {
  it("1,000 placements with different values and list lengths: one compile, one parse per text", () => {
    const html =
      '<section class="once-1875"><h2>{{title}}</h2>{{#show}}<p>{{lead}}</p>{{/show}}<ul>{{#tags}}<li>{{name}}</li>{{/tags}}</ul>{{missing}}</section>';
    const fields = [
      { name: "title", kind: "text" as const },
      { name: "lead", kind: "text" as const },
      { name: "show", kind: "boolean" as const },
      { name: "tags", kind: "list" as const, listType: "tags", bind: "local" as const },
    ];
    const compiled = sectionCompileStats().compilations;
    const parsed = templateParseCacheStats().parses;
    for (let n = 0; n < 1000; n += 1) {
      const tags = Array.from({ length: 3 }, (_, k) => ({
        id: `00000000-0000-4000-8000-0000000009${String(k).padStart(2, "0")}`,
        node: "tag",
        values: { name: `T${n}-${k}`, slug: `t${k}` },
      }));
      const r = renderTemplate({
        html,
        fields,
        contentValues: { title: `Title ${n}`, lead: `Lead ${n}`, show: true, tags },
        lists,
        listHolder: { contentInstanceId: "00000000-0000-4000-8000-000000000999" },
      });
      expect(r.html).toContain(`<h2>Title ${n}</h2><p>Lead ${n}</p>`);
      expect(r.html).toContain(`T${n}-2</li>`);
    }
    expect(sectionCompileStats().compilations - compiled).toBe(1);
    expect(templateParseCacheStats().parses - parsed).toBe(1);
  });
});
