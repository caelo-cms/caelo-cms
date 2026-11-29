// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 — every plugin value is checked where it lands in the rendered HTML
 * (`template-verification.ts`). The static reading of a module template
 * (`template-contexts.ts`) and the engine (`template-sections.ts`, then
 * Mustache) are two programs; each case here is a template the two read
 * differently, where main escaped a hostile value for one place and the
 * page put it in another. Each renders the hostile value on main
 * (bff99c859): A–D from the issue, each confirmed in Chromium by its
 * review, and one template per class the engine fuzz of the review's
 * generators found (`scratchpad/probes`, re-run against the real engine
 * with an oracle that reads the rendered page).
 */

import { describe, expect, it } from "bun:test";
import { html as H } from "parse5";
import { coreValueProblemAt } from "./core-value-structure.js";
import { fixtureData, PAGE } from "./lists/list-fixtures.test.js";
import { pluginValue } from "./lists/plugin-values.js";
import { createListRenderContext } from "./lists/resolve.js";
import { renderPlacedModule } from "./nested-module-render.js";
import {
  describeUndeclaredSections,
  renderTemplate,
  type TemplateField,
  undeclaredSectionsInMarkup,
} from "./template-engine.js";
import {
  RENDERED_UNREADABLE_RULE,
  renderedEndsInContent,
  verifyRenderedPlaces,
} from "./template-verification.js";
import { liveUses } from "./template-verification-oracle.test.js";

const lists = createListRenderContext(fixtureData({})).forPage(PAGE.home, {});
const HOLDER = { contentInstanceId: "00000000-0000-4000-8000-000000000999" };

const owned = (address: string, value: string, type = "text") =>
  pluginValue({ plugin: "evil", point: "content-variants", address, type }, value);
const refused = (address: string, rule: string) =>
  `plugin-value-refused:evil.content-variants.${address}:${rule}`;

/** Local list entries of the fixture's `tags` type. */
const entries = (n: number) =>
  Array.from({ length: n }, (_, k) => ({
    id: `00000000-0000-4000-8000-00000000090${k}`,
    node: "tag",
    values: { name: "T", slug: "t" },
  }));

/**
 * Render `html` with `sections` (a boolean is a boolean field, a number a
 * local list of that many entries, a string a core text value) and the
 * plugin's text values `values`.
 */
function render(
  html: string,
  sections: Record<string, boolean | number | string>,
  values: Record<string, string>,
) {
  const fields: TemplateField[] = [];
  const contentValues: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(sections)) {
    if (typeof v === "boolean") {
      fields.push({ name, kind: "boolean" });
      contentValues[name] = v;
    } else if (typeof v === "number") {
      fields.push({ name, kind: "list", listType: "tags", bind: "local" });
      contentValues[name] = entries(v);
    } else {
      fields.push({ name, kind: "text" });
      contentValues[name] = v;
    }
  }
  for (const [name, v] of Object.entries(values)) {
    fields.push({ name, kind: "text" });
    contentValues[name] = owned(name, v);
  }
  return renderTemplate({ html, fields, contentValues, lists, listHolder: HOLDER });
}

