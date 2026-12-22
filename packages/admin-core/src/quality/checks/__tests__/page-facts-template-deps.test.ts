// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 review — a page's kept facts depend on the templates they noted.
 *
 * The structure check's facts read each module's template and the field
 * names the listing rule's walk reads (`moduleDigest`, structure-analysis.ts:
 * the html, the list fields, the module-list fields, every field name and
 * each list field's entry keys). A template can change without the page
 * changing a byte (the page is not built again, or renders the same), and
 * then only the noted digest tells the kept facts are stale.
 *
 * The oracle, per part of the digest: the hub page's bytes stay fixed while
 * its module changes in that one part, in a way that moves the listing
 * rule's finding. The audit that keeps facts must read the hub again and
 * find exactly what an audit that reads every page finds. With that part
 * left out of the digest the kept facts would stand, and the findings would
 * be the old ones.
 */

import { describe, expect, it } from "bun:test";
import type { FactsPart } from "../page-facts-parts.js";
import {
  type FactsStore,
  htmlHash,
  type KeptFacts,
  type PageToCheck,
} from "../page-facts-pipeline.js";
import { CheckRegistry } from "../registry.js";
import { runChecksOnStagedBuild } from "../run-staged.js";
import { createStructureCheck } from "../structure.js";
import type { StructureModule } from "../structure-analysis.js";
import type { StructurePageIndex } from "../structure-listing.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const item = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const BASE = "http://s.test";
const HUB_MODULE = id(50);
const TYPE_GUIDE = id(9002);
const TYPE_PAGE = id(9001);
const GUIDES = [0, 1, 2, 3].map((i) => ({ pageId: id(100 + i), path: `/guides/g${i}` }));
const HUB = { pageId: id(1), path: "/guides" };

/** A store in memory. */
class MemoryStore implements FactsStore {
  readonly rows = new Map<string, KeptFacts>();
  readonly parts = new Map<string, readonly unknown[]>();
  async read(pages: readonly { pageId: string; key: string }[]) {
    return pages.flatMap((p) => {
      const row = this.rows.get(p.pageId);
      return row && row.key === p.key ? [structuredClone(row)] : [];
    });
  }
  async readParts(digests: readonly string[]): Promise<FactsPart[]> {
    return digests.flatMap((digest) => {
      const items = this.parts.get(digest);
      return items ? [{ digest, items: structuredClone(items) }] : [];
    });
  }
  async write(records: readonly KeptFacts[], parts: readonly FactsPart[]) {
    for (const f of records) this.rows.set(f.pageId, structuredClone(f));
    for (const p of parts) this.parts.set(p.digest, structuredClone(p.items));
  }
}

const INDEX: StructurePageIndex = {
  pageTypes: new Map([
    [TYPE_PAGE, { slug: "page", name: "Page", purpose: "Pages", collection: false }],
    [TYPE_GUIDE, { slug: "guide", name: "Guide", purpose: "Guides", collection: true }],
  ]),
  pages: new Map([
    [
      HUB.pageId,
      { pageTypeId: TYPE_PAGE, pageTypeConfirmed: true, title: "Guides", path: HUB.path },
    ],
    ...GUIDES.map(
      (g, i) =>
        [
          g.pageId,
          { pageTypeId: TYPE_GUIDE, pageTypeConfirmed: true, title: `Guide ${i}`, path: g.path },
        ] as const,
    ),
  ]),
  siteHosts: new Set(),
  variantGroups: new Map(),
  pageLayouts: new Map(),
};

const module = (over: Partial<StructureModule>): StructureModule => ({
  id: HUB_MODULE,
  slug: "hub",
  displayName: "Hub",
  html: "",
  js: "",
  css: "",
  kind: "content",
  defaultModuleIds: [],
  listFields: [],
  moduleListFields: [],
  fieldNames: [],
  entryKeys: {},
  ...over,
});

/** The hub's links to every guide inside a `{{#show}}` section, as rendered. */
const SHOW_HTML = '<section class="hub">{{#show}}<a href="{{href}}">Guide</a>{{/show}}</section>';
const SHOW_PAGE = `<section class="hub" data-caelo-module-id="${HUB_MODULE}">${GUIDES.map(
  (g) => `<a href="${g.path}">Guide</a>`,
).join("")}</section>`;

/** A local menu whose entries show their link inside `{{#extra}}`, as rendered. */
const MENU_HTML =
  '<nav class="m">{{#menu}}<div class="col">{{#extra}}<a href="{{link}}">x</a>{{/extra}}</div>{{/menu}}</nav>';
