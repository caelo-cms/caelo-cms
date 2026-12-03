// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the `tables` declaration: its schema, its helpers and every
 * lint rule of `checkTables` and `checkManifestFormat`.
 */

import { describe, expect, it } from "bun:test";
import {
  approvedWriteTables,
  checkColumns,
  checkManifestFormat,
  checkTables,
  durationMinutes,
  normalizeTableIndexes,
  outsideTableColumns,
  type PluginTables,
  pluginTableDecl,
  pluginTables,
  tableDirectionKind,
  tableHasDraft,
  tableHasEnvironment,
} from "./tables.js";

/** The forms plugin's tables: a released definition and the submissions visitors send. */
const forms = {
  forms: {
    description: "Form definitions the editors build.",
    columns: { title: "string", fields: "jsonb", notify: { list: "email", max: 5 } },
    direction: { publish: { when: "release", columns: ["title", "fields"] } },
  },
  submissions: {
    description: "What visitors sent through a form.",
    columns: {
      form_id: "uuid",
      answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
      status: "enum:new,done,spam",
    },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["form_id", "answers"] },
    team: { update: ["status"], delete: true },
    retention: { live: "365d" },
    dailyCap: 5000,
    indexes: [["form_id", "created_at"]],
  },
} as const;

/** A both table: a newsletter subscription whose token and state stay outside. */
const subscribers = {
  description: "Newsletter subscribers.",
  columns: {
    email: "email",
    token_hash: "hash",
    confirmed: "bool",
    token_expires_at: "timestamp",
    consent: { list: "string", max: 8 },
  },
  direction: {
    both: {
      within: "1h",
      checks: {
        token_hash: { until: "token_expires_at" },
        token_expires_at: "row",
        confirmed: "row",
      },
    },
  },
  visitors: {
    insert: ["email", "token_hash", "token_expires_at", "consent"],
    update: ["confirmed"],
  },
  retention: { live: "forever" },
  dailyCap: 1000,
  indexes: [{ columns: ["token_hash"], method: "hash", outside: true }],
} as const;

function problems(tables: unknown, extra: Record<string, unknown> = {}): string[] {
  const parsed = pluginTables.parse(tables) as PluginTables;
  const out: string[] = [];
  checkTables({ tables: parsed, ...extra }, (path, message) =>
    out.push(`${path.join(".")}: ${message}`),
  );
  return out;
}

function withTable(name: string, decl: Record<string, unknown>): Record<string, unknown> {
  return { ...forms, [name]: decl };
}

describe("tables: the schema", () => {
  it("accepts the forms tables and a both table", () => {
    expect(problems({ ...forms, subscribers })).toEqual([]);
  });

  it("reports the issue of the direction the value names, not a generic union error", () => {
    const r = pluginTableDecl.safeParse({
      description: "x",
      columns: { a: "string" },
      direction: { collect: { within: "1.5h" } },
    });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toContain("a duration is a whole number");
  });

  it("names the shapes when the direction has none of the keys", () => {
    const r = pluginTableDecl.safeParse({
      description: "x",
      columns: { a: "string" },
      direction: { colect: { within: "1h" } },
    });
    expect(r.error?.issues[0]?.message).toContain("{ collect: { within } }");
  });

  it("refuses unknown column types and enums with a repeated value", () => {
    for (const spec of ["varchar", "enum:a,a", "enum:", "ref:Pages"]) {
      const r = pluginTableDecl.safeParse({
        description: "x",
        columns: { a: spec },
        direction: { adminOnly: { draft: true } },
      });
      expect(r.success).toBe(false);
    }
  });

  it("refuses a both table without checks", () => {
    const r = pluginTableDecl.safeParse({
      ...subscribers,
      direction: { both: { within: "1h", checks: {} } },
    });
    expect(r.error?.issues[0]?.message).toContain("without one, use collect");
  });
});