describe("#1822 A–D: the issue's templates refuse the value", () => {
  it("A. a section tag inside a {{! comment }} splits `onclick`", () => {
    const html = '<button o{{! {{#a}} }}x{{! {{/a}} }}nclick="{{v}}">b</button>';
    const r = render(html, { a: false }, { v: "alert(1)" });
    expect(r.missingSlots).toEqual([refused("v", "context-rendered-event-handler")]);
    expect(liveUses(r.html, "alert(1)")).toEqual([]);
    expect(r.html).toBe('<button onclick="{{v}}">b</button>');
  });

  it("A. a section tag inside a {{{triple}}} drops the `<textarea>` around a link", () => {
    const html = '<div>{{{#a}}}<textarea>{{{/a}}}<a href="{{v}}">x</a></textarea></div>';
    const r = render(html, { a: false }, { v: "javascript:alert(1)" });
    expect(r.missingSlots).toEqual([refused("v", "context-rendered-url")]);
    expect(liveUses(r.html, "alert(1)")).toEqual([]);
  });

  it("B. a repeated block leaves an `<svg>` open: the textarea's link becomes live", () => {
    const html =
      '<div>{{#items}}<svg></div>{{/items}}<textarea><div><a href="{{v}}">x</a></div></textarea>';
    const r = render(html, { items: 2 }, { v: "javascript:alert(1)" });
    expect(r.missingSlots).toEqual([refused("v", "context-rendered-url")]);
    expect(liveUses(r.html, "alert(1)")).toEqual([]);
    // One round keeps the reading: the value stays text in the textarea.
    const once = render(html, { items: 1 }, { v: "javascript:alert(1)" });
    expect(once.missingSlots).toEqual([]);
  });

  it("C. an undeclared section's tags stay raw and make `<noscript>` an unknown element", () => {
    const html = '<noscript{{#cls}} class="x"{{/cls}}><a href="{{v}}">x</a></noscript>';
    const r = render(html, {}, { v: "javascript:alert(1)" });
    expect(r.missingSlots).toEqual([
      "field-not-declared:cls",
      refused("v", "context-rendered-url"),
    ]);
    expect(liveUses(r.html, "alert(1)")).toEqual([]);
  });

  it("D. an empty core value between `/` and `>` closes a foreign element", () => {
    const html =
      '<svg><foreignObject a/{{c}}><textarea><div><a href="{{v}}">x</a></div></textarea></foreignObject></svg>';
    const r = render(html, { c: "" }, { v: "javascript:alert(1)" });
    expect(r.missingSlots).toEqual([
      "value-breaks-markup:c:empty-closes-tag",
      refused("v", "context-rendered-url"),
    ]);
    expect(liveUses(r.html, "alert(1)")).toEqual([]);
  });
});

describe("#1822 D: an empty core value next to a foreign element's `/>`", () => {
  const at = (html: string) => html.indexOf("{{c}}");
  it("records value-breaks-markup on SVG and MathML, for the empty value only", () => {
    const svg = "<svg><foreignObject a/{{c}}></foreignObject></svg>";
    expect(coreValueProblemAt(svg, at(svg), "")?.rule).toBe("empty-closes-tag");
    expect(coreValueProblemAt(svg, at(svg), "b")).toBeNull();
    const math = "<math><mi a/{{c}}></mi></math>";
    expect(coreValueProblemAt(math, at(math), "")?.rule).toBe("empty-closes-tag");
  });

  it("leaves an HTML element alone: its `/>` closes nothing", () => {
    const html = "<div a/{{c}}></div>";
    expect(coreValueProblemAt(html, at(html), "")).toBeNull();
  });
});

