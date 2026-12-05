// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — the build's module definitions:
 *
 * - a module is read once while its version stays the same, and read again
 *   at a new version (code and values of one moment, review of PR #1948);
 * - a module that moved on between the placement read and the code read
 *   is named, so the batch reads its placements again;
 * - a module that was gone is not remembered as gone;
 * - the modules no placement names (nested, content-variant overrides)
 *   get their current version with every ask, their code only when the
 *   cache does not hold it;
 * - the cache holds at most its character budget, least recently used
 *   leaving first, and a batch keeps what it took.
 */

import { describe, expect, it } from "bun:test";
import type { TransactionRunner } from "@caelo-cms/query-api";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  type ModuleDefinition,
  ModuleDefinitions,
  nestedResourceOf,
} from "./module-definitions.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";

interface Stored {
  version: string;
  html: string;
  fields: string;
}

/** An array literal as `uuidArray` / `textArray` bind it (`{"a","b"}`). */
function arrayOf(literal: unknown): string[] {
  if (typeof literal !== "string") return [];
  return literal
    .slice(1, -1)
    .split(",")
    .filter((x) => x.length > 0)
    .map((x) => x.replace(/^"|"$/g, ""));
}

/**
 * A database of module rows answering both reads: the version read
 * (`atVersions`, code always) and the current read (`current`, code only
 * where the version the build holds differs).
 */
function database(rows: Record<string, Stored>): {
  tx: TransactionRunner;
  statements: () => number;
  codeSent: () => string[];
} {
  const dialect = new PgDialect();
  let statements = 0;
  const codeSent: string[] = [];
  const tx = {
    execute: async (query: SQL) => {
      statements += 1;
      const q = dialect.sqlToQuery(query);
      const ids = arrayOf(q.params[0]);
      const heldVersions = q.sql.includes("unnest(") ? arrayOf(q.params[1]) : null;
      return ids.flatMap((id, i) => {
        const row = rows[id];
        if (!row) return [];
        const held = heldVersions !== null && heldVersions[i] === row.version;
        if (!held) codeSent.push(id);
        return [
          {
            id,
            version: row.version,
            ...(heldVersions !== null ? { held } : {}),
            slug: held ? null : `m-${id.slice(-1)}`,
            display_name: held ? null : `M ${id.slice(-1)}`,
            html: held ? null : row.html,
            css: held ? null : "",
            js: held ? null : "",
            fields: held ? null : row.fields,
          },
        ];
      });
    },
  } as unknown as TransactionRunner;
  return { tx, statements: () => statements, codeSent: () => codeSent };
}

/** The definition of `id` in `defs`, which the test expects to be there. */
function must(defs: ReadonlyMap<string, ModuleDefinition>, id: string): ModuleDefinition {
  const def = defs.get(id);
  if (!def) throw new Error(`no definition of ${id}`);
  return def;
}

const T_FIELD = '[{"name":"t","kind":"text"}]';