describe("tables: helpers", () => {
  const parsed = pluginTables.parse({ ...forms, subscribers }) as PluginTables;

  it("names each direction and what follows from it", () => {
    expect(tableDirectionKind(parsed.forms!)).toBe("publish-release");
    expect(tableDirectionKind(parsed.submissions!)).toBe("collect");
    expect(tableDirectionKind(parsed.subscribers!)).toBe("both");
    expect(tableHasDraft(parsed.forms!)).toBe(true);
    expect(tableHasDraft(parsed.submissions!)).toBe(false);
    expect(tableHasEnvironment(parsed.forms!)).toBe(false);
    expect(tableHasEnvironment(parsed.subscribers!)).toBe(true);
  });

  it("lists the outside columns in declaration order", () => {
    expect(outsideTableColumns(parsed.submissions!)).toEqual(["form_id", "answers"]);
    expect(outsideTableColumns(parsed.subscribers!)).toEqual([
      "email",
      "token_hash",
      "confirmed",
      "token_expires_at",
      "consent",
    ]);
    expect(checkColumns(parsed.subscribers!)).toEqual([
      "token_hash",
      "confirmed",
      "token_expires_at",
    ]);
    expect(outsideTableColumns(parsed.forms!)).toEqual([]);
  });

  it("resolves index shorthand", () => {
    expect(
      normalizeTableIndexes([["a", "b"], { columns: ["c"], unique: true, outside: true }]),
    ).toEqual([
      { columns: ["a", "b"], unique: false, method: "btree", outside: false },
      { columns: ["c"], unique: true, method: "btree", outside: true },
    ]);
  });

  it("converts durations to minutes", () => {
    expect(durationMinutes("30m")).toBe(30);
    expect(durationMinutes("24h")).toBe(1440);
    expect(durationMinutes("7d")).toBe(10080);
    expect(() => durationMinutes("1w")).toThrow("is not a duration");
  });
});

