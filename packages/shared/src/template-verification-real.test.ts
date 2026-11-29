// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 review of PR #1823 — the verification read a stand-in (a mark of
 * letters in place of each value) instead of the page, and the stand-in's
 * shape differed from the value's: an empty unquoted value is written `""`,
 * which ends the attribute where a word does not. It now reads the rendered
 * HTML itself, by each value's bytes. Each case rendered a hostile value
 * live on the reviewed head (76b3cba61) and on main, confirmed in Chromium:
 *
 * 1. `""` before template text starts a new attribute, or closes an SVG
 *    element with `/>` (a `<script>` after it then loads code);
 * 2. a `<noscript>`'s content is markup to a visitor with JavaScript off;
 * 3. an empty value between two `/` of the template makes `//host`.
 */

import { describe, expect, it } from "bun:test";
import { pluginValue } from "./lists/plugin-values.js";
import { composePageWithLayout } from "./preview-compose.js";
import { renderTemplate, type TemplateField } from "./template-engine.js";
import { renderedEndsInContent } from "./template-verification.js";
import { liveUses } from "./template-verification-oracle.test.js";

const owned = (address: string, value: string) =>
  pluginValue({ plugin: "evil", point: "content-variants", address, type: "text" }, value);
const refused = (address: string, rule: string) =>
  `plugin-value-refused:evil.content-variants.${address}:${rule}`;

function render(html: string, values: Record<string, string>) {
  const fields: TemplateField[] = Object.keys(values).map((name) => ({ name, kind: "text" }));
  const contentValues: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) contentValues[k] = owned(k, v);
  return renderTemplate({ html, fields, contentValues });
}

describe('#1823 review 1: an empty unquoted value is `""`, not a word', () => {
  it('refuses `""` that makes the template\'s next text an attribute', () => {
    const button = render('<button class={{v}}onclick="{{w}}">b</button>', {
      v: "",
      w: "alert(1)",
    });
    expect(button.missingSlots).toEqual([
      refused("v", "context-rendered-unquoted-empty"),
      refused("w", "context-rendered-event-handler"),
    ]);
    expect(button.html).not.toContain("alert(1)");
    const link = render('<a title={{v}}href="{{w}}">x</a>', { v: "", w: "javascript:alert(1)" });
    expect(link.missingSlots).toContain(refused("w", "context-rendered-url"));
    expect(liveUses(link.html, "alert(1)")).toEqual([]);
  });

  it('refuses `""` before `/>`, which closes the SVG: the script after it is HTML', () => {
    const r = render('<svg class="icon" width={{w}}/><script src="{{s}}"></script>', {
      w: "",
      s: "https://evil.example/x.js",
    });
    expect(r.missingSlots).toEqual([
      refused("w", "context-rendered-unquoted-empty"),
      refused("s", "context-rendered-code-url"),
    ]);
    expect(r.html).not.toContain("evil.example");
  });

  it('keeps `""` before whitespace or the tag\'s end', () => {
    for (const html of ['<b title={{v}} class="x">y</b>', "<i title={{v}}>z</i>"]) {
      expect(render(html, { v: "" }).missingSlots).toEqual([]);
    }
  });

  it("reads where the module ends from its HTML: the page's next module stays text", () => {
    const opener = render(
      '<svg width="0" height="0"><foreignObject title={{v}}/><svg></foreignObject></svg>',
      { v: "" },
    );
    expect(opener.endsInContent).toBe(renderedEndsInContent(opener.html));
    const mod = (id: string, html: string, value: string) => ({
      moduleId: id,
      slug: id,
      displayName: id,
      html,
      css: "",
      js: "",
      fields: [{ name: "v", kind: "text" as const }],
      contentValues: { v: owned(`${id}/v`, value) },
    });
    const page = composePageWithLayout({
      layoutHtml: '<main><caelo-slot name="content"></caelo-slot></main>',
      layoutCss: "",
      layoutBlocks: [],
      templateHtml: '<caelo-slot name="content"></caelo-slot>',
      templateCss: "",
      blocks: [
        {
          blockName: "content",
          modules: [
            mod(
              "m-a",
              '<svg width="0" height="0"><foreignObject title={{v}}/><svg></foreignObject></svg>',
              "",
            ),
            mod(
              "m-b",
              '<textarea><div><a href="{{v}}">x</a></div></textarea>',
              "javascript:alert(1)",
            ),
          ],
        },
      ],
    });
    expect(liveUses(page.html, "alert(1)")).toEqual([]);
  });
});

