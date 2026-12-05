// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the pages an audit's checks read, as facts kept by the pages'
 * bytes (page-facts-pipeline.ts): what is kept, what is read again, what
 * fails loudly, how much HTML is held at once, and that the checks find
 * the same with kept facts as with facts taken now.
 */

import { describe, expect, it } from "bun:test";
import type { AuditPage, PageCheck, SiteCheck, StagedPage } from "../check.js";
import { factsOf } from "../check.js";
import { createLinksCheck } from "../links.js";
import { type FactsPart, joinFacts, PARTS_REF, partRefs, splitFacts } from "../page-facts-parts.js";
import {
  collectPageFacts,
  FACTS_WRITE_BATCH,
  type FactsStore,
  htmlHash,
  type KeptFacts,
  type PageToCheck,
} from "../page-facts-pipeline.js";
import { CheckRegistry } from "../registry.js";
import { runChecksOnStagedBuild } from "../run-staged.js";
import { createStructureCheck } from "../structure.js";
import type { StructureModule } from "../structure-analysis.js";
import { createStructuredDataCheck } from "../structured-data.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BASE = "http://s.test";

/** A store in memory that counts what it is asked. */
class MemoryStore implements FactsStore {
  readonly rows = new Map<string, KeptFacts>();
  readonly parts = new Map<string, readonly unknown[]>();
  writes = 0;
  partsWritten = 0;
  partsRead = 0;
  async read(pages: readonly { pageId: string; key: string }[]) {
    return pages.flatMap((p) => {
      const row = this.rows.get(p.pageId);
      return row && row.key === p.key ? [structuredClone(row)] : [];
    });
  }
  async readParts(digests: readonly string[]): Promise<FactsPart[]> {
    this.partsRead += digests.length;
    return digests.flatMap((digest) => {
      const items = this.parts.get(digest);
      return items ? [{ digest, items: structuredClone(items) }] : [];
    });
  }
  async write(records: readonly KeptFacts[], parts: readonly FactsPart[]) {
    this.writes += 1;
    for (const f of records) this.rows.set(f.pageId, structuredClone(f));
    for (const p of parts) {
      this.partsWritten += 1;
      this.parts.set(p.digest, structuredClone(p.items));
    }
  }
}

/** A check that takes each page's length, and notes `dep` with the digest `digest()`. */
function lengthCheck(digest: () => string = () => "d1", dep = "module:x"): PageCheck {
  return {
    id: "len",
    title: "len",
    scope: "page",
    facts: {
      prepare: async () => ({
        extract: (page, note) => {
          note(dep);
          return page.html.length;
        },
        digest: () => digest(),
      }),
    },
    run: ({ page }) =>
      factsOf<number>(page, "len") > 40
        ? [{ ruleId: "len/long", severity: "warning", message: "Long: x" }]
        : [],
  };
}

/** `n` pages with their HTML, served by `fetcher`, which counts reads. */
function site(n: number, html: (i: number) => string = (i) => `<p>page ${i}</p>`) {
  const pages: (PageToCheck & { html: string })[] = Array.from({ length: n }, (_, i) => {
    const body = html(i);
    return {
      pageId: id(i + 1),
      path: `/p${i}`,
      url: `${BASE}/p${i}/`,
      html: body,
      outputHash: htmlHash(body),
    };
  });
  const served = new Map(pages.map((p) => [p.url, p.html]));
  const reads: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetcher = (async (url: string) => {
    reads.push(new URL(url).pathname);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await Bun.sleep(1);
    inFlight -= 1;
    const body = served.get(url);
    return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
  }) as unknown as typeof fetch;
  return { pages, served, reads, fetcher, peak: () => peak };
}