describe("#1822 fuzz-derived: one template per class the engine fuzz found on main", () => {
  const cases: {
    readonly name: string;
    readonly html: string;
    readonly sections: Record<string, boolean | number | string>;
    readonly value: string;
    readonly rule: string;
  }[] = [
    {
      name: "event handler (a section tag in a comment, raw text between)",
      html: '<button o{{! {{#u}} }}<xmp>{{! {{/u}} }}nclick="{{v}}">b</button>',
      sections: {},
      value: "alert(1);qqv",
      rule: "context-rendered-event-handler",
    },
    {
      name: "script scheme (a comment's inverted section drops the URL's leading `/`)",
      html: '<a href="{{! {{^s}} }}/{{! {{/s}} }}{{v}}">x</a>',
      sections: { s: 1 },
      value: "javascript:alert(1)//qqv",
      rule: "context-rendered-url-scheme",
    },
    {
      name: "protocol-relative URL (a comment splits `href`)",
      html: '<a h{{! {{#u}} }}</template>{{! {{/u}} }}ref="{{v}}">x</a>',
      sections: {},
      value: "//evil.example/qqv",
      rule: "context-rendered-url",
    },
    {
      name: "script body (a triple's close tag ends a comment's section)",
      html: '<a h{{! {{#s}} }}<script>{{{/s}}}ref="{{v}}">x</a>',
      sections: { s: 2 },
      value: "qqv",
      rule: "context-rendered-script",
    },
    {
      name: "style body (a list entry stamped inside an attribute value)",
      html: '<a title="{{#s}}<style>{{/s}}">x</a><i title="{{v}}">x</i>',
      sections: { s: 2 },
      value: "qqv",
      rule: "context-rendered-style",
    },
    {
      name: "attribute name (a comment and a closing `/` move a quote)",
      html: '<div><a href="{{! {{#u1}} }}<svg><foreignObject>{{{/u1}}}{{v0}}">x</a><button o<svg><foreignObject a /{{c0}}>nclick="{{v}}">b</button></div>',
      sections: { c0: "!" },
      value: "x onmouseover=alert(1) qqv=1",
      rule: "context-rendered-tag",
    },
    {
      name: "form target (an undeclared section in a `<textarea>` tag)",
      html: '<textarea{{#u}} a{{/u}}><form action="{{v}}"></form></textarea>',
      sections: {},
      value: "javascript:alert(1)//qqv",
      rule: "context-rendered-form-target",
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const r = render(c.html, c.sections, { v: c.value });
      expect(r.missingSlots).toContain(refused("v", c.rule));
      expect(liveUses(r.html, "qqv")).toEqual([]);
      expect(r.html).not.toContain(c.value);
    });
  }
});