describe("checkTables", () => {
  it("refuses host column and table names", () => {
    const out = problems({
      caelo_rows: {
        description: "x",
        columns: { id: "uuid", created_at: "timestamp", environment: "string", caelo_x: "int" },
        direction: { adminOnly: { draft: true } },
      },
    });
    expect(out.some((p) => p.startsWith("tables.caelo_rows: ") && p.includes("rename"))).toBe(true);
    for (const c of ["id", "created_at", "environment", "caelo_x"])
      expect(out.some((p) => p.startsWith(`tables.caelo_rows.columns.${c}:`))).toBe(true);
  });

  it("refuses jsonb and ref visitor columns, and ref columns on visitor tables", () => {
    const out = problems(
      withTable("t", {
        description: "x",
        columns: { blob: "jsonb", page: "ref:pages" },
        direction: { collect: { within: "1h" } },
        visitors: { insert: ["blob", "page"] },
        retention: { live: "30d" },
        dailyCap: 10,
      }),
    );
    expect(out).toContain(
      'tables.t.visitors.insert.0: visitors.insert names "blob" (jsonb): a visitor never writes jsonb or ref columns; give it a typed column (string, list, fields, …)',
    );
    expect(out.some((p) => p.startsWith("tables.t.visitors.insert.1:"))).toBe(true);
    expect(
      out.some((p) => p.startsWith("tables.t.columns.page:") && p.includes('declare it "uuid"')),
    ).toBe(true);
  });

  it("allows visitors only on collect and both, and only inserts on collect", () => {
    const out = problems(
      withTable("t", {
        description: "x",
        columns: { a: "string" },
        direction: { publish: { when: "now", columns: ["a"] } },
        visitors: { insert: ["a"] },
      }),
    );
    expect(
      out.some((p) => p.startsWith("tables.t.visitors:") && p.includes("only collect and both")),
    ).toBe(true);
    const collect = problems(
      withTable("t", {
        description: "x",
        columns: { a: "string" },
        direction: { collect: { within: "1h" } },
        visitors: { insert: ["a"], update: ["a"] },
        retention: { live: "1d" },
        dailyCap: 1,
      }),
    );
    expect(collect.some((p) => p.includes("takes visitor inserts only"))).toBe(true);
    const missing = problems(
      withTable("t", {
        description: "x",
        columns: { a: "string" },
        direction: { collect: { within: "1h" } },
        retention: { live: "1d" },
        dailyCap: 1,
      }),
    );
    expect(missing.some((p) => p.includes("needs visitors"))).toBe(true);
  });

  it("allows only comparable values as checks, with a lifetime that resolves", () => {
    const out = problems({
      t: {
        ...subscribers,
        direction: {
          both: {
            within: "1h",
            checks: {
              email: "row",
              nothere: "row",
              token_hash: { until: "confirmed" },
              confirmed: { until: "token_expires_at" },
            },
          },
        },
      },
    });
    expect(
      out.some(
        (p) => p.startsWith("tables.t.direction.both.checks.email:") && p.includes("is email"),
      ),
    ).toBe(true);
    expect(out.some((p) => p.includes('checks names "nothere"'))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.t.direction.both.checks.token_hash.until:"))).toBe(
      true,
    );
    expect(out.some((p) => p.includes('make "token_expires_at" a check too'))).toBe(true);
  });

  it("checks published and team columns, and team writes only on tables without a draft", () => {
    const out = problems({
      t: {
        description: "x",
        columns: { a: "string" },
        direction: { publish: { when: "release", columns: ["a", "b"] } },
        team: { update: ["a", "c"] },
      },
    });
    expect(out.some((p) => p.includes('publish.columns names "b"'))).toBe(true);
    expect(out.some((p) => p.includes('team.update names "c"'))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.t.team:") && p.includes("remove team"))).toBe(true);
  });

  describe('writes: "approved"', () => {
    const recipients = {
      description: "Who gets a mail for each new message.",
      columns: { form_slug: "string", addresses: { list: "email", max: 5 } },
      direction: { adminOnly: { draft: false } },
      writes: "approved",
    };
    const gatedTool = { tools: [{ approvalMode: "user-approval" }] };

    it("is taken on tables without a draft that visitors do not write", () => {
      expect(problems(withTable("recipients", recipients), gatedTool)).toEqual([]);
      expect(
        problems(
          withTable("blocked", {
            description: "Addresses the gateway refuses at once.",
            columns: { address: "email" },
            direction: { publish: { when: "now", columns: ["address"] } },
            writes: "approved",
          }),
          gatedTool,
        ),
      ).toEqual([]);
    });

    it("is refused where visitors write or where the table has a draft", () => {
      const collect = problems(
        withTable("t", {
          description: "x",
          columns: { a: "string" },
          direction: { collect: { within: "1h" } },
          visitors: { insert: ["a"] },
          retention: { live: "1d" },
          dailyCap: 1,
          writes: "approved",
        }),
        gatedTool,
      );
      expect(collect).toEqual([
        "tables.t.writes: visitors write this collect table, so its writes cannot all wait for a person's approval: remove writes, and keep what needs approval in an { adminOnly: { draft: false } } table",
      ]);
      expect(
        problems({ t: { ...subscribers, writes: "approved" } }, gatedTool).some(
          (p) => p.startsWith("tables.t.writes:") && p.includes("visitors write this both table"),
        ),
      ).toBe(true);
      for (const direction of [
        { adminOnly: { draft: true } },
        { publish: { when: "release", columns: ["a"] } },
      ]) {
        const out = problems(
          { t: { description: "x", columns: { a: "string" }, direction, writes: "approved" } },
          gatedTool,
        );
        expect(out).toHaveLength(1);
        expect(out[0]).toStartWith(
          'tables.t.writes: writes: "approved" is for tables without a draft',
        );
        expect(out[0]).toContain("make it { adminOnly: { draft: false } } or publish now");
      }
    });

    it("needs a call a person can make: an approval-gated tool or an admin page", () => {
      const none = problems(withTable("recipients", recipients));
      expect(none).toEqual([
        'tables.recipients.writes: nobody could change "recipients": writes: "approved" takes only a call a person approved or the plugin\'s admin page; declare a tool with approvalMode: "user-approval" or an adminPanels page that writes it',
      ]);
      // A tool the AI calls alone is no person's decision.
      expect(problems(withTable("recipients", recipients), { tools: [{}] })).toEqual(none);
      expect(problems(withTable("recipients", recipients), { adminPanels: [{}] })).toEqual([]);
    });

    it("names the tables it marks, in declaration order", () => {
      const tables = pluginTables.parse({
        ...forms,
        recipients,
        later: { ...recipients, writes: undefined },
        owners: { ...recipients },
      }) as PluginTables;
      expect(approvedWriteTables(tables)).toEqual(["recipients", "owners"]);
      expect(approvedWriteTables(undefined)).toEqual([]);
    });

    it("takes only the value approved", () => {
      expect(pluginTableDecl.safeParse({ ...recipients, writes: "team" }).success).toBe(false);
    });
  });

  it("requires retention and a daily cap on collect and both, and refuses them elsewhere", () => {
    const out = problems({
      c: {
        description: "x",
        columns: { a: "string" },
        direction: { collect: { within: "25h" } },
        visitors: { insert: ["a"] },
      },
      p: {
        description: "x",
        columns: { a: "string" },
        direction: { adminOnly: { draft: false } },
        retention: { live: "1d" },
        dailyCap: 5,
      },
    });
    expect(out.some((p) => p.startsWith("tables.c.direction.collect.within:"))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.c.retention:"))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.c.dailyCap:"))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.p.retention:"))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.p.dailyCap:"))).toBe(true);
  });

  it("checks indexes: columns, unique and outside, hash, id and twice", () => {
    const out = problems({
      ...forms,
      subscribers: {
        ...subscribers,
        indexes: [
          ["id", "email"],
          ["email"],
          ["email"],
          { columns: ["email"], unique: true },
          { columns: ["email", "confirmed"], method: "hash", outside: true },
          ["consent"],
          ["nothere"],
          { columns: ["email"], outside: true, unique: true },
        ],
      },
      released: {
        description: "x",
        columns: { a: "string", b: "string" },
        direction: { publish: { when: "now", columns: ["a"] } },
        indexes: [
          { columns: ["b"], outside: true },
          { columns: ["created_at"], outside: true },
        ],
      },
      admin: {
        description: "x",
        columns: { a: "string" },
        direction: { adminOnly: { draft: true } },
        indexes: [{ columns: ["a"], outside: true }],
      },
    });
    const at = (prefix: string, text: string) =>
      out.some((p) => p.startsWith(prefix) && p.includes(text));
    expect(at("tables.subscribers.indexes.0.0:", '"id" is the primary key')).toBe(true);
    expect(at("tables.subscribers.indexes.2:", "declared twice")).toBe(true);
    expect(at("tables.subscribers.indexes.3:", "outside twin (outside: true)")).toBe(true);
    expect(at("tables.subscribers.indexes.4:", "exactly one column")).toBe(true);
    expect(at("tables.subscribers.indexes.5.0:", "cannot be indexed")).toBe(true);
    expect(at("tables.subscribers.indexes.6.0:", "is not declared")).toBe(true);
    expect(out.some((p) => p.startsWith("tables.subscribers.indexes.7"))).toBe(false);
    expect(at("tables.released.indexes.0.0:", "is not on the outside twin")).toBe(true);
    expect(at("tables.released.indexes.1.0:", "has no created_at")).toBe(true);
    expect(at("tables.admin.indexes.0:", "has no outside twin")).toBe(true);
  });

  it("checks a fields column against a released definition", () => {
    const out = problems({
      defs: {
        description: "x",
        columns: { schema: "jsonb", label: "string" },
        direction: { publish: { when: "release", columns: ["label"] } },
      },
      drafts: {
        description: "x",
        columns: { schema: "jsonb" },
        direction: { adminOnly: { draft: true } },
      },
      answers: {
        description: "x",
        columns: {
          a: { fields: { table: "defs", key: "id", definition: "schema", rowKey: "def_id" } },
          b: { fields: { table: "drafts", key: "id", definition: "schema", rowKey: "a" } },
        },
        direction: { collect: { within: "1h" } },
        visitors: { insert: ["a"] },
        retention: { live: "1d" },
        dailyCap: 1,
      },
    });
    expect(out.some((p) => p.startsWith("tables.answers.columns.a.fields.definition:"))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.answers.columns.a.fields.rowKey:"))).toBe(true);
    expect(out.some((p) => p.startsWith("tables.answers.columns.b.fields.table:"))).toBe(true);
  });

  it("requires URL tables with a draft", () => {
    const urlTables = { pages: { table: "page_hosts" }, values: { table: "hosts" } };
    const out = problems(
      {
        page_hosts: {
          description: "x",
          columns: { page_id: "uuid", host: "string" },
          direction: { adminOnly: { draft: true } },
        },
        hosts: {
          description: "x",
          columns: { host: "string" },
          direction: { adminOnly: { draft: false } },
        },
      },
      { urlTables },
    );
    expect(out.length).toBe(1);
    expect(out[0]).toStartWith("urlTables.values.table:");
  });
});

