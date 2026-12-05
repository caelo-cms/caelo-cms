// SPDX-License-Identifier: MPL-2.0

/**
 * #1340 — the host runs public operations from their declarations, and the
 * manifest lint refuses a declaration that reaches beyond the plugin
 * (epic #1893: each table's direction decides what a run may touch):
 *
 * - insert: values from input, visitor, constants and the clock; checks
 *   against published rows (the outside twin of a publish-now table, the
 *   released rows of a publish-release one); a honeypot that stores nothing
 *   or a marked row; drop patterns for personal data;
 * - list: filter by input (optional), order, bound, only named columns;
 * - lint (adversarial): another plugin's table, a column visitors do not
 *   insert, a published or admin-only table as a target, a read that
 *   inserts, a block without its tables, a public operation that is also
 *   code, reads and writes that do not cover the run.
 */

import { describe, expect, it } from "bun:test";
import {
  checkPublicSurface,
  definePlugin,
  isEmailAddress,
  isPublicOperationError,
  manifestFromDefinition,
  matchesDropPattern,
  type PluginTables,
  type PublicOperationDef,
  pluginManifest,
  publicOperationManifestOf,
  z,
} from "@caelo-cms/plugin-sdk";
import type { PublicRunContext } from "./public-run-context.js";
import { runDeclaredPublicOperation } from "./public-run-host.js";

type Row = Record<string, unknown>;

function fakeCtx(
  tables: Record<string, Row[]>,
  admin: Record<string, Row[]> = {},
  visitorId: string | null = null,
) {
  const inserted: { table: string; row: Row }[] = [];
  const lists: { table: string; filter: Row }[] = [];
  const q = (src: Record<string, Row[]>) => ({
    list: async (table: string, filter: Row = {}) => {
      lists.push({ table, filter });
      const rows = src[table] ?? [];
      return rows.filter((r) =>
        Object.entries(filter).every(
          ([k, v]) => ["limit", "orderBy", "orderDir"].includes(k) || r[k] === v,
        ),
      );
    },
    insert: async (table: string, row: Row) => {
      inserted.push({ table, row });
      return { id: `id-${inserted.length}` };
    },
  });
  const ctx = {
    query: q(tables),
    adminQuery: q(admin),
    visitor: { id: visitorId, publicUserId: null, ipHash: "", sessionToken: null },
    invocation: { origin: "visitor", actorId: "anonymous-visitor" },
  } as unknown as PublicRunContext;
  return { ctx, inserted, lists };
}

/** The tables the runs below write and read. */
const TABLES = {
  notes: {
    description: "What visitors sent.",
    columns: {
      text: "text",
      page: "string",
      who: "string",
      kind: "string",
      day: "string",
      tags: { list: "string", max: 10 },
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["text", "page", "who", "kind", "day", "tags"] },
    retention: { live: "30d" },
    dailyCap: 1000,
  },
  settings: {
    description: "The current version, published at once.",
    columns: { version: "int" },
    direction: { publish: { when: "now", columns: ["version"] } },
  },
  cats: {
    description: "Categories, released with the site.",
    columns: { key: "string" },
    direction: { publish: { when: "release", columns: ["key"] } },
  },
  published_rows: {
    description: "Rows visitors list.",
    columns: { page_id: "string", n: "int", secret: "string" },
    direction: { publish: { when: "now", columns: ["page_id", "n"] } },
  },
} satisfies PluginTables;

/** Run `op` as a visitor's call on {@link TABLES}. */
const run = (
  op: PublicOperationDef,
  ctx: PublicRunContext,
  args: unknown,
  tables: PluginTables = TABLES,
) => runDeclaredPublicOperation(op, ctx, args, undefined, undefined, tables);

