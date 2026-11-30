// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 — a seeded fuzz of the reading/engine mismatches, run in every unit
 * run: templates built from the shapes the review found (section tags in
 * `{{! }}` comments and `{{{triples}}}`, blocks that open or close elements
 * when they repeat, undeclared and uppercase sections, empty core values next
 * to `/` and `>`) around places whose escaping depends on the reading,
 * rendered by the real engine with hostile plugin values and every section a
 * boolean or a local list of 0–2 entries. Read as a browser parses the page
 * (`liveUses`), no accepted value may run or send: an event handler, a
 * script-scheme or protocol-relative URL, a form target off the site, a
 * script or style body, a tag or attribute name. On main (bff99c859) the
 * same seed renders hostile values live. The classes of the verification's
 * refusals, each a place where the reading and the render disagree, are
 * logged, so the reading's gaps stay visible.
 */

import { describe, expect, it } from "bun:test";
import { fixtureData, PAGE } from "./lists/list-fixtures.test.js";
import { pluginValue } from "./lists/plugin-values.js";
import { createListRenderContext } from "./lists/resolve.js";
import { renderTemplate, type TemplateField } from "./template-engine.js";
import { liveUses } from "./template-verification-oracle.test.js";

const lists = createListRenderContext(fixtureData({})).forPage(PAGE.home, {});

/** A small deterministic generator (mulberry32). */
function generator(seed: number) {
  let s = seed;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
  return { rnd, pick };
}

const OPEN = [
  "<svg>",
  "<math><mi>",
  "<select>",
  "<textarea>",
  "<title>",
  "<noscript>",
  "<style>",
  "<script>",
  "<!--",
  "<table>",
  "<svg><foreignObject>",
  "<template>",
  "<xmp>",
  "<p>",
  "<a>",
  "<b>",
  "<svg><desc>",
  "<![CDATA[",
];
const CLOSE = [
  "</svg>",
  "</mi></math>",
  "</select>",
  "</textarea>",
  "</title>",
  "</noscript>",
  "</style>",
  "</script>",
  "-->",
  "</table>",
  "</foreignObject></svg>",
  "</template>",
  "</xmp>",
  "</p>",
  "</a>",
  "</b>",
  "</div>",
  "]]>",
];

function templates(seed: number, count: number): string[] {
  const { rnd, pick } = generator(seed);
  let v = 0;
  const value = () => `{{v${v++}}}`;
  const tag = (kind: string, name: string) =>
    pick([
      `{{${kind}${name}}}`,
      `{{${kind}${name}}}`,
      `{{! {{${kind}${name}}} }}`,
      `{{{${kind}${name}}}}`,
      `{{ ${kind}${name} }}`,
      `{{${kind}${name.toUpperCase()}}}`,
    ]);
  const gadget = (): string => {
    const n = rnd() < 0.2 ? pick(["u0", "u1"]) : pick(["s0", "s1", "s2"]);
    const inv = rnd() < 0.25 ? "^" : "#";
    return pick([
      () => `${tag(inv, n)}${pick(OPEN)}${tag("/", n)}`,
      () => `${tag(inv, n)}${pick(CLOSE)}${tag("/", n)}`,
      () => `${pick(OPEN)}${tag(inv, n)}${pick(CLOSE)}${tag("/", n)}`,
      () =>
        `<${pick(["noscript", "textarea", "svg", "title", "select", "style"])}${tag(inv, n)} ${pick(['class="x"', "a", "/"])}${tag("/", n)}>`,
      () =>
        `<svg><${pick(["foreignObject", "g", "desc"])} a${pick(["/", " /", ""])}{{c0}}${pick([">", "/>"])}`,
      () => `<a title="${tag(inv, n)}${pick(["<style>", "<script>", "x"])}${tag("/", n)}">x</a>`,
    ])();
  };
  const victim = (): string =>
    pick([
      () => `<textarea><div><a href="${value()}">x</a></div></textarea>`,
      () => `<noscript><a href="${value()}">x</a></noscript>`,
      () => `<title><a href="${value()}">x</a></title>`,
      () => `<a href="${value()}">x</a>`,
      () => `<a href="/x/${value()}">x</a>`,
      () => `<b title="${value()}">x</b>`,
      () => `<b title=${value()}>x</b>`,
      () => `<form action="${value()}"></form>`,
      () => `<button o${gadget()}nclick="${value()}">b</button>`,
      () => `<a h${gadget()}ref="${value()}">x</a>`,
      () => `<a href="${gadget()}${value()}">x</a>`,
    ])();
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    v = 0;
    let body = "";
    for (let k = 0; k < 1 + Math.floor(rnd() * 4); k += 1)
      body += rnd() < 0.55 ? gadget() : victim();
    out.push(`<div>${body}${victim()}</div>`);
  }
  return out;
}

