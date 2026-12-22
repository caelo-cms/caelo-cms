// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type PageSetPredicate,
  pageSetMatches,
  type ReadKey,
  type StoredSetFace,
  viewOfStoredFace,
} from "@caelo-cms/shared";
import {
  type PlanBase,
  type PlanChanges,
  type PlanNow,
  type PlanPoint,
  planStage,
  type StagePlan,
} from "./plan.js";

/** One page of a test site: its face and, when built, its record. */
interface TestPage {
  readonly face: StoredSetFace;
  readonly digest: string;
  readonly linkDigest?: string;
  readonly built: boolean;
  readonly deps?: readonly ReadKey[];
  readonly sets?: readonly PageSetPredicate[];
  readonly clock?: boolean;
  /** #1883 — the plan point of the build that last built it. */
  readonly point?: number;
}

const face = (over: Partial<StoredSetFace> = {}): StoredSetFace => ({
  b: true,
  v: null,
  t: "news",
  p: null,
  terms: [],
  refs: {},
  g: null,
  path: "/x",
  ...over,
});

const base: PlanBase = {
  runId: "base-run",
  siteKey: "k",
  siteKeyParts: { epoch: "1", theme: "t" },
  pluginReads: {},
  keyFacts: {},
};

/** Plan with the record `recorded` and the site as it is now (`now`, digests by page). */
function plan(args: {
  readonly recorded: Record<string, TestPage>;
  readonly now: Record<
    string,
    { digest: string; linkDigest?: string; face: StoredSetFace; built: boolean }
  >;
  readonly keys?: readonly (
    | ReadKey
    | { readonly key: ReadKey; readonly last: string; readonly byRun?: number }
  )[];
  readonly base?: Partial<PlanBase> | null;
  readonly points?: readonly PlanPoint[];
  readonly changes?: Partial<PlanChanges>;
  readonly nowOver?: Partial<PlanNow>;
  readonly force?: string | null;
}): Promise<StagePlan> {
  const recorded = new Map(
    Object.entries(args.recorded).map(([id, p]) => [
      id,
      {
        faceDigest: p.digest,
        linkDigest: p.linkDigest ?? "link",
        built: p.built,
        ...(p.point !== undefined ? { point: p.point } : {}),
      },
    ]),
  );
  const now: PlanNow = {
    siteKey: "k",
    siteKeyParts: { epoch: "1", theme: "t" },
    faces: new Map(
      Object.entries(args.now).map(([id, p]) => [
        id,
        { digest: p.digest, linkDigest: p.linkDigest ?? "link", setFace: p.face },
      ]),
    ),
    built: Object.entries(args.now)
      .filter(([, p]) => p.built)
      .map(([id]) => id),
    keyFacts: {},
    lists: new Map([["l1", { slug: "menu", typeSlug: "navigation" }]]),
    listTypeSlugs: new Map([["lt1", "navigation"]]),
    pageTypeSlugs: new Map([["pt1", "news"]]),
    mediaSlugs: new Map([["m1", "hero.jpg"]]),
    sortsBefore: () => false,
    ...args.nowOver,
  };
  return planStage({
    force: args.force ?? null,
    base: args.base === null ? null : { ...base, ...args.base },
    recorded,
    now,
    changes: {
      rebuildPending: false,
      keys: (args.keys ?? []).map((k) => (typeof k === "string" ? { key: k, last: "1" } : k)),
      fullBuild: [],
      ...args.changes,
    },
    ...(args.points ? { points: args.points } : {}),
    reader: {
      async setFaces(ids) {
        return new Map(
          ids.flatMap((id) => (args.recorded[id] ? [[id, args.recorded[id].face]] : [])),
        );
      },
      async readersOf(keys) {
        return new Set(
          Object.entries(args.recorded)
            .filter(([, p]) => p.built && (p.deps ?? []).some((d) => keys.includes(d)))
            .map(([id]) => id),
        );
      },
      async clockPages() {
        return new Set(
          Object.entries(args.recorded)
            .filter(([, p]) => p.clock)
            .map(([id]) => id),
        );
      },
      async pageSetReaders() {
        return new Map(
          Object.entries(args.recorded)
            .filter(([, p]) => (p.sets ?? []).length > 0)
            .map(([id, p]) => [id, p.sets ?? []]),
        );
      },
    },
  });
}

