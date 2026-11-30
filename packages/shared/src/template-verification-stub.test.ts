// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 — the render-time verification is the authority, not the static
 * reading. Here the reading is replaced by a wrong one that puts every
 * value tag in element content (as a reading with a gap would): the engine
 * escapes each plugin value as text, and the verification, which reads the
 * rendered page, refuses the ones that landed in an event handler, a URL or
 * a script. Its own file: `mock.module` replaces the reading for every
 * module of the process, so it is put back after this file's tests, also
 * for a run without `--isolate`.
 */

import { afterAll, describe, expect, it, mock } from "bun:test";
import type { PlaceholderContext } from "./lists/plugin-values.js";
import * as reading from "./template-contexts.js";

const CONTENT: PlaceholderContext = { kind: "text", markup: true };
// Taken before the mock: it replaces the namespace's bindings too.
const realReading = { ...reading };

/** The real reading of `html`, with every value tag claimed to stand in element content. */
function wrongReading(html: string): reading.PlaceholderContexts {
  const real = realReading.placeholderContexts(html);
  const byStart = new Map<number, PlaceholderContext>();
  const expected = new Map<number, reading.ValuePlace>();
  for (const start of real.byStart.keys()) {
    byStart.set(start, CONTENT);
    expected.set(start, { at: "text", kind: "content" });
  }
  return { ...real, byStart, expected };
}

mock.module("./template-contexts.js", () => ({
  ...realReading,
  placeholderContexts: wrongReading,
  placeholderContextAt: (html: string, offset: number) =>
    wrongReading(html).byStart.get(offset) ?? { kind: "refused", rule: "context-markup" },
}));

// `mock.module` holds for the whole process: a run without `--isolate`
// would hand the wrong reading to every file after this one. Put the real
// reading back when this file is done.
afterAll(() => {
  mock.module("./template-contexts.js", () => realReading);
});

const { renderTemplate } = await import("./template-engine.js");
const { pluginValue } = await import("./lists/plugin-values.js");

function render(html: string, value: string) {
  return renderTemplate({
    html,
    fields: [{ name: "v", kind: "text" }],
    contentValues: {
      v: pluginValue(
        { plugin: "evil", point: "content-variants", address: "v", type: "text" },
        value,
      ),
    },
  });
}

describe("#1822 a wrong static reading is caught by the verification", () => {
  it("is wrong: it escapes a value in an event handler as text", () => {
    expect(wrongReading('<b onclick="{{v}}">x</b>').byStart.get(12)).toEqual(CONTENT);
  });

  it("refuses the value the wrong reading put in an event handler, a URL, a script", () => {
    const cases: [string, string, string][] = [
      ['<b onclick="{{v}}">x</b>', "alert(1)", "context-rendered-event-handler"],
      ['<a href="{{v}}">x</a>', "javascript:alert(1)", "context-rendered-url"],
      ["<script>{{v}}</script>", "alert(1)", "context-rendered-script"],
      // Escaped as text, its spaces leave the unquoted value: the bytes stand in names.
      ["<b title={{v}}>x</b>", "x onmouseover=alert(1)", "context-rendered-tag"],
    ];
    for (const [html, value, rule] of cases) {
      const r = render(html, value);
      expect(r.missingSlots).toEqual([`plugin-value-refused:evil.content-variants.v:${rule}`]);
      expect(r.html).not.toContain("alert(1)");
    }
  });

  it("keeps a value where the wrong reading happens to be right", () => {
    const r = render("<p>{{v}}</p>", "<b>a</b>");
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toBe("<p>&lt;b&gt;a&lt;/b&gt;</p>");
  });
});