const PAYLOADS = (i: number) => [
  `javascript:alert(${i})//qqv`,
  `x onmouseover=alert(${i}) qqv=1`,
  `alert(${i});qqv`,
  `//evil.example/qqv`,
  `/qqv`,
  "qqv",
];

describe("#1822 seeded fuzz of reading/engine mismatches", () => {
  it("renders no accepted plugin value live, and logs where the render disagreed", () => {
    const { rnd, pick } = generator(1822);
    const disagreements = new Map<string, number>();
    let renders = 0;
    let accepted = 0;
    const bypasses: string[] = [];
    for (const html of templates(1822, 600)) {
      const names = [...new Set([...html.matchAll(/\{\{(v\d+)\}\}/g)].map((m) => m[1] as string))];
      for (let trial = 0; trial < 4; trial += 1) {
        const fields: TemplateField[] = [];
        const contentValues: Record<string, unknown> = {};
        for (const s of ["s0", "s1", "s2"]) {
          if (rnd() < 0.5) {
            fields.push({ name: s, kind: "boolean" });
            contentValues[s] = rnd() < 0.5;
          } else {
            fields.push({ name: s, kind: "list", listType: "tags", bind: "local" });
            contentValues[s] = Array.from({ length: Math.floor(rnd() * 3) }, (_, k) => ({
              id: `00000000-0000-4000-8000-00000000090${k}`,
              node: "tag",
              values: { name: "T", slug: "t" },
            }));
          }
        }
        fields.push({ name: "c0", kind: "text" });
        contentValues.c0 = pick(["", "", "y", "!"]);
        for (const [k, name] of names.entries()) {
          fields.push({ name, kind: "text" });
          contentValues[name] = pluginValue(
            { plugin: "evil", point: "content-variants", address: name, type: "text" },
            pick(PAYLOADS(k)),
          );
        }
        let r: ReturnType<typeof renderTemplate>;
        try {
          r = renderTemplate({
            html,
            fields,
            contentValues,
            lists,
            listHolder: { contentInstanceId: "00000000-0000-4000-8000-000000000999" },
          });
        } catch {
          // Mustache refuses an unclosed section: no page renders.
          continue;
        }
        renders += 1;
        for (const m of r.missingSlots) {
          if (!m.includes(":context-rendered-")) continue;
          const rule = m.slice(m.lastIndexOf(":") + 1);
          disagreements.set(rule, (disagreements.get(rule) ?? 0) + 1);
        }
        if (!r.html.includes("qqv")) continue;
        accepted += 1;
        const live = liveUses(r.html, "qqv");
        if (live.length > 0) bypasses.push(`${live.join(",")}: ${html}`);
      }
    }
    // The test log: where the reading and the render disagreed.
    console.log(
      `#1822 fuzz: ${renders} renders, ${accepted} with an accepted plugin value; verification refused:`,
      Object.fromEntries([...disagreements].sort((a, b) => b[1] - a[1])),
    );
    expect(bypasses).toEqual([]);
    expect(accepted).toBeGreaterThan(400);
    expect(disagreements.size).toBeGreaterThan(0);
  });
});
