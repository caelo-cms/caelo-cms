// SPDX-License-Identifier: MPL-2.0

/**
 * #1873 — the engine parses each distinct module text once, and renders
 * exactly what Mustache renders from the text it was given; the render's
 * keys stay its own (a value or a module's HTML cannot write one).
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import Mustache from "mustache";
import { renderTemplate } from "./template-engine.js";
import {
  clearTemplateParseCache,
  forEachKey,
  newRenderKeys,
  renderMustache,
  replaceKeys,
} from "./template-parse-cache.js";

afterEach(() => clearTemplateParseCache());

describe("renderMustache renders what Mustache renders", () => {
  const keys = newRenderKeys();
  const s = (n: number) => `${keys.sentinel}${n}__`;
  const l = (n: number) => `${keys.literal}${n}__`;
  const cases: [string, string, Record<string, unknown>][] = [
    [
      "primitives and keys",
      `<p>{{title}}${s(0)}</p>${l(0)}{{{html}}}`,
      { title: "T", html: "<b>" },
    ],
    [
      "standalone section lines next to keys",
      `${s(1)}\n  {{#flag}}\n${s(2)} {{name}}\n  {{/flag}}\n${l(3)}`,
      { flag: true, name: "N" },
    ],
    ["an inverted section", `{{^none}}${s(0)}{{/none}}x`, { none: [] }],
    ["iteration", `{{#items}}<li>${s(0)}{{n}}</li>{{/items}}`, { items: [{ n: 1 }, { n: 2 }] }],
    [
      "a higher-order section slicing the original text",
      `a{{#wrap}}[${s(4)}{{x}}]{{/wrap}}b`,
      { x: "X", wrap: () => (text: string, render: (t: string) => string) => `<${render(text)}>` },
    ],
    ["a key inside a tag (looked up, never found)", `{{${s(0)}}}|{{#${s(1)}}}x{{/${s(1)}}}`, {}],
    ["set delimiters", `{{=<% %>=}}<% name %>${s(0)}<%={{ }}=%>{{name}}`, { name: "N" }],
    ["a comment and a partial without partials", `{{! ${s(0)} }}x{{>p}}y`, {}],
  ];
  for (const [name, text, view] of cases) {
    it(name, () => {
      expect(renderMustache(text, view, keys)).toBe(Mustache.render(text, view));
      // Again from the cache.
      expect(renderMustache(text, view, keys)).toBe(Mustache.render(text, view));
    });
  }

  it("a render with other keys reads the cached tokens and gets its own keys back", () => {
    const a = newRenderKeys();
    const b = newRenderKeys();
    const html = (k: typeof a) => `<p>${k.sentinel}0__{{v}}${k.literal}0__</p>`;
    const parse = spyOn(Mustache, "parse");
    try {
      expect(renderMustache(html(a), { v: 1 }, a)).toBe(`<p>${a.sentinel}0__1${a.literal}0__</p>`);
      expect(renderMustache(html(b), { v: 2 }, b)).toBe(`<p>${b.sentinel}0__2${b.literal}0__</p>`);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });
});

describe("the render's keys stay unguessable", () => {
  it("a value holding the fixed form or another render's key is output as written", () => {
    const keys = newRenderKeys();
    const fixed = "__CAELO_TPL_00000000-0000-0000-0000-000000000000_0__";
    const other = `${newRenderKeys().sentinel}0__`;
    const out = renderMustache(`${keys.sentinel}0__{{a}}{{b}}`, { a: fixed, b: other }, keys);
    expect(out).toBe(`${keys.sentinel}0__${fixed}${other}`);
  });

  it("a template whose own text holds the fixed form is rendered as it is, parsed anew", () => {
    const keys = newRenderKeys();
    const pasted = "__CAELO_TPL_00000000-0000-0000-0000-000000000000_0__";
    const text = `${pasted}${keys.sentinel}0__{{x}}`;
    const parse = spyOn(Mustache, "parse");
    try {
      expect(renderMustache(text, { x: "X" }, keys)).toBe(`${pasted}${keys.sentinel}0__X`);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("renderTemplate restores no key a value or the module's HTML writes", () => {
    const fixed = "__CAELO_TPL_00000000-0000-0000-0000-000000000000_0__";
    const r = renderTemplate({
      html: `<p>${fixed}</p><p>{{body}}</p><p>{{missing}}</p>`,
      fields: [{ name: "body", kind: "text" }],
      contentValues: { body: fixed },
    });
    expect(r.html).toBe(`<p>${fixed}</p><p>${fixed}</p><p>{{missing}}</p>`);
  });
});

describe("renderTemplate parses a module's template once (#1873)", () => {
  it("1,000 placements of one module with different values parse its text once", () => {
    const parse = spyOn(Mustache, "parse");
    try {
      const html = (n: number) =>
        renderTemplate({
          html: '<article class="once-1873"><h3>{{card_title}}</h3><p>{{card_text}}</p>{{unknown}}</article>',
          fields: [
            { name: "card_title", kind: "text" },
            { name: "card_text", kind: "text" },
          ],
          contentValues: { card_title: `Card ${n}`, card_text: `Text {{not_a_tag}} ${n}` },
        }).html;
      for (let n = 0; n < 1000; n += 1) {
        expect(html(n)).toBe(
          `<article class="once-1873"><h3>Card ${n}</h3><p>Text {{not_a_tag}} ${n}</p>{{unknown}}</article>`,
        );
      }
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });
});

describe("forEachKey finds what /<prefix>\\d+__/g matches", () => {
  it("on random texts made of key fragments", () => {
    const prefix = "__CAELO_TPL_ab_";
    const parts = [prefix, "1", "23", "__", "_", "x", "__CAELO", "9__", prefix.slice(0, 5)];
    let seed = 1873;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let run = 0; run < 2000; run += 1) {
      let text = "";
      for (let i = rand(12); i > 0; i -= 1) text += parts[rand(parts.length)];
      const found: [string, number][] = [];
      forEachKey(text, prefix, (key, _n, start) => found.push([key, start]));
      const expected = [...text.matchAll(/__CAELO_TPL_ab_\d+__/g)].map(
        (m) => [m[0], m.index] as [string, number],
      );
      expect(found).toEqual(expected);
      expect(replaceKeys(text, prefix, (_k, n) => `<${n}>`)).toBe(
        text.replace(/__CAELO_TPL_ab_(\d+)__/g, (_m, n: string) => `<${Number(n)}>`),
      );
    }
  });
});