describe("#1876 S3 — module definitions", () => {
  it("reads a module once while its version stays, and again at a new version", async () => {
    const rows: Record<string, Stored> = {
      [A]: { version: "10", html: "<p>{{t}}</p>", fields: T_FIELD },
    };
    const db = database(rows);
    const defs = new ModuleDefinitions();
    const first = await defs.atVersions(db.tx, new Map([[A, "10"]]));
    expect(first.moved).toEqual([]);
    expect(must(first.definitions, A).fields?.map((f) => f.name)).toEqual(["t"]);
    await defs.atVersions(db.tx, new Map([[A, "10"]]));
    expect(db.statements()).toBe(1);
    // A chat merged a new template: the next batch's placement read sees version 11.
    rows[A] = { version: "11", html: "<h2>{{t}}</h2>", fields: T_FIELD };
    const second = await defs.atVersions(db.tx, new Map([[A, "11"]]));
    expect(second.moved).toEqual([]);
    expect(must(second.definitions, A).html).toBe("<h2>{{t}}</h2>");
    expect(db.statements()).toBe(2);
    // The batch that took the old version keeps it.
    expect(must(first.definitions, A).html).toBe("<p>{{t}}</p>");
  });

  it("names a module that moved on (or went) between the placement read and the code read", async () => {
    const db = database({ [A]: { version: "12", html: "<p>new</p>", fields: "[]" } });
    const defs = new ModuleDefinitions();
    const got = await defs.atVersions(
      db.tx,
      new Map([
        [A, "11"],
        [B, "5"],
      ]),
    );
    expect([...got.moved].sort()).toEqual([A, B]);
    expect(got.definitions.size).toBe(0);
    // Read again, the placements see version 12: the cache already holds it.
    const again = await defs.atVersions(db.tx, new Map([[A, "12"]]));
    expect(again.moved).toEqual([]);
    expect(must(again.definitions, A).html).toBe("<p>new</p>");
    expect(db.statements()).toBe(1);
  });

  it("does not remember a module as gone: one restored later in the build is read", async () => {
    const rows: Record<string, Stored> = {};
    const db = database(rows);
    const defs = new ModuleDefinitions();
    expect((await defs.atVersions(db.tx, new Map([[A, "3"]]))).moved).toEqual([A]);
    expect((await defs.current(db.tx, [B])).size).toBe(0);
    rows[A] = { version: "3", html: "<p>a</p>", fields: "[]" };
    rows[B] = { version: "4", html: "<p>b</p>", fields: "[]" };
    const placed = await defs.atVersions(db.tx, new Map([[A, "3"]]));
    expect(must(placed.definitions, A).html).toBe("<p>a</p>");
    expect(must(await defs.current(db.tx, [B]), B).html).toBe("<p>b</p>");
  });

  it("asks the current version of nested and override modules every time, the code only once", async () => {
    const rows: Record<string, Stored> = {
      [A]: { version: "7", html: "<p>a</p>", fields: T_FIELD },
      [B]: { version: "8", html: "<p>b</p>", fields: "[]" },
    };
    const db = database(rows);
    const defs = new ModuleDefinitions();
    const first = await defs.current(db.tx, [A, B]);
    const second = await defs.current(db.tx, [A, B]);
    expect(db.statements()).toBe(2);
    expect(db.codeSent()).toEqual([A, B]);
    expect(must(second, A)).toBe(must(first, A));
    rows[B] = { version: "9", html: "<p>b2</p>", fields: "[]" };
    const third = await defs.current(db.tx, [A, B]);
    expect(db.codeSent()).toEqual([A, B, B]);
    expect(must(third, B).html).toBe("<p>b2</p>");
  });

  it("holds at most its budget, least recently used leaving first; a batch keeps what it took", async () => {
    const big = (c: string): Stored => ({ version: "1", html: c.repeat(100), fields: "[]" });
    const db = database({ [A]: big("a"), [B]: big("b"), [C]: big("c") });
    // Room for two definitions of about 110 characters each.
    const defs = new ModuleDefinitions(250);
    const batch = await defs.atVersions(
      db.tx,
      new Map([
        [A, "1"],
        [B, "1"],
      ]),
    );
    await defs.atVersions(db.tx, new Map([[A, "1"]]));
    expect(db.statements()).toBe(1);
    // C pushes out the least recently used: B (A was used after it).
    await defs.atVersions(db.tx, new Map([[C, "1"]]));
    expect(defs.heldChars).toBeLessThanOrEqual(250);
    expect(must(batch.definitions, B).html).toBe("b".repeat(100));
    await defs.atVersions(db.tx, new Map([[A, "1"]]));
    expect(db.statements()).toBe(2);
    await defs.atVersions(db.tx, new Map([[B, "1"]]));
    expect(db.statements()).toBe(3);
  });

  it("gives the nested renderer its view once per definition, fields as the nested loader read them", async () => {
    const db = database({
      [A]: { version: "1", html: "<p>{{t}}</p>", fields: T_FIELD },
      [B]: { version: "1", html: "<p>b</p>", fields: "[]" },
    });
    const defs = await new ModuleDefinitions().current(db.tx, [A, B]);
    const a = nestedResourceOf(must(defs, A));
    expect(a.fields.map((f) => f.name)).toEqual(["t"]);
    expect(nestedResourceOf(must(defs, A))).toBe(a);
    expect(nestedResourceOf(must(defs, B)).fields).toEqual([]);
  });
});
