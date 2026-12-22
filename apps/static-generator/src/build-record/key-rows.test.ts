// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { type KeyGroup, type KeyRowsPlan, keyGroupHash, planKeyRows } from "./key-rows.js";

/** A page's keys as the rows say after `plan`: its own rows and its group's. */
function expand(
  plan: KeyRowsPlan,
  pageId: string,
  ownBefore: readonly string[],
  groups: ReadonlyMap<string, KeyGroup>,
): string[] {
  const own = new Set(ownBefore);
  for (const r of plan.ownDrops) if (r.pageId === pageId) own.delete(r.key);
  for (const r of plan.ownAdds) if (r.pageId === pageId) own.add(r.key);
  const hash = plan.groupOf.get(pageId) ?? null;
  const all = new Map([...groups, ...plan.newGroups.map((g) => [g.hash, g] as const)]);
  const group = hash === null ? [] : (all.get(hash)?.keys ?? ["<missing group>"]);
  return [...new Set([...own, ...group])].sort();
}

const chrome = Array.from({ length: 40 }, (_, i) => `target:menu-${String(i).padStart(2, "0")}`);
const page = (i: number, extra: readonly string[] = []) =>
  [...chrome, `page:p${i}`, `instance:own-${i}-a`, `instance:own-${i}-b`, ...extra].sort();
/** A page's own rows under the chrome group: its keys outside the chrome. */
const ownOf = (i: number) => page(i).filter((k) => !chrome.includes(k));

