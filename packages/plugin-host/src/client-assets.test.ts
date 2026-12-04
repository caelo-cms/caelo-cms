// SPDX-License-Identifier: MPL-2.0

/**
 * Referencing plugin client assets from a page.
 *
 * The load-bearing cases are placement and parity. CSS must land in
 * `<head>` (a plugin surface that flashes unstyled is a visible defect)
 * and JS last in `<body>` deferred (a runtime that blocks first paint
 * is worse than the problem it solves). Linked and inline modes must
 * carry the same content, because the editor preview uses one and the
 * deploy the other — a consent dialog that works in preview and is
 * missing on the live site is exactly what this parity prevents.
 */

import { describe, expect, it } from "bun:test";
import { composePageWithLayout, PAGE_BODY_END } from "@caelo-cms/shared";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import {
  dataBlockJson,
  INLINE_CSS_MAX_BYTES,
  injectPluginAssets,
  type PluginClientAsset,
  plainJsonProblem,
  withAssetContent,
} from "./client-assets.js";

const DOC = `<html><head><title>t</title></head><body><main>x</main>${PAGE_BODY_END}</body></html>`;
/** The composer's mark of the layout's own body end, read as content (#1929 review). */
const BODY = { mark: PAGE_BODY_END, inContent: true } as const;

function asset(over: Partial<PluginClientAsset> = {}): PluginClientAsset {
  return {
    pluginSlug: "consent-manager",
    fileName: "runtime.js",
    kind: "js",
    content: "console.log(1)",
    relPath: "_caelo/plugin/consent-manager/runtime.abc123.js",
    publicPath: "/_caelo/plugin/consent-manager/runtime.abc123.js",
    ...over,
  };
}

describe("plugin client assets — page injection", () => {
  it("links JS deferred at the end of body and CSS in head", () => {
    const html = injectPluginAssets(
      DOC,
      [
        asset(),
        asset({
          fileName: "runtime.css",
          kind: "css",
          // Above the inline limit, so it is linked (#1124 inlines smaller ones).
          content: `.x{}${" ".repeat(INLINE_CSS_MAX_BYTES)}`,
          publicPath: "/_caelo/plugin/consent-manager/runtime.def456.css",
        }),
      ],
      "linked",
      BODY,
    ).html;
    expect(html).toContain(
      '<link rel="stylesheet" href="/_caelo/plugin/consent-manager/runtime.def456.css"',
    );
    expect(html).toContain('<script defer src="/_caelo/plugin/consent-manager/runtime.abc123.js"');
    // Placement, not just presence.
    expect(html.indexOf('<link rel="stylesheet"')).toBeLessThan(html.indexOf("</head>"));
    expect(html.indexOf("<script defer")).toBeGreaterThan(html.indexOf("<main>"));
  });

  it("inlines a small stylesheet on a deployed page instead of a blocking link (#1124)", () => {
    const html = injectPluginAssets(
      DOC,
      [asset({ fileName: "runtime.css", kind: "css", content: "[data-x]{display:none}" })],
      "linked",
      BODY,
    ).html;
    expect(html).not.toContain('rel="stylesheet"');
    expect(html).toContain(
      '<style data-caelo-plugin="consent-manager">\n[data-x]{display:none}\n</style>',
    );
    expect(html.indexOf("<style")).toBeLessThan(html.indexOf("</head>"));
  });

  it("still links a stylesheet above the inline limit", () => {
    const content = `.x{}${" ".repeat(INLINE_CSS_MAX_BYTES)}`;
    const html = injectPluginAssets(
      DOC,
      [
        asset({
          fileName: "runtime.css",
          kind: "css",
          content,
          publicPath: "/_caelo/plugin/consent-manager/runtime.def456.css",
        }),
      ],
      "linked",
      BODY,
    ).html;
    expect(html).toContain(
      '<link rel="stylesheet" href="/_caelo/plugin/consent-manager/runtime.def456.css"',
    );
    expect(html).not.toContain("<style");
  });

  it("escapes a closing </style> in a small stylesheet inlined on a deployed page", () => {
    const html = injectPluginAssets(
      DOC,
      [asset({ kind: "css", content: ".x{content:'</style><script>evil()</script>'}" })],
      "linked",
      BODY,
    ).html;
    expect(html).not.toContain("</style><script>");
  });

  it("inlines the identical content for the preview", () => {
    const html = injectPluginAssets(DOC, [asset()], "inline", BODY).html;
    expect(html).toContain("console.log(1)");
    // No src — the preview iframe has no build directory to serve from.
    expect(html).not.toContain("src=");
    expect(html).toContain('data-caelo-plugin="consent-manager"');
  });

  it("inlines plugin content verbatim, even with `$` replacement patterns", () => {
    // A string replacement would expand `$&` / `$'` inside the content.
    const content = 'var a = s.replace(/x/, "$&$\'");';
    const html = injectPluginAssets(DOC, [asset({ content })], "inline", BODY).html;
    expect(html).toContain(content);
  });

  it("leaves a fragment untouched", () => {
    // The module-only preview render is not a document and cannot carry
    // a runtime; silently appending to it would produce stray tags.
    const frag = "<section>hi</section>";
    // #1929 review — a page without the composer's body-end mark has no
    // place for a runtime at all: refused loudly, never appended.
    expect(() => injectPluginAssets(frag, [asset()], "linked", BODY)).toThrow("body-end mark");
  });

  it("is a no-op when no plugin contributes", () => {
    expect(injectPluginAssets(DOC, [], "linked", BODY).html).toBe(DOC.replace(PAGE_BODY_END, ""));
  });

  it("escapes the reference so a slug can never break out of the attribute", () => {
    const html = injectPluginAssets(
      DOC,
      [asset({ publicPath: '/x".js" onload="evil()' })],
      "linked",
      BODY,
    ).html;
    expect(html).not.toContain('onload="evil()"');
    expect(html).toContain("&quot;");
  });

  it("escapes closing </style> and </script> tags in inline mode", () => {
    const html = injectPluginAssets(
      DOC,
      [
        asset({ kind: "css", content: ".x{content:'</style><script>evil()</script>'}" }),
        asset({ kind: "js", content: 'const s = "</script><script>evil()</script>";' }),
      ],
      "inline",
      BODY,
    ).html;
    expect(html).not.toContain("</style><script>");
    expect(html).not.toContain("</script><script>");
  });

  it("ships a JS asset that spells </script as a data: URL carrying the exact bytes", () => {
    // `0</script/.test(v)` is valid JS that any `<\/script` rewrite breaks.
    const content = "const v = 1; window.r = 0</script/.test(String(v));";
    const html = injectPluginAssets(DOC, [asset({ kind: "js", content })], "inline", BODY).html;
    const src = /<script defer src="data:text\/javascript;charset=utf-8;base64,([^"]+)"/.exec(html);
    expect(src).not.toBeNull();
    expect(Buffer.from(src?.[1] ?? "", "base64").toString("utf8")).toBe(content);
    expect(html).not.toContain("0</script/");
  });

  it("encodes a JS asset holding <!-- too (script-data escape would swallow the close)", () => {
    const content = "var s = '<!--<script>';";
    const html = injectPluginAssets(DOC, [asset({ kind: "js", content })], "inline", BODY).html;
    const src = /<script defer src="data:text\/javascript;charset=utf-8;base64,([^"]+)"/.exec(html);
    expect(src).not.toBeNull();
    expect(Buffer.from(src?.[1] ?? "", "base64").toString("utf8")).toBe(content);
  });
});

