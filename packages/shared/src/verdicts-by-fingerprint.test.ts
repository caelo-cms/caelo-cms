// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 (decision 4 of the "Fast Stage" plan) — the two safety checks
 * inside every render run once per distinct value and template, and
 * remember the verdict by their fingerprints: the same protection, never
 * repeated. A value on a thousand pages is read once; a changed template is
 * a new reading, read again; a value that breaks the markup is still caught
 * on every page that shows it.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { clearCoreVerdicts, coreVerdictStats } from "./core-value-structure.js";
import { type PluginValueOrigin, pluginValue } from "./lists/plugin-values.js";
import { renderTemplate } from "./template-engine.js";
import { renderedVerificationCount } from "./template-verification.js";

beforeEach(() => clearCoreVerdicts());

const BODY = Array.from(
  { length: 12 },
  (_, i) => `<p>Paragraph ${i}: <a href="/x">a link</a>.</p>`,
).join("");

function renderCopy(html: string, body: string) {
  return renderTemplate({
    html,
    fields: [{ name: "body", kind: "richtext" }],
    contentValues: { body },
  });
}

describe("core values (#1748) by fingerprint", () => {
  it("a rich text placed 1,000 times is read once", () => {
    const html = '<section class="copy-1875">{{{body}}}</section>';
    const before = coreVerdictStats().checks;
    for (let n = 0; n < 1000; n += 1) {
      const r = renderCopy(html, BODY);
      expect(r.html).toBe(`<section class="copy-1875">${BODY}</section>`);
      expect(r.missingSlots).toEqual([]);
    }
    expect(coreVerdictStats().checks - before).toBe(1);
  });

  it("a value that breaks the markup is caught on every one of 1,000 pages, read once", () => {
    const html = '<div class="break-1875"><p>{{{body}}}</p></div>';
    const broken = "fine</p></div><p>now outside";
    const before = coreVerdictStats().checks;
    for (let n = 0; n < 1000; n += 1) {
      const r = renderCopy(html, broken);
      expect(r.missingSlots.some((m) => m.startsWith("value-breaks-markup:body:"))).toBe(true);
    }
    expect(coreVerdictStats().checks - before).toBe(1);
  });

  it("a changed template is a new fingerprint: the same value is read again, and still caught", () => {
    const broken = "fine</p></div><p>now outside";
    const first = renderCopy("<div><p>{{{body}}}</p></div>", broken);
    const before = coreVerdictStats().checks;
    const changed = renderCopy('<div class="changed"><p>{{{body}}}</p></div>', broken);
    expect(coreVerdictStats().checks - before).toBe(1);
    expect(first.missingSlots).toEqual(changed.missingSlots);
    expect(changed.missingSlots.some((m) => m.startsWith("value-breaks-markup:body:"))).toBe(true);
    // A changed value at the same place too.
    const again = coreVerdictStats().checks;
    renderCopy('<div class="changed"><p>{{{body}}}</p></div>', `${broken}!`);
    expect(coreVerdictStats().checks - again).toBe(1);
  });

  it("a value that leaves the markup alone in one place is still caught in another", () => {
    const value = "<p>a paragraph</p>";
    expect(renderCopy("<section>{{{body}}}</section>", value).missingSlots).toEqual([]);
    // Inside a <p>, the value's <p> closes the module's: a problem there.
    const inP = renderCopy("<p>{{{body}}}</p>", value);
    expect(inP.missingSlots.some((m) => m.startsWith("value-breaks-markup:body:"))).toBe(true);
  });
});

describe("plugin values (#1822) by fingerprint", () => {
  const ORIGIN: PluginValueOrigin = {
    plugin: "international-site",
    point: "content-variants",
    address: "layout:header:0/title",
    type: "text",
  };
  const owned = (v: string) => pluginValue(ORIGIN, v);

  it("the same render of a module with a plugin's value is verified once", () => {
    const html =
      '<header class="hdr-1875"><h1>{{title}}</h1><a title="{{title}}" href="/">x</a></header>';
    const before = renderedVerificationCount();
    for (let n = 0; n < 500; n += 1) {
      const r = renderTemplate({
        html,
        fields: [{ name: "title", kind: "text" }],
        contentValues: { title: owned("Willkommen") },
      });
      expect(r.missingSlots).toEqual([]);
      expect(r.html).toContain("<h1>Willkommen</h1>");
    }
    expect(renderedVerificationCount() - before).toBe(1);
    // Another value is another render: verified again.
    renderTemplate({
      html,
      fields: [{ name: "title", kind: "text" }],
      contentValues: { title: owned("Bienvenue") },
    });
    expect(renderedVerificationCount() - before).toBe(2);
  });

  it("a value refused where it lands is refused on every page, and again after the template changes", () => {
    // #1822 case A: a section tag inside a `{{! comment }}` makes the
    // reading and the engine disagree; the render's own bytes refuse it.
    const fields = [
      { name: "a", kind: "boolean" as const },
      { name: "v", kind: "text" as const },
    ];
    const refusal =
      "plugin-value-refused:international-site.content-variants.layout:header:0/title:context-rendered-event-handler";
    const render = (html: string) =>
      renderTemplate({ html, fields, contentValues: { a: false, v: owned("alert(1)") } });
    const html = '<button o{{! {{#a}} }}x{{! {{/a}} }}nclick="{{v}}">b</button>';
    const before = renderedVerificationCount();
    for (let n = 0; n < 200; n += 1) {
      const r = render(html);
      expect(r.missingSlots).toEqual([refusal]);
      expect(r.html).toBe('<button onclick="{{v}}">b</button>');
    }
    // At most two verifications for all 200 pages (the refusal, then what
    // is left once the value is refused): each remembered.
    const perPage = renderedVerificationCount() - before;
    expect(perPage).toBeLessThanOrEqual(2);
    const changed = render(
      '<button class="c" o{{! {{#a}} }}x{{! {{/a}} }}nclick="{{v}}">b</button>',
    );
    expect(changed.missingSlots).toEqual([refusal]);
    expect(renderedVerificationCount() - before).toBeGreaterThan(perPage);
  });
});
