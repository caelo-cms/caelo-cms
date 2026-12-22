// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (decision 10) — windows over a list (`lists/windows.ts`,
 * docs/lists.md §8 "Windows"): `{{#L.first_N}}` and `{{#L.after_N}}` render
 * their body once, and `{{#L}}` inside iterates only the window. Rendered
 * through the real resolver, like the other list syntax tests.
 */

import { describe, expect, it } from "bun:test";
import { fixtureData, fixtureLinkIndex, LIST, PAGE } from "./lists/list-fixtures.test.js";
import type { PluginSourceEntry } from "./lists/render-data.js";
import { createListRenderContext, type ListPageContext } from "./lists/resolve.js";
import { LIST_WINDOW_MAX, listWindowOf, sectionListName } from "./lists/windows.js";
import {
  fieldPathProblems,
  renderTemplate,
  type TemplateField,
  undeclaredSectionsInMarkup,
} from "./template-engine.js";
import { listRenderCount, moduleValueTags } from "./template-sections.js";

const uuid = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const TEXTS: TemplateField = { name: "bullets", kind: "list", listType: "texts" };
const bullets = (...texts: string[]) =>
  texts.map((text, i) => ({ id: uuid(i + 1), node: "text", values: { text } }));

/** `n` comments of a plugin source, newest first: c1 … cn. */
const comments = (n: number): PluginSourceEntry[] =>
  Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, values: { author: `A${i + 1}` } }));

function ctx(pluginSources: Record<string, readonly PluginSourceEntry[]> = {}): ListPageContext {
  return createListRenderContext(fixtureData(), {
    dormantPluginSources: { ratings_page: "ratings" },
  }).forPage(PAGE.home, { linkResolver: fixtureLinkIndex().forPage(PAGE.home), pluginSources });
}

function render(
  html: string,
  fields: readonly TemplateField[],
  values: Record<string, unknown>,
  lists: ListPageContext,
) {
  return renderTemplate({ html, fields, contentValues: values, lists });
}

/** The comments template's shape: the newest open, the rest in a disclosure. */
const SPLIT =
  "<ol>{{#approved.first_3}}{{#approved}}<li>{{author}}</li>{{/approved}}{{/approved.first_3}}</ol>" +
  "{{#approved.after_3}}<details><summary>{{older}}</summary><ol>{{#approved}}<li>{{author}}</li>{{/approved}}</ol></details>{{/approved.after_3}}";
const OLDER: TemplateField = { name: "older", kind: "text", default: "Older" };

describe("listWindowOf", () => {
  it("reads first_N and after_N of any list name, N from 1 to 999", () => {
    expect(listWindowOf("approved.first_10")).toEqual({
      list: "approved",
      part: "first",
      count: 10,
    });
    expect(listWindowOf("page.terms.tags.after_2")).toEqual({
      list: "page.terms.tags",
      part: "after",
      count: 2,
    });
    expect(listWindowOf(`a.first_${LIST_WINDOW_MAX}`)?.count).toBe(LIST_WINDOW_MAX);
    for (const name of [
      "approved",
      "approved.first_0",
      "approved.after_1000",
      "approved.first_07",
      "approved.last_3",
      "approved.first_",
      "first_3",
    ]) {
      expect(listWindowOf(name)).toBeNull();
    }
    expect(sectionListName("approved.after_3")).toBe("approved");
    expect(sectionListName("approved")).toBe("approved");
  });
});

describe("windows over a plugin source", () => {
  it("shows the first N open and the rest inside the disclosure, each entry once", () => {
    const r = render(SPLIT, [OLDER], {}, ctx({ approved: comments(5) }));
    expect(r.html).toBe(
      "<ol><li>A1</li><li>A2</li><li>A3</li></ol><details><summary>Older</summary><ol><li>A4</li><li>A5</li></ol></details>",
    );
    expect(r.missingSlots).toEqual([]);
  });

  it("renders no disclosure while the list fits the open part, and nothing for an empty list", () => {
    expect(render(SPLIT, [OLDER], {}, ctx({ approved: comments(3) })).html).toBe(
      "<ol><li>A1</li><li>A2</li><li>A3</li></ol>",
    );
    const empty = render(SPLIT, [OLDER], {}, ctx({ approved: [] }));
    expect(empty.html).toBe("<ol></ol>");
    expect(empty.missingSlots).toEqual([]);
  });

  it("an inverted window renders when it holds no entries", () => {
    const html = "{{^approved.after_2}}all shown{{/approved.after_2}}";
    expect(render(html, [], {}, ctx({ approved: comments(2) })).html).toBe("all shown");
    expect(render(html, [], {}, ctx({ approved: comments(3) })).html).toBe("");
  });

  it("counts index, first and last inside the window", () => {
    const html =
      "{{#approved.after_1}}{{#approved}}{{index}}{{#first}}F{{/first}}{{#last}}L{{/last}}{{^last}},{{/last}}{{/approved}}{{/approved.after_1}}";
    expect(render(html, [], {}, ctx({ approved: comments(4) })).html).toBe("0F,1,2L");
  });

  it("a window of a source no running plugin offers stays loud", () => {
    const html =
      "{{#ratings_page.first_2}}{{#ratings_page}}x{{/ratings_page}}{{/ratings_page.first_2}}";
    const r = render(html, [], {}, ctx());
    expect(r.html).toBe(html);
    expect(r.missingSlots).toEqual(["list-source-unavailable:ratings_page plugin=ratings"]);
  });
});