describe("withAssetContent", () => {
  it("names the file by the hash of the new body", () => {
    const source = asset({ content: "console.log( 1 );\n" });
    const a = withAssetContent(source, "console.log(1);");
    const b = withAssetContent(source, "console.log(2);");
    expect(a.content).toBe("console.log(1);");
    expect(a.relPath).toMatch(/^_caelo\/plugin\/consent-manager\/runtime\.[0-9a-f]{12}\.js$/);
    expect(a.publicPath).toBe(`/${a.relPath}`);
    expect(a.relPath).not.toBe(b.relPath);
    expect(withAssetContent(source, "console.log(1);").relPath).toBe(a.relPath);
  });

  it("inlines the new body where small CSS is inlined", () => {
    const css = withAssetContent(
      asset({ fileName: "runtime.css", kind: "css", content: ".a {\n  color: red;\n}\n" }),
      ".a{color:red}",
    );
    const html = injectPluginAssets(DOC, [css], "linked", BODY).html;
    expect(html).toContain(".a{color:red}");
    expect(html).not.toContain("color: red");
  });
});

describe("#1729 — consent-gated scripts and build data", () => {
  it("parks a script that needs consent, so nothing of it loads before", () => {
    for (const mode of ["linked", "inline"] as const) {
      const html = injectPluginAssets(
        DOC,
        [asset({ pluginSlug: "probe", consent: ["analytics", "marketing"] })],
        mode,
        BODY,
      ).html;
      expect(html).toContain('<script type="text/plain" data-caelo-consent="analytics marketing"');
      expect(html).not.toContain("<script defer");
      expect(html).not.toMatch(/<script[^>]* src=/);
      const src = /data-caelo-src="([^"]+)"/.exec(html)?.[1] ?? "";
      if (mode === "linked") expect(src).toBe("/_caelo/plugin/consent-manager/runtime.abc123.js");
      // The preview parks the same bytes, so the provider starts it the same way.
      else expect(Buffer.from(src.split(",")[1] ?? "", "base64").toString()).toBe("console.log(1)");
    }
  });

  it("puts each data block before the scripts, in both modes alike", () => {
    const data = asset({ kind: "data", fileName: "data.json", content: '{"a":1}' });
    const linked = injectPluginAssets(DOC, [asset(), data], "linked", BODY).html;
    const inline = injectPluginAssets(DOC, [asset(), data], "inline", BODY).html;
    const block =
      '<script type="application/json" data-caelo-plugin-data="consent-manager">{"a":1}</script>';
    for (const html of [linked, inline]) {
      expect(html).toContain(block);
      expect(html.indexOf(block)).toBeLessThan(html.indexOf("<script defer"));
    }
  });

  it("escapes what could end or change a data block", () => {
    const json = dataBlockJson({ a: "</script><!--<script>", b: "\u2028\u2029" });
    expect(json).not.toContain("<");
    expect(json).not.toContain("\u2028");
    expect(JSON.parse(json)).toEqual({ a: "</script><!--<script>", b: "\u2028\u2029" });
  });

  it.each([
    [{ __proto__: null, ok: 1 }, null],
    [JSON.parse('{"__proto__":{"x":1}}'), 'data: the key "__proto__"'],
    [{ a: [{ constructor: 1 }] }, 'data.a[0]: the key "constructor"'],
    [{ a: () => 1 }, "data.a: a function is not JSON"],
    [{ a: Number.NaN }, "data.a: not a finite number"],
    [{ a: new Map() }, "data.a: not a plain object"],
  ])("plain JSON only: %p", (value, problem) => {
    const found = plainJsonProblem(value);
    if (problem === null) expect(found).toBeNull();
    else expect(found).toStartWith(problem);
  });
});

