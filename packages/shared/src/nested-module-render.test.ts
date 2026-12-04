// SPDX-License-Identifier: MPL-2.0

/**
 * Tier-1 unit tests for `renderModuleWithContent` (nested-module-render.ts).
 *
 * The recursive renderer is the §2.1 hot path during every preview
 * render and carries two safety invariants the integration tests can
 * only provoke obliquely:
 *
 *   1. MAX_RECURSION_DEPTH=8 — beyond that, emit an HTML-comment
 *      failure marker and a `missingSlots` entry; never silently
 *      truncate.
 *   2. Cycle detection — `(moduleId, contentInstanceId)` revisits on
 *      the same path produce a comment + missingSlots entry.
 *
 * Both are easier to pin in isolation with synthetic in-memory
 * resolvers than to construct in the full preview pipeline. Pure
 * function, no DB, no compose stack — sub-second.
 */

import { describe, expect, it } from "bun:test";
import { fixtureData, INSTANCE, ITEM, LIST, MODULE, PAGE } from "./lists/list-fixtures.test.js";
import { createListRenderContext } from "./lists/resolve.js";
import {
  collectNestedRefs,
  dispatchedNestedRefs,
  type NestedContentInstanceResource,
  type NestedModuleResource,
  type NestedRefValue,
  type NestedRenderResolver,
  renderModuleWithContent,
  renderPlacedModule,
  rewriteNestedRefs,
} from "./nested-module-render.js";
import { sectionCompileStats } from "./template-sections.js";

function buildResolver(
  modules: NestedModuleResource[],
  cis: NestedContentInstanceResource[],
): NestedRenderResolver {
  const modByIdx = new Map(modules.map((m) => [m.moduleId, m]));
  const ciByIdx = new Map(cis.map((c) => [c.id, c]));
  return {
    getModule(id) {
      return modByIdx.get(id) ?? null;
    },
    getContentInstance(id) {
      return ciByIdx.get(id) ?? null;
    },
  };
}

const PARENT_MOD_ID = "00000000-0000-0000-0000-00000000aaa1";
const CHILD_MOD_ID = "00000000-0000-0000-0000-00000000aaa2";
const GRAND_MOD_ID = "00000000-0000-0000-0000-00000000aaa3";

const PARENT_CI_ID = "00000000-0000-0000-0000-00000000bbb1";
const CHILD_CI_ID = "00000000-0000-0000-0000-00000000bbb2";
const GRAND_CI_ID = "00000000-0000-0000-0000-00000000bbb3";

/** The id stamp every nested module root carries (#1027). */
const tag = (moduleId: string) => `data-caelo-module-id="${moduleId}"`;

describe("renderModuleWithContent — primitive substitution", () => {
  it("replaces {{name}} with values[name] and tracks the touched module", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "hero",
          html: "<h1>{{title}}</h1><p>{{body}}</p>",
          css: "",
          js: "",
          fields: [
            { name: "title", kind: "text" },
            { name: "body", kind: "text" },
          ],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { title: "Hello", body: "World." },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe("<h1>Hello</h1><p>World.</p>");
    expect(r.missingSlots).toEqual([]);
    expect(r.touchedModuleIds.has(PARENT_MOD_ID)).toBe(true);
  });

  it("falls back to field.default when the value is absent", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "hero",
          html: "<h1>{{title}}</h1>",
          css: "",
          js: "",
          fields: [{ name: "title", kind: "text", default: "Fallback" }],
        },
      ],
      [{ id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null }],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe("<h1>Fallback</h1>");
  });
});

