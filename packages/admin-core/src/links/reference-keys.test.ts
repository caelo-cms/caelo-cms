// SPDX-License-Identifier: MPL-2.0

/**
 * #1926 — the reference check follows a kind page by page only where a
 * mutation test proves it (reference-keys.ts). This test fails on a claimed
 * kind the build does not follow, on a proof name no test has, and on a key
 * of an unproven kind that does not check every page.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  changeKeys,
  JOURNALED_TABLES,
  type JournalKind,
  PRECISE_KINDS,
  STAGE_CLASSES,
} from "@caelo-cms/shared";
import {
  faceKeys,
  keyPrefix,
  REFERENCE_PRECISE_KINDS,
  reachedKeys,
  referenceKeyReach,
  STORED_KEY_PREFIXES,
} from "./reference-keys.js";

const PROOFS = readFileSync(
  join(import.meta.dir, "..", "__tests__", "reference-records.integration.test.ts"),
  "utf8",
);

/** Every key a change of each page-class kind gives the Stage. */
function keysByKind(): Map<JournalKind, string[]> {
  const out = new Map<JournalKind, string[]>();
  for (const [table, spec] of Object.entries(JOURNALED_TABLES)) {
    if (spec.mode === "snapshot" || spec.mode === "header") continue;
    if (STAGE_CLASSES[spec.kind]?.class !== "page") continue;
    const meaning = changeKeys({
      table,
      kind: spec.kind,
      rowId: "11111111-1111-4111-8111-111111111111",
      parentId: "22222222-2222-4222-8222-222222222222",
      pluginId: null,
    });
    if ("keys" in meaning) out.set(spec.kind, [...(out.get(spec.kind) ?? []), ...meaning.keys]);
  }
  return out;
}

describe("the reference check's precise kinds (#1926)", () => {
  it("claims only kinds the build follows page by page", () => {
    for (const kind of Object.keys(REFERENCE_PRECISE_KINDS) as JournalKind[]) {
      expect({ kind, followedByTheBuild: PRECISE_KINDS[kind] !== undefined }).toEqual({
        kind,
        followedByTheBuild: true,
      });
    }
  });

  it("names a mutation test for every claimed kind, and each one exists", () => {
    for (const [kind, names] of Object.entries(REFERENCE_PRECISE_KINDS)) {
      expect({ kind, proofs: (names ?? []).length > 0 }).toEqual({ kind, proofs: true });
      for (const name of names ?? []) {
        const call = new RegExp(`proof\\(\\s*"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
        expect({ kind, name, tested: call.test(PROOFS) }).toEqual({
          kind,
          name,
          tested: true,
        });
      }
    }
  });

  it("checks every page for a key an unproven kind gives", () => {
    // Review of #1926 — every kind the build follows page by page is proven
    // here today, so each is taken out in turn: its keys (and those of a
    // proven kind with the same prefix) must then check every page.
    let asserted = 0;
    for (const [kind, keys] of keysByKind()) {
      const proven = { ...REFERENCE_PRECISE_KINDS };
      delete proven[kind];
      for (const key of keys) {
        if (key.endsWith(":*")) continue;
        const reach = referenceKeyReach(key, new Set(), proven).reach;
        expect({ kind, key, reach }).toEqual({ kind, key, reach: "every-page" });
        asserted += 1;
      }
    }
    expect(asserted).toBeGreaterThan(5);
  });

  it("follows the keys of the proven kinds page by page", () => {
    for (const [kind, keys] of keysByKind()) {
      if (REFERENCE_PRECISE_KINDS[kind] === undefined) continue;
      for (const key of keys) {
        expect({ kind, key, reach: referenceKeyReach(key, new Set()).reach }).toEqual({
          kind,
          key,
          reach: "pages",
        });
      }
    }
  });

  it("checks every page for a full key, compares a plugin the check reads, none for others", () => {
    const plugin = "33333333-3333-4333-8333-333333333333";
    expect(referenceKeyReach("full:a template changed", new Set()).reach).toBe("every-page");
    expect(referenceKeyReach(`pluginTable:${plugin}/variants`, new Set([plugin])).reach).toBe(
      "plugin",
    );
    expect(referenceKeyReach(`placeholder:${plugin}`, new Set()).reach).toBe("none");
    // #1880 — a row of a table a render point reads is the plugin's data too.
    expect(
      referenceKeyReach(`pluginRow:${plugin}/chrome_variants/locale_code=de`, new Set([plugin]))
        .reach,
    ).toBe("plugin");
    expect(referenceKeyReach(`pluginReaders:${plugin}/chrome_variants`, new Set()).reach).toBe(
      "none",
    );
    expect(referenceKeyReach("somethingNew:1", new Set()).reach).toBe("every-page");
  });

  it("reaches a changed page's own readers; the links to it only through its face", () => {
    const id = "44444444-4444-4444-8444-444444444444";
    expect(reachedKeys(`page:${id}`)).toEqual([`page:${id}`, "page:*"]);
    expect(reachedKeys("module:m1")).toEqual(["module:m1", "module:*"]);
    // Moved and regrouped: the links to it, both paths, both groups.
    expect(faceKeys(id, { path: "/old", group: "g1" }, { path: "/new", group: "g2" })).toEqual([
      `group:g1`,
      "group:g2",
      "path:/new",
      "path:/old",
      `target:${id}`,
    ]);
    // Restored (no record before): the links to it, its path and group.
    expect(faceKeys(id, null, { path: "/back", group: "g1" })).toEqual([
      "group:g1",
      "path:/back",
      `target:${id}`,
    ]);
  });

  it("stores every prefix a reach of the check names (review of #1926)", () => {
    const named = new Set<string>(["lookup:path", "lookup:host"]);
    for (const [kind, keys] of keysByKind()) {
      if (REFERENCE_PRECISE_KINDS[kind] === undefined) continue;
      for (const key of keys) for (const k of reachedKeys(key)) named.add(k);
    }
    for (const k of faceKeys("p", { path: "/a", group: "g" }, { path: "/b", group: "h" }))
      named.add(k);
    for (const key of named) {
      // A page's own key is reached directly (its own change), never through a record.
      if (keyPrefix(key) === "page") continue;
      expect({ key, stored: STORED_KEY_PREFIXES.has(keyPrefix(key)) }).toEqual({
        key,
        stored: true,
      });
    }
  });
});