/**
 * #1929 review — the data block and the scripts go before the layout's own
 * `</body>`, the last one in the page, never into a module's `<script>`
 * string that holds `</body>` as text; and the data's JSON is escaped for
 * an HTML script context, so it is inert wherever it stands.
 */
describe("plugin client assets — at the composer's body-end mark (#1929 review)", () => {
  // A value that would run if it ever stood in a script's source: it closes
  // a quoted string, a comment and a template literal's expression.
  const EVIL = `nice';alert(1)//\`$` + "{alert(2)}`";
  const data = () =>
    asset({
      kind: "data",
      fileName: "data.json",
      content: dataBlockJson({ latest: EVIL }),
    });
  const page = (body: string, tail = "") =>
    `<html><head></head><body>${body}${PAGE_BODY_END}</body>${tail}</html>`;
  /** The scripts as a browser reads the page: [type attribute, text]. */
  const scriptsOf = (html: string): [string, string][] => {
    const out: [string, string][] = [];
    const walk = (n: DefaultTreeAdapterTypes.Node): void => {
      const el = n as DefaultTreeAdapterTypes.Element;
      if (el.tagName === "script") {
        const text =
          (el.childNodes?.[0] as DefaultTreeAdapterTypes.TextNode | undefined)?.value ?? "";
        out.push([el.attrs.find((a) => a.name === "type")?.value ?? "", text]);
      }
      for (const c of (el as unknown as { childNodes?: DefaultTreeAdapterTypes.Node[] })
        .childNodes ?? [])
        walk(c);
    };
    walk(parse(html));
    return out;
  };
  /** The data block stands as its own JSON block, its value whole, and no other script holds it. */
  const inert = (html: string) => {
    const scripts = scriptsOf(html);
    const blocks = scripts.filter(([type]) => type === "application/json");
    expect(blocks).toHaveLength(1);
    expect(JSON.parse(blocks[0]?.[1] ?? "")).toEqual({ latest: EVIL });
    for (const [type, text] of scripts) {
      if (type !== "application/json") expect(text).not.toContain("alert");
    }
  };

  it("works on a normal layout: the data, then the plugin's script, before the body's end", () => {
    const { html, leftOut } = injectPluginAssets(
      page("<main>x</main>"),
      [data(), asset()],
      "linked",
      BODY,
    );
    expect(leftOut).toBe(false);
    expect(html).toContain('<script defer src="/_caelo/plugin/consent-manager/runtime.abc123.js"');
    expect(html.indexOf("data-caelo-plugin-data")).toBeLessThan(html.indexOf("<script defer src="));
    expect(html).not.toContain(PAGE_BODY_END);
    inert(html);
  });

  it("keeps the data out of a module script whose string holds </body>", () => {
    const body = "<p>x</p><script>var s = '</body>'; render(s);</script>";
    const { html } = injectPluginAssets(page(body), [data(), asset()], "linked", BODY);
    expect(html).toContain(body);
    inert(html);
  });

  it("puts them before the layout's </body>, not after a slot, comment or script that follows it", () => {
    for (const tail of [
      "<script>var s = `</body>`; track(s);</script>",
      "<script>var end = '</body>';</script>",
      "<!-- </body> -->",
    ]) {
      const { html } = injectPluginAssets(
        page("<main>x</main>", tail),
        [data(), asset()],
        "linked",
        BODY,
      );
      expect(html.indexOf("<script defer src=")).toBeLessThan(html.indexOf("</body>"));
      inert(html);
    }
  });

  it("leaves them out, and says so, where the page does not read as content at the body's end", () => {
    // A module left a <script> open before the body's end.
    const open = page("<p>x</p><script>var s = ");
    const { html, leftOut } = injectPluginAssets(open, [data(), asset()], "linked", {
      mark: PAGE_BODY_END,
      inContent: false,
    });
    expect(leftOut).toBe(true);
    expect(html).not.toContain("data-caelo-plugin-data");
    expect(html).not.toContain(PAGE_BODY_END);
  });

  it("escapes <, >, &, quotes, backticks, $, / and the line separators; the value parses the same", () => {
    const value = {
      a: "</script><!-- -->",
      b: "x & y",
      c: "\u2028\u2029",
      d: `${EVIL}*/`,
    };
    const json = dataBlockJson(value);
    expect(json).not.toMatch(/[<>&'`$\u2028\u2029]/);
    expect(json).not.toContain("*/");
    expect(JSON.parse(json)).toEqual(value);
  });

  it("composed with the layouts the review found: inert or left out, never in a script", () => {
    const mod = (id: string, html: string) => ({
      moduleId: id,
      slug: id,
      displayName: id,
      html,
      css: "",
      js: "",
    });
    const shapes: Record<
      string,
      { layout: string; main: string; tail?: string; leftOut: boolean }
    > = {
      "a slot after the layout's </body> holding a script with `</body>`": {
        layout:
          '<!doctype html><html><head></head><body><caelo-slot name="content"></caelo-slot></body><caelo-slot name="tail"></caelo-slot></html>',
        main: "<p>x</p>",
        tail: "<script>var s = `</body>`; track(s);</script>",
        leftOut: false,
      },
      "the layout's own script after </body> holding '</body>'": {
        layout:
          "<!doctype html><html><head></head><body><caelo-slot name=\"content\"></caelo-slot></body><script>var end = '</body>';</script></html>",
        main: "<p>x</p>",
        leftOut: false,
      },
      "a comment after </body>": {
        layout:
          '<!doctype html><html><head></head><body><caelo-slot name="content"></caelo-slot></body><!-- </body> --></html>',
        main: "<p>x</p>",
        leftOut: false,
      },
      "a layout with no </body>": {
        layout: '<!doctype html><html><head></head><body><caelo-slot name="content"></caelo-slot>',
        main: "<p>x</p><script>var s = '</body>'; render(s);</script>",
        leftOut: false,
      },
      "a module that leaves a <script> open before the body's end": {
        layout:
          '<!doctype html><html><head></head><body><caelo-slot name="content"></caelo-slot></body></html>',
        main: "<p>x</p><script>var s = ",
        leftOut: true,
      },
    };
    for (const [name, c] of Object.entries(shapes)) {
      const composed = composePageWithLayout({
        layoutHtml: c.layout,
        layoutCss: "",
        layoutBlocks: c.tail ? [{ blockName: "tail", modules: [mod("t", c.tail)] }] : [],
        templateHtml: '<caelo-slot name="main"></caelo-slot>',
        templateCss: "",
        blocks: [{ blockName: "main", modules: [mod("m", c.main)] }],
        markBodyEnd: true,
      });
      const { html, leftOut } = injectPluginAssets(composed.html, [data(), asset()], "linked", {
        mark: PAGE_BODY_END,
        inContent: composed.bodyEndInContent(),
      });
      expect({ name, leftOut }).toEqual({ name, leftOut: c.leftOut });
      if (c.leftOut) {
        expect(html).not.toContain("data-caelo-plugin-data");
      } else {
        inert(html);
        // The plugin's script runs: a script element of its own, in the body.
        expect(scriptsOf(html).some(([type, text]) => type === "" && text === "")).toBe(true);
        expect(html).toContain(
          '<script defer src="/_caelo/plugin/consent-manager/runtime.abc123.js"',
        );
      }
    }
  });
});