describe("renderModuleWithContent — nested module slots", () => {
  it("composes a 3-level tree via {{>fieldName}}", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "parent",
          html: "<section>{{>child}}</section>",
          css: "",
          js: "",
          fields: [{ name: "child", kind: "module" }],
        },
        {
          moduleId: CHILD_MOD_ID,
          slug: "child",
          html: "<div>{{>grand}}</div>",
          css: "",
          js: "",
          fields: [{ name: "grand", kind: "module" }],
        },
        {
          moduleId: GRAND_MOD_ID,
          slug: "grand",
          html: "<span>{{label}}</span>",
          css: "",
          js: "",
          fields: [{ name: "label", kind: "text" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { child: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID } },
          deletedAt: null,
        },
        {
          id: CHILD_CI_ID,
          moduleId: CHILD_MOD_ID,
          values: { grand: { moduleId: GRAND_MOD_ID, contentInstanceId: GRAND_CI_ID } },
          deletedAt: null,
        },
        {
          id: GRAND_CI_ID,
          moduleId: GRAND_MOD_ID,
          values: { label: "deep" },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe(
      `<section><div ${tag(CHILD_MOD_ID)}><span ${tag(GRAND_MOD_ID)}>deep</span></div></section>`,
    );
    expect(r.missingSlots).toEqual([]);
    // All three modules touched — caller uses this set for CSS/JS dedup.
    expect(r.touchedModuleIds.has(PARENT_MOD_ID)).toBe(true);
    expect(r.touchedModuleIds.has(CHILD_MOD_ID)).toBe(true);
    expect(r.touchedModuleIds.has(GRAND_MOD_ID)).toBe(true);
  });

  it("renders module-list slots {{#field}}…{{/field}} for each array element", () => {
    const ITEM_CI_A = "00000000-0000-0000-0000-00000000ccca";
    const ITEM_CI_B = "00000000-0000-0000-0000-00000000cccb";
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "list-parent",
          html: "<ul>{{#items}}{{/items}}</ul>",
          css: "",
          js: "",
          fields: [{ name: "items", kind: "module-list" }],
        },
        {
          moduleId: CHILD_MOD_ID,
          slug: "item",
          html: "<li>{{label}}</li>",
          css: "",
          js: "",
          fields: [{ name: "label", kind: "text" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: {
            items: [
              { moduleId: CHILD_MOD_ID, contentInstanceId: ITEM_CI_A },
              { moduleId: CHILD_MOD_ID, contentInstanceId: ITEM_CI_B },
            ],
          },
          deletedAt: null,
        },
        { id: ITEM_CI_A, moduleId: CHILD_MOD_ID, values: { label: "A" }, deletedAt: null },
        { id: ITEM_CI_B, moduleId: CHILD_MOD_ID, values: { label: "B" }, deletedAt: null },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe(`<ul><li ${tag(CHILD_MOD_ID)}>A</li><li ${tag(CHILD_MOD_ID)}>B</li></ul>`);
    expect(r.missingSlots).toEqual([]);
  });
});

describe("renderModuleWithContent — content braces through nesting (#1053)", () => {
  it("a nested richtext value with {{Page URL}} reaches the page literally", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "parent",
          html: "<section>{{>child}}</section>",
          css: "",
          js: "",
          fields: [{ name: "child", kind: "module" }],
        },
        {
          moduleId: CHILD_MOD_ID,
          slug: "child",
          html: "<div>{{{body_html}}}</div>",
          css: "",
          js: "",
          fields: [{ name: "body_html", kind: "richtext" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { child: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID } },
          deletedAt: null,
        },
        {
          id: CHILD_CI_ID,
          moduleId: CHILD_MOD_ID,
          values: { body_html: "<code>link_en.href = '{{Page URL}}';</code>" },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe(
      `<section><div ${tag(CHILD_MOD_ID)}><code>link_en.href = '{{Page URL}}';</code></div></section>`,
    );
    expect(r.missingSlots).toEqual([]);
  });
});

describe("renderModuleWithContent — empty optional module field (#1041)", () => {
  it("an unset or null `module` field renders an empty slot without a marker", () => {
    for (const values of [{}, { after: null }]) {
      const resolver = buildResolver(
        [
          {
            moduleId: PARENT_MOD_ID,
            slug: "card-grid",
            html: "<section><h2>{{title}}</h2>{{>after}}</section>",
            css: "",
            js: "",
            fields: [
              { name: "title", kind: "text" },
              { name: "after", kind: "module" },
            ],
          },
        ],
        [
          {
            id: PARENT_CI_ID,
            moduleId: PARENT_MOD_ID,
            values: { title: "T", ...values },
            deletedAt: null,
          },
        ],
      );
      const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
      expect(r.html).toBe("<section><h2>T</h2></section>");
      expect(r.missingSlots).toEqual([]);
    }
  });
});

describe("renderModuleWithContent — list fields (epic #1107)", () => {
  const lists = createListRenderContext(fixtureData()).forPage(PAGE.home);
  const T = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
  const texts = (...t: string[]) =>
    t.map((text, i) => ({ id: T(i + 1), node: "text", values: { text } }));
  const PARENT_CI = "00000000-0000-4000-8000-00000000bbb1";

  it("iterates a local list and addresses entries by the content instance", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "tag-cloud",
          html: "<div>{{#tags}}<span>{{text}}</span>{{/tags}}</div>",
          css: "",
          js: "",
          fields: [{ name: "tags", kind: "list", listType: "texts" }],
        },
      ],
      [
        {
          id: PARENT_CI,
          moduleId: PARENT_MOD_ID,
          values: { tags: texts("alpha", "beta") },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI, resolver, undefined, lists);
    expect(r.html).toBe(
      `<div><span data-caelo-list-item="instance/${PARENT_CI}/tags/${T(1)}">alpha</span>` +
        `<span data-caelo-list-item="instance/${PARENT_CI}/tags/${T(2)}">beta</span></div>`,
    );
    expect(r.missingSlots).toEqual([]);
  });

  it("an edit-marked copy keeps the real instance as the entries' address", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "tag-cloud",
          html: "{{#tags}}<i>{{text}}</i>{{/tags}}",
          css: "",
          js: "",
          fields: [{ name: "tags", kind: "list", listType: "texts" }],
        },
      ],
      [
        {
          id: "edit:content#0",
          moduleId: PARENT_MOD_ID,
          values: { tags: texts("a") },
          deletedAt: null,
          listHolderId: PARENT_CI,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, "edit:content#0", resolver, undefined, lists);
    expect(r.html).toContain(`instance/${PARENT_CI}/tags/`);
  });

  it("falls back to the field default when the values entry is absent", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "tag-cloud",
          html: "<div>{{#tags}}{{text}};{{/tags}}</div>",
          css: "",
          js: "",
          fields: [
            { name: "tags", kind: "list", listType: "texts", default: texts("alpha", "beta") },
          ],
        },
      ],
      [{ id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null }],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver, undefined, lists);
    expect(r.html).toBe("<div>alpha;beta;</div>");
  });

  it("renders a list entry's embedded module through the recursion (depth + cycle guards apply)", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "mega",
          html: "<nav>{{#mega}}{{#columns}}{{#is_promo}}<div>{{>teaser}}</div>{{/is_promo}}{{/columns}}{{/mega}}</nav>",
          css: "",
          js: "",
          fields: [
            {
              name: "mega",
              kind: "list",
              listType: "mega-menu",
              bind: "shared",
              list: `caelo:list/${LIST.mega}`,
            },
          ],
        },
        {
          moduleId: MODULE.teaser,
          slug: "teaser",
          html: "<p>{{title}}</p>",
          css: "",
          js: "",
          fields: [{ name: "title", kind: "text" }],
        },
      ],
      [
        { id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null },
        { id: INSTANCE.teaser, moduleId: MODULE.teaser, values: { title: "Try" }, deletedAt: null },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver, undefined, lists);
    expect(r.html).toBe(
      `<nav><div data-caelo-list-item="${LIST.mega}/${ITEM.promo}"><p ${tag(MODULE.teaser)}>Try</p></div></nav>`,
    );
    expect(r.touchedModuleIds.has(MODULE.teaser)).toBe(true);
    expect(r.missingSlots).toEqual([]);
  });

  it("a broken embedded module is attributed to the list entry", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "mega",
          html: "{{#mega}}{{#columns}}{{#is_promo}}{{>teaser}}{{/is_promo}}{{/columns}}{{/mega}}",
          css: "",
          js: "",
          fields: [
            {
              name: "mega",
              kind: "list",
              listType: "mega-menu",
              bind: "shared",
              list: `caelo:list/${LIST.mega}`,
            },
          ],
        },
      ],
      [{ id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null }],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver, undefined, lists);
    expect(r.failures).toEqual([
      { field: `mega[${ITEM.promo}].teaser`, reason: `module-missing:${MODULE.teaser}` },
    ]);
  });

  it("collectNestedRefs finds module fields inside local list entries", () => {
    expect(
      collectNestedRefs({
        mega: [
          {
            id: T(1),
            node: "entry",
            values: {},
            children: [
              {
                id: T(2),
                node: "promo",
                values: { teaser: { moduleId: MODULE.teaser, contentInstanceId: INSTANCE.teaser } },
              },
            ],
          },
        ],
      }),
    ).toEqual([{ moduleId: MODULE.teaser, contentInstanceId: INSTANCE.teaser }]);
  });

  it("rewriteNestedRefs remaps every ref collectNestedRefs finds and copies the rest", () => {
    const COPY = "00000000-0000-4000-8000-00000000c0c0";
    const values = {
      heading: "Keep me",
      cta: { moduleId: MODULE.teaser, contentInstanceId: INSTANCE.teaser },
      cards: [{ moduleId: MODULE.teaser, contentInstanceId: INSTANCE.teaser }],
      mega: [
        {
          id: T(1),
          node: "entry",
          values: { label: "Entry" },
          children: [
            {
              id: T(2),
              node: "promo",
              values: { teaser: { moduleId: MODULE.teaser, contentInstanceId: INSTANCE.teaser } },
            },
          ],
        },
      ],
    };
    const rewritten = rewriteNestedRefs(values, (id) => {
      if (id !== INSTANCE.teaser) throw new Error(`no copy for ${id}`);
      return COPY;
    });
    expect(collectNestedRefs(rewritten)).toEqual([
      { moduleId: MODULE.teaser, contentInstanceId: COPY },
      { moduleId: MODULE.teaser, contentInstanceId: COPY },
      { moduleId: MODULE.teaser, contentInstanceId: COPY },
    ]);
    expect(rewritten.heading).toBe("Keep me");
    expect((rewritten.mega as { values: unknown }[])[0]?.values).toEqual({ label: "Entry" });
    // The source is not mutated.
    expect(collectNestedRefs(values).every((r) => r.contentInstanceId === INSTANCE.teaser)).toBe(
      true,
    );
  });
});

