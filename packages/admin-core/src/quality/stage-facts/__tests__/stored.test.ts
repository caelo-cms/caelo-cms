// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the audit's read of the facts a pipeline Stage kept
 * (stored.ts): each page's facts come from the object its record row
 * names, and anything that is not the facts of the page's file at the
 * page's address is an error that names the next step, never a page read
 * instead and never a page judged from other facts.
 */

import { describe, expect, it } from "bun:test";
import type { PreparedFacts, QualityCheck } from "../../checks/check.js";
import { splitFacts } from "../../checks/page-facts-parts.js";
import {
  CHUNK_FACTS_FORMAT,
  type ChunkFactsBody,
  encodeChunkFacts,
  type FactsStamp,
} from "../chunk-facts.js";
import {
  collectStoredFacts,
  type FactsPack,
  STORED_FACTS_READ_BATCH,
  type StoredFactsPage,
  type StoredFactsSource,
} from "../stored.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const RUN_A = id(900);
const RUN_B = id(901);
const BASE = "http://127.0.0.1:4100";
const STAMP: FactsStamp = { epoch: 1, release: "0.0.0", checks: ["links", "plain"] };

const step: PreparedFacts = { extract: () => ({}), digest: () => "" };
/** Two checks that take facts (one keeps `links` as parts) and one that takes none. */
const CHECKS: QualityCheck[] = [
  {
    id: "links",
    title: "Links",
    scope: "site",
    facts: { prepare: async () => step, shared: ["links"] },
    run: () => [],
  },
  {
    id: "plain",
    title: "Plain",
    scope: "site",
    facts: { prepare: async () => step },
    run: () => [],
  },
  { id: "none", title: "None", scope: "site", run: () => [] },
];
const SHARED = new Map([["links", ["links"]]]);

const chrome = [
  { raw: "/a", moduleId: id(50) },
  { raw: "/b", moduleId: id(50) },
];

/** One page's facts as the consumer writes them. */
function entry(
  n: number,
  opts: { path?: string; hash?: string; failed?: Record<string, string> } = {},
) {
  const path = opts.path ?? `/p${n}`;
  const facts = {
    links: { links: [...chrome, { raw: `/own-${n}`, moduleId: id(60 + n) }] },
    plain: { n },
  };
  const split = splitFacts(facts, SHARED);
  return {
    parts: split.parts,
    page: {
      path,
      urlPath: path === "/" ? "/" : `${path}/`,
      notFound: false,
      hash: opts.hash ?? `hash-${n}`,
      deps: {},
      facts: split.record,
      ...(opts.failed ? { failed: opts.failed } : {}),
    },
    facts,
  };
}

/** A chunk's object of pages `ns`. */
function objectOf(
  ns: readonly number[],
  opts: { stamp?: FactsStamp; alter?: (body: ChunkFactsBody) => void } = {},
): Uint8Array {
  const body: ChunkFactsBody = { parts: {}, pages: {} };
  for (const n of ns) {
    const e = entry(n);
    for (const part of e.parts) body.parts[part.digest] = [...part.items];
    body.pages[id(n)] = e.page;
  }
  opts.alter?.(body);
  return encodeChunkFacts(
    { v: CHUNK_FACTS_FORMAT, taken: opts.stamp ?? STAMP, pages: Object.keys(body.pages) },
    body,
  );
}

const pageOf = (n: number, pack: FactsPack | null, over: Partial<StoredFactsPage> = {}) =>
  ({
    pageId: id(n),
    path: `/p${n}`,
    url: `${BASE}/p${n}/`,
    outputHash: `hash-${n}`,
    pack,
    ...over,
  }) as StoredFactsPage;

/** A source over `objects` that answers `perRead` objects per report and counts its reports. */
function sourceOf(objects: Record<string, Uint8Array>, perRead = STORED_FACTS_READ_BATCH) {
  const asked: FactsPack[][] = [];
  const source: StoredFactsSource = {
    async read(packs) {
      asked.push([...packs]);
      return packs.slice(0, perRead).map((p) => ({
        ...p,
        bytes: objects[`${p.runId}/${p.chunk}`] ?? null,
      }));
    },
  };
  return { source, asked };
}

const collect = (
  pages: readonly StoredFactsPage[],
  source: StoredFactsSource,
  checks: readonly QualityCheck[] = CHECKS,
) => collectStoredFacts(checks, pages, source, { stamp: STAMP });

