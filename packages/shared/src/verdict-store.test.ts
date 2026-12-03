// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — stored clean verdicts skip no check (`verdict-store.ts`).
 *
 * 1. Held against the full check: random values in the places of real
 *    module templates, and random renders, are checked once with a store
 *    recording what each check found clean, then again with that store in
 *    place. Every verdict of the second pass equals the check's own, so no
 *    key stands for an input the check would judge otherwise: a value fine
 *    in one place and breaking in another never shares a key.
 * 2. The fingerprint every key carries is the hash of the checks' import
 *    closure and the packages it imports, computed here: a change to the
 *    checks is a new fingerprint, so old keys never vouch for new rules.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearCoreVerdicts, coreValueProblem, coreValueProblemAt } from "./core-value-structure.js";
import { type CorePlace, placeholderContexts } from "./template-contexts.js";
import { renderedEndsInContent, verifyRenderedPlaces } from "./template-verification.js";
import {
  useVerdictStore,
  VERDICT_CHECKS_FINGERPRINT,
  type VerdictCheck,
  type VerdictStore,
} from "./verdict-store.js";

/** A store that remembers what it was told, and counts what it was asked. */
class MemoryStore implements VerdictStore {
  readonly keys = new Set<string>();
  hits = 0;
  knownClean(check: VerdictCheck, input: string): boolean {
    const known = this.keys.has(`${check}\u0000${input}`);
    if (known) this.hits += 1;
    return known;
  }
  clean(check: VerdictCheck, input: string): void {
    this.keys.add(`${check}\u0000${input}`);
  }
}

afterEach(() => {
  useVerdictStore(null);
  clearCoreVerdicts();
});

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Module templates with a `{{x}}` in element content of many kinds. */
const TEMPLATES = [
  "<div>{{x}}</div>",
  "<p class=lead>{{x}}</p>",
  "<ul><li>{{x}}</li></ul>",
  "<a href=/x>{{x}}</a>",
  "<h2>{{x}}</h2>",
  "<table><tr><td>{{x}}</td></tr></table>",
  "<table>{{x}}<tr><td>a</td></tr></table>",
  "<svg><text>{{x}}</text></svg>",
  "<select><option>{{x}}</option></select>",
  "<template><div>{{x}}</div></template>",
  "<b><i>{{x}}</i></b>",
  "<div>{{x}}<",
  "<div>{{x}}{{y}}</div>",
  "<button>{{x}}</button>",
  "<dl><dt>{{x}}</dt></dl>",
  "<p>{{x}}</p><p>after</p>",
  // Pairs that differ in one field of the place only (the key must tell
  // them apart): the elements around it, plain or not, a value after it,
  // a table's structure.
  "<div><p>{{x}}",
  "<div><div>{{x}}",
  "<div><li>{{x}}",
  "<div><a>{{x}}",
  "<div>{{x}}",
  "<div>{{x}}{{y}}",
  "<span>{{x}}{{y}}",
  "<svg><desc>{{x}}",
  "<math><mi>{{x}}",
  "<table>{{x}}",
  "<template>{{x}}",
];

/** Values: rich text, broken markup and plain text. */
const PIECES = [
  "<p>a</p>",
  "<strong>b</strong>",
  "<em>c</em>",
  "<ul><li>d</li></ul>",
  "<a href='/e'>e</a>",
  "</div>",
  "<b>",
  "<!-- x",
  "<?xml",
  "<h3>f</h3>",
  "<table>",
  "<li>g",
  "a < b",
  "<br>",
  "<div>h</div>",
  "</p>",
  "<i>",
  "</i>",
  "<",
  "text ",
];

function randomValue(rand: () => number): string {
  const n = 1 + Math.floor(rand() * 4);
  let v = "";
  for (let i = 0; i < n; i += 1) v += PIECES[Math.floor(rand() * PIECES.length)] as string;
  return v;
}

/** Every content place of the template's `{{x}}`, with the offset of its tag. */
function contentPlaces(html: string): { readonly offset: number; readonly place: CorePlace }[] {
  const offset = html.indexOf("{{x}}");
  return (placeholderContexts(html).corePlaces.get(offset) ?? []).map((place) => ({
    offset,
    place,
  }));
}