const MENU_PAGE = `<nav class="m" data-caelo-module-id="${HUB_MODULE}">${GUIDES.map(
  (g, i) =>
    `<div class="col" data-caelo-list-item="local/menu/${item(i)}"><a href="${g.path}">x</a></div>`,
).join("")}</nav>`;

interface Mutation {
  readonly part: string;
  readonly page: string;
  /** The module the hub's facts are taken with: it finds the listing. */
  readonly before: StructureModule;
  /** The module after the change, the hub's bytes the same: it finds none. */
  readonly after: StructureModule;
}

const MUTATIONS: readonly Mutation[] = [
  {
    // A template rooted in another element than the page's root: nothing counts.
    part: "html",
    page: SHOW_PAGE,
    before: module({ html: SHOW_HTML, fieldNames: ["show", "href"] }),
    after: module({ html: SHOW_HTML.replace(/section/g, "div"), fieldNames: ["show", "href"] }),
  },
  {
    // `show` a field: a condition, the links are the template's own; not a
    // field, a plugin's source: generated, never counted.
    part: "fieldNames",
    page: SHOW_PAGE,
    before: module({ html: SHOW_HTML, fieldNames: ["show", "href"] }),
    after: module({ html: SHOW_HTML, fieldNames: ["href"] }),
  },
  {
    // `show` a list field: its links count only in a stored entry (none here).
    part: "listFields",
    page: SHOW_PAGE,
    before: module({ html: SHOW_HTML, fieldNames: ["show", "href"] }),
    after: module({ html: SHOW_HTML, fieldNames: ["show", "href"], listFields: ["show"] }),
  },
  {
    // `extra` an entry key of `menu`: a condition inside the stored entry;
    // not one: a plugin's source, generated.
    part: "entryKeys",
    page: MENU_PAGE,
    before: module({
      html: MENU_HTML,
      fieldNames: ["menu"],
      listFields: ["menu"],
      entryKeys: { menu: ["extra", "link"] },
    }),
    after: module({
      html: MENU_HTML,
      fieldNames: ["menu"],
      listFields: ["menu"],
      entryKeys: { menu: ["link"] },
    }),
  },
];

function checksWith(current: () => StructureModule) {
  const registry = new CheckRegistry();
  registry.register(
    createStructureCheck({
      modules: async () => [current()],
      layouts: async () => [],
      pageIndex: async () => INDEX,
    }),
    { kind: "core" },
  );
  return registry.findingChecks();
}

describe("#1885 review — a template changed under an unchanged page", () => {
  for (const m of MUTATIONS) {
    it(`${m.part}: the hub is read again and the findings are a full audit's`, async () => {
      const html = new Map<string, string>([
        [`${BASE}${HUB.path}/`, `<html><body><main>${m.page}</main></body></html>`],
        ...GUIDES.map(
          (g) => [`${BASE}${g.path}/`, "<html><body><main></main></body></html>"] as const,
        ),
      ]);
      const fetcher = (async (url: string) => {
        const body = html.get(url);
        return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
      }) as unknown as typeof fetch;
      const pages: PageToCheck[] = [HUB, ...GUIDES].map((p) => ({
        ...p,
        url: `${BASE}${p.path}/`,
        outputHash: htmlHash(html.get(`${BASE}${p.path}/`) as string),
      }));
      let current = m.before;
      const checks = checksWith(() => current);
      const store = new MemoryStore();
      const input = (s: FactsStore | null) => ({
        pages,
        origin: { baseUrl: BASE },
        store: s,
        fetcher,
      });
      const sample = process.env.CAELO_AUDIT_FACTS_SAMPLE;
      process.env.CAELO_AUDIT_FACTS_SAMPLE = "0";
      try {
        const first = await runChecksOnStagedBuild(checks, input(store));
        const rules = (r: typeof first) => r.findings.map((f) => f.ruleId);
        expect(rules(first)).toContain("structure/manual-page-listing");

        current = m.after;
        const kept = await runChecksOnStagedBuild(checks, input(store));
        const full = await runChecksOnStagedBuild(checks, input(null));
        // The change moves the finding: an audit on stale facts would differ.
        expect(rules(full)).not.toContain("structure/manual-page-listing");
        expect(kept.findings).toEqual(full.findings);
        // Only the page that noted the module is read again.
        expect(kept.stats).toMatchObject({ read: 1, kept: GUIDES.length });
      } finally {
        if (sample === undefined) delete process.env.CAELO_AUDIT_FACTS_SAMPLE;
        else process.env.CAELO_AUDIT_FACTS_SAMPLE = sample;
      }
    });
  }
});