describe("renderModuleWithContent — safety invariants", () => {
  it("emits depth-limit comment when recursion exceeds MAX_RECURSION_DEPTH=8", () => {
    // Build a chain of 12 modules each referencing the next, blowing
    // past the 8-level cap. Modules and CIs share the index suffix.
    const modules: NestedModuleResource[] = [];
    const cis: NestedContentInstanceResource[] = [];
    for (let i = 0; i < 12; i += 1) {
      const nextIdx = i + 1;
      modules.push({
        moduleId: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
        slug: `m${i}`,
        html: nextIdx < 12 ? "<x>{{>next}}</x>" : "<x>leaf</x>",
        css: "",
        js: "",
        fields: nextIdx < 12 ? [{ name: "next", kind: "module" }] : [],
      });
      cis.push({
        id: `00000000-0000-0000-0000-${String(i).padStart(12, "f")}`,
        moduleId: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
        values:
          nextIdx < 12
            ? {
                next: {
                  moduleId: `00000000-0000-0000-0000-${String(nextIdx).padStart(12, "0")}`,
                  contentInstanceId: `00000000-0000-0000-0000-${String(nextIdx).padStart(12, "f")}`,
                },
              }
            : {},
        deletedAt: null,
      });
    }
    const resolver = buildResolver(modules, cis);
    const root = modules[0];
    const rootCi = cis[0];
    if (!root || !rootCi) throw new Error("fixture broken");
    const r = renderModuleWithContent(root.moduleId, rootCi.id, resolver);
    expect(r.html).toContain("caelo:missing");
    expect(r.html).toContain("depth-limit-8");
    expect(r.missingSlots.some((s) => s.startsWith("depth-limit"))).toBe(true);
  });

  it("emits cycle comment when a (moduleId, contentInstanceId) pair revisits its own path", () => {
    // A → B → A cycle: parent references child references parent. The
    // recursion path Set should fire on the second visit to PARENT_CI_ID.
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "parent",
          html: "<a>{{>child}}</a>",
          css: "",
          js: "",
          fields: [{ name: "child", kind: "module" }],
        },
        {
          moduleId: CHILD_MOD_ID,
          slug: "child",
          html: "<b>{{>back}}</b>",
          css: "",
          js: "",
          fields: [{ name: "back", kind: "module" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { child: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID } },
          deletedAt: null,
        },
        {
          id: CHILD_CI_ID,
          moduleId: CHILD_MOD_ID,
          values: { back: { moduleId: PARENT_MOD_ID, contentInstanceId: PARENT_CI_ID } },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain("caelo:missing");
    expect(r.html).toContain("cycle");
    expect(r.missingSlots.some((s) => s.startsWith("cycle:"))).toBe(true);
  });

  it("emits missing-module comment when a referenced module is gone", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "parent",
          html: "<a>{{>child}}</a>",
          css: "",
          js: "",
          fields: [{ name: "child", kind: "module" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { child: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID } },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain("module-missing");
    expect(r.missingSlots.some((s) => s.startsWith("module-missing"))).toBe(true);
  });

  it("emits content-instance-missing comment when the CI is soft-deleted", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "parent",
          html: "<a>{{>child}}</a>",
          css: "",
          js: "",
          fields: [{ name: "child", kind: "module" }],
        },
        {
          moduleId: CHILD_MOD_ID,
          slug: "child",
          html: "<b>x</b>",
          css: "",
          js: "",
          fields: [],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { child: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID } },
          deletedAt: null,
        },
        {
          id: CHILD_CI_ID,
          moduleId: CHILD_MOD_ID,
          values: {},
          deletedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain("content-instance-missing");
    expect(r.missingSlots.some((s) => s.startsWith("content-instance-missing"))).toBe(true);
  });
});

