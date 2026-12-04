// SPDX-License-Identifier: MPL-2.0

/**
 * #1873 — the engine parses each distinct module text once, and renders
 * exactly what Mustache renders from the text it was given; the render's
 * keys stay its own (a value or a module's HTML cannot write one).
 */

import { afterEach, describe, expect, it } from "bun:test";
import Mustache from "mustache";
import { renderTemplate } from "./template-engine.js";
import {
  clearTemplateParseCache,
  forEachKey,
  newRenderKeys,
  PARSE_CACHE_CHARS,
  PARSE_CACHE_ENTRY_CHARS,
  renderMustache,
  replaceKeys,
  templateParseCached,
  templateParseCacheStats,
} from "./template-parse-cache.js";

/** Texts the cache parsed since `before` (its own writer's parses). */
const parsedSince = (before: { readonly parses: number }) =>
  templateParseCacheStats().parses - before.parses;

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
    const before = templateParseCacheStats();
    expect(renderMustache(html(a), { v: 1 }, a)).toBe(`<p>${a.sentinel}0__1${a.literal}0__</p>`);
    expect(renderMustache(html(b), { v: 2 }, b)).toBe(`<p>${b.sentinel}0__2${b.literal}0__</p>`);
    expect(parsedSince(before)).toBe(1);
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
    const before = templateParseCacheStats();
    expect(renderMustache(text, { x: "X" }, keys)).toBe(`${pasted}${keys.sentinel}0__X`);
    expect(renderMustache(text, { x: "X" }, keys)).toBe(`${pasted}${keys.sentinel}0__X`);
    // Parsed anew each time, never kept.
    expect(parsedSince(before)).toBe(2);
    expect(templateParseCached(text, keys)).toBe(false);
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
    const before = templateParseCacheStats();
    {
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
      expect(parsedSince(before)).toBe(1);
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

describe("the parse cache is bounded (#1875 review)", () => {
  it("holds at most PARSE_CACHE_CHARS of text and drops the least recently used first", () => {
    const keys = newRenderKeys();
    const text = (n: number) => `<p data-n="${n}">{{v}}</p>${"x".repeat(3000)}`;
    // Far more than fits: 5,300 distinct 3 KB texts (the review's case).
    for (let n = 0; n < 5300; n += 1) renderMustache(text(n), { v: n }, keys);
    const full = templateParseCacheStats();
    expect(full.chars).toBeLessThanOrEqual(PARSE_CACHE_CHARS);
    expect(full.chars).toBeGreaterThan(PARSE_CACHE_CHARS - 3100);
    expect(full.entries).toBe(Math.floor(full.chars / text(0).length));
    // The newest are kept, the oldest gone.
    expect(templateParseCached(text(5299), keys)).toBe(true);
    expect(templateParseCached(text(0), keys)).toBe(false);
    // Using an old entry keeps it: it outlives entries added after it.
    const kept = 5300 - full.entries;
    renderMustache(text(kept), { v: 0 }, keys);
    for (let n = 5300; n < 5310; n += 1) renderMustache(text(n), { v: n }, keys);
    expect(templateParseCached(text(kept), keys)).toBe(true);
    expect(templateParseCached(text(kept + 1), keys)).toBe(false);
  });

  it("does not keep a text longer than PARSE_CACHE_ENTRY_CHARS", () => {
    const keys = newRenderKeys();
    const long = `{{v}}${"y".repeat(PARSE_CACHE_ENTRY_CHARS)}`;
    expect(renderMustache(long, { v: 1 }, keys)).toBe(Mustache.render(long, { v: 1 }));
    expect(templateParseCached(long, keys)).toBe(false);
    expect(templateParseCacheStats().entries).toBe(0);
  });

  it("holds its bound whatever Mustache's global cache is set to (its own writer)", () => {
    const saved = (Mustache as unknown as { templateCache: unknown }).templateCache;
    const global = new Map<string, unknown>();
    (Mustache as unknown as { templateCache: unknown }).templateCache = {
      set: (k: string, v: unknown) => global.set(k, v),
      get: (k: string) => global.get(k),
      clear: () => global.clear(),
    };
    try {
      const keys = newRenderKeys();
      for (let n = 0; n < 50; n += 1) renderMustache(`<i>${n}</i>{{v}}`, { v: n }, keys);
      expect(global.size).toBe(0);
    } finally {
      (Mustache as unknown as { templateCache: unknown }).templateCache = saved;
    }
  });
});

describe("a text that sets delimiters is parsed as given (#1875 review)", () => {
  it("delimiters made of key characters read the render's own keys, as Mustache does", () => {
    const keys = newRenderKeys();
    // `-4` occurs in every real key (UUID v4) but not in the fixed form.
    const text = `{{=-4 x=}}<p>${keys.sentinel}0__</p>`;
    expect(() => Mustache.render(text, {})).toThrow();
    expect(() => renderMustache(text, {}, keys)).toThrow();
  });

  it("a hex delimiter renders exactly what Mustache renders, and is never cached", () => {
    const keys = newRenderKeys();
    const text = `{{=a b=}}<p>${keys.sentinel}0__ aname b</p>`;
    const before = templateParseCacheStats();
    let expected: string | Error;
    try {
      expected = Mustache.render(text, { name: "N" });
    } catch (e) {
      expected = e as Error;
    }
    if (expected instanceof Error) {
      expect(() => renderMustache(text, { name: "N" }, keys)).toThrow(expected.message);
    } else {
      expect(renderMustache(text, { name: "N" }, keys)).toBe(expected);
    }
    expect(templateParseCached(text, keys)).toBe(false);
    expect(parsedSince(before)).toBe(1);
  });

  it("ordinary set delimiters still render as Mustache renders them", () => {
    const keys = newRenderKeys();
    const text = `{{ =<% %>=}}<% name %>${keys.sentinel}0__<%={{ }}=%>{{name}}`;
    expect(renderMustache(text, { name: "N" }, keys)).toBe(Mustache.render(text, { name: "N" }));
  });
});
