// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the facts epoch moves with the facts.
 *
 * An audit keeps the facts each core check took of a page and uses them
 * again while the page's file, the checks and Caelo's release are the same
 * (page-facts-pipeline.ts `factsKey`). A release takes every page's facts
 * again by itself; between releases (development, CI) only
 * `AUDIT_FACTS_EPOCH` tells kept facts of an older shape apart. This test
 * takes the facts of a fixed corpus with core's facts steps and fails when
 * they change while the epoch stays: raise `AUDIT_FACTS_EPOCH` and record
 * the new digest below in the same change.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { FACTS_ORIGIN, type StagedPage } from "../check.js";
import { linkFacts } from "../links.js";
import { AUDIT_FACTS_EPOCH } from "../page-facts-pipeline.js";
import { structurePageFacts } from "../structure.js";
import { prepareStructure, type StructureModule } from "../structure-analysis.js";
import { structuredDataFacts } from "../structured-data.js";

/** Epoch → the digest of the corpus' facts it stands for. */
const RECORDED: Readonly<Record<number, string>> = {
  1: "1f01e2a1a3b02f05ca3fd494f8a7c64045a2253f1cb1274fee85c6b220cdb31e",
};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const MODULES: StructureModule[] = [
  {
    id: id(1),
    slug: "nav",
    displayName: "Nav",
    html: '<nav class="menu">{{#items}}<a href="{{link}}">{{label}}</a>{{/items}}</nav>',
    js: "",
    css: ".menu{display:flex}",
    kind: "chrome",
    defaultModuleIds: [],
    listFields: ["items"],
    moduleListFields: [],
    fieldNames: ["items"],
    entryKeys: { items: ["link", "label"] },
  },
  {
    id: id(2),
    slug: "text",
    displayName: "Text",
    html: '<section class="prose"><h2>{{title}}</h2><div class="body">{{body}}</div></section>',
    js: "document.querySelector('.prose');",
    css: "",
    kind: "content",
    defaultModuleIds: [],
    listFields: [],
    moduleListFields: [],
    fieldNames: ["title", "body"],
    entryKeys: {},
  },
];

const CARD =
  '<div class="card"><div class="card-body"><h3>A</h3><p>b</p></div><span class="tag">c</span></div>';

const CORPUS: StagedPage[] = [
  {
    pageId: id(11),
    path: "/",
    url: `${FACTS_ORIGIN}/`,
    html: `<!doctype html><html><head><base href="/"><script type="application/ld+json">{"@graph":[{"@id":"#a"},{"@id":"#a"}]}</script><link rel="canonical" href="https://www.example.com/"></head><body><nav class="menu" data-caelo-module-id="${id(1)}"><a href="/a/" data-caelo-list-item="local/items/1">A</a><a href="/b/" data-caelo-list-item="local/items/2">B</a><a href="/c/" data-caelo-list-item="local/items/3">C</a></nav><section class="prose" data-caelo-module-id="${id(2)}"><h2>Hi</h2><div class="body">${CARD}${CARD}${CARD}<a href="../x">x</a><img src="/_assets/i.png" srcset="/_assets/i.png 1x, /_assets/j.png 2x"><svg><g><path d="M0"/></g></svg></div></section><div data-caelo-deferred-script="${id(2).toUpperCase()}"></div><script defer data-source="modules" src="/_assets/page-script.0123456789abcdef.js"></script></body></html>`,
  },
  {
    pageId: id(12),
    path: "/a",
    url: `${FACTS_ORIGIN}/a/`,
    html: `<html><body><nav class="menu" data-caelo-module-id="${id(1)}"><a href="/a/">A</a></nav><section class="prose" data-caelo-module-id="${id(2)}"><h2>A</h2><div class="body"><p>plain</p><a href="javascript:void 0">no</a></div></section><div data-caelo-module-id="${id(3)}"><p>unknown module</p></div><template><b>inert</b></template></body></html>`,
  },
];

describe("#1885 — the facts epoch", () => {
  it("is raised whenever core's facts of the corpus change", () => {
    const prepared = prepareStructure(MODULES);
    const facts = CORPUS.map((page) => {
      const noted: string[] = [];
      return {
        structure: structurePageFacts(page, prepared, (m) => noted.push(m)),
        noted,
        links: linkFacts(page),
        structuredData: structuredDataFacts(page),
      };
    });
    const digest = createHash("sha256").update(JSON.stringify(facts)).digest("hex");
    // A change of the facts with the same epoch would keep facts of the old
    // shape: raise AUDIT_FACTS_EPOCH and record the digest it now stands for.
    expect({ epoch: AUDIT_FACTS_EPOCH, digest }).toEqual({
      epoch: AUDIT_FACTS_EPOCH,
      digest: RECORDED[AUDIT_FACTS_EPOCH] as string,
    });
  });
});