describe("renderModuleWithContent — engine-routing parity (#71)", () => {
  // The substitution + section iteration moved into the shared
  // template engine. These tests pin the behaviour-change cases the
  // plan §8.1 calls out, plus the literal failure-marker strings the
  // chat-runner diag pass + editor missing-content surface depend on.

  it("AC #3 — unknown {{name}} leaves raw markers AND tracks field-not-declared", () => {
    // Behaviour change from legacy: the old primitive branch silently
    // returned the raw `{{name}}` text without pushing to missingSlots.
    // The new uniform engine pushes `field-not-declared:<name>` for
    // truly-unknown placeholders (declared-but-empty stays silent —
    // the operator is still authoring). The chat-runner diag surface
    // benefits from the richer signal.
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "broken",
          html: "<p>{{ghost}}</p>",
          css: "",
          js: "",
          fields: [],
        },
      ],
      [{ id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null }],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe("<p>{{ghost}}</p>");
    expect(r.missingSlots).toContain("field-not-declared:ghost");
  });

  it("AC #3 — unknown {{#unknown}}…{{/unknown}} leaves raw markers AND tracks field-not-declared", () => {
    // Deliberate HTML-shape change from legacy: today's hand-rolled
    // path emitted `<!-- caelo:missing reason=field-not-declared … -->`
    // inline; the new uniform behaviour leaves the raw markers per
    // the AC #3 literal text. The structured missingSlots channel
    // callers depend on stays populated.
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "broken-block",
          html: "<p>{{#unknown}}x{{/unknown}}</p>",
          css: "",
          js: "",
          fields: [],
        },
      ],
      [{ id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null }],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toBe("<p>{{#unknown}}x{{/unknown}}</p>");
    expect(r.missingSlots).toContain("field-not-declared:unknown");
  });

  it("{{#name}} over a primitive field is a CONDITIONAL, not a kind-mismatch (renders when set)", () => {
    // Regression: a scalar text/image field in a `{{#name}}…{{/name}}` section
    // used to fall through to kind-mismatch and SILENTLY DROP the content.
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "conditional",
          html: "<h1>{{#title}}{{title}}{{/title}}</h1>",
          css: "",
          js: "",
          fields: [{ name: "title", kind: "text" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { title: "Willkommen" },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain("<h1>Willkommen</h1>");
    expect(r.missingSlots.some((s) => s.includes("kind-mismatch"))).toBe(false);
  });

  it("kind-mismatch on {{>name}} against a list field emits the exact legacy string", () => {
    const expected = "kind-mismatch:items expected=module actual=list";
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "mismatch-partial",
          html: "<aside>{{>items}}</aside>",
          css: "",
          js: "",
          fields: [{ name: "items", kind: "list", listType: "texts" }],
        },
      ],
      [{ id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values: {}, deletedAt: null }],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain(`<!-- caelo:missing reason=${expected} -->`);
    expect(r.missingSlots).toContain(expected);
  });

  it("module-ref-malformed on {{>name}} when the value is not a NestedRef", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "malformed-ref",
          html: "<aside>{{>hero}}</aside>",
          css: "",
          js: "",
          fields: [{ name: "hero", kind: "module" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: { hero: "not-a-ref" },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain("<!-- caelo:missing reason=module-ref-malformed hero -->");
    expect(r.missingSlots).toContain("module-ref-malformed:hero");
  });

  it("list-malformed names the entry path and keeps the section raw", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "list-malformed",
          html: "<ul>{{#items}}<li>{{text}}</li>{{/items}}</ul>",
          css: "",
          js: "",
          fields: [{ name: "items", kind: "list", listType: "texts" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: {
            items: [
              { id: "00000000-0000-4000-9000-000000000001", node: "text", values: { text: "a" } },
              { bogus: true },
            ],
          },
          deletedAt: null,
        },
      ],
    );
    const lists = createListRenderContext(fixtureData()).forPage(null);
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver, undefined, lists);
    expect(r.html).toBe("<ul>{{#items}}<li>{{text}}</li>{{/items}}</ul>");
    expect(r.missingSlots).toContain("list-malformed:items[items[1]]");
  });

  it("module-list-malformed per element preserves the exact legacy marker", () => {
    const resolver = buildResolver(
      [
        {
          moduleId: PARENT_MOD_ID,
          slug: "module-list-malformed",
          html: "<ul>{{#cards}}x{{/cards}}</ul>",
          css: "",
          js: "",
          fields: [{ name: "cards", kind: "module-list" }],
        },
        {
          moduleId: CHILD_MOD_ID,
          slug: "card",
          html: "<article>{{title}}</article>",
          css: "",
          js: "",
          fields: [{ name: "title", kind: "text" }],
        },
      ],
      [
        {
          id: PARENT_CI_ID,
          moduleId: PARENT_MOD_ID,
          values: {
            cards: [{ moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID }, "not-a-ref"],
          },
          deletedAt: null,
        },
        {
          id: CHILD_CI_ID,
          moduleId: CHILD_MOD_ID,
          values: { title: "OK" },
          deletedAt: null,
        },
      ],
    );
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    expect(r.html).toContain(`<article ${tag(CHILD_MOD_ID)}>OK</article>`);
    expect(r.html).toContain("<!-- caelo:missing reason=module-list-malformed cards[1] -->");
    expect(r.missingSlots).toContain("module-list-malformed:cards[1]");
  });
});

