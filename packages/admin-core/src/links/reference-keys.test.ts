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
import { REFERENCE_PRECISE_KINDS, reachedKeys, referenceKeyReach } from "./reference-keys.js";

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
    for (const [kind, keys] of keysByKind()) {
      for (const key of keys) {
        const reach = referenceKeyReach(key, new Set()).reach;
        if (REFERENCE_PRECISE_KINDS[kind] === undefined)
          expect({ kind, key, reach }).toEqual({ kind, key, reach: "every-page" });
      }
    }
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

  it("checks every page for a full key and for data of a plugin the check reads, none for others", () => {
    const plugin = "33333333-3333-4333-8333-333333333333";
    expect(referenceKeyReach("full:a template changed", new Set()).reach).toBe("every-page");
    expect(referenceKeyReach(`pluginTable:${plugin}/variants`, new Set([plugin])).reach).toBe(
      "every-page",
    );
    expect(referenceKeyReach(`placeholder:${plugin}`, new Set()).reach).toBe("none");
    expect(referenceKeyReach("somethingNew:1", new Set()).reach).toBe("every-page");
  });

  it("reaches the links to a changed page and the path it answers", () => {
    const id = "44444444-4444-4444-8444-444444444444";
    expect(reachedKeys(`page:${id}`, () => "/about")).toEqual([
      `page:${id}`,
      "page:*",
      `target:${id}`,
      "path:/about",
    ]);
    expect(reachedKeys("module:m1", () => null)).toEqual(["module:m1", "module:*"]);
  });
});