describe("windows over a module list field", () => {
  it("cuts the field's entries and keeps each entry's stamp", () => {
    const r = render(
      "<ul>{{#bullets.first_1}}{{#bullets}}<li>{{text}}</li>{{/bullets}}{{/bullets.first_1}}</ul>{{#bullets.after_1}}<details><ul>{{#bullets}}<li>{{text}}</li>{{/bullets}}</ul></details>{{/bullets.after_1}}",
      [TEXTS],
      { bullets: bullets("Fast", "Safe") },
      ctx(),
    );
    expect(r.html).toBe(
      `<ul><li data-caelo-list-item="local/bullets/${uuid(1)}">Fast</li></ul><details><ul><li data-caelo-list-item="local/bullets/${uuid(2)}">Safe</li></ul></details>`,
    );
    expect(r.missingSlots).toEqual([]);
  });

  it("a window over a field that is no list is read as any dotted section (write refuses it)", () => {
    const r = render(
      "{{#title.first_2}}x{{/title.first_2}}",
      [{ name: "title", kind: "text" }],
      {
        title: "Hi",
      },
      ctx(),
    );
    expect(r.missingSlots).toEqual(["field-not-declared:title.first_2"]);
  });
});

describe("windows over a shared list and an entry's children", () => {
  const MENU: TemplateField = {
    name: "menu",
    kind: "list",
    listType: "menu",
    bind: "shared",
    list: `caelo:list/${LIST.header}`,
  };
  const unstamped = (html: string) => html.replace(/ data-caelo-list-item="[^"]*"/g, "");

  it("cuts a shared list, and a children loop inside the window reads each entry's own children", () => {
    const r = render(
      "{{#menu.first_2}}{{#menu}}[{{label}}]{{/menu}}{{/menu.first_2}}{{#menu.after_2}}<details>{{#menu}}[{{label}}]{{/menu}}</details>{{/menu.after_2}}",
      [MENU],
      {},
      ctx(),
    );
    expect(unstamped(r.html)).toBe("[Home][About]<details>[News]</details>");
    expect(r.missingSlots).toEqual([]);
  });

  it("windows an entry's children inside the entry", () => {
    const r = render(
      "{{#menu}}{{label}}{{#children.first_1}}:{{#children}}{{label}}{{/children}}{{/children.first_1}};{{/menu}}",
      [MENU],
      {},
      ctx(),
    );
    expect(unstamped(r.html)).toBe("Home;About:Team;News;");
  });
});

describe("write-time readers accept a window over a list", () => {
  it("no path problem for a window over a list field or a source; one over a text field", () => {
    expect(fieldPathProblems(SPLIT, [OLDER])).toEqual([]);
    expect(
      fieldPathProblems(
        "{{#bullets.after_2}}{{#bullets}}{{text}}{{/bullets}}{{/bullets.after_2}}",
        [TEXTS],
      ),
    ).toEqual([]);
    expect(
      fieldPathProblems("{{#title.after_2}}x{{/title.after_2}}", [
        { name: "title", kind: "text" },
      ]).map((p) => p.tag),
    ).toEqual(["{{#title.after_2}}"]);
  });

  it("a window's body reads the module's fields; the entries inside stay the list's", () => {
    const tags = moduleValueTags(SPLIT, new Map([["older", { kind: "text" }]]));
    expect(tags.map((t) => t.name)).toEqual(["older"]);
  });

  it("a window over a declared source is no undeclared section", () => {
    const html = `<p title="{{#approved.after_3}}x{{/approved.after_3}}"></p>`;
    expect(undeclaredSectionsInMarkup(html, [], new Set(["approved"]))).toEqual([]);
    expect(undeclaredSectionsInMarkup(html, [], new Set())).toHaveLength(1);
  });
});

describe("listRenderCount", () => {
  const loop = "{{#l}}x{{/l}}";
  it("counts how often an entry of the list is written, windows by what they cover", () => {
    expect(listRenderCount(`${loop}`, "l")).toBe(1);
    expect(listRenderCount(`${loop}${loop}`, "l")).toBe(2);
    expect(
      listRenderCount(
        `{{#l.first_3}}${loop}{{/l.first_3}}{{#l.after_3}}${loop}{{/l.after_3}}`,
        "l",
      ),
    ).toBe(1);
    expect(
      listRenderCount(
        `{{#l.first_5}}${loop}{{/l.first_5}}{{#l.first_3}}${loop}{{/l.first_3}}`,
        "l",
      ),
    ).toBe(2);
    expect(listRenderCount(`{{#l.after_3}}${loop}{{/l.after_3}}${loop}`, "l")).toBe(2);
    // A window inside a window covers the outer one's part only.
    expect(
      listRenderCount(
        `{{#l.after_3}}{{#l.first_2}}${loop}{{/l.first_2}}{{/l.after_3}}{{#l.first_3}}${loop}{{/l.first_3}}`,
        "l",
      ),
    ).toBe(1);
    expect(listRenderCount("{{^l}}none{{/l}}{{#other}}x{{/other}}", "l")).toBe(0);
  });
});