describe("collectNestedRefs", () => {
  it("returns single + list refs from a values bag, ignoring primitives", () => {
    const refA: NestedRefValue = { moduleId: "m-a", contentInstanceId: "c-a" };
    const refB: NestedRefValue = { moduleId: "m-b", contentInstanceId: "c-b" };
    const refC: NestedRefValue = { moduleId: "m-c", contentInstanceId: "c-c" };
    const refs = collectNestedRefs({
      title: "Hello",
      cta: refA,
      items: [refB, refC, "not-a-ref"],
      enabled: true,
    });
    expect(refs).toHaveLength(3);
    expect(refs).toEqual(expect.arrayContaining([refA, refB, refC]));
  });
});

describe("renderPlacedModule — the composer's entry point", () => {
  const resolver = buildResolver(
    [
      {
        moduleId: CHILD_MOD_ID,
        slug: "plan",
        html: "<div>{{name}}{{>cta}}</div>",
        css: "",
        js: "",
        fields: [
          { name: "name", kind: "text" },
          { name: "cta", kind: "module" },
        ],
      },
      {
        moduleId: GRAND_MOD_ID,
        slug: "button",
        html: "<a>{{label}}</a>",
        css: "",
        js: "",
        fields: [{ name: "label", kind: "text" }],
      },
    ],
    [
      {
        id: CHILD_CI_ID,
        moduleId: CHILD_MOD_ID,
        values: {
          name: "Pro",
          cta: { moduleId: GRAND_MOD_ID, contentInstanceId: GRAND_CI_ID },
        },
        deletedAt: null,
      },
      { id: GRAND_CI_ID, moduleId: GRAND_MOD_ID, values: { label: "Buy" }, deletedAt: null },
      {
        id: PARENT_CI_ID,
        moduleId: CHILD_MOD_ID,
        values: {
          name: "Broken",
          cta: {
            moduleId: GRAND_MOD_ID,
            contentInstanceId: "00000000-0000-0000-0000-00000000dead",
          },
        },
        deletedAt: null,
      },
    ],
  );
  const placed = {
    html: "<section>{{#plans}}{{/plans}}</section>",
    fields: [{ name: "plans", kind: "module-list" as const }],
  };

  it("renders values that belong to no instance (e.g. a content variant)", () => {
    const r = renderPlacedModule(
      {
        ...placed,
        values: { plans: [{ moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID }] },
      },
      resolver,
      {},
    );
    expect(r.html).toBe(
      `<section><div ${tag(CHILD_MOD_ID)}>Pro<a ${tag(GRAND_MOD_ID)}>Buy</a></div></section>`,
    );
    expect(r.failures).toEqual([]);
    expect([...r.touchedModuleIds].sort()).toEqual([CHILD_MOD_ID, GRAND_MOD_ID].sort());
  });

  it("attributes a failure deep in the tree to its field trail", () => {
    const r = renderPlacedModule(
      {
        ...placed,
        values: {
          plans: [
            { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID },
            { moduleId: CHILD_MOD_ID, contentInstanceId: PARENT_CI_ID },
          ],
        },
      },
      resolver,
      {},
    );
    expect(r.failures).toEqual([
      {
        field: "plans[1] > cta",
        reason: "content-instance-missing:00000000-0000-0000-0000-00000000dead",
      },
    ]);
    expect(r.missingSlots).toEqual([
      "content-instance-missing:00000000-0000-0000-0000-00000000dead",
    ]);
  });
});