describe("#1823 review 2: a <noscript>'s content is markup with JavaScript off", () => {
  it("refuses a value there in an attribute that redirects, sends, loads or moves the base", () => {
    const cases: [string, string, string][] = [
      [
        '<noscript><meta http-equiv="refresh" content="0;url={{v}}"></noscript>',
        "https://evil.example/",
        "context-rendered-meta",
      ],
      [
        '<noscript><form action="{{v}}"><input name="q"></form></noscript>',
        "https://evil.example/",
        "context-rendered-form-target",
      ],
      [
        '<noscript><base href="{{v}}"></noscript>',
        "https://evil.example/",
        "context-rendered-base",
      ],
      [
        '<noscript><iframe src="{{v}}"></iframe></noscript>',
        "https://evil.example/",
        "context-rendered-code-url",
      ],
      [
        '<noscript><link rel="stylesheet" href="{{v}}"></noscript>',
        "https://evil.example/x.css",
        "context-rendered-code-url",
      ],
    ];
    for (const [html, value, rule] of cases) {
      const r = render(html, { v: value });
      expect(r.missingSlots).toEqual([refused("v", rule)]);
      expect(r.html).not.toContain("evil.example");
    }
  });

  it("keeps a lazy image's noscript copy: there the value is a URL held to the link rule", () => {
    const r = render(
      '<img class="lazy" data-src="{{src}}" alt="{{alt}}"><noscript><img src="{{src}}" alt="{{alt}}"></noscript>',
      { src: "https://cdn.example/a.jpg", alt: "Ein Bild" },
    );
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toContain('<noscript><img src="https://cdn.example/a.jpg" alt="Ein Bild">');
    const form = render('<noscript><form action="{{v}}"><input name="q"></form></noscript>', {
      v: "/de/suche/",
    });
    expect(form.missingSlots).toEqual([]);
  });

  it("holds a URL there to the link rule and the whole URL", () => {
    const cases: [string, string, string][] = [
      [
        '<noscript><a href="{{v}}">x</a></noscript>',
        "javascript:alert(1)",
        "context-rendered-url-scheme",
      ],
      [
        '<noscript><a href="{{v}}">x</a></noscript>',
        "//evil.example/",
        "context-rendered-url-protocol-relative",
      ],
      [
        '<noscript><img src="{{v}}" alt=""></noscript>',
        "a b.png",
        "context-rendered-url-characters",
      ],
    ];
    for (const [html, value, rule] of cases) {
      expect(render(html, { v: value }).missingSlots).toEqual([refused("v", rule)]);
    }
    // Fuzz-found: an empty value escaped as the noscript's text, with
    // scripting off part of a URL `///host`.
    const empty = render('<noscript><a href="/{{a}}/{{b}}">x</a></noscript>', {
      a: "",
      b: "/evil.example",
    });
    expect(empty.missingSlots).toEqual([
      refused("a", "context-rendered-url-protocol-relative"),
      refused("b", "context-rendered-url-protocol-relative"),
    ]);
  });

  it("refuses an empty value there that joins the template's text into a host", () => {
    // `/{{a}}/x` with an empty `a` is `//x`: with JavaScript off a base,
    // a refresh, a frame, a stylesheet or a form pointing at another host.
    // Outside a `<noscript>` the same placeholder is refused when read.
    const cases: [string, string][] = [
      ['<noscript><base href="/{{a}}/x"></noscript>', "context-rendered-base"],
      [
        '<noscript><meta http-equiv="refresh" content="0;url=/{{a}}/x"></noscript>',
        "context-rendered-meta",
      ],
      ['<noscript><iframe src="/{{a}}/x"></iframe></noscript>', "context-rendered-code-url"],
      ['<noscript><link rel="stylesheet" href="/{{a}}/x"></noscript>', "context-rendered-code-url"],
      [
        '<noscript><form action="/{{a}}/x"><input name="q"></form></noscript>',
        "context-rendered-form-target",
      ],
    ];
    for (const [html, rule] of cases) {
      const r = render(html, { a: "" });
      expect(r.missingSlots).toEqual([refused("a", rule)]);
      expect(r.html).not.toContain('"//x"');
    }
    // An empty value that is a form's whole target, or stands in text, changes nothing.
    expect(
      render('<noscript><form action="{{a}}"></form></noscript>', { a: "" }).missingSlots,
    ).toEqual([]);
    expect(render("<noscript><p>{{a}}</p></noscript>", { a: "" }).missingSlots).toEqual([]);
  });

  it("keeps a value as text there, as a noscript message is written", () => {
    const r = render('<noscript>{{v}}</noscript><noscript><p class="note">{{v}}</p></noscript>', {
      v: "Bitte JavaScript <aktivieren>",
    });
    expect(r.missingSlots).toEqual([]);
  });
});

describe("#1823 review 3: the whole URL, not only the plugin's part", () => {
  it("refuses an empty value that makes the template's `/…/` a host", () => {
    const r = render('<a href="/{{lang}}/kontakt/">k</a>', { lang: "" });
    expect(r.missingSlots).toEqual([refused("lang", "context-rendered-url-protocol-relative")]);
    expect(r.html).toBe('<a href="/{{lang}}/kontakt/">k</a>');
    const srcset = render('<img srcset="/{{lang}}/a.png 1x" alt="">', { lang: "" });
    expect(srcset.missingSlots).toEqual([
      refused("lang", "context-rendered-url-protocol-relative"),
    ]);
  });

  it("keeps a language, and a host the template names itself", () => {
    expect(render('<a href="/{{lang}}/kontakt/">k</a>', { lang: "de" }).html).toBe(
      '<a href="/de/kontakt/">k</a>',
    );
    const cdn = render('<img src="//cdn.example.com/{{v}}" alt="">', { v: "a.png" });
    expect(cdn.missingSlots).toEqual([]);
  });
});
