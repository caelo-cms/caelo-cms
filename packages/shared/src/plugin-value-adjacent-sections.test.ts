// SPDX-License-Identifier: MPL-2.0

/**
 * #1818 — two sections side by side between the attributes of one start
 * tag (`<input{{#r}} required{{/r}}{{#p}} placeholder="{{p}}"{{/p}}>`). The
 * close tag of the first and the open tag of the second stand at one
 * place, and the reading put their two markers into one attribute name, in
 * whose middle the first one stood: it counted as a section that may
 * reshape the markup after it, so the module "ended outside content" and
 * the page refused every plugin value on it (`context-open-markup`). On
 * searchVIU that was a nested form-field module, and 34 pages lost their
 * language links and footer links.
 *
 * Such a pair is accepted like one section when the place they share is a
 * safe boundary (after whitespace or a closing quote, or the end of a
 * valueless name) in every combination of the two being rendered or not,
 * and refused where some combination glues two names together or moves a
 * value into another attribute.
 */

import { describe, expect, it } from "bun:test";
import { pluginValue } from "./lists/plugin-values.js";
import { markupLeavingContent, templateEndsInContent } from "./page-reading.js";
import { composePageWithLayout } from "./preview-compose.js";
import { renderTemplate, type TemplateField } from "./template-engine.js";

const PLUGIN = "international-site";
const owned = (address: string, value: string) =>
  pluginValue({ plugin: PLUGIN, point: "content-variants", address, type: "text" }, value);
const refused = (address: string, rule: string) =>
  `plugin-value-refused:${PLUGIN}.content-variants.${address}:${rule}`;

/** The form-field module of the report (module 041427a9), verbatim. */
const INPUT = `<div class="tool-field"><label for="{{field_id}}">{{label}}</label><input id="{{field_id}}" type="{{input_type}}"{{#required}} required{{/required}}{{#placeholder}} placeholder="{{placeholder}}"{{/placeholder}}></div>`;
/** The chart label module of the report (module 5ba81ae3), in an `<svg>`. */
const SVG_TEXT = `<svg viewBox="0 0 100 20"><text x="{{x}}"{{#size}} font-size="{{size}}"{{/size}}{{#fill}} fill="{{fill}}"{{/fill}}>{{label}}</text></svg>`;

/** Shapes that end in plain content in every render: each pair shares a safe boundary. */
const SAFE: Record<string, string> = {
  report: '<div><input id="{{a}}"{{#r}} required{{/r}}{{#p}} placeholder="{{p}}"{{/p}}></div>',
  reportAttributes: '<div><input{{#r}} a="1"{{/r}}{{#p}} b="2"{{/p}}></div>',
  input: INPUT,
  svgText: SVG_TEXT,
  svgAtTagName: `<svg><text{{#size}} font-size="{{size}}"{{/size}}{{#fill}} fill="{{fill}}"{{/fill}}>t</text></svg>`,
  inverted: '<input{{#r}} a="1"{{/r}}{{^r}} b="2"{{/r}}>',
  valuelessFirst: '<input {{#r}}required{{/r}}{{#p}} b="2"{{/p}}>',
  quoteToQuote: '<input {{#a}}a="1"{{/a}}{{#b}}b="2"{{/b}}>',
  threeInARow: '<input{{#a}} x{{/a}}{{#b}} y{{/b}}{{#c}} z="{{v}}"{{/c}}>',
  nested: '<input type="checkbox" {{#a}}{{#b}} checked{{/b}}{{/a}}>',
  commentBetween: "<input{{#r}} a{{/r}}{{! note }}{{#p}} b{{/p}}>",
  emptyBlockBetween: "<input{{#r}} a{{/r}}{{#e}}{{/e}}{{#p}} b{{/p}}>",
};