describe("renderPlacedModule — only template-referenced nested fields render", () => {
  const GONE_CI = "00000000-0000-0000-0000-00000000dead";
  const child: NestedModuleResource = {
    moduleId: CHILD_MOD_ID,
    slug: "card",
    html: "<article>{{title}}</article>",
    css: "",
    js: "",
    fields: [{ name: "title", kind: "text" }],
  };
  const resolver = buildResolver(
    [child],
    [{ id: CHILD_CI_ID, moduleId: CHILD_MOD_ID, values: { title: "Pro" }, deletedAt: null }],
  );

  it("does not resolve a declared module / module-list field the HTML never references", () => {
    const r = renderPlacedModule(
      {
        html: "<section>{{>featured}}</section>",
        fields: [
          { name: "featured", kind: "module" },
          { name: "legacy_card", kind: "module" },
          { name: "legacy_cards", kind: "module-list" },
        ],
        values: {
          featured: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID },
          // Stale refs in fields the template no longer uses.
          legacy_card: { moduleId: CHILD_MOD_ID, contentInstanceId: GONE_CI },
          legacy_cards: [
            { moduleId: "00000000-0000-0000-0000-0000000000ff", contentInstanceId: GONE_CI },
          ],
        },
      },
      resolver,
      {},
    );
    expect(r.html).toBe(`<section><article ${tag(CHILD_MOD_ID)}>Pro</article></section>`);
    expect(r.failures).toEqual([]);
    expect(r.missingSlots).toEqual([]);
    expect([...r.touchedModuleIds]).toEqual([CHILD_MOD_ID]);
  });

  it("does not resolve a module ref inside a conditional section that renders empty", () => {
    const r = renderPlacedModule(
      {
        html: "<section>{{#show}}{{>card}}{{/show}}</section>",
        fields: [
          { name: "show", kind: "text" },
          { name: "card", kind: "module" },
        ],
        values: { show: "", card: { moduleId: CHILD_MOD_ID, contentInstanceId: GONE_CI } },
      },
      resolver,
      {},
    );
    expect(r.html).toBe("<section></section>");
    expect(r.failures).toEqual([]);
    expect(r.touchedModuleIds.size).toBe(0);
  });

  it("renders a ref referenced twice once, reporting its failure once", () => {
    const r = renderPlacedModule(
      {
        html: "<a>{{>card}}</a><b>{{>card}}</b>",
        fields: [{ name: "card", kind: "module" }],
        values: { card: { moduleId: CHILD_MOD_ID, contentInstanceId: GONE_CI } },
      },
      resolver,
      {},
    );
    expect(r.failures).toEqual([{ field: "card", reason: `content-instance-missing:${GONE_CI}` }]);
  });
});

