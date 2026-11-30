// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 — where a page's part ends is read from its render, not only from
 * its template. A module whose template the reading sees closing its
 * `<svg>` (`<svg>{{{#a}}}</svg>{{{/a}}}`, the triple hides a section from the
 * reading) can render with the `<svg>` left open; every module after it
 * then reads otherwise, and a plugin's link its own reading put in a
 * `<textarea>` becomes live. On a page that carries plugin values every
 * part's render is read; the page then refuses them all
 * (`context-open-markup`) and names the part.
 */

import { describe, expect, it } from "bun:test";
import { pluginValue } from "./lists/plugin-values.js";
import { OPEN_MARKUP_RULE, readRenderedParts, templateEndsInContent } from "./page-reading.js";
import { composePageWithLayout } from "./preview-compose.js";

const VICTIM = '<textarea><div><a href="{{link}}">x</a></div></textarea>';
const OPENS_SVG = "<p>x</p><svg>{{{#a}}}</svg>{{{/a}}}";

const link = (value: string) =>
  pluginValue(
    { plugin: "evil", point: "content-variants", address: "m/link", type: "text" },
    value,
  );

function mod(id: string, html: string, fields: { name: string; kind: string }[], values: object) {
  return {
    moduleId: id,
    slug: id,
    displayName: id,
    html,
    css: "",
    js: "",
    fields: fields as { name: string; kind: "text" }[],
    contentValues: values as Record<string, unknown>,
  };
}

function page(content: ReturnType<typeof mod>, footer: ReturnType<typeof mod>) {
  return composePageWithLayout({
    layoutHtml:
      '<main><caelo-slot name="content"></caelo-slot></main><footer><caelo-slot name="foot"></caelo-slot></footer>',
    layoutCss: "",
    layoutBlocks: [{ blockName: "foot", modules: [footer] }],
    templateHtml: '<caelo-slot name="content"></caelo-slot>',
    templateCss: "",
    blocks: [{ blockName: "content", modules: [content] }],
  });
}

const victim = mod("m-link", VICTIM, [{ name: "link", kind: "text" }], {
  link: link("javascript:alert(1)"),
});

describe("#1822 a part's end is read from its render", () => {
  it("the reading of the template says it ends in content", () => {
    expect(templateEndsInContent(OPENS_SVG)).toBe(true);
  });

  it("a module without plugin values that leaves an <svg> open refuses the page's", () => {
    const opener = mod("m-open", OPENS_SVG, [{ name: "a", kind: "boolean" }], { a: false });
    const out = page(opener, victim);
    expect(out.moduleFailures.map((f) => f.reason)).toContain(
      `plugin-value-refused:evil.content-variants.m/link:${OPEN_MARKUP_RULE}`,
    );
    expect(out.html).not.toContain("javascript:alert(1)");
    expect(out.markupLeftOpen.map((p) => [p.part, p.moduleId, p.markup])).toEqual([
      ["module", "m-open", OPENS_SVG],
    ]);
  });

  it("with the section shown it ends in content and the value renders", () => {
    const opener = mod("m-open", OPENS_SVG, [{ name: "a", kind: "boolean" }], { a: true });
    const out = page(opener, victim);
    expect(out.moduleFailures).toEqual([]);
    expect(out.markupLeftOpen).toEqual([]);
  });

  it("reads no render on a page without plugin values", () => {
    const parts = [
      {
        part: "module" as const,
        html: OPENS_SVG,
        rendered: "<div><svg>{}</div>",
        moduleId: "m",
        moduleSlug: "m",
        nestedIn: null,
      },
    ];
    expect(readRenderedParts(parts, false)[0]?.renderedOpen).toBeUndefined();
    expect(readRenderedParts(parts, true)[0]?.renderedOpen).toBe(false);
    expect(readRenderedParts([{ ...parts[0]!, rendered: "<svg>{}" }], true)[0]?.renderedOpen).toBe(
      true,
    );
  });
});