describe("#1872 — every page's facts from the objects its Stage kept", () => {
  it("joins each page's facts from the chunk its row names, in the order given", async () => {
    const { source, asked } = sourceOf({
      [`${RUN_A}/0`]: objectOf([1, 2]),
      [`${RUN_B}/3`]: objectOf([3]),
    });
    const pages = [
      pageOf(3, { runId: RUN_B, chunk: 3 }),
      pageOf(1, { runId: RUN_A, chunk: 0 }),
      pageOf(2, { runId: RUN_A, chunk: 0 }),
    ];
    const got = await collect(pages, source);
    expect(got.errors).toEqual([]);
    expect(got.checkErrors).toEqual([]);
    expect(got.pages.map((p) => p.pageId)).toEqual([id(3), id(1), id(2)]);
    for (const p of got.pages) {
      const n = Number(p.pageId.slice(-2));
      expect(p.facts).toEqual(entry(n).facts);
      expect(p.url).toBe(`${BASE}/p${n}/`);
    }
    // Each object was asked for once, and no page was read.
    expect(asked.flat()).toHaveLength(2);
    expect(got.read).toBe(0);
    expect(got.kept).toBe(3);
    expect(got.htmlBytes).toBe(0);
    expect(got.keptBytes).toBeGreaterThan(0);
  });

  it("holds the chrome's items once, whatever the number of chunks that carry them", async () => {
    const { source } = sourceOf({
      [`${RUN_A}/0`]: objectOf([1]),
      [`${RUN_A}/1`]: objectOf([2]),
    });
    const got = await collect(
      [pageOf(1, { runId: RUN_A, chunk: 0 }), pageOf(2, { runId: RUN_A, chunk: 1 })],
      source,
    );
    const links = got.pages.map((p) => (p.facts as { links: { links: unknown[] } }).links.links);
    // The two pages' chrome items are the same objects.
    expect(links[0]?.[0]).toBe(links[1]?.[0]);
    // The chrome's part and each page's own.
    expect(got.parts).toBe(3);
  });

  it("takes a page only from the chunk its row names, also when an older chunk still holds it", async () => {
    // Page 1 was rendered again in run B: run A's object still carries its older facts.
    const { source } = sourceOf({
      [`${RUN_A}/0`]: objectOf([1, 2], {
        alter: (b) => {
          (b.pages[id(1)] as { hash: string }).hash = "older";
        },
      }),
      [`${RUN_B}/0`]: objectOf([1]),
    });
    const got = await collect(
      [pageOf(1, { runId: RUN_B, chunk: 0 }), pageOf(2, { runId: RUN_A, chunk: 0 })],
      source,
    );
    expect(got.errors).toEqual([]);
    expect(got.pages).toHaveLength(2);
  });

  it("asks again for what one report did not answer", async () => {
    const objects: Record<string, Uint8Array> = {};
    const pages: StoredFactsPage[] = [];
    for (let n = 1; n <= 5; n += 1) {
      objects[`${RUN_A}/${n}`] = objectOf([n]);
      pages.push(pageOf(n, { runId: RUN_A, chunk: n }));
    }
    const { source, asked } = sourceOf(objects, 2);
    const got = await collect(pages, source);
    expect(got.pages).toHaveLength(5);
    expect(asked.map((a) => a.length)).toEqual([5, 3, 1]);
  });
});