describe("#1027 — nested module roots carry data-caelo-module-id", () => {
  // The FAQ case from the searchVIU install: a module-list of FAQ items.
  const faq: NestedModuleResource = {
    moduleId: PARENT_MOD_ID,
    slug: "faq",
    html: '<div class="faq">{{#items}}{{/items}}{{>featured}}</div>',
    css: "",
    js: "",
    fields: [
      { name: "items", kind: "module-list" },
      { name: "featured", kind: "module" },
    ],
  };
  const item: NestedModuleResource = {
    moduleId: CHILD_MOD_ID,
    slug: "faq-entry",
    html: "<details><summary>{{question}}</summary><p>{{answer}}</p></details>",
    css: "",
    js: "",
    fields: [
      { name: "question", kind: "text" },
      { name: "answer", kind: "text" },
    ],
  };
  const values = {
    items: [
      { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID },
      { moduleId: CHILD_MOD_ID, contentInstanceId: GRAND_CI_ID },
    ],
    featured: { moduleId: CHILD_MOD_ID, contentInstanceId: CHILD_CI_ID },
  };
  const resolver = buildResolver(
    [faq, item],
    [
      { id: PARENT_CI_ID, moduleId: PARENT_MOD_ID, values, deletedAt: null },
      {
        id: CHILD_CI_ID,
        moduleId: CHILD_MOD_ID,
        values: { question: "Q1", answer: "A1" },
        deletedAt: null,
      },
      {
        id: GRAND_CI_ID,
        moduleId: CHILD_MOD_ID,
        values: { question: "Q2", answer: "A2" },
        deletedAt: null,
      },
    ],
  );
  const expected =
    `<div class="faq"><details ${tag(CHILD_MOD_ID)}><summary>Q1</summary><p>A1</p></details>` +
    `<details ${tag(CHILD_MOD_ID)}><summary>Q2</summary><p>A2</p></details>` +
    `<details ${tag(CHILD_MOD_ID)}><summary>Q1</summary><p>A1</p></details></div>`;

  it("tags module and module-list roots in the editor preview path", () => {
    const r = renderModuleWithContent(PARENT_MOD_ID, PARENT_CI_ID, resolver);
    // The placed module's own root is left to the composer (tagModuleId).
    expect(r.html).toBe(expected);
    expect(r.failures).toEqual([]);
  });

  it("tags them identically in the composer / static build path", () => {
    const r = renderPlacedModule({ html: faq.html, fields: faq.fields, values }, resolver, {});
    expect(r.html).toBe(expected);
  });

  it("leaves a failure comment untagged (no element to carry the id)", () => {
    const r = renderPlacedModule(
      {
        html: faq.html,
        fields: faq.fields,
        values: {
          items: [{ moduleId: CHILD_MOD_ID, contentInstanceId: "missing" }],
          featured: values.featured,
        },
      },
      resolver,
      {},
    );
    expect(r.html).toBe(
      '<div class="faq"><!-- caelo:missing reason=content-instance-missing missing -->' +
        `<details ${tag(CHILD_MOD_ID)}><summary>Q1</summary><p>A1</p></details></div>`,
    );
  });
});