const inboxOp: PublicOperationDef = {
  name: "send",
  kind: "write",
  input: z.object({}).passthrough(),
  writes: ["notes"],
  reads: ["settings"],
  run: {
    action: "insert",
    table: "notes",
    values: {
      text: { from: "input", field: "text", trim: true },
      page: { from: "input", field: "page", orElse: "" },
      who: { from: "visitor", key: "id" },
      kind: { from: "const", value: "note" },
      day: { from: "today" },
      tags: { from: "input", field: "tags", optional: true, distinct: true },
    },
    checks: [
      { check: "not-blank", field: "text", refusal: "text empty" },
      {
        check: "equals-row",
        field: "v",
        source: { table: "settings" },
        column: "version",
        refusal: "old version",
      },
      {
        check: "all-in",
        field: "cats",
        source: { table: "cats" },
        column: "key",
        refusal: "unknown category",
      },
    ],
    honeypot: { field: "hp", store: "nothing", answer: { ok: true } },
    drop: { fields: ["text"], patterns: ["email", "phone", "long-number"], answer: { ok: true } },
    answer: { ok: true, id: { from: "inserted-id" } },
  },
};

describe("insert runs", () => {
  const data = { settings: [{ version: 3 }] };
  const admin = { cats: [{ key: "a" }, { key: "b" }] };

  it("stores the resolved row and answers with the inserted id", async () => {
    const f = fakeCtx(data, admin, "vis-1");
    const r = await run(inboxOp, f.ctx, {
      text: "  hello  ",
      v: 3,
      cats: ["a"],
      tags: ["x", "x", "y"],
    });
    expect(r).toEqual({ ok: true, id: "id-1" });
    const row = f.inserted[0]?.row as Row;
    expect(row).toMatchObject({
      text: "hello",
      page: "",
      who: "vis-1",
      kind: "note",
      tags: ["x", "y"],
    });
    expect(String(row.day)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("leaves an optional absent field out", async () => {
    const f = fakeCtx(data, admin);
    await run(inboxOp, f.ctx, { text: "hi", v: 3, cats: [] });
    expect(Object.keys(f.inserted[0]?.row ?? {})).not.toContain("tags");
  });

  it("refuses failed checks as the visitor's refusal, storing nothing", async () => {
    for (const [args, words] of [
      [{ text: "   ", v: 3, cats: [] }, "text empty"],
      [{ text: "hi", v: 2, cats: [] }, "old version"],
      [{ text: "hi", v: 3, cats: ["zzz"] }, "unknown category"],
    ] as const) {
      const f = fakeCtx(data, admin);
      const e = await run(inboxOp, f.ctx, args).catch((x) => x as Error);
      expect(isPublicOperationError(e)).toBe(true);
      expect((e as Error).message).toBe(words);
      expect(f.inserted).toEqual([]);
    }
  });

  it("answers a filled honeypot like success and stores nothing", async () => {
    const f = fakeCtx(data, admin);
    expect(await run(inboxOp, f.ctx, { text: "hi", v: 3, cats: [], hp: "bot" })).toEqual({
      ok: true,
    });
    expect(f.inserted).toEqual([]);
  });

  it("drops text that looks like personal data, answering like success", async () => {
    for (const text of [
      "mail me at jane@example.com",
      "+49 30 1234567",
      "order 4711083",
      "4111 1111 1111 1111",
    ]) {
      const f = fakeCtx(data, admin);
      expect(await run(inboxOp, f.ctx, { text, v: 3, cats: [] })).toEqual({
        ok: true,
      });
      expect(f.inserted).toEqual([]);
    }
  });
});

describe("drop patterns", () => {
  it("keep ordinary queries", () => {
    for (const q of [
      "preise 2024 2025",
      "iphone 15 pro 256",
      "Öffnungszeiten Berlin",
      "seo agentur",
    ])
      expect(matchesDropPattern(q, ["email", "phone", "long-number"])).toBe(false);
  });
  it("catch addresses, phone numbers, long numbers and card groups", () => {
    expect(matchesDropPattern("a.b@c.de", ["email"])).toBe(true);
    expect(matchesDropPattern("0171 2345678", ["phone"])).toBe(true);
    expect(matchesDropPattern("(030) 123 45 67", ["phone"])).toBe(true);
    expect(matchesDropPattern("kd-nr 123456", ["long-number"])).toBe(true);
    expect(matchesDropPattern("DE89 3704 0044 0532 0130 00", ["long-number"])).toBe(true);
  });

  // The regexes the checks replace, as the truth table they keep (CodeQL
  // flagged both as polynomial on visitor input).
  const WHOLE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const ANYWHERE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
  const CASES = [
    "a@b.c",
    "a.b@c.de",
    "a@b",
    "a@.b",
    "a@b.",
    "@b.c",
    "a@@b.c",
    "a@b@c.d",
    "a b@c.d",
    "x@y.z w",
    "mail me: a@b.de",
    ".@a.b",
    "a@b..",
    "a@.b.c",
    "a@b.c.",
    "",
    "@",
    ".",
    "a@b.c@d",
    "foo@bar",
    "q@w.e r@t",
    "!@!.!.!.",
  ];
  it("check e-mail addresses like the regexes they replace", () => {
    for (const c of CASES) {
      expect([c, isEmailAddress(c)]).toEqual([c, WHOLE.test(c)]);
      expect([c, matchesDropPattern(c, ["email"])]).toEqual([c, ANYWHERE.test(c)]);
    }
  });
  it("stay linear on input built to make a regex backtrack", () => {
    const evil = `!@!.${"!.".repeat(50_000)}`;
    const started = performance.now();
    isEmailAddress(`${evil} `);
    matchesDropPattern(`${"!@".repeat(20_000)}x`, ["email"]);
    matchesDropPattern(evil, ["email"]);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("list runs", () => {
  const op: PublicOperationDef = {
    name: "rows",
    kind: "read",
    input: z.object({}).passthrough(),
    reads: ["published_rows"],
    run: {
      action: "list",
      table: "published_rows",
      where: { page_id: { from: "input", field: "pageId", optional: true } },
      orderBy: "n",
      orderDir: "desc",
      limit: 50,
      columns: ["page_id", "n"],
      as: "rows",
    },
  };
  it("filters by present input, bounds, orders and returns only the named columns", async () => {
    const f = fakeCtx({ published_rows: [{ id: "1", page_id: "p", n: 2, secret: "x" }] });
    expect(await run(op, f.ctx, { pageId: "p" })).toEqual({
      rows: [{ page_id: "p", n: 2 }],
    });
    expect(f.lists[0]?.filter).toEqual({ page_id: "p", limit: 50, orderBy: "n", orderDir: "desc" });
    await run(op, f.ctx, {});
    expect(f.lists[1]?.filter).toEqual({ limit: 50, orderBy: "n", orderDir: "desc" });
  });
});

/** The manifest lint's messages for one declaration of a plugin. */
function lint(
  publicOperations: PublicOperationDef[],
  extra: Record<string, unknown> = {},
): string[] {
  const def = definePlugin({
    slug: "lint-probe",
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: {
      notes: {
        description: "What visitors sent.",
        columns: { text: "text" },
        direction: { collect: { within: "1h" } },
        visitors: { insert: ["text"] },
        retention: { live: "30d" },
        dailyCap: 1000,
      },
      settings: {
        description: "The current version.",
        columns: { version: "int" },
        direction: { publish: { when: "now", columns: ["version"] } },
      },
      secrets: {
        description: "The team's notes.",
        columns: { value: "text" },
        direction: { adminOnly: { draft: false } },
      },
    },
    operations: { admin_only: async () => ({}) },
    publicOperations,
    ...extra,
  } as never);
  try {
    const r = pluginManifest.safeParse(manifestFromDefinition(def));
    return r.success ? [] : r.error.issues.map((i) => i.message);
  } catch (e) {
    // The projection parses the manifest itself and throws its issues.
    return ((e as z.ZodError).issues ?? [{ message: String(e) }]).map((i) => i.message);
  }
}

const insert = (
  table: string,
  values: Record<string, unknown>,
  more: Partial<PublicOperationDef> = {},
): PublicOperationDef => ({
  name: "probe",
  kind: "write",
  input: z.object({ text: z.string().max(10) }).strict(),
  writes: [table],
  run: { action: "insert", table, values: values as never, answer: { ok: true } },
  ...more,
});

describe("the lint refuses declarations beyond the plugin (adversarial)", () => {
  it("accepts a well-formed one", () => {
    expect(lint([insert("notes", { text: { from: "input", field: "text" } })])).toEqual([]);
  });
  it("another plugin's table, or a core table", () => {
    for (const table of ["plugin_comments_comments", "pages", "users"])
      expect(lint([insert(table, { text: { from: "input", field: "text" } })]).join(" ")).toContain(
        `names "${table}", which tables does not declare`,
      );
  });
  it("a column visitors do not insert", () => {
    expect(
      lint([insert("notes", { visitor_ip: { from: "input", field: "text" } })]).join(" "),
    ).toContain('"notes.visitor_ip", which visitors.insert does not name');
  });
  it("a published or admin-only table as an insert target", () => {
    for (const [table, column] of [
      ["secrets", "value"],
      ["settings", "version"],
    ] as const)
      expect(
        lint([insert(table, { [column]: { from: "input", field: "text" } })]).join(" "),
      ).toContain("visitors insert only into collect and both tables");
  });
  it("a check reading a table the plugin does not declare", () => {
    const op = insert("notes", { text: { from: "input", field: "text" } });
    const run = {
      ...(op.run as object),
      checks: [
        {
          check: "all-in",
          field: "text",
          source: { table: "users" },
          column: "email",
          refusal: "x",
        },
      ],
    };
    expect(lint([{ ...op, run: run as never }]).join(" ")).toContain(
      'names "users", which tables does not declare',
    );
  });
  it("a read that inserts, and reads/writes that do not cover the run", () => {
    expect(
      lint([
        insert("notes", { text: { from: "input", field: "text" } }, { kind: "read", writes: [] }),
      ]).join(" "),
    ).toContain('kind "write"');
    expect(
      lint([insert("notes", { text: { from: "input", field: "text" } }, { writes: [] })]).join(" "),
    ).toContain("list it in writes");
  });
  it("a block whose tables the plugin lacks", () => {
    const op: PublicOperationDef = {
      name: "unsubscribe",
      kind: "write",
      input: z.object({ token: z.string() }).strict(),
      reads: ["subscribers"],
      writes: ["subscribers"],
      run: {
        action: "block",
        block: "mail.unsubscribe",
        options: { table: "subscribers", column: "unsubscribed_at" },
      },
    };
    expect(lint([op]).join(" ")).toContain("subscribers");
    expect(lint([op]).length).toBeGreaterThan(0);
  });
  it("a public operation that is also a code operation", () => {
    const op = {
      ...insert("notes", { text: { from: "input", field: "text" } }),
      name: "admin_only",
    };
    expect(lint([op]).join(" ")).toContain("is also a code operation");
  });
  it("an unknown block or action never parses", () => {
    const bad = { ...insert("notes", {}), run: { action: "block", block: "run-shell" } } as never;
    expect(lint([bad]).length).toBeGreaterThan(0);
    const bad2 = { ...insert("notes", {}), run: { action: "sql", sql: "DROP TABLE x" } } as never;
    expect(() => publicOperationManifestOf(bad2)).not.toThrow();
    expect(lint([bad2]).length).toBeGreaterThan(0);
  });
});

describe("checkPublicSurface over a manifest without a run", () => {
  it("is refused by the manifest schema (no undeclared public operation)", () => {
    const m = manifestFromDefinition(
      definePlugin({
        slug: "no-run",
        version: "1.0.0",
        tier: 1,
        manifestFormat: 2,
        tables: {
          notes: {
            description: "What visitors sent.",
            columns: { text: "text" },
            direction: { collect: { within: "1h" } },
            visitors: { insert: ["text"] },
            retention: { live: "30d" },
            dailyCap: 1000,
          },
        },
        operations: {},
      }),
    );
    const withoutRun = {
      ...m,
      publicOperations: [
        {
          name: "x",
          kind: "write",
          captcha: "required",
          inputJsonSchema: {},
          reads: [],
          writes: ["notes"],
        },
      ],
    };
    expect(pluginManifest.safeParse(withoutRun).success).toBe(false);
    expect(typeof checkPublicSurface).toBe("function");
  });
});

/**
 * The site-search plugin's `record` (epic #1644) as a declaration: an inbox
 * write of a submitted search or click, no visitor id, a honeypot, the text
 * dropped when it looks like personal data, and stored only while the
 * Owner's projected `public_settings.counting` switch is on.
 */
describe("a privacy-preserving inbox (site-search record)", () => {
  const SEARCH_TABLES = {
    search_events: {
      description: "What visitors searched.",
      columns: {
        kind: "string",
        text: "string",
        lang: "string",
        day: "string",
        results: "int",
        target: "string",
        previous: "string",
      },
      direction: { collect: { within: "1h" } },
      visitors: {
        insert: ["kind", "text", "lang", "day", "results", "target", "previous"],
      },
      retention: { live: "30d" },
      dailyCap: 1000,
    },
    public_settings: {
      description: "public settings.",
      columns: { counting: "bool" },
      direction: { publish: { when: "release", columns: ["counting"] } },
    },
  } satisfies PluginTables;
  const record: PublicOperationDef = {
    name: "record",
    kind: "write",
    captcha: "none",
    input: z
      .object({
        kind: z.enum(["search", "click"]),
        text: z.string().max(200),
        lang: z.string().max(12),
        results: z.number().int().min(0).max(100_000),
        target: z.string().max(500).optional(),
        previous: z.string().max(200).optional(),
        website: z.string().max(200).optional(),
      })
      .strict(),
    rateLimit: { max: 30, windowSeconds: 60 },
    writes: ["search_events"],
    run: {
      action: "insert",
      table: "search_events",
      values: {
        kind: { from: "input", field: "kind" },
        text: { from: "input", field: "text", trim: true },
        lang: { from: "input", field: "lang" },
        day: { from: "today" },
        results: { from: "input", field: "results" },
        target: { from: "input", field: "target", optional: true },
        previous: { from: "input", field: "previous", optional: true },
      },
      honeypot: { field: "website", store: "nothing", answer: { recorded: true } },
      onlyIf: {
        source: { table: "public_settings" },
        column: "counting",
        equals: true,
        answer: { recorded: true },
      },
      drop: {
        fields: ["text"],
        patterns: ["email", "phone", "long-number"],
        answer: { recorded: true },
      },
      answer: { recorded: true },
    },
  };

  it("lints clean as a manifest", () => {
    const def = definePlugin({
      slug: "search-probe",
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      tables: SEARCH_TABLES,
      requestedCapabilities: [],
      operations: {},
      publicOperations: [record],
    } as never);
    expect(() => manifestFromDefinition(def)).not.toThrow();
  });

  it("stores while counting is on; answers alike and stores nothing when off, for personal data and for bots", async () => {
    const on = fakeCtx({}, { public_settings: [{ counting: true }] });
    await run(
      record,
      on.ctx,
      {
        kind: "search",
        text: " preise ",
        lang: "de",
        results: 3,
      },
      SEARCH_TABLES,
    );
    expect(on.inserted[0]?.row).toMatchObject({
      kind: "search",
      text: "preise",
      lang: "de",
      results: 3,
    });
    expect(Object.keys(on.inserted[0]?.row ?? {})).not.toContain("visitor_id");
    for (const [admin, args] of [
      [
        { public_settings: [{ counting: false }] },
        { kind: "search", text: "preise", lang: "de", results: 3 },
      ],
      [
        { public_settings: [{ counting: true }] },
        { kind: "search", text: "jane@example.com", lang: "de", results: 0 },
      ],
      [
        { public_settings: [{ counting: true }] },
        { kind: "search", text: "x", lang: "de", results: 0, website: "bot" },
      ],
    ] as const) {
      const f = fakeCtx({}, admin as never);
      expect(await run(record, f.ctx, args, SEARCH_TABLES)).toEqual({ recorded: true });
      expect(f.inserted).toEqual([]);
    }
  });
});