describe("#1885 — kept facts", () => {
  it("a page whose file is the one its facts were taken from is not read again", async () => {
    const s = site(5);
    const store = new MemoryStore();
    const first = await collectPageFacts([lengthCheck()], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(first).toMatchObject({ read: 5, kept: 0 });
    expect(store.rows.size).toBe(5);
    s.reads.length = 0;
    const second = await collectPageFacts([lengthCheck()], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(second).toMatchObject({ read: 0, kept: 5 });
    expect(s.reads).toEqual([]);
    expect(second.pages.map((p) => p.facts)).toEqual(first.pages.map((p) => p.facts));
  });

  it("a page whose file changed is read again, and only that page", async () => {
    const s = site(4);
    const store = new MemoryStore();
    await collectPageFacts([lengthCheck()], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    s.reads.length = 0;
    const changed = s.pages.map((p, i) => {
      if (i !== 2) return p;
      const html = "<p>page 2, edited</p>";
      s.served.set(p.url, html);
      return { ...p, html, outputHash: htmlHash(html) };
    });
    const r = await collectPageFacts([lengthCheck()], changed, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r).toMatchObject({ read: 1, kept: 3 });
    expect(s.reads).toEqual(["/p2/"]);
    expect(r.pages[2]?.facts).toEqual({ len: "<p>page 2, edited</p>".length });
  });

  it("facts that noted a dependency now of another digest are taken again", async () => {
    const s = site(3);
    const store = new MemoryStore();
    let digest = "d1";
    const check = lengthCheck(() => digest);
    await collectPageFacts([check], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    digest = "d2";
    const r = await collectPageFacts([check], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    expect(r).toMatchObject({ read: 3, kept: 0 });
  });

  it("another set of checks that take facts takes every page again", async () => {
    const s = site(3);
    const store = new MemoryStore();
    await collectPageFacts([lengthCheck()], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    const other: PageCheck = {
      id: "other",
      title: "o",
      scope: "page",
      facts: { prepare: async () => ({ extract: () => 1, digest: () => "" }) },
      run: () => [],
    };
    const r = await collectPageFacts([lengthCheck(), other], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r).toMatchObject({ read: 3, kept: 0 });
  });

  it("a page without a recorded file is read, every time", async () => {
    const s = site(2);
    const store = new MemoryStore();
    const unrecorded = s.pages.map((p) => ({ ...p, outputHash: null }));
    await collectPageFacts([lengthCheck()], unrecorded, { store, fetcher: s.fetcher, sample: 0 });
    const r = await collectPageFacts([lengthCheck()], unrecorded, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r).toMatchObject({ read: 2, kept: 0 });
  });

  it("hands the admin the facts in batches", async () => {
    const s = site(FACTS_WRITE_BATCH * 2 + 3);
    const store = new MemoryStore();
    await collectPageFacts([lengthCheck()], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    expect(store.rows.size).toBe(FACTS_WRITE_BATCH * 2 + 3);
    expect(store.writes).toBe(3);
  });
});

describe("#1885 — what fails loudly", () => {
  it("a kept page read again whose file is not the record's is an error, and its facts are taken anew", async () => {
    const s = site(3);
    const store = new MemoryStore();
    await collectPageFacts([lengthCheck()], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    // Staging serves another file than the record names.
    s.served.set(s.pages[1]?.url as string, "<p>not what the record says</p>");
    const r = await collectPageFacts([lengthCheck()], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 3,
    });
    expect(r.errors.map((e) => [e.code, e.pageId])).toEqual([
      ["facts-record-mismatch", s.pages[1]?.pageId],
    ]);
    expect(r.errors[0]?.message).toContain("bug_report");
    expect(r.pages[1]?.facts).toEqual({ len: "<p>not what the record says</p>".length });
  });

  it("a page read now whose file is not the record's is an error", async () => {
    const s = site(2);
    s.served.set(s.pages[0]?.url as string, "<p>other</p>");
    const r = await collectPageFacts([lengthCheck()], s.pages, {
      store: new MemoryStore(),
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r.errors.map((e) => e.code)).toEqual(["facts-record-mismatch"]);
  });

  it("a page that starts with a byte-order mark is the record's file (the bytes are hashed)", async () => {
    // #1885 review — the generator hashes the file as written, mark included;
    // decoding the response drops it.
    const s = site(2, (i) => (i === 0 ? "\uFEFF<p>marked</p>" : `<p>page ${i}</p>`));
    const r = await collectPageFacts([lengthCheck()], s.pages, {
      store: new MemoryStore(),
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r.errors).toEqual([]);
    expect(r.pages.map((p) => p.facts)).toEqual([
      { len: "<p>marked</p>".length },
      { len: "<p>page 1</p>".length },
    ]);
  });

  it("a facts step that throws fails its check and keeps nothing of the page", async () => {
    const s = site(2);
    const store = new MemoryStore();
    const broken: PageCheck = {
      id: "broken",
      title: "b",
      scope: "page",
      facts: {
        prepare: async () => ({
          extract: (page) => {
            if (page.path === "/p1") throw new Error("boom");
            return 1;
          },
          digest: () => "",
        }),
      },
      run: () => [],
    };
    const r = await collectPageFacts([broken], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    // #1885 review: the check does not run, so its error names no page (a
    // page id would let it count as measured, with no findings, elsewhere).
    expect(r.checkErrors).toEqual([
      { checkId: "broken", message: "check 'broken' on /p1 failed: boom" },
    ]);
    expect([...store.rows.keys()]).toEqual([s.pages[0]?.pageId]);
  });

  it("a facts step that throws on many pages is one error of its check", async () => {
    const s = site(4);
    const broken: PageCheck = {
      id: "broken",
      title: "b",
      scope: "page",
      facts: {
        prepare: async () => ({
          extract: (page) => {
            if (page.path !== "/p0") throw new Error("boom");
            return 1;
          },
          digest: () => "",
        }),
      },
      run: () => [],
    };
    const r = await collectPageFacts([broken], s.pages, { store: null, fetcher: s.fetcher });
    expect(r.checkErrors).toHaveLength(1);
    expect(r.checkErrors[0]?.message).toMatch(
      /^check 'broken' failed on 3 pages \(the first: \/p\d\): boom$/,
    );
  });

  it("the pages never reached before the deadline are one error that names no page", async () => {
    const s = site(3);
    const r = await collectPageFacts([lengthCheck()], s.pages, {
      store: null,
      fetcher: s.fetcher,
      deadline: { at: 1, now: () => 2 },
    });
    expect(r.pages).toEqual([]);
    // A page id here would be dropped by record_result once that page is
    // deleted, and the audit would pass with every page unread.
    expect(r.errors).toEqual([
      {
        code: "page-fetch-deadline",
        message: expect.stringContaining("3 of 3 pages were not fetched (the first: /p0)"),
      },
    ]);
  });

  it("a check whose sources fail to read fails alone, and nothing is kept", async () => {
    const s = site(2);
    const store = new MemoryStore();
    const unreadable: SiteCheck = {
      id: "unreadable",
      title: "u",
      scope: "site",
      facts: {
        prepare: async () => {
          throw new Error("modules.list failed");
        },
      },
      run: () => [],
    };
    const r = await collectPageFacts([lengthCheck(), unreadable], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r.checkErrors).toEqual([
      { checkId: "unreadable", message: "check 'unreadable' failed: modules.list failed" },
    ]);
    expect(r.pages.map((p) => p.facts)).toEqual([
      { len: s.pages[0]?.html.length },
      { len: s.pages[1]?.html.length },
    ]);
    expect(store.rows.size).toBe(0);
  });

  it("the facts of a page staging redirected are never kept", async () => {
    const page: PageToCheck = {
      pageId: id(1),
      path: "/new",
      url: `${BASE}/new/`,
      outputHash: htmlHash("<p>new</p>"),
    };
    const res = new Response("<p>target</p>");
    Object.defineProperty(res, "redirected", { value: true });
    Object.defineProperty(res, "url", { value: `${BASE}/old/` });
    const store = new MemoryStore();
    const r = await collectPageFacts([lengthCheck()], [page], {
      store,
      fetcher: (async () => res) as unknown as typeof fetch,
      sample: 0,
    });
    expect(r.pages[0]?.redirectedTo).toBe("/old/");
    expect(r.errors).toEqual([]);
    expect(store.rows.size).toBe(0);
  });
});

describe("#1885 — the audit holds at most one round of pages' HTML", () => {
  for (const n of [60, 600]) {
    it(`reading ${n} pages holds at most six pages' HTML at once; keeping them holds none`, async () => {
      const s = site(n);
      const store = new MemoryStore();
      const first = await collectPageFacts([lengthCheck()], s.pages, {
        store,
        fetcher: s.fetcher,
        sample: 0,
      });
      expect(first.read).toBe(n);
      expect(first.peakHeld).toBeLessThanOrEqual(6);
      expect(s.peak()).toBeLessThanOrEqual(6);
      const second = await collectPageFacts([lengthCheck()], s.pages, {
        store,
        fetcher: s.fetcher,
        sample: 0,
      });
      expect(second).toMatchObject({ read: 0, kept: n, peakHeld: 0 });
    });
  }
});

/** Core checks over a small site with every rule family to find. */
function coreChecks(): CheckRegistry {
  const text: StructureModule = {
    id: id(101),
    slug: "text",
    displayName: "Text",
    html: '<section class="t">{{body}}</section>',
    js: "",
    css: "",
    kind: "content",
    defaultModuleIds: [],
    listFields: [],
    moduleListFields: [],
    fieldNames: ["body"],
    entryKeys: {},
  };
  const registry = new CheckRegistry();
  registry.register(
    createStructureCheck({
      modules: async () => [text],
      layouts: async () => [],
      pageIndex: async () => ({
        pageTypes: new Map(),
        pages: new Map(),
        siteHosts: new Set(),
        variantGroups: new Map(),
        pageLayouts: new Map(),
      }),
    }),
    { kind: "core" },
  );
  registry.register(
    createLinksCheck({
      modules: async () => [],
      layouts: async () => [],
      redirects: async () => [],
      siteUrls: async () => [],
      reportedDraftLinks: async () => [],
      neverLivePageIds: async () => new Set(),
    }),
    { kind: "core" },
  );
  registry.register(createStructuredDataCheck(), { kind: "core" });
  return registry;
}

describe("#1885 — the checks find the same with kept facts", () => {
  it("as with facts taken now, a rule across pages included", async () => {
    const card =
      '<div class="card"><div class="card-body"><h3>T</h3><p>x</p></div><span class="tag">n</span></div>';
    const s = site(4, (i) => {
      const body =
        i < 2 ? card : `<a href="/p${(i + 1) % 4}/">next</a><a href="/missing/">gone</a>`;
      return `<html><head><script type="application/ld+json">{"@graph":[]}</script></head><body><section class="t" data-caelo-module-id="${id(101)}">${body}</section></body></html>`;
    });
    const probe = (async (url: string, init?: RequestInit) => {
      if (init?.method === "HEAD") return new Response(null, { status: 404 });
      return s.fetcher(url, init);
    }) as unknown as typeof fetch;
    const checks = coreChecks().findingChecks();
    const store = new MemoryStore();
    // No kept page read again: the counts below are the pages without facts.
    const sample = process.env.CAELO_AUDIT_FACTS_SAMPLE;
    process.env.CAELO_AUDIT_FACTS_SAMPLE = "0";
    const input = (pages: readonly PageToCheck[]) => ({
      pages,
      origin: { baseUrl: BASE },
      store,
      fetcher: probe,
    });
    const fresh = await runChecksOnStagedBuild(checks, input(s.pages));
    const kept = await runChecksOnStagedBuild(checks, input(s.pages));
    expect(fresh.stats).toMatchObject({ read: 4, kept: 0 });
    expect(kept.stats.kept).toBe(4);
    expect(fresh.errors).toEqual([]);
    expect(kept.findings).toEqual(fresh.findings);
    const rules = new Set(fresh.findings.map((f) => f.ruleId));
    expect(rules).toContain("structure/repeated-markup");
    expect(rules).toContain("links/broken-internal");
    // A card removed from one page clears the other page's repeat, which is kept.
    const edited = s.pages.map((p, i) => {
      if (i !== 1) return p;
      const html = (p as StagedPage).html.replace(card, "<p>no card</p>");
      s.served.set(p.url, html);
      return { ...p, html, outputHash: htmlHash(html) };
    });
    const after = await runChecksOnStagedBuild(checks, input(edited));
    expect(after.stats).toMatchObject({ read: 1, kept: 3 });
    expect(after.findings.map((f) => f.ruleId)).not.toContain("structure/repeated-markup");
    const reread = await runChecksOnStagedBuild(checks, { ...input(edited), store: null });
    expect(after.findings).toEqual(reread.findings);
    if (sample === undefined) delete process.env.CAELO_AUDIT_FACTS_SAMPLE;
    else process.env.CAELO_AUDIT_FACTS_SAMPLE = sample;
  });
});

describe("#1885 — facts kept as parts, each once", () => {
  /** A check whose facts are a list of items, each in a module, kept as parts. */
  const itemsCheck: PageCheck = {
    id: "items",
    title: "items",
    scope: "page",
    facts: {
      prepare: async () => ({
        extract: (page) => ({
          items: [...page.html.matchAll(/<b m="([^"]*)">([^<]*)<\/b>/g)].map((m) => ({
            moduleId: m[1] === "" ? null : m[1],
            text: m[2],
          })),
        }),
        digest: () => "",
      }),
      shared: ["items"],
    },
    run: () => [],
  };
  const chrome = '<b m="h">home</b><b m="h">about</b>';
  const page = (i: number) => `${chrome}<b m="c">page ${i}</b><b m="">free ${i}</b>${chrome}`;

  it("split and join give the facts back item for item", () => {
    const facts = {
      items: {
        items: [
          { moduleId: "a", x: 1 },
          { moduleId: "a", x: 2 },
          { moduleId: null, x: 3 },
          { moduleId: "a", x: 4 },
        ],
        other: 7,
      },
      flat: true,
    };
    const shared = new Map([["items", ["items"]]]);
    const { record, parts } = splitFacts(facts, shared);
    expect(parts.map((p) => p.items.length)).toEqual([2, 1, 1]);
    expect(partRefs(record, shared)).toHaveLength(3);
    expect(joinFacts(record, new Map(parts.map((p) => [p.digest, p.items])), shared)).toEqual(
      facts,
    );
    expect(joinFacts(record, new Map(), shared)).toBeNull();
  });

  it("reads references only in the fields a check declares", () => {
    // A value of another field shaped like a reference stays a value.
    const lookalike = { [PARTS_REF]: ["x".repeat(22)] };
    const facts = { items: { items: [{ moduleId: "a" }], other: lookalike } };
    const shared = new Map([["items", ["items"]]]);
    const { record, parts } = splitFacts(facts, shared);
    expect(partRefs(record, shared)).toEqual([parts[0]?.digest]);
    expect(joinFacts(record, new Map(parts.map((p) => [p.digest, p.items])), shared)).toEqual(
      facts,
    );
  });

  it("cuts a module's items at the list they come from: a shared menu is one run on every page", () => {
    const menu = (n: number) => ({ moduleId: "h", listItem: `L/${n}`, raw: `/m${n}` });
    const crumb = (page: number) => ({ moduleId: "h", listItem: null, raw: `/p${page}` });
    const shared = new Map([["links", ["links"]]]);
    const one = splitFacts({ links: { links: [menu(1), menu(2), crumb(1)] } }, shared);
    const two = splitFacts({ links: { links: [menu(1), menu(2), crumb(2)] } }, shared);
    expect(one.parts.map((p) => p.items.length)).toEqual([2, 1]);
    expect(one.parts[0]?.digest).toBe(two.parts[0]?.digest);
    expect(one.parts[1]?.digest).not.toBe(two.parts[1]?.digest);
  });

  it("keeps a part every page carries once, and the pages share its items", async () => {
    const s = site(20, page);
    const store = new MemoryStore();
    const first = await collectPageFacts([itemsCheck], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    // The chrome's run once, the content and free runs once per page.
    expect(first.parts).toBe(1 + 20 * 2);
    expect(store.partsWritten).toBe(1 + 20 * 2);
    const second = await collectPageFacts([itemsCheck], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(second).toMatchObject({ read: 0, kept: 20, parts: 41 });
    expect(second.pages.map((p) => p.facts)).toEqual(first.pages.map((p) => p.facts));
    const items = (i: number) =>
      ((second.pages[i] as AuditPage).facts as { items: { items: unknown[] } }).items.items;
    // The same objects, not copies: a site's chrome is held once.
    expect(items(0)[0]).toBe(items(7)[0]);
    expect(items(0)[2]).not.toBe(items(7)[2]);
  });

  it("a page whose kept record names a part the store lost is read again", async () => {
    const s = site(3, page);
    const store = new MemoryStore();
    await collectPageFacts([itemsCheck], s.pages, { store, fetcher: s.fetcher, sample: 0 });
    const lost = (store.rows.get(s.pages[1]?.pageId as string)?.parts ?? []).find(
      (d) => (store.parts.get(d) ?? []).length === 1,
    ) as string;
    store.parts.delete(lost);
    const r = await collectPageFacts([itemsCheck], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r).toMatchObject({ read: 1, kept: 2 });
    expect(store.parts.has(lost)).toBe(true);
  });

  it("a kept part whose items are not what its digest names fails the audit; its pages are read again", async () => {
    const s = site(3, page);
    const store = new MemoryStore();
    const first = await collectPageFacts([itemsCheck], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    // The chrome's run, carried by every page, altered in the store.
    const chrome = [...store.parts].find(([, items]) => items.length === 2)?.[0] as string;
    store.parts.set(chrome, [
      { moduleId: "h", text: "evil" },
      { moduleId: "h", text: "about" },
    ]);
    const r = await collectPageFacts([itemsCheck], s.pages, {
      store,
      fetcher: s.fetcher,
      sample: 0,
    });
    expect(r).toMatchObject({ read: 3, kept: 0 });
    expect(r.errors).toEqual([
      { code: "facts-part-mismatch", message: expect.stringContaining(`(the first: ${chrome})`) },
    ]);
    // The checks judge the facts as built, and the part is kept anew.
    expect(r.pages.map((p) => p.facts)).toEqual(first.pages.map((p) => p.facts));
    expect(store.parts.get(chrome)).toEqual([
      { moduleId: "h", text: "home" },
      { moduleId: "h", text: "about" },
    ]);
  });
});
