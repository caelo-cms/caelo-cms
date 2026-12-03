// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1895) — manifest format 1 is gone. A manifest without
 * `manifestFormat: 2` gets one issue naming the rebuild, whatever else it
 * declares, and a format-2 manifest that still names a removed storage
 * field (`schema`, `adminSchema`, `indexes`, `tableKinds`,
 * `visitorProjection`, `workers[].publicDatabases`, the
 * `cms_admin_schema` capability, a run's `of`, the `form-fields` check) is
 * refused with that field's next step, never accepted and ignored.
 */

import { describe, expect, it } from "bun:test";
import { isRemovedDeclarationIssue, manifestFromDefinition, pluginManifest } from "./index.js";

const FORMAT_2 = {
  slug: "guestbook",
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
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
      direction: { publish: { when: "release", columns: ["open"] } },
    },
  },
  operations: ["sign"],
};

function issues(manifest: unknown): { path: string; message: string }[] {
  const r = pluginManifest.safeParse(manifest);
  return r.success
    ? []
    : r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("manifest format 1 (#1895)", () => {
  it("gets one issue naming the rebuild, however many format-1 fields it declares", () => {
    const { manifestFormat: _, tables: __, ...rest } = FORMAT_2;
    const out = issues({
      ...rest,
      schema: { entries: { body: "text" } },
      adminSchema: { settings: { open: "bool" } },
      tableKinds: { entries: "inbox" },
      visitorProjection: { settings: ["open"] },
      indexes: { schema: { entries: [["body"]] } },
      requestedCapabilities: ["cms_admin_schema"],
    });
    expect(out).toEqual([
      {
        path: "manifestFormat",
        message:
          "manifest format 1: rebuild this plugin against the current @caelo-cms/plugin-sdk, which writes manifest format 2 (tables are declared in `tables`, docs/plugin-tables.md)",
      },
    ]);
    expect(isRemovedDeclarationIssue(out[0]?.message ?? "")).toBe(true);
  });

  it("names the format this release reads for any other value", () => {
    const out = issues({ ...FORMAT_2, manifestFormat: 3 });
    expect(out.map((i) => i.path)).toEqual(["manifestFormat"]);
    expect(out[0]?.message).toContain(
      "manifestFormat 3 is not a manifest format this release reads",
    );
    expect(isRemovedDeclarationIssue(out[0]?.message ?? "")).toBe(false);
  });

  it("accepts the format-2 manifest", () => {
    expect(issues(FORMAT_2)).toEqual([]);
  });
});

describe("removed storage fields in format 2 (#1895)", () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    ["schema", { schema: {} }, "schema", "declare each table once in `tables`"],
    ["adminSchema", { adminSchema: {} }, "adminSchema", "declare each table once in `tables`"],
    ["indexes", { indexes: {} }, "indexes", "tables.<name>.indexes"],
    ["tableKinds", { tableKinds: {} }, "tableKinds", "direction"],
    ["visitorProjection", { visitorProjection: {} }, "visitorProjection", "publish"],
    [
      "workers[].publicDatabases",
      {
        requestedCapabilities: ["background_workers"],
        workers: [
          { name: "tick", cron: "@hourly", operationName: "sign", publicDatabases: "each" },
        ],
      },
      "workers.0.publicDatabases",
      "environment column",
    ],
    [
      "the cms_admin_schema capability",
      { requestedCapabilities: ["cms_admin_schema"] },
      "requestedCapabilities.0",
      "own tables need no grant",
    ],
  ];
  for (const [name, extra, path, next] of cases) {
    it(`refuses ${name}, naming the next step`, () => {
      const out = issues({ ...FORMAT_2, ...extra });
      expect(out.length).toBe(1);
      expect(out[0]?.path).toBe(path);
      expect(out[0]?.message).toContain("was removed (#1895): ");
      expect(out[0]?.message).toContain(next);
      expect(isRemovedDeclarationIssue(out[0]?.message ?? "")).toBe(true);
    });
  }

  const run = (r: Record<string, unknown>) => ({
    ...FORMAT_2,
    publicOperations: [
      {
        name: "submit",
        kind: "write",
        captcha: "required",
        inputJsonSchema: { type: "object" },
        reads: [],
        writes: ["entries"],
        run: {
          action: "insert",
          table: "entries",
          values: { body: { from: "input", field: "body" } },
          answer: { ok: true },
          ...r,
        },
      },
    ],
  });

  it("refuses a check source naming `of`", () => {
    const out = issues(
      run({
        checks: [
          {
            check: "equals-row",
            field: "open",
            source: { table: "settings", of: "adminSchema" },
            column: "open",
            refusal: "closed",
          },
        ],
      }),
    );
    expect(out.map((i) => i.path)).toEqual(["publicOperations.0.run.checks.0.source.of"]);
    expect(out[0]?.message).toContain("of was removed (#1895)");
  });

  it("refuses the form-fields check, naming the fields column", () => {
    const out = issues(
      run({
        checks: [
          {
            check: "form-fields",
            field: "answers",
            source: { table: "settings" },
            keyColumn: "open",
            keyField: "form",
            definitionColumn: "open",
            missing: "no form",
          },
        ],
      }),
    );
    expect(out.length).toBe(1);
    expect(out[0]?.message).toContain("form-fields was removed (#1895)");
    expect(out[0]?.message).toContain("{ fields: { table, key, definition, rowKey } }");
  });

  it("refuses a list run naming `of`", () => {
    const out = issues({
      ...FORMAT_2,
      publicOperations: [
        {
          name: "settings",
          kind: "read",
          captcha: "none",
          inputJsonSchema: { type: "object" },
          reads: [],
          writes: [],
          run: {
            action: "list",
            table: "settings",
            of: "schema",
            limit: 1,
            columns: ["open"],
            as: "settings",
          },
        },
      ],
    });
    expect(out.map((i) => i.path)).toEqual(["publicOperations.0.run.of"]);
    expect(out[0]?.message).toContain("of was removed (#1895)");
  });
});

describe("isRemovedDeclarationIssue", () => {
  it("knows a removed field and format 1, and nothing else", () => {
    expect(isRemovedDeclarationIssue("hasStaticRender was removed (#1895): declare …")).toBe(true);
    expect(isRemovedDeclarationIssue("manifest format 1: rebuild this plugin …")).toBe(true);
    expect(isRemovedDeclarationIssue('"x" is not declared in tables')).toBe(false);
  });
});

describe("manifestFromDefinition", () => {
  it("writes manifestFormat 2 and the tables, and no format-1 field", () => {
    const m = manifestFromDefinition({
      slug: "guestbook",
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      tables: {},
      operations: {},
    });
    expect(m.manifestFormat).toBe(2);
    expect(m.tables).toEqual({});
    for (const field of ["schema", "adminSchema", "indexes", "tableKinds", "visitorProjection"])
      expect(Object.keys(m)).not.toContain(field);
  });
});