describe("#1872 — facts that are not the page's are an error, never a page read instead", () => {
  it("a file that is not the one the record names", async () => {
    const { source } = sourceOf({ [`${RUN_A}/0`]: objectOf([1, 2]) });
    const got = await collect(
      [
        pageOf(1, { runId: RUN_A, chunk: 0 }, { outputHash: "another" }),
        pageOf(2, { runId: RUN_A, chunk: 0 }),
      ],
      source,
    );
    expect(got.pages.map((p) => p.pageId)).toEqual([id(2)]);
    expect(got.errors).toHaveLength(1);
    expect(got.errors[0]).toMatchObject({ pageId: id(1), code: "facts-record-mismatch" });
    expect(got.errors[0]?.message).toContain("Build everything again");
  });

  it("a page that moved after the Stage", async () => {
    const { source } = sourceOf({ [`${RUN_A}/0`]: objectOf([1]) });
    const moved = await collect(
      [pageOf(1, { runId: RUN_A, chunk: 0 }, { path: "/renamed", url: `${BASE}/renamed/` })],
      source,
    );
    expect(moved.pages).toEqual([]);
    expect(moved.errors[0]).toMatchObject({ pageId: id(1), code: "page-status" });
    const nowNotFound = await collect(
      [pageOf(1, { runId: RUN_A, chunk: 0 }, { notFoundPage: true, url: `${BASE}/404.html` })],
      source,
    );
    expect(nowNotFound.errors[0]).toMatchObject({ code: "page-status" });
  });

  it("a page published after the Stage was built: the build does not hold it", async () => {
    const { source, asked } = sourceOf({});
    const got = await collect([pageOf(1, null), pageOf(2, null)], source);
    expect(got.pages).toEqual([]);
    expect(asked).toEqual([]);
    expect(got.errors).toEqual([
      {
        code: "page-status",
        message: expect.stringContaining("2 page(s) could not be checked (the first: /p1)"),
      },
    ]);
  });

  it("an object that is gone, or that no longer holds the page: one error for its pages", async () => {
    const { source } = sourceOf({ [`${RUN_A}/1`]: objectOf([9]) });
    const got = await collect(
      [
        pageOf(1, { runId: RUN_A, chunk: 0 }),
        pageOf(2, { runId: RUN_A, chunk: 0 }),
        pageOf(3, { runId: RUN_A, chunk: 1 }),
      ],
      source,
    );
    expect(got.pages).toEqual([]);
    expect(got.errors).toHaveLength(1);
    expect(got.errors[0]).toMatchObject({ code: "facts-missing" });
    expect(got.errors[0]?.message).toContain("3 page(s) could not be checked");
    expect(got.errors[0]).not.toHaveProperty("pageId");
  });

  it("facts another Caelo took, or without the facts of a check this audit runs", async () => {
    for (const stamp of [
      { ...STAMP, release: "9.9.9" },
      { ...STAMP, epoch: 2 },
      { ...STAMP, checks: ["links"] },
    ]) {
      const { source } = sourceOf({ [`${RUN_A}/0`]: objectOf([1], { stamp }) });
      const got = await collect([pageOf(1, { runId: RUN_A, chunk: 0 })], source);
      expect(got.pages).toEqual([]);
      expect(got.errors[0]).toMatchObject({ code: "facts-stale" });
    }
  });

  it("an object that cannot be read", async () => {
    const { source } = sourceOf({ [`${RUN_A}/0`]: Buffer.from("not an object of facts") });
    const got = await collect([pageOf(1, { runId: RUN_A, chunk: 0 })], source);
    expect(got.pages).toEqual([]);
    expect(got.errors[0]).toMatchObject({ code: "facts-unreadable" });
    expect(got.errors[0]?.message).toContain("no header line");
  });

  it("a part a page names that its object does not carry", async () => {
    const { source } = sourceOf({
      [`${RUN_A}/0`]: objectOf([1], {
        alter: (b) => {
          for (const digest of Object.keys(b.parts)) delete b.parts[digest];
        },
      }),
    });
    const got = await collect([pageOf(1, { runId: RUN_A, chunk: 0 })], source);
    expect(got.pages).toEqual([]);
    expect(got.errors[0]).toMatchObject({ code: "facts-unreadable" });
  });

  it("a check that takes facts and that the consumer takes none for is a bug, said loudly", async () => {
    const { source } = sourceOf({});
    const other: QualityCheck = {
      id: "another",
      title: "Another",
      scope: "site",
      facts: { prepare: async () => step },
      run: () => [],
    };
    await expect(collect([], source, [...CHECKS, other])).rejects.toThrow(
      /another take facts of a page, and the Stage pipeline's facts consumer takes none/,
    );
  });

  it("stops at the deadline: the pages not reached are one error", async () => {
    const { source } = sourceOf({ [`${RUN_A}/0`]: objectOf([1]) });
    const got = await collectStoredFacts(CHECKS, [pageOf(1, { runId: RUN_A, chunk: 0 })], source, {
      stamp: STAMP,
      deadline: { at: 10, now: () => 11 },
    });
    expect(got.pages).toEqual([]);
    expect(got.errors[0]).toMatchObject({ code: "page-fetch-deadline" });
  });
});

describe("#1872 — a facts step that failed in the shard", () => {
  it("is the check's error, counted over the pages the build still holds", async () => {
    const body = (b: ChunkFactsBody) => {
      for (const n of [1, 2]) {
        const kept = b.pages[id(n)] as { facts: Record<string, unknown>; failed?: unknown };
        delete kept.facts.plain;
        kept.failed = { plain: "it threw" };
      }
    };
    const { source } = sourceOf({ [`${RUN_A}/0`]: objectOf([1, 2, 3], { alter: body }) });
    const got = await collect(
      [1, 2, 3].map((n) => pageOf(n, { runId: RUN_A, chunk: 0 })),
      source,
    );
    expect(got.pages).toHaveLength(3);
    expect(got.checkErrors).toEqual([
      {
        checkId: "plain",
        message: "check 'plain' failed on 2 pages (the first: /p1): it threw",
      },
    ]);
  });
});