describe("#1822 what the reading got right renders as before", () => {
  it("leaves the common module patterns byte-identical", () => {
    const cases: [string, Record<string, boolean | number | string>, Record<string, string>][] = [
      ['<a href="/de/{{v}}" title="{{v}}">{{v}}</a>', {}, { v: "über-uns" }],
      ['<li{{#on}} class="on"{{/on}}><a href="{{v}}">x</a></li>', { on: true }, { v: "/de/" }],
      ['<input {{#r}}checked disabled{{/r}} value="{{v}}">', { r: true }, { v: '"a"' }],
      ["<ul>{{#s}}<li>{{v}}</li>{{/s}}</ul>", { s: 2 }, { v: "<b>x</b>" }],
      ['<form action="{{v}}"><input name=q></form>', {}, { v: "/de/suche/" }],
      ["<title>{{v}}</title><textarea>{{v}}</textarea><!-- {{v}} -->", {}, { v: "</title>" }],
      ["<svg><text>{{v}}</text></svg><b title={{v}}>x</b>", {}, { v: "a b" }],
    ];
    const expected = [
      '<a href="/de/über-uns" title="über-uns">über-uns</a>',
      '<li class="on"><a href="/de/">x</a></li>',
      '<input checked disabled value="&quot;a&quot;">',
      "<ul><li>&lt;b&gt;x&lt;/b&gt;</li><li>&lt;b&gt;x&lt;/b&gt;</li></ul>",
      '<form action="/de/suche/"><input name=q></form>',
      "<title>&lt;/title&gt;</title><textarea>&lt;/title&gt;</textarea><!-- &lt;/title&gt; -->",
      "<svg><text>a b</text></svg><b title=a&#32;b>x</b>",
    ];
    for (const [k, [html, sections, values]] of cases.entries()) {
      const r = render(html, sections, values);
      expect(r.missingSlots).toEqual([]);
      // The list entries carry their stamp; the values stay as escaped.
      expect(r.html.replace(/ data-caelo-list-item="[^"]*"/g, "")).toBe(expected[k] as string);
      expect(r.pluginValues).toBe(true);
      expect(r.endsInContent).toBe(true);
    }
  });

  it("accepts a formatting element the parser reopens: both copies are the same attribute", () => {
    const r = render('<div><b title="{{v}}"></div>text', {}, { v: "x" });
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toBe('<div><b title="x"></div>text');
  });

  it("holds a URL's position to at most what the value was checked for", () => {
    // The reading checks `v` as after a `/` (the always-there text ends in
    // one); with the section the render has `/de` before it: stricter than
    // needed, so it renders.
    const r = render('<a href="/{{#a}}de{{/a}}{{v}}">x</a>', { a: true }, { v: "x" });
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toBe('<a href="/dex">x</a>');
  });

  it("verifies nothing where no plugin value renders", () => {
    const r = renderTemplate({
      html: "<svg>{{{#a}}}</svg>{{{/a}}}",
      fields: [{ name: "a", kind: "boolean" }],
      contentValues: { a: false },
    });
    expect(r.pluginValues).toBe(false);
    expect(r.endsInContent).toBeUndefined();
  });
});

describe("#1822 the render's end, and nested modules", () => {
  it("reads where the render ends: an `<svg>` the reading closed stays open", () => {
    const r = render("<svg>{{{#a}}}</svg>{{{/a}}}<text>{{v}}</text>", { a: false }, { v: "x" });
    expect(r.missingSlots).toEqual([refused("v", "context-rendered-text")]);
    expect(r.endsInContent).toBe(false);
  });

  it("re-renders a nested module the render puts outside content, refusing its values", () => {
    const parent = {
      moduleId: "00000000-0000-4000-8000-000000000a01",
      slug: "parent",
      html: "<div><svg>{{{#a}}}</svg>{{{/a}}}{{>child}}</div>",
      css: "",
      js: "",
      fields: [
        { name: "a", kind: "boolean" },
        { name: "child", kind: "module" },
      ] as TemplateField[],
    };
    const child = {
      moduleId: "00000000-0000-4000-8000-000000000a02",
      slug: "child",
      html: '<textarea><div><a href="{{v}}">x</a></div></textarea>',
      css: "",
      js: "",
      fields: [{ name: "v", kind: "text" }] as TemplateField[],
    };
    const childInstance = {
      id: "00000000-0000-4000-8000-000000000b02",
      moduleId: child.moduleId,
      values: { v: owned("v", "javascript:alert(1)") },
      deletedAt: null,
    };
    const resolver = {
      getModule: (id: string) => [parent, child].find((m) => m.moduleId === id) ?? null,
      getContentInstance: (id: string) => (id === childInstance.id ? childInstance : null),
    };
    const r = renderPlacedModule(
      {
        html: parent.html,
        fields: parent.fields,
        values: {
          a: false,
          child: { moduleId: child.moduleId, contentInstanceId: childInstance.id },
        },
      },
      resolver,
      {},
    );
    expect(r.missingSlots).toContain(refused("v", "context-rendered-nested"));
    expect(liveUses(r.html, "alert(1)")).toEqual([]);
    expect(r.html).toContain('<a href="{{v}}">');
  });

  it("reads a part's rendered end, cached per render", () => {
    expect(renderedEndsInContent("<div><p>x</p></div>")).toBe(true);
    expect(renderedEndsInContent("<div><svg>")).toBe(false);
    expect(renderedEndsInContent("<textarea>x")).toBe(false);
    expect(renderedEndsInContent("<select><b>x</b></select>")).toBe(false);
    expect(renderedEndsInContent("<div><svg>")).toBe(false);
  });
});

describe("#1822 the verification refuses what it cannot vouch for", () => {
  // Element content: a text value is escaped there, its context still content.
  const content = { kind: "text", markup: true } as const;
  const expected = { at: "text", kind: "content" } as const;
  /** A value check of the bytes of `needle` in `html`. */
  const at = (html: string, needle: string, extra: object = {}) => {
    const start = html.indexOf(needle);
    return {
      kind: "value" as const,
      start,
      end: start + needle.length,
      context: content,
      expected,
      markup: false,
      emptyUnquoted: false,
      ...extra,
    };
  };

  it("refuses every value when the check itself fails, never accepts", () => {
    const html = "<p>abc</p>";
    const broken = { ...at(html, "abc"), context: null as never };
    const r = verifyRenderedPlaces(html, [broken, { kind: "partial", start: 0, end: 3 }]);
    expect([...r.refused]).toEqual([[0, RENDERED_UNREADABLE_RULE]]);
    expect([...r.outside]).toEqual([1]);
    expect(r.endsInContent).toBe(false);
  });

  it("accepts a value whose bytes stand in the text the reading expected", () => {
    const html = "<p>a &lt;b&gt; c</p>";
    expect([...verifyRenderedPlaces(html, [at(html, "a &lt;b&gt; c")]).refused]).toEqual([]);
  });

  it("refuses a value after markup parse5 and browsers read differently (a `<select>`)", () => {
    const html = "<select><b>x</b></select><p>abc</p>";
    expect(verifyRenderedPlaces(html, [at(html, "abc")]).refused.get(0)).toBe(
      "context-rendered-select",
    );
  });

  it("refuses a value the browser drops, and names an attribute that repeats", () => {
    const dropped = '<td title="abc">x</td>';
    expect(verifyRenderedPlaces(dropped, [at(dropped, "abc")]).refused.get(0)).toBe(
      "context-rendered-missing",
    );
    const repeated = '<b title="x" title="abc">y</b>';
    const quoted = {
      at: "attribute",
      namespace: H.NS.HTML,
      element: "b",
      attribute: "title",
      quoted: true,
    };
    const attr = { kind: "attribute", quoted: true } as const;
    expect(
      verifyRenderedPlaces(repeated, [
        at(repeated, "abc", { context: attr, expected: quoted }),
      ]).refused.get(0),
    ).toBe("context-rendered-repeated-title");
  });
});

describe("#1822 (C) undeclaredSectionsInMarkup", () => {
  const fields = [
    { name: "label", kind: "text" },
    { name: "items", kind: "list" },
  ];
  const sources = new Set(["language_links"]);
  const names = (html: string) =>
    undeclaredSectionsInMarkup(html, fields, sources).map((u) => u.name);

  it("lists a section over no field whose tags stand inside a tag", () => {
    expect(names('<noscript{{#cls}} class="x"{{/cls}}><a>{{label}}</a></noscript>')).toEqual([
      "cls",
    ]);
    expect(names('<a {{^ext}}rel="x"{{/ext}}>{{label}}</a>')).toEqual(["ext"]);
    expect(names('<a title="{{#t}}x{{/t}}">{{label}}</a>')).toEqual(["t"]);
  });

  it("says where its tags stand, so the refusal names what they would do", () => {
    const value = undeclaredSectionsInMarkup('<a title="{{#t}}x{{/t}}">y</a>', fields, sources);
    expect(value.map((u) => u.where)).toEqual(["value"]);
    expect(describeUndeclaredSections(value)).toContain("into the attribute's value as text");
    const tag = undeclaredSectionsInMarkup('<a {{#t}}rel="x"{{/t}}>y</a>', fields, sources);
    expect(tag.map((u) => u.where)).toEqual(["tag"]);
    expect(describeUndeclaredSections(tag)).toContain("Declare a field `t`");
  });

  it("leaves a declared field, a plugin source, a list entry's keys and text alone", () => {
    expect(names('<li{{#label}} class="on"{{/label}}>x</li>')).toEqual([]);
    expect(
      names(
        '{{#language_links}}<a href="{{href}}"{{#is_current}} aria-current="page"{{/is_current}}>x</a>{{/language_links}}',
      ),
    ).toEqual([]);
    expect(
      names('{{#items}}<li{{#is_current}} class="on"{{/is_current}}>x</li>{{/items}}'),
    ).toEqual([]);
    expect(names("<pre><code>{{#demo}}&lt;li&gt;{{/demo}}</code></pre>")).toEqual([]);
  });
});