/** Shapes where some combination joins two names or moves a value. */
const GLUING: Record<string, string> = {
  // r and p: `requiredplaceholder="…"`.
  blockToBlock: '<input{{#r}} required{{/r}}{{#p}}placeholder="{{v}}"{{/p}}>',
  // Without r: `<inputb="…">`, another element.
  tagNameToBlock: '<input{{#r}} a{{/r}}{{#p}}b="{{v}}"{{/p}}>',
  // r and p: `onclick="…"`, the value in an event handler.
  joinsIntoHandler: '<button{{#r}} on{{/r}}{{#p}}click="{{v}}"{{/p}}>x</button>',
  // Without p: `a` + `c="…"` is one name.
  blockToNext: '<input{{#r}} a{{/r}}{{#p}} b{{/p}}c="{{v}}">',
  // Without p: an `=` after `x `, so the value's words become attributes.
  equalsAfterPair: '<button {{#x}}x {{/x}}{{#y}} {{/y}}="{{v}}">b</button>',
  // A block that repeats joins its own end and start: `requiredb="…"`.
  repeatJoin: '<input {{#r}}b="{{v}}" required{{/r}}{{#p}} c{{/p}}>',
};

describe("two attribute sections side by side in one start tag (#1818)", () => {
  it("reads the reported modules, and every safe pair, as ending in plain content", () => {
    for (const [name, html] of Object.entries(SAFE)) {
      expect({ name, open: markupLeavingContent(html) }).toEqual({ name, open: null });
      expect({ name, ends: templateEndsInContent(html) }).toEqual({ name, ends: true });
    }
  });

  it("still reads a pair that can glue names or move a value as one that may reshape the markup", () => {
    for (const [name, html] of Object.entries(GLUING)) {
      expect({ name, open: markupLeavingContent(html) !== null }).toEqual({ name, open: true });
    }
  });

  it("renders a plugin's values in and after both blocks, in every combination of the two", () => {
    const fields: TemplateField[] = [
      { name: "field_id", kind: "text" },
      { name: "label", kind: "text" },
      { name: "input_type", kind: "text" },
      { name: "required", kind: "boolean" },
      { name: "placeholder", kind: "text" },
    ];
    for (const required of [true, false]) {
      for (const placeholder of ["Ihre Domain", ""]) {
        const r = renderTemplate({
          html: INPUT,
          fields,
          contentValues: {
            field_id: owned("field_id", "domain"),
            label: owned("label", "Domain"),
            input_type: "url",
            required,
            placeholder: placeholder === "" ? "" : owned("placeholder", placeholder),
          },
        });
        const attributes = `${required ? " required" : ""}${placeholder ? ` placeholder="${placeholder}"` : ""}`;
        expect({ required, placeholder, missing: r.missingSlots }).toEqual({
          required,
          placeholder,
          missing: [],
        });
        expect(r.html).toBe(
          `<div class="tool-field"><label for="domain">Domain</label><input id="domain" type="url"${attributes}></div>`,
        );
      }
    }
  });

  it("renders the SVG label's plugin values with and without each attribute", () => {
    const fields: TemplateField[] = [
      { name: "x", kind: "text" },
      { name: "size", kind: "text" },
      { name: "fill", kind: "text" },
      { name: "label", kind: "text" },
    ];
    // As reported, and with the sections right after the element's name.
    const atName = SVG_TEXT.replace(' x="{{x}}"', "").replace("{{/fill}}>", '{{/fill}} x="{{x}}">');
    for (const size of ["12", ""]) {
      for (const fill of ["#333", ""]) {
        const attributes = `${size ? ` font-size="${size}"` : ""}${fill ? ` fill="${fill}"` : ""}`;
        for (const [html, expected] of [
          [SVG_TEXT, `<text x="4"${attributes}>`],
          [atName, `<text${attributes} x="4">`],
        ] as const) {
          const r = renderTemplate({
            html,
            fields,
            contentValues: { x: "4", size, fill, label: owned("label", "Ladezeit <2 s") },
          });
          expect({ html, size, fill, missing: r.missingSlots }).toEqual({
            html,
            size,
            fill,
            missing: [],
          });
          expect(r.html).toBe(`<svg viewBox="0 0 100 20">${expected}Ladezeit &lt;2 s</text></svg>`);
        }
      }
    }
  });

  it("refuses the plugin value of a gluing pair in every combination, and renders none of it", () => {
    const fields: TemplateField[] = ["r", "p", "x", "y"]
      .map((name): TemplateField => ({ name, kind: "boolean" }))
      .concat([{ name: "v", kind: "text" }]);
    for (const [name, html] of Object.entries(GLUING)) {
      for (const a of [true, false]) {
        for (const b of [true, false]) {
          const r = renderTemplate({
            html,
            fields,
            contentValues: { r: a, x: a, p: b, y: b, v: owned("v", "alert(1)") },
          });
          // A block the value is in renders nothing without its flag.
          const shown = r.html.includes("{{v}}");
          expect({ name, a, b, missing: r.missingSlots }).toEqual({
            name,
            a,
            b,
            missing: shown ? [refused("v", "context-conditional-markup")] : [],
          });
          expect(r.html).not.toContain("alert(1)");
        }
      }
    }
  });
});