describe("checkManifestFormat", () => {
  const run = (m: Parameters<typeof checkManifestFormat>[0]) => {
    const out: string[] = [];
    checkManifestFormat(m, (path, message) => out.push(`${path.join(".")}: ${message}`));
    return out;
  };

  it("asks for manifestFormat: 2 when a format-2 field is used", () => {
    expect(run({ tables: {} })[0]).toContain("set manifestFormat: 2");
    expect(run({ listSources: [{ name: "x", from: {} }] })[0]).toContain("set manifestFormat: 2");
    expect(run({ schema: { a: {} } })).toEqual([]);
  });

  it("refuses format-1 fields in a format-2 manifest, naming the replacement", () => {
    const out = run({
      manifestFormat: 2,
      schema: { a: {} },
      adminSchema: {},
      tableKinds: {},
      visitorProjection: {},
      indexes: {},
      hasStaticRender: true,
      bakedData: {},
      mailTemplates: {},
      workers: [{ publicDatabases: "each" }],
      requestedCapabilities: ["cms_admin_schema"],
    });
    for (const field of [
      "schema",
      "adminSchema",
      "tableKinds",
      "visitorProjection",
      "indexes",
      "hasStaticRender",
      "bakedData",
      "mailTemplates",
      "workers.0.publicDatabases",
      "requestedCapabilities",
    ])
      expect(out.some((p) => p.startsWith(`${field}:`))).toBe(true);
    expect(run({ manifestFormat: 2, schema: {}, hasStaticRender: false })).toEqual([]);
  });
});