/** A site of `n` built pages, each depending on its own row only, unchanged. */
function site(n: number): {
  recorded: Record<string, TestPage>;
  now: Record<string, { digest: string; face: StoredSetFace; built: boolean }>;
} {
  const recorded: Record<string, TestPage> = {};
  const now: Record<string, { digest: string; face: StoredSetFace; built: boolean }> = {};
  for (let i = 0; i < n; i += 1) {
    const id = `p${i}`;
    const f = face({ path: `/p${i}` });
    recorded[id] = { face: f, digest: `d${i}`, built: true, deps: [`page:${id}`] };
    now[id] = { face: f, digest: `d${i}`, built: true };
  }
  return { recorded, now };
}

const rendered = (p: StagePlan): string[] =>
  p.kind === "incremental" ? [...p.render].sort() : ["<full>"];

describe("the Stage planner (#1878, #1881)", () => {
  it("builds everything, and says why, without a record, on a changed site key, a lost change record or when asked", async () => {
    const s = site(3);
    expect(await plan({ ...s, base: null })).toEqual({
      kind: "full",
      cause: "there is no record of an earlier build to keep pages from",
    });
    const theme = await plan({
      ...s,
      nowOver: { siteKey: "k2", siteKeyParts: { epoch: "1", theme: "t2" } },
    });
    expect(theme.kind === "full" && theme.cause).toContain("theme");
    const lost = await plan({ ...s, changes: { rebuildPending: true } });
    expect(lost.kind === "full" && lost.cause).toContain("lost");
    expect(await plan({ ...s, force: "the operator asked" })).toEqual({
      kind: "full",
      cause: "the operator asked",
    });
    const plugin = await plan({
      ...s,
      changes: { fullBuild: [{ key: "a plugin was updated", last: "1" }] },
    });
    expect(plugin).toEqual({ kind: "full", cause: "a plugin was updated" });
  });

  it("builds nothing when nothing changed", async () => {
    expect(rendered(await plan(site(5)))).toEqual([]);
  });

  it("builds the page whose own rows changed, and only it", async () => {
    expect(rendered(await plan({ ...site(5), keys: ["page:p2"] }))).toEqual(["p2"]);
  });

  it("builds the readers of a changed module, instance or list, through the record", async () => {
    const s = site(4);
    (s.recorded.p1 as { deps: string[] }).deps = ["page:p1", "module:m", "listSlug:menu"];
    (s.recorded.p3 as { deps: string[] }).deps = ["page:p3", "instance:i"];
    expect(rendered(await plan({ ...s, keys: ["module:m"] }))).toEqual(["p1"]);
    expect(rendered(await plan({ ...s, keys: ["instance:i"] }))).toEqual(["p3"]);
    // A list change names its slug as it is now: the reader looked it up by slug.
    expect(rendered(await plan({ ...s, keys: ["list:l1"] }))).toEqual(["p1"]);
  });

  it("builds a page whose face changed and the pages that showed it", async () => {
    const s = site(4);
    (s.recorded.p0 as { deps: string[] }).deps = ["page:p0", "entry:p2"];
    s.now.p2 = { ...s.now.p2, digest: "changed" } as never;
    expect(rendered(await plan(s))).toEqual(["p0", "p2"]);
  });

  it("builds a new page and removes one no longer built", async () => {
    const s = site(3);
    s.now.p9 = { face: face({ path: "/p9" }), digest: "d9", built: true };
    delete (s.now as Record<string, unknown>).p1;
    const p = await plan(s);
    expect(rendered(p)).toEqual(["p9"]);
    expect(p.kind === "incremental" && [...p.remove]).toEqual(["p1"]);
  });

  it("builds a reader whose page set a changed page enters or leaves, not one it never matched", async () => {
    const s = site(4);
    const news: PageSetPredicate = { variant: null, pageType: "news" };
    const events: PageSetPredicate = { variant: null, pageType: "event" };
    (s.recorded.p0 as { sets: PageSetPredicate[] }).sets = [news];
    (s.recorded.p1 as { sets: PageSetPredicate[] }).sets = [events];
    // p3 becomes an event: it leaves the news set (old face) and enters events (new).
    s.now.p3 = { face: face({ path: "/p3", t: "event" }), digest: "moved", built: true };
    expect(rendered(await plan(s))).toEqual(["p0", "p1", "p3"]);
    // A page that is neither news nor event before or after reaches neither reader.
    const t = site(4);
    (t.recorded.p0 as { sets: PageSetPredicate[] }).sets = [events];
    t.recorded.p3 = { ...(t.recorded.p3 as TestPage), face: face({ path: "/p3", t: "doc" }) };
    t.now.p3 = {
      face: face({ path: "/p3", t: "doc", terms: ["x"] }),
      digest: "retitled",
      built: true,
    };
    expect(rendered(await plan(t))).toEqual(["p3"]);
  });

  it("builds a page that links to a changed page only when what the link renders changed", async () => {
    const s = site(3);
    (s.recorded.p0 as { deps: string[] }).deps = ["page:p0", "target:p2"];
    // A content edit moves the face (its date), not the address.
    s.now.p2 = { ...s.now.p2, digest: "edited" } as never;
    expect(rendered(await plan(s))).toEqual(["p2"]);
    // A new address reaches the page that links to it.
    s.now.p2 = { ...s.now.p2, digest: "moved", linkDigest: "new-path" } as never;
    expect(rendered(await plan(s))).toEqual(["p0", "p2"]);
  });

  it("builds a cut list's reader when a page it did not show may now sort into it", async () => {
    const s = site(4);
    const latest: PageSetPredicate = {
      variant: null,
      pageType: "news",
      window: { order: "published_desc", last: { id: "p1", f: "2026-01-01", u: "x", t: "p1" } },
    };
    (s.recorded.p0 as { sets: PageSetPredicate[] }).sets = [latest];
    s.now.p3 = { ...s.now.p3, digest: "edited" } as never;
    // p3 stays in the set; it does not sort before the last page shown.
    expect(rendered(await plan(s))).toEqual(["p3"]);
    // It does now: it may enter what p0 shows.
    expect(
      rendered(await plan({ ...s, nowOver: { sortsBefore: (_w, id) => id === "p3" } })),
    ).toEqual(["p0", "p3"]);
  });

  it("builds a paginated list's reader whenever a page of its set changed", async () => {
    const s = site(3);
    (s.recorded.p0 as { sets: PageSetPredicate[] }).sets = [
      { variant: null, pageType: "news", window: "paged" },
    ];
    s.now.p2 = { ...s.now.p2, digest: "edited" } as never;
    expect(rendered(await plan(s))).toEqual(["p0", "p2"]);
  });

  it("builds the pages that show the run's start time at every Stage", async () => {
    const s = site(3);
    (s.recorded.p1 as { clock: boolean }).clock = true;
    expect(rendered(await plan(s))).toEqual(["p1"]);
  });

  it("names a group a page joined or left, for the pages that read the group", async () => {
    const s = site(3);
    (s.recorded.p0 as { deps: string[] }).deps = ["page:p0", "group:g1"];
    s.now.p2 = { face: face({ path: "/p2", g: "g1", v: "de" }), digest: "joined", built: true };
    expect(rendered(await plan(s))).toEqual(["p0", "p2"]);
  });

  it("builds the readers of a module whose verdict or placement count moved", async () => {
    const s = site(3);
    (s.recorded.p1 as { deps: string[] }).deps = ["page:p1", "module:m"];
    const p = await plan({
      ...s,
      base: { keyFacts: { "module:m": "a" } },
      nowOver: { keyFacts: { "module:m": "b" } },
    });
    expect(rendered(p)).toEqual(["p1"]);
  });

  it("builds everything when a plugin changed data its page output read, and nothing for data it did not read", async () => {
    const s = site(3);
    const reads = { plug: { slug: "seo", tables: ["authors"], coreOps: [] } };
    const read = await plan({
      ...s,
      base: { pluginReads: reads },
      keys: ["pluginTable:plug/authors"],
    });
    expect(read.kind === "full" && read.cause).toContain("seo plugin changed data");
    const unread = await plan({
      ...s,
      base: { pluginReads: reads },
      keys: ["pluginTable:plug/facts"],
    });
    expect(rendered(unread)).toEqual([]);
    // Its settings are read by every render point.
    const settings = await plan({
      ...s,
      base: { pluginReads: reads },
      keys: ["pluginTable:plug/caelo_config"],
    });
    expect(settings.kind).toBe("full");
  });

  it("builds everything while a render point reads a plugin's public table, which the journal does not see (review of #1927)", async () => {
    const s = site(3);
    const reads = { plug: { slug: "ratings", tables: ["public:totals"], coreOps: [] } };
    const p = await plan({ ...s, base: { pluginReads: reads } });
    expect(p.kind === "full" && p.cause).toContain(
      "ratings plugin's page output reads its public table totals",
    );
  });

  it("follows a declared source's rows by their keys, page and group (epic #1893, #1880)", async () => {
    const s = site(4);
    const src = "pluginSourceKey:plug/approved_comments";
    (s.recorded.p0 as { deps: string[] }).deps = [
      "page:p0",
      "pluginSource:plug/approved_comments",
      `${src}/page:p0`,
    ];
    (s.recorded.p1 as { deps: string[] }).deps = [
      "page:p1",
      "pluginSource:plug/approved_comments",
      `${src}/page:p1`,
    ];
    const links = "pluginSourceKey:plug/language_links";
    (s.recorded.p2 as { deps: string[] }).deps = [
      "page:p2",
      "pluginSource:plug/language_links",
      `${links}/page:p2`,
      `${links}/group:g1`,
    ];
    (s.recorded.p3 as { deps: string[] }).deps = [
      "page:p3",
      "pluginSource:plug/language_links",
      `${links}/page:p3`,
    ];
    // A comment on p1 reaches p1 only.
    expect(rendered(await plan({ ...s, keys: [`${src}/page:p1`] }))).toEqual(["p1"]);
    // A change in group g1 reaches its members; a row naming p3 reaches p3.
    expect(rendered(await plan({ ...s, keys: [`${links}/group:g1`, `${links}/page:p3`] }))).toEqual(
      ["p2", "p3"],
    );
    // A change whose key the Stage could not name reaches every reader.
    expect(rendered(await plan({ ...s, keys: ["pluginSource:plug/approved_comments"] }))).toEqual([
      "p0",
      "p1",
    ]);
  });

  it("builds the pages whose declared source depends on the plugin's settings when they change, without a full build (epic #1893)", async () => {
    const s = site(3);
    (s.recorded.p1 as { deps: string[] }).deps = [
      "page:p1",
      "pluginSource:plug/popular_queries",
      "pluginTable:plug/caelo_config",
    ];
    // No render point of the plugin answered in the build: its settings
    // reach only the pages that recorded them.
    expect(rendered(await plan({ ...s, keys: ["pluginTable:plug/caelo_config"] }))).toEqual(["p1"]);
  });

  it("builds everything when a plugin's page output read core data that changed, and only then", async () => {
    const s = site(3);
    const reads = {
      plug: { slug: "international-site", tables: [], coreOps: ["pages.resolve_public_urls"] },
    };
    // A content edit moves no address: the plugin's answers stand.
    expect(rendered(await plan({ ...s, base: { pluginReads: reads }, keys: ["page:p1"] }))).toEqual(
      ["p1"],
    );
    // A moved page does.
    s.now.p2 = { ...s.now.p2, digest: "moved", linkDigest: "new-path" } as never;
    const p = await plan({ ...s, base: { pluginReads: reads } });
    expect(p.kind === "full" && p.cause).toContain("pages.resolve_public_urls");
  });

  it("builds everything on any change when a plugin's page output called an operation of unknown reach", async () => {
    const s = site(3);
    const reads = { plug: { slug: "international-site", tables: [], coreOps: ["pages.list"] } };
    expect(rendered(await plan({ ...s, base: { pluginReads: reads } }))).toEqual([]);
    const p = await plan({ ...s, base: { pluginReads: reads }, keys: ["page:p1"] });
    expect(p.kind === "full" && p.cause).toContain("international-site");
  });

  it("evaluates a stored face exactly like the resolver's filter", () => {
    const f = face({
      b: true,
      v: "de",
      t: "news",
      p: "parent",
      terms: ["t1", "t2"],
      refs: { authors: ["a1"] },
    });
    const view = viewOfStoredFace(f);
    expect(pageSetMatches({ variant: "de", pageType: "news", parent: "parent" }, "x", view)).toBe(
      true,
    );
    expect(pageSetMatches({ variant: "en" }, "x", view)).toBe(false);
    expect(pageSetMatches({ variant: null, exclude: "x" }, "x", view)).toBe(false);
    expect(
      pageSetMatches({ variant: null, terms: { ids: ["t1", "t3"], mode: "any" } }, "x", view),
    ).toBe(true);
    expect(
      pageSetMatches({ variant: null, terms: { ids: ["t1", "t3"], mode: "all" } }, "x", view),
    ).toBe(false);
    expect(
      pageSetMatches(
        { variant: null, refersTo: { property: "authors", targets: ["a1"] } },
        "x",
        view,
      ),
    ).toBe(true);
    expect(pageSetMatches({ variant: null }, "x", viewOfStoredFace(face({ b: false })))).toBe(
      false,
    );
  });
});

