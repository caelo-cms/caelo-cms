// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — the build's module definitions: a module is read once however
 * often it is asked for, a module that is gone is not asked again, and the
 * nested renderer's view reads the fields as the nested loader did.
 */

import { describe, expect, it } from "bun:test";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { ModuleDefinitions } from "./module-definitions.js";

const row = (id: string, fields: string | null) => ({
  id,
  slug: `m-${id.slice(0, 4)}`,
  display_name: `M ${id.slice(0, 4)}`,
  html: "<p>{{t}}</p>",
  css: "",
  js: "",
  fields,
});
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const GONE = "00000000-0000-4000-8000-0000000000ff";

/** A transaction that answers every read with the rows of the ids it names. */
function txOf(rows: ReturnType<typeof row>[]): { tx: TransactionRunner; reads: () => number } {
  let reads = 0;
  const tx = {
    execute: async () => {
      reads += 1;
      return rows;
    },
  } as unknown as TransactionRunner;
  return { tx, reads: () => reads };
}

describe("#1876 S3 — module definitions", () => {
  it("reads a module once, and a gone one not again", async () => {
    const defs = new ModuleDefinitions();
    const db = txOf([row(A, '[{"name":"t","kind":"text"}]')]);
    await defs.load(db.tx, [A, A, GONE]);
    expect(db.reads()).toBe(1);
    expect(defs.get(A)?.fields?.map((f) => f.name)).toEqual(["t"]);
    expect(defs.get(GONE)).toBeUndefined();
    await defs.load(db.tx, [A, GONE]);
    expect(db.reads()).toBe(1);
    const more = txOf([row(B, null)]);
    await defs.load(more.tx, [A, B]);
    expect(more.reads()).toBe(1);
    expect(defs.get(B)?.fields).toBeUndefined();
    expect(defs.reads).toBe(2);
  });

  it("gives the nested renderer its view once per module, fields as the nested loader read them", async () => {
    const defs = new ModuleDefinitions();
    await defs.load(txOf([row(A, '[{"name":"t","kind":"text"}]'), row(B, null)]).tx, [A, B]);
    const a = defs.nested(A);
    expect(a?.fields.map((f) => f.name)).toEqual(["t"]);
    expect(defs.nested(A)).toBe(a);
    expect(defs.nested(B)?.fields).toEqual([]);
    expect(defs.nested(GONE)).toBeUndefined();
  });
});