describe("#2001 — a page's keys are its group and its own rows", () => {
  it("a write of many pages stores their shared keys once and the rest as own rows", () => {
    const now = new Map(Array.from({ length: 20 }, (_, i) => [`p${i}`, page(i)] as const));
    const plan = planKeyRows(now, new Map(), new Map());
    expect(plan.newGroups).toHaveLength(1);
    expect(plan.newGroups[0]?.keys).toEqual(chrome);
    expect(plan.ownAdds).toHaveLength(20 * 3);
    expect(plan.ownDrops).toEqual([]);
    for (const [id, keys] of now) expect(expand(plan, id, [], new Map())).toEqual(keys);
  });

  it("pages of two languages get a group each", () => {
    const de = chrome.map((k) => `${k}-de`);
    const now = new Map<string, readonly string[]>();
    for (let i = 0; i < 14; i += 1) now.set(`en${i}`, page(i));
    for (let i = 0; i < 6; i += 1)
      now.set(`de${i}`, [...de, `page:d${i}`, `instance:d${i}`].sort());
    const plan = planKeyRows(now, new Map(), new Map());
    expect(plan.newGroups.map((g) => g.keys.length).sort()).toEqual([40, 40]);
    expect(plan.ownAdds).toHaveLength(14 * 3 + 6 * 2);
    for (const [id, keys] of now) expect(expand(plan, id, [], new Map())).toEqual(keys);
  });

  it("a page keeps its group while it fits: a write that changes no key writes nothing", () => {
    const g: KeyGroup = { hash: keyGroupHash(chrome), keys: chrome };
    const groups = new Map([[g.hash, g]]);
    const before = new Map(
      Array.from({ length: 5 }, (_, i) => [`p${i}`, { own: ownOf(i), group: g.hash }] as const),
    );
    const now = new Map([...before.keys()].map((id, i) => [id, page(i)] as const));
    const plan = planKeyRows(now, before, groups);
    expect(plan).toEqual({
      groupOf: new Map([...before.keys()].map((id) => [id, g.hash])),
      newGroups: [],
      ownAdds: [],
      ownDrops: [],
      left: [],
    });
  });

  it("one page that changes its own keys writes only those, under the group it had", () => {
    const g: KeyGroup = { hash: keyGroupHash(chrome), keys: chrome };
    const before = new Map([["p1", { own: ownOf(1), group: g.hash }]]);
    const now = new Map([["p1", page(1, ["instance:new"])]]);
    const plan = planKeyRows(now, before, new Map([[g.hash, g]]));
    expect(plan.groupOf.get("p1")).toBe(g.hash);
    expect(plan.ownAdds).toEqual([{ pageId: "p1", key: "instance:new" }]);
    expect(plan.ownDrops).toEqual([]);
    expect(plan.newGroups).toEqual([]);
  });

  it("a key every page gains (a menu entry) is a new group, not a row per page", () => {
    const g: KeyGroup = { hash: keyGroupHash(chrome), keys: chrome };
    const before = new Map(
      Array.from({ length: 50 }, (_, i) => [`p${i}`, { own: ownOf(i), group: g.hash }] as const),
    );
    const now = new Map(
      [...before.keys()].map((id, i) => [id, page(i, ["target:menu-new"])] as const),
    );
    const plan = planKeyRows(now, before, new Map([[g.hash, g]]));
    expect(plan.newGroups).toHaveLength(1);
    expect(plan.newGroups[0]?.keys).toEqual([...chrome, "target:menu-new"].sort());
    expect(plan.ownAdds).toEqual([]);
    expect(plan.ownDrops).toEqual([]);
    // The old group is named by no page of the write: it goes when no other page names it.
    expect(plan.left).toEqual([g.hash]);
    for (const [id, keys] of now)
      expect(
        expand(
          plan,
          id,
          page(Number(id.slice(1))).filter((k) => !chrome.includes(k)),
          new Map([[g.hash, g]]),
        ),
      ).toEqual(keys);
  });

  it("a key the group loses moves the pages to a group that fits; none is ever named that does not", () => {
    const g: KeyGroup = { hash: keyGroupHash(chrome), keys: chrome };
    const fewer = chrome.slice(1);
    const before = new Map(
      Array.from({ length: 30 }, (_, i) => [`p${i}`, { own: ownOf(i), group: g.hash }] as const),
    );
    const now = new Map(
      [...before.keys()].map((id, i) => [id, page(i).filter((k) => k !== chrome[0])] as const),
    );
    const plan = planKeyRows(now, before, new Map([[g.hash, g]]));
    for (const [id, keys] of now) {
      expect(plan.groupOf.get(id)).not.toBe(g.hash);
      expect(
        expand(
          plan,
          id,
          page(Number(id.slice(1))).filter((k) => !chrome.includes(k)),
          new Map([[g.hash, g]]),
        ),
      ).toEqual(keys);
    }
    expect(plan.newGroups.map((x) => x.keys)).toEqual([fewer]);
  });

  it("a lone page shares no group of its own: it names a group the target holds, or none", () => {
    const g: KeyGroup = { hash: keyGroupHash(chrome), keys: chrome };
    const alone = planKeyRows(new Map([["new", page(9)]]), new Map(), new Map());
    expect(alone.newGroups).toEqual([]);
    expect(alone.groupOf.get("new")).toBeNull();
    expect(alone.ownAdds).toHaveLength(page(9).length);
    const joined = planKeyRows(new Map([["new", page(9)]]), new Map(), new Map([[g.hash, g]]));
    expect(joined.groupOf.get("new")).toBe(g.hash);
    expect(joined.ownAdds).toHaveLength(3);
  });

  it("a page that holds no array any more drops its own rows and leaves its group", () => {
    const g: KeyGroup = { hash: keyGroupHash(chrome), keys: chrome };
    const before = new Map([["p1", { own: ownOf(1), group: g.hash }]]);
    const plan = planKeyRows(new Map([["p1", null]]), before, new Map([[g.hash, g]]));
    expect(plan.groupOf.get("p1")).toBeNull();
    expect(plan.ownDrops.map((r) => r.key).sort()).toEqual([
      "instance:own-1-a",
      "instance:own-1-b",
      "page:p1",
    ]);
    expect(plan.left).toEqual([g.hash]);
  });

  it("refuses a record that names a group the target does not hold", () => {
    expect(() =>
      planKeyRows(
        new Map([["p1", page(1)]]),
        new Map([["p1", { own: ownOf(1), group: "gone" }]]),
        new Map(),
      ),
    ).toThrow(/names key group gone/);
  });

  it("a group is never stored that saves fewer rows than it costs", () => {
    // Two pages sharing three keys: a group of three keys would cost four rows to save six,
    // but two pages sharing one key: a group would cost two rows and save two.
    const plan = planKeyRows(
      new Map([
        ["a", ["k1", "x"]],
        ["b", ["k1", "y"]],
      ]),
      new Map(),
      new Map(),
    );
    expect(plan.newGroups).toEqual([]);
    expect(plan.ownAdds).toHaveLength(4);
  });

  it("whatever it chooses, the rows hold exactly each page's keys (seeded random writes)", () => {
    let seed = 1964;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const universe = Array.from({ length: 60 }, (_, i) => `k${i}`);
    let groups = new Map<string, KeyGroup>();
    const state = new Map<string, { keys: string[]; group: string | null; own: string[] }>();
    for (let round = 0; round < 40; round += 1) {
      const now = new Map<string, readonly string[] | null>();
      const n = 1 + Math.floor(rand() * 25);
      for (let j = 0; j < n; j += 1) {
        const id = `p${Math.floor(rand() * 40)}`;
        if (rand() < 0.1) {
          now.set(id, null);
          continue;
        }
        const shared = universe.slice(0, 20 + Math.floor(rand() * 3));
        const own = universe.filter(() => rand() < 0.15);
        now.set(id, [...new Set([...shared, ...own])].sort());
      }
      const before = new Map(
        [...state].map(([id, s]) => [id, { own: s.own, group: s.group }] as const),
      );
      const plan = planKeyRows(now, before, groups);
      // Apply it as the database would.
      groups = new Map([...groups, ...plan.newGroups.map((g) => [g.hash, g] as const)]);
      for (const [id, keys] of now) {
        const s = state.get(id);
        const rows = expand(plan, id, s?.own ?? [], groups);
        if (keys === null) {
          expect(rows).toEqual([]);
          state.delete(id);
          continue;
        }
        expect(rows).toEqual([...keys].sort());
        const hash = plan.groupOf.get(id) ?? null;
        const g = hash === null ? new Set<string>() : new Set(groups.get(hash)?.keys);
        // A group is a subset of the keys of every page that names it.
        for (const k of g) expect(keys).toContain(k);
        state.set(id, { keys: [...keys], group: hash, own: keys.filter((k) => !g.has(k)) });
      }
      const named = new Set([...state.values()].map((s) => s.group));
      for (const h of plan.left) if (!named.has(h)) groups.delete(h);
    }
  });
});