describe("dispatchedNestedRefs (#1873)", () => {
  const ref = (n: number) => ({
    moduleId: `00000000-0000-4000-8000-00000000000${n}`,
    contentInstanceId: `00000000-0000-4000-8000-00000000010${n}`,
  });

  it("names the refs a module and a module-list field dispatch (sections first, as the engine dispatches)", () => {
    const refs = dispatchedNestedRefs(
      "<div>{{>hero}}{{#cards}}{{>.}}{{/cards}}{{>unused_but_text}}</div>",
      [
        { name: "hero", kind: "module" },
        { name: "cards", kind: "module-list" },
        { name: "unused_but_text", kind: "text" },
      ],
      { hero: ref(1), cards: [ref(2), ref(3)], unused_but_text: ref(4) },
    );
    expect(refs).toEqual([
      { ...ref(2), field: "cards" },
      { ...ref(3), field: "cards" },
      { ...ref(1), field: "hero" },
    ]);
  });

  it("does not render a module that has no field able to name a ref", () => {
    // The engine's compile counter proves the short cut: a module without a
    // module, module-list (or, with a list context, list) field names no
    // nested ref, whatever its HTML holds, so its template is never read.
    // (An unparseable template no longer throws: #1875 reports it instead.)
    const unrenderable = "<p>{{#open}}never closed <i data-once-1873>";
    const before = sectionCompileStats().compilations;
    expect(
      dispatchedNestedRefs(
        unrenderable,
        [
          { name: "title", kind: "text" },
          { name: "links", kind: "list", listType: "links" },
        ],
        { title: ref(1), links: [ref(2)] },
      ),
    ).toEqual([]);
    expect(sectionCompileStats().compilations).toBe(before);
    expect(dispatchedNestedRefs(unrenderable, [{ name: "hero", kind: "module" }], {})).toEqual([]);
    expect(sectionCompileStats().compilations).toBe(before + 1);
  });
});