describe("#1883 — a continued Stage plans each page by the build that last built it", () => {
  /** p0, p1 built by the last Stage that ended (point 0), p2, p3 by a stopped run (point 1). */
  function chain(): ReturnType<typeof site> {
    const s = site(4);
    for (const id of ["p0", "p1", "p2", "p3"])
      (s.recorded[id] as { deps: string[]; point: number }).deps = [`page:${id}`, "module:m"];
    for (const id of ["p2", "p3"]) (s.recorded[id] as { point: number }).point = 1;
    return s;
  }
  const point = (over: Partial<PlanPoint> = {}): PlanPoint => ({
    ordinal: -1,
    mark: null,
    keyFacts: {},
    changedFaces: new Map(),
    ...over,
  });

  it("a key reaches the pages of the builds that did not see it, and only those", async () => {
    const points = [point(), point({ ordinal: 0, mark: "10" })];
    // Noted before the stopped run planned: it built p2 and p3 with it.
    expect(
      rendered(await plan({ ...chain(), points, keys: [{ key: "module:m", last: "9" }] })),
    ).toEqual(["p0", "p1"]);
    // Noted again after it: every reader.
    expect(
      rendered(await plan({ ...chain(), points, keys: [{ key: "module:m", last: "11" }] })),
    ).toEqual(["p0", "p1", "p2", "p3"]);
  });

  it("an import a run stamped reaches the pages of the builds that began before it (#1893)", async () => {
    const points = [point(), point({ ordinal: 0, mark: "10" })];
    // Stamped by the stopped run (ordinal 0): its own pages show it.
    expect(
      rendered(
        await plan({ ...chain(), points, keys: [{ key: "module:m", last: "0", byRun: 0 }] }),
      ),
    ).toEqual(["p0", "p1"]);
    // Stamped by this run (ordinal 1): no page shows it yet.
    expect(
      rendered(
        await plan({ ...chain(), points, keys: [{ key: "module:m", last: "0", byRun: 1 }] }),
      ),
    ).toEqual(["p0", "p1", "p2", "p3"]);
  });

  it("a fact reaches the pages of the builds that saw it otherwise", async () => {
    const points = [
      point({ keyFacts: { "module:m": "1" } }),
      point({ ordinal: 0, mark: "10", keyFacts: { "module:m": "2" } }),
    ];
    const now = { keyFacts: { "module:m": "2" } };
    expect(rendered(await plan({ ...chain(), points, nowOver: now }))).toEqual(["p0", "p1"]);
    // A, B, A: the stopped run's pages saw B.
    expect(
      rendered(await plan({ ...chain(), points, nowOver: { keyFacts: { "module:m": "1" } } })),
    ).toEqual(["p2", "p3"]);
  });

  it("a face reaches the readers whose build saw it otherwise, by the face that build saw", async () => {
    const s = chain();
    (s.recorded.p0 as { deps: string[] }).deps = ["page:p0", "entry:p9"];
    (s.recorded.p2 as { deps: string[] }).deps = ["page:p2", "entry:p9"];
    // p1 and p3 link to the address p9 had before the stopped run moved it.
    (s.recorded.p1 as { deps: string[] }).deps = ["page:p1", "path:/old"];
    (s.recorded.p3 as { deps: string[] }).deps = ["page:p3", "path:/old"];
    s.recorded.p9 = { face: face({ path: "/new" }), digest: "moved", built: true, point: 1 };
    s.now.p9 = { face: face({ path: "/new" }), digest: "moved", built: true };
    const seen = { digest: "before", linkDigest: "old-link", setFace: face({ path: "/old" }) };
    const points = [
      // The last Stage saw p9 at /old; the stopped run saw it moved.
      point({ changedFaces: new Map([["p9", seen]]) }),
      point({ ordinal: 0, mark: "10" }),
    ];
    expect(rendered(await plan({ ...s, points }))).toEqual(["p0", "p1"]);
  });
});
