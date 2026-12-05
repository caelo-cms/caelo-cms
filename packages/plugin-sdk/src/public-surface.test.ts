// SPDX-License-Identifier: MPL-2.0

/**
 * #1332, epic #1893 — the manifest lint of the public surface: no public
 * operation is declared to do what its tables' directions (and so their
 * grants) would refuse at runtime: read a collect table, write a published
 * or admin-only one, write from a read.
 */

import { describe, expect, it } from "bun:test";
import {
  manifestFromDefinition,
  type PluginTables,
  type PublicOperationDef,
  pluginManifest,
  z,
} from "./index.js";

const TABLES = {
  entries: {
    description: "What visitors wrote.",
    columns: { body: "text" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["body"] },
    retention: { live: "forever" },
    dailyCap: 100,
  },
  settings: {
    description: "Whether the guestbook is open.",
    columns: { open: "bool" },
    direction: { publish: { when: "now", columns: ["open"] } },
  },
  sessions: {
    description: "Visitor sessions.",
    columns: { token: "hash" },
    direction: { both: { within: "1h", checks: { token: "row" } } },
    visitors: { insert: ["token"], update: ["token"] },
    retention: { live: "30d" },
    dailyCap: 100,
  },
  internal: {
    description: "Notes of the team.",
    columns: { note: "text" },
    direction: { adminOnly: { draft: false } },
  },
} satisfies PluginTables;

function manifest(ops: PublicOperationDef[]): ReturnType<typeof pluginManifest.safeParse> {
  const def = {
    slug: "probe",
    version: "1.0.0",
    tier: 1 as const,
    manifestFormat: 2 as const,
    tables: TABLES,
    publicOperations: ops,
    // #1340 — public operations are declarations, not code operations.
    operations: { noop: async () => null },
  };
  try {
    return { success: true, data: manifestFromDefinition(def) } as ReturnType<
      typeof pluginManifest.safeParse
    >;
  } catch (e) {
    return { success: false, error: e } as ReturnType<typeof pluginManifest.safeParse>;
  }
}

function messages(r: ReturnType<typeof manifest>): string {
  return r.success ? "" : (r.error as z.ZodError).issues.map((i) => i.message).join("\n");
}

const COLUMN: Record<string, string> = {
  entries: "body",
  settings: "open",
  sessions: "token",
  internal: "note",
};

/**
 * A probe operation; its run (#1340) touches the first table it declares,
 * so the lint of its reads and writes is what the case is about.
 */
const op = (o: Partial<PublicOperationDef> & { name: string }): PublicOperationDef => {
  const kind = o.kind ?? "write";
  const read = o.reads?.[0] ?? "settings";
  const written = o.writes?.[0] ?? "entries";
  const run: PublicOperationDef["run"] =
    kind === "read"
      ? { action: "list", table: read, limit: 1, columns: [COLUMN[read] ?? "id"], as: "rows" }
      : {
          action: "insert",
          table: written,
          values: { [COLUMN[written] ?? "id"]: { from: "input", field: "v" } },
          answer: { ok: true },
        };
  return { kind: "write", input: z.object({ v: z.string() }).strict(), run, ...o };
};

describe("public surface lint (#1332)", () => {
  it("accepts reads of publish-now and both tables, writes of collect and both tables", () => {
    const r = manifest([
      op({ name: "submit", reads: ["sessions"], writes: ["entries"] }),
      op({ name: "renew", reads: ["sessions"], writes: ["sessions"] }),
      op({ name: "show", kind: "read", captcha: "none", reads: ["settings"] }),
    ]);
    expect(messages(r)).toBe("");
  });

  it("refuses a public read of a collect or admin-only table", () => {
    const text = messages(
      manifest([
        op({ name: "peek", kind: "read", reads: ["entries"] }),
        op({ name: "spy", kind: "read", reads: ["internal"] }),
      ]),
    );
    expect(text).toContain('public operation "peek" reads "entries"');
    expect(text).toContain('public operation "spy" reads "internal"');
  });

  it("refuses writing a published or admin-only table", () => {
    const text = messages(
      manifest([op({ name: "w", writes: ["settings"] }), op({ name: "x", writes: ["internal"] })]),
    );
    expect(text).toContain('public operation "w" writes "settings"');
    expect(text).toContain('public operation "x" writes "internal"');
  });

  it("refuses a read operation that writes", () => {
    expect(messages(manifest([op({ name: "r", kind: "read", writes: ["entries"] })]))).toContain(
      'declare it kind "write"',
    );
  });

  it("refuses an operation declared twice or named like a code operation", () => {
    const text = messages(
      manifest([
        op({ name: "submit", writes: ["entries"] }),
        op({ name: "submit", writes: ["entries"] }),
        op({ name: "noop", writes: ["entries"] }),
      ]),
    );
    expect(text).toContain('public operation "submit" is declared twice');
    expect(text).toContain('public operation "noop" is also a code operation');
  });

  it("records captcha required by default and the input as JSON Schema", () => {
    const r = manifest([
      op({
        name: "submit",
        input: z.object({ n: z.number().int() }).strict(),
        writes: ["entries"],
      }),
    ]);
    if (!r.success) throw new Error(messages(r));
    const entry = r.data.publicOperations?.[0];
    expect(entry?.captcha).toBe("required");
    expect(entry?.inputJsonSchema).toMatchObject({
      type: "object",
      properties: { n: { type: "integer" } },
      additionalProperties: false,
    });
  });

  it("accepts requires: [email] and refuses other requirements", () => {
    const base = manifest([]);
    if (!base.success) throw new Error(messages(base));
    expect(pluginManifest.safeParse({ ...base.data, requires: ["email"] }).success).toBe(true);
    expect(pluginManifest.safeParse({ ...base.data, requires: ["sms"] }).success).toBe(false);
  });
});