describe("the page around the reported module (#1818)", () => {
  const LAYOUT =
    '<main><caelo-slot name="content"></caelo-slot></main><footer><caelo-slot name="foot"></caelo-slot></footer>';
  /** The footer of every page: a link the language plugin points at the page's own language. */
  const footer = {
    moduleId: "m-footer",
    slug: "footer",
    displayName: "Footer",
    html: '<nav><a href="{{href}}">{{label}}</a></nav>',
    css: "",
    js: "",
    fields: [
      { name: "href", kind: "text" as const },
      { name: "label", kind: "text" as const },
    ],
    contentValues: { href: owned("href", "/de/impressum/"), label: owned("label", "Impressum") },
  };
  /** The page's tool module, which embeds the form field as a nested module. */
  const tool = {
    moduleId: "m-tool",
    slug: "seo-check",
    displayName: "SEO-Check",
    html: '<section class="tool">{{>field}}</section>',
    css: "",
    js: "",
    fields: [{ name: "field", kind: "module" as const }],
    contentValues: { field: { moduleId: "m-field", contentInstanceId: "ci-field" } },
  };
  const page = (fieldHtml: string) =>
    composePageWithLayout({
      layoutHtml: LAYOUT,
      layoutCss: "",
      layoutBlocks: [{ blockName: "foot", modules: [footer] }],
      templateHtml: '<caelo-slot name="content"></caelo-slot>',
      templateCss: "",
      blocks: [{ blockName: "content", modules: [tool] }],
      nestedModules: {
        getModule: (id) =>
          id === "m-field"
            ? {
                moduleId: id,
                slug: "tool-eingabefeld",
                html: fieldHtml,
                css: "",
                js: "",
                fields: ["field_id", "label", "input_type", "placeholder", "x"]
                  .map((name): TemplateField => ({ name, kind: "text" }))
                  .concat([
                    { name: "required", kind: "boolean" },
                    { name: "r", kind: "boolean" },
                    { name: "p", kind: "boolean" },
                  ]),
              }
            : null,
        getContentInstance: (id) =>
          id === "ci-field"
            ? {
                id,
                moduleId: "m-field",
                values: {
                  field_id: "domain",
                  label: "Domain",
                  input_type: "url",
                  required: true,
                  placeholder: "Ihre Domain",
                  r: true,
                  p: true,
                },
                deletedAt: null,
              }
            : null,
      },
    });

  it("no longer refuses the page's other plugin values", () => {
    const out = page(INPUT);
    expect(out.moduleFailures).toEqual([]);
    expect(out.markupLeftOpen).toEqual([]);
    expect(out.html).toContain('<a href="/de/impressum/">Impressum</a>');
    expect(out.html).toContain('<input id="domain" type="url" required placeholder="Ihre Domain">');
  });

  it("names a nested module that does leave markup open, with the module it sits in", () => {
    const out = page(GLUING.joinsIntoHandler as string);
    expect(out.moduleFailures.map((f) => f.reason)).toContain(
      refused("href", "context-open-markup"),
    );
    expect(out.markupLeftOpen).toEqual([
      {
        part: "module",
        moduleId: "m-field",
        moduleSlug: "tool-eingabefeld",
        nestedIn: "seo-check",
        markup: '{{#r}} on{{/r}}{{#p}}click="{{v}}"{{/p}}>x</button>',
      },
    ]);
    expect(out.html).not.toContain("/de/impressum/");
  });
});