describe("#1875 D2: a stored clean verdict is the check's own", () => {
  it("core values in element content: the second pass, from the store, equals the check", () => {
    const rand = random(7);
    const cases: { readonly html: string; readonly value: string }[] = [];
    for (let i = 0; i < 3000; i += 1) {
      cases.push({
        html: TEMPLATES[Math.floor(rand() * TEMPLATES.length)] as string,
        value: randomValue(rand),
      });
    }
    // The same value in every template, so one input is met in many places.
    for (const html of TEMPLATES) for (const value of PIECES) cases.push({ html, value });
    const store = new MemoryStore();
    useVerdictStore(store);
    const first = cases.map((c) => coreValueProblemAt(c.html, c.html.indexOf("{{x}}"), c.value));
    clearCoreVerdicts();
    const second = cases.map((c) => coreValueProblemAt(c.html, c.html.indexOf("{{x}}"), c.value));
    useVerdictStore(null);
    // The check itself, without any store or memo.
    const own = cases.map((c) => {
      for (const { place } of contentPlaces(c.html)) {
        const problem = coreValueProblem(place, c.value);
        if (problem !== null) return problem;
      }
      return null;
    });
    expect(second).toEqual(own);
    expect(first).toEqual(own);
    // The run met both verdicts, and the second pass was answered from the store.
    expect(own.filter((p) => p === null).length).toBeGreaterThan(200);
    expect(own.filter((p) => p !== null).length).toBeGreaterThan(200);
    expect(store.hits).toBeGreaterThan(200);
  });

  it("rendered ends: the second pass, from the store, equals the check", () => {
    const rand = random(11);
    const ends = ["</div>", "<noscript>", "<textarea>", "<svg><g>", "<!-- x", "<select>", "<p>"];
    const renders: string[] = [];
    for (let i = 0; i < 1500; i += 1) {
      let html = "<div>";
      const n = 1 + Math.floor(rand() * 4);
      for (let k = 0; k < n; k += 1) {
        html += `${PIECES[Math.floor(rand() * PIECES.length)]}${ends[Math.floor(rand() * ends.length)]}`;
      }
      renders.push(`${html}<span data-i="${i}"></span>`);
    }
    const store = new MemoryStore();
    useVerdictStore(store);
    renders.map((h) => renderedEndsInContent(h));
    // A fresh store pass: the module's own LRU holds only the last 256.
    const second = renders.map((h) => renderedEndsInContent(h));
    useVerdictStore(null);
    const own = renders.map((h) => verifyRenderedPlaces(h, []).endsInContent);
    expect(second).toEqual(own);
    expect(own.filter((e) => e).length).toBeGreaterThan(100);
    expect(own.filter((e) => !e).length).toBeGreaterThan(100);
    expect(store.hits).toBeGreaterThan(100);
  });

  it("stores only clean verdicts", () => {
    const store = new MemoryStore();
    useVerdictStore(store);
    expect(coreValueProblemAt("<div>{{x}}</div>", 5, "<!-- open")).not.toBeNull();
    expect(renderedEndsInContent("<div><textarea>left open")).toBe(false);
    expect(store.keys.size).toBe(0);
  });
});

/**
 * Every source file the two stored checks run (the import closure of
 * `core-value-structure.ts` and `template-verification.ts` inside this
 * package, this store's own file aside: it holds the fingerprint), and the
 * packages they import, with their installed versions.
 */
function checksClosure(): { readonly files: string[]; readonly packages: string[] } {
  const dir = import.meta.dir;
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (rel: string): void => {
    if (files.has(rel) || rel === "verdict-store.ts") return;
    files.add(rel);
    const source = readFileSync(join(dir, rel), "utf8");
    for (const m of source.matchAll(/(?:^|\n)\s*(?:import|export)[^;]*?from\s+"([^"]+)"/g)) {
      const spec = m[1] as string;
      if (spec.startsWith(".")) {
        visit(join(dirname(rel), spec).replace(/\.js$/, ".ts"));
      } else {
        packages.add(
          spec.startsWith("@")
            ? spec.split("/").slice(0, 2).join("/")
            : (spec.split("/")[0] as string),
        );
      }
    }
  };
  visit("core-value-structure.ts");
  visit("template-verification.ts");
  return { files: [...files].sort(), packages: [...packages].sort() };
}

describe("#1875 D2: the fingerprint follows the checks", () => {
  it("is the SHA-256 of the checks' import closure and the packages it imports", () => {
    const { files, packages } = checksClosure();
    // The closure reaches past the two files (a hand list missed some).
    expect(files).toContain("lists/plugin-values.ts");
    expect(files).toContain("rendered-reading.ts");
    expect(packages).toContain("parse5");
    const dir = import.meta.dir;
    const root = join(dir, "../../..", "node_modules");
    const hasher = new Bun.CryptoHasher("sha256");
    for (const f of files) {
      hasher.update(`${f}\u0000`);
      hasher.update(readFileSync(join(dir, f), "utf8"));
    }
    for (const pkg of packages) {
      const { version } = JSON.parse(readFileSync(join(root, pkg, "package.json"), "utf8")) as {
        version: string;
      };
      hasher.update(`\u0000${pkg}@${version}`);
    }
    // A change to a check's code, or to a parser it runs on, is a new
    // fingerprint: record the computed value in verdict-store.ts.
    expect(VERDICT_CHECKS_FINGERPRINT).toBe(hasher.digest("hex"));
  });
});
