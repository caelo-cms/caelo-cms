// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — what every render point reads: the manifest vocabulary, its
 * checks, and the storage handle a declared render call reads through.
 */

import { describe, expect, it } from "bun:test";
import { manifestFromDefinition, type PluginAdminQuery, type PluginTables } from "./index.js";
import {
  renderColumnKind,
  renderDistinctKey,
  renderFilterColumns,
  renderKeySpellingError,
  renderKeyText,
  renderRowsQuery,
  renderVisibleColumns,
  renderVisibleRow,
} from "./render-own-rows.js";

const tables = {
  page_variants: {
    description: "Which page is which language's version of which group.",
    columns: { page_id: "uuid", group_id: "uuid", locale_code: "string", status: "string" },
    direction: { adminOnly: { draft: true } },
    indexes: [["page_id"], ["group_id"]],
  },
  locales: {
    description: "The site's languages.",
    columns: { code: "string" },
    direction: { adminOnly: { draft: true } },
  },
  settings: {
    description: "Settings by key.",
    columns: { key: "string", value: "jsonb" },
    direction: { adminOnly: { draft: true } },
    indexes: [["key"]],
  },
} satisfies PluginTables;

const base = {
  slug: "langs",
  version: "1.0.0",
  tier: 1 as const,
  manifestFormat: 2 as const,
  tables,
  requestedCapabilities: ["cms_admin" as const],
  operations: { head: async () => ({}) },
  contributionsOperation: "head",
  contributes: ["head" as const],
};

describe("#1880 — render point declarations", () => {
  it("accepts reads by item and group, language, fixed key, whole table and core reads", () => {
    const m = manifestFromDefinition({
      ...base,
      renderOwnRows: {
        contributions: {
          byItem: [{ table: "page_variants", key: "page_id", group: "group_id" }],
          tables: ["locales"],
          byValue: [{ table: "settings", column: "key", equals: ["prefix"] }],
          columns: { page_variants: ["page_id", "group_id", "locale_code", "created_at"] },
          core: [
            { operation: "pages.list_statuses", pages: "group" },
            { operation: "site_defaults.get" },
          ],
        },
      },
    });
    expect(m.renderOwnRows?.contributions?.core).toHaveLength(2);
  });

  it("refuses a point the plugin does not answer", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: { shareImages: { tables: ["locales"] } },
      }),
    ).toThrow("renderOwnRows.shareImages names a render point the plugin does not answer");
  });

  it("refuses a fixed key of a column no index leads, unless the table is read whole", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: { byValue: [{ table: "locales", column: "code", equals: ["en"] }] },
        },
      }),
    ).toThrow("by code, which leads no index of it");
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: {
            tables: ["locales"],
            byValue: [{ table: "locales", column: "code", equals: ["en"] }],
          },
        },
      }),
    ).not.toThrow();
  });

  it("refuses a distinct read whose filter no index can drive", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: {
            distinct: [{ table: "page_variants", column: "locale_code", where: { status: "x" } }],
          },
        },
      }),
    ).toThrow("none of which leads an index of it");
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: {
            distinct: [{ table: "page_variants", column: "locale_code", where: { group_id: "g" } }],
          },
        },
      }),
    ).not.toThrow();
    // A reference column is indexed by the host.
    expect(() =>
      manifestFromDefinition({
        ...base,
        tables: {
          ...tables,
          notes: {
            description: "Notes per page.",
            columns: { page_id: "ref:pages:cascade", kind: "string" },
            direction: { adminOnly: { draft: true } },
          },
        },
        renderOwnRows: {
          contributions: {
            distinct: [{ table: "notes", column: "kind", where: { page_id: "p" } }],
          },
        },
      }),
    ).not.toThrow();
  });

  it("refuses a key column that does not compare as text (a timestamp has many spellings)", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        tables: {
          ...tables,
          events: {
            description: "Events by time.",
            columns: { at: "timestamp", name: "string" },
            direction: { adminOnly: { draft: true } },
            indexes: [["at"]],
          },
        },
        renderOwnRows: {
          contributions: {
            byValue: [{ table: "events", column: "at", equals: ["2026-12-08T12:00:00Z"] }],
          },
        },
      }),
    ).toThrow("a timestamp column: a render reads by text");
  });

  it("refuses a byItem key that cannot hold a page or module id", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        tables: {
          ...tables,
          seq: {
            description: "Rows by number.",
            columns: { n: "int" },
            direction: { adminOnly: { draft: true } },
            indexes: [["n"]],
          },
        },
        renderOwnRows: { contributions: { byItem: [{ table: "seq", key: "n" }] } },
      }),
    ).toThrow("an item is a page or module id");
  });

  it("refuses a distinct read of the host's own columns", () => {
    for (const column of ["id", "created_at"])
      expect(() =>
        manifestFromDefinition({
          ...base,
          renderOwnRows: { contributions: { distinct: [{ table: "locales", column }] } },
        }),
      ).toThrow("a column of the host's");
  });

  it("refuses a key prefix of a column that is no text", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: {
            byValue: [{ table: "page_variants", column: "page_id", prefix: "1" }],
          },
        },
      }),
    ).toThrow("a prefix is read of a text column only");
  });

  it("refuses a fixed key spelled other than its column's text", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: {
            byValue: [{ table: "page_variants", column: "page_id", equals: ["{abc}"] }],
          },
        },
      }),
    ).toThrow("no uuid as PostgreSQL writes one");
  });

  it("refuses a distinct read of a jsonb column, which has no values to list", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: { distinct: [{ table: "settings", column: "value" }] },
        },
      }),
    ).toThrow("a jsonb column, which has none to list");
  });

  it("spells an id key as a uuid (lowercase), the host's own column", () => {
    expect(renderKeyText(renderColumnKind({}, "id"), "ABC-DEF")).toBe("abc-def");
    expect(renderColumnKind({}, "created_at")).toBe("timestamp");
    // An integer or a boolean key as its column's text writes it.
    expect(renderKeyText("int", "01")).toBe("1");
    expect(renderKeyText("bool", "t")).toBe("true");
    expect(renderKeyText("string", "01")).toBe("01");
  });

  it("refuses a byKey column in no index of its table", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        contributionsOperation: undefined,
        contributes: undefined,
        operations: { resolve: async () => ({}) },
        listResolveOperation: "resolve",
        renderOwnRows: { listResolve: { byKey: [{ table: "locales", column: "code" }] } },
      } as never),
    ).toThrow("by code, which is in no index of it");
  });

  it("#1970 — says per kind of list unit what its overlay reads, within what the point declares", () => {
    const listResolve = (units: object) =>
      manifestFromDefinition({
        ...base,
        contributionsOperation: undefined,
        contributes: undefined,
        operations: { resolve: async () => ({}) },
        listResolveOperation: "resolve",
        renderOwnRows: {
          listResolve: {
            byKey: [{ table: "settings", column: "key", as: "address" }],
            tables: ["locales"],
            core: [{ operation: "pages.list", pages: "scope" }],
            units,
          },
        },
      } as never);
    expect(
      listResolve({ source: { tables: ["locales"] }, instance: { core: ["pages.list"] } })
        .renderOwnRows?.listResolve?.units?.source,
    ).toEqual({ tables: ["locales"] });
    // A table it reads by its list addresses only is no read of the unit's own.
    expect(() => listResolve({ source: { tables: ["settings"] } })).toThrow(
      'units.source names \\"settings\\", which the point reads by no row but its list addresses',
    );
    expect(() => listResolve({ instance: { core: ["lists.list"] } })).toThrow(
      'units.instance names \\"lists.list\\", which renderOwnRows.listResolve.core does not declare',
    );
    expect(() => listResolve({ list: {} })).toThrow();
    // Only list resolve overlays list units.
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: { contributions: { tables: ["locales"], units: { source: {} } } },
      } as never),
    ).toThrow("units is list resolve's");
  });

  it("refuses byLanguage on a point Caelo does not ask with the pages' languages", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: { byLanguage: [{ table: "page_variants", column: "locale_code" }] },
        },
      }),
    ).toThrow("byLanguage is read for contentVariants only");
  });

  it("reads byLanguage by a column that can hold a language code only", () => {
    const variants = {
      ...base,
      tables: {
        ...tables,
        chrome: {
          description: "Header texts per language.",
          columns: { locale_code: "string", locale_no: "int", locale_id: "uuid", text: "text" },
          direction: { adminOnly: { draft: true } },
          indexes: [["locale_code"], ["locale_no"], ["locale_id"]],
        },
      },
      contributionsOperation: undefined,
      contributes: undefined,
      operations: { variants: async () => ({}) },
      contentVariantsOperation: "variants",
    };
    const declare = (column: string) =>
      manifestFromDefinition({
        ...variants,
        renderOwnRows: { contentVariants: { byLanguage: [{ table: "chrome", column }] } },
      } as never);
    expect(declare("locale_code").renderOwnRows?.contentVariants?.byLanguage).toHaveLength(1);
    // "de" is no integer or uuid: the read would fail at every render.
    expect(() => declare("locale_no")).toThrow(
      "language in locale_no, a int column: a language is a code such as",
    );
    expect(() => declare("locale_id")).toThrow("a uuid column: a language is a code");
  });

  it("refuses an undeclared table or column", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: { contributions: { byItem: [{ table: "page_variants", key: "nope" }] } },
      }),
    ).toThrow("page_variants.nope");
    expect(() =>
      manifestFromDefinition({ ...base, renderOwnRows: { contributions: { tables: ["gone"] } } }),
    ).toThrow("which tables does not declare");
  });

  it("refuses a core read outside the vocabulary, or with a relation it does not take", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: { contributions: { core: [{ operation: "pages.list" }] } },
      }),
    ).toThrow("is list resolve's");
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: { contributions: { core: [{ operation: "modules.delete" }] } },
      }),
    ).toThrow("is no core read a render point may declare");
    // A group read needs the group the declared rows name.
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: { core: [{ operation: "pages.list_statuses", pages: "group" }] },
        },
      }),
    ).toThrow("needs a byItem with a group column");
  });

  it("refuses a byValue that names neither or both of equals and prefix", () => {
    expect(() =>
      manifestFromDefinition({
        ...base,
        renderOwnRows: {
          contributions: { byValue: [{ table: "settings", column: "key" }] },
        },
      }),
    ).toThrow("name exactly one of `equals` and `prefix`");
  });
});

/** A storage handle that answers nothing: a read reaching it would be one the call never declared. */
const nothing = new Proxy({} as PluginAdminQuery, {
  get: (_t, prop) => async () => {
    throw new Error(`reached the real handle (${String(prop)})`);
  },
});

describe("#1880 — renderRowsQuery reads the rows that came with the call", () => {
  const rows = {
    page_variants: [
      { id: "1", page_id: "a", group_id: "g", locale_code: "en" },
      { id: "2", page_id: "b", group_id: "g", locale_code: "de" },
    ],
    locales: [{ id: "l1", code: "en" }],
    settings: [{ id: "s1", key: "share:de", value: {} }],
  };
  const args = {
    ownRows: rows,
    distinct: {},
    ownRowsCover: {
      page_variants: [
        { column: "page_id", values: ["a"] },
        { column: "group_id", values: ["g"] },
      ],
      locales: [{ all: true }],
      settings: [{ column: "key", prefix: "share:" }],
    },
  };

  it("answers reads the rows cover, by equality, anyOf, order and limit", async () => {
    const q = renderRowsQuery(nothing, args);
    expect(await q.list("page_variants", { anyOf: { page_id: ["a"] } })).toEqual([
      rows.page_variants[0],
    ]);
    expect(
      (await q.list("page_variants", { group_id: "g", orderBy: "id", orderDir: "desc" })).map(
        (r) => r.id,
      ),
    ).toEqual(["2", "1"]);
    expect(await q.list("locales", { limit: 500 })).toEqual(rows.locales);
    expect(await q.list("settings", { key: "share:de" })).toEqual(rows.settings);
  });

  it("orders as the database does: numbers by value, null last ascending and first descending", async () => {
    const scored = {
      ownRows: {
        locales: [
          { id: "a", code: "en", rank: 10 },
          { id: "b", code: "de", rank: 2 },
          { id: "c", code: "fr", rank: null },
        ],
      },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    };
    const q = renderRowsQuery(nothing, scored);
    const ids = async (orderDir: "asc" | "desc") =>
      (await q.list("locales", { orderBy: "rank", orderDir })).map((r) => r.id);
    expect(await ids("asc")).toEqual(["b", "a", "c"]);
    expect(await ids("desc")).toEqual(["c", "a", "b"]);
    // The storage default: descending when no orderDir is given.
    expect((await q.list("locales", { orderBy: "rank", limit: 1 })).map((r) => r.id)).toEqual([
      "c",
    ]);
  });

  it("returns at most 100 rows of a list without a limit, as the storage handle does", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      id: String(i).padStart(3, "0"),
      code: `l${i}`,
    }));
    const q = renderRowsQuery(nothing, {
      ownRows: { locales: many },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    });
    expect(await q.list("locales", {})).toHaveLength(100);
    expect(await q.readAll("locales")).toHaveLength(150);
  });

  it("compares a JSON filter value as JSON, as jsonb equality does", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: {
        settings: [
          { id: "s1", key: "k", value: { enabled: true, n: 1 } },
          { id: "s2", key: "k", value: { enabled: false, n: 1 } },
        ],
      },
      distinct: {},
      ownRowsCover: { settings: [{ all: true as const }] },
    });
    expect((await q.list("settings", { value: { n: 1, enabled: true } })).map((r) => r.id)).toEqual(
      ["s1"],
    );
  });

  it("matches a timestamp in any spelling of its zone, as a timestamptz column compares it", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: { locales: [{ id: "a", code: "en", created_at: "2026-12-08T12:00:00+00:00" }] },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    });
    expect(await q.list("locales", { created_at: "2026-12-08T12:00:00Z" })).toHaveLength(1);
    expect(await q.list("locales", { created_at: "2026-12-08T12:00:00.001Z" })).toHaveLength(0);
  });

  it("answers anyOf and covers exactly as it answers one equality, pair by pair", async () => {
    // The lookups behind anyOf and covers must agree with plain equality
    // for every pair of values a filter and a column can hold.
    const samples: unknown[] = [
      null,
      0,
      1,
      -1,
      1.5,
      "0",
      "01",
      "1",
      "+1",
      " 1 ",
      "1.5",
      true,
      false,
      "t",
      "true",
      "yes",
      "no",
      "f",
      "on",
      "abc",
      "ABC",
      "7b3c0a52-1d2e-4f5a-9b8c-0d1e2f3a4b5c",
      "7B3C0A52-1D2E-4F5A-9B8C-0D1E2F3A4B5C",
      "2026-01-01T10:00:00Z",
      "2026-01-01T11:00:00+01:00",
      "2026-01-01T10:00:00.000001Z",
      "2026-13-45T00:00Z",
      { a: 1, b: 2 },
      { b: 2, a: 1 },
      [1, 2],
      ["1", 2],
    ];
    for (const column of samples) {
      const rows = { t: [{ id: "r", v: column }] };
      const all = renderRowsQuery(nothing, {
        ownRows: rows,
        distinct: {},
        ownRowsCover: { t: [{ all: true as const }] },
      });
      const keyed = renderRowsQuery(nothing, {
        ownRows: rows,
        distinct: {},
        ownRowsCover: { t: [{ column: "v", values: [column] }] },
      });
      for (const filter of samples) {
        const equal = (await all.list("t", { v: filter })).length === 1;
        const label = `${JSON.stringify(filter)} against ${JSON.stringify(column)}`;
        expect({
          label,
          anyOf: (await all.list("t", { anyOf: { v: [filter] } })).length === 1,
        }).toEqual({
          label,
          anyOf: equal,
        });
        const covered = await keyed.list("t", { v: filter }).then(
          () => true,
          () => false,
        );
        expect({ label, covered }).toEqual({ label, covered: equal });
      }
    }
  });

  it("compares an integer or boolean column by value, as PostgreSQL casts a filter", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: { locales: [{ id: "a", code: "en", rank: 1, active: true }] },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    });
    expect(await q.list("locales", { rank: "01" })).toHaveLength(1);
    expect(await q.list("locales", { active: "yes" })).toHaveLength(1);
    expect(await q.list("locales", { active: false })).toHaveLength(0);
  });

  it("matches a uuid in any case, as a uuid column compares it", async () => {
    const id = "abcdef01-2345-4678-9abc-def012345678";
    const q = renderRowsQuery(nothing, {
      ownRows: { page_variants: [{ id: "1", page_id: id, group_id: "g", locale_code: "en" }] },
      distinct: {},
      ownRowsCover: { page_variants: [{ column: "page_id", values: [id] }] },
    });
    expect(await q.readByKeys("page_variants", "page_id", [id.toUpperCase()])).toHaveLength(1);
  });

  it('tells a null column from the text "null", as IS NULL does', async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: {
        locales: [
          { id: "a", code: null },
          { id: "b", code: "null" },
        ],
      },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    });
    expect((await q.list("locales", { code: null })).map((r) => r.id)).toEqual(["a"]);
    expect((await q.list("locales", { code: "null" })).map((r) => r.id)).toEqual(["b"]);
  });

  it("reads after `since` strictly, as the storage query does", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: {
        locales: [
          { id: "a", code: "en", created_at: "2026-12-01T00:00:00.000Z" },
          { id: "b", code: "de", created_at: "2026-12-02T00:00:00.000Z" },
        ],
      },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    });
    expect(
      (await q.list("locales", { since: "2026-12-01T00:00:00.000Z" })).map((r) => r.id),
    ).toEqual(["b"]);
    // To the microsecond, within one millisecond.
    const fine = renderRowsQuery(nothing, {
      ownRows: { locales: [{ id: "c", code: "fr", created_at: "2026-12-08T12:00:00.000200Z" }] },
      distinct: {},
      ownRowsCover: { locales: [{ all: true as const }] },
    });
    expect(await fine.list("locales", { since: "2026-12-08T12:00:00.000100Z" })).toHaveLength(1);
    expect(await fine.list("locales", { before: "2026-12-08T12:00:00.000100Z" })).toHaveLength(0);
  });

  it("answers a read of two fixed keys that two declarations cover", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: {
        settings: [
          { id: "s1", key: "a", value: 1 },
          { id: "s2", key: "b", value: 2 },
        ],
      },
      distinct: {},
      ownRowsCover: {
        settings: [
          { column: "key", values: ["a"] },
          { column: "key", values: ["b"] },
        ],
      },
    });
    expect(
      ((await q.readByKeys("settings", "key", ["a", "b"])) as { id: string }[]).map((r) => r.id),
    ).toEqual(["s1", "s2"]);
    await expect(q.readByKeys("settings", "key", ["a", "c"])).rejects.toThrow("received only");
  });

  it("answers no table whose cover did not come, rather than passing part of it for the whole", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: { locales: [{ id: "a", code: "en" }] },
      distinct: {},
    });
    await expect(q.list("locales", {})).rejects.toThrow("received only");
  });

  it("answers a declared distinct read from the call, its predicate part of the key", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: {},
      ownRowsCover: {},
      distinct: {
        [renderDistinctKey({ table: "tags", column: "kind", where: { visible: true } })]: ["a"],
      },
    });
    expect(await q.distinct("tags", "kind", { visible: true })).toEqual(["a"]);
    // Another predicate is another read: the real handle (here: none).
    await expect(q.distinct("tags", "kind", {})).rejects.toThrow();
  });

  it("refuses afterId without orderBy id ascending, as the storage handle does", async () => {
    const q = renderRowsQuery(nothing, args);
    await expect(q.list("page_variants", { group_id: "g", afterId: "1" })).rejects.toThrow(
      "afterId pages by id",
    );
  });

  it("pages after a cursor by id, whether or not the cursor's row is still there", async () => {
    const q = renderRowsQuery(nothing, args);
    const after = async (afterId: string) =>
      (
        await q.list("page_variants", { group_id: "g", orderBy: "id", orderDir: "asc", afterId })
      ).map((r) => r.id);
    expect(await after("1")).toEqual(["2"]);
    // "15" is no row's id: the rows past it still come.
    expect(await after("15")).toEqual(["2"]);
  });

  it("refuses a read the rows cannot answer in full, never answering with fewer rows", async () => {
    const q = renderRowsQuery(nothing, args);
    await expect(q.list("page_variants", { anyOf: { page_id: ["b"] } })).rejects.toThrow(
      "received only the page_variants rows its renderOwnRows declaration names",
    );
    await expect(q.list("page_variants", {})).rejects.toThrow("received only");
    await expect(q.list("settings", { key: "other" })).rejects.toThrow("received only");
  });

  it("hands a table the call did not receive to the real handle (whose gate decides)", async () => {
    const q = renderRowsQuery(nothing, args);
    await expect(q.list("glossary", {})).rejects.toThrow("reached the real handle");
  });

  it("is the handle itself for a call that carries no rows", () => {
    expect(renderRowsQuery(nothing, { pageIds: [] })).toBe(nothing);
  });
});

describe("#1880 — what a point sees of a table that declares its columns", () => {
  const spec = {
    byItem: [{ table: "page_variants", key: "page_id", group: "group_id" }],
    columns: { page_variants: ["locale_code"] },
  };
  it("the declared columns, the key columns, id and created_at", () => {
    expect([...(renderVisibleColumns(spec, "page_variants") ?? [])].sort()).toEqual(
      ["created_at", "group_id", "id", "locale_code", "page_id"].sort(),
    );
    expect(renderVisibleColumns(spec, "locales")).toBeNull();
    expect(
      renderVisibleRow(
        { id: "1", page_id: "p", group_id: "g", locale_code: "de", status: "x" },
        renderVisibleColumns(spec, "page_variants") as ReadonlySet<string>,
      ),
    ).toEqual({ id: "1", page_id: "p", group_id: "g", locale_code: "de" });
  });
  it("the columns a filter names", () => {
    expect(
      renderFilterColumns({ a: 1, anyOf: { b: [1] }, orderBy: "c", limit: 3, since: "x" }).sort(),
    ).toEqual(["a", "b", "c"]);
  });
  it("renderRowsQuery refuses a filter by a column the rows do not carry", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: { page_variants: [{ id: "1", page_id: "p", locale_code: "de" }] },
      distinct: {},
      ownRowsCover: { page_variants: [{ all: true as const }] },
    });
    expect(await q.list("page_variants", { locale_code: "de" })).toHaveLength(1);
    await expect(q.list("page_variants", { status: "x" })).rejects.toThrow(
      'sees no "status" of page_variants',
    );
    await expect(q.list("page_variants", { orderBy: "status" })).rejects.toThrow(
      'sees no "status"',
    );
  });
  it("renderRowsQuery refuses an anyOf entry that is no list", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: { page_variants: [{ id: "1", page_id: "p", locale_code: "de" }] },
      distinct: {},
      ownRowsCover: { page_variants: [{ all: true as const }] },
    });
    await expect(q.list("page_variants", { anyOf: { locale_code: "de" } })).rejects.toThrow(
      "anyOf.locale_code must be a list of values",
    );
  });
});

describe("#1880 — a key as the column's text writes it", () => {
  it("names what is wrong with another spelling", () => {
    expect(renderKeySpellingError("uuid", "7b3c0a52-1d2e-4f5a-9b8c-0d1e2f3a4b5c")).toBeNull();
    expect(renderKeySpellingError("ref:pages", "7B3C0A52-1D2E-4F5A-9B8C-0D1E2F3A4B5C")).toBeNull();
    expect(renderKeySpellingError("uuid", "{7b3c0a52-1d2e-4f5a-9b8c-0d1e2f3a4b5c}")).not.toBeNull();
    expect(renderKeySpellingError("int", 3)).toBeNull();
    expect(renderKeySpellingError("int", "-3")).toBeNull();
    expect(renderKeySpellingError("int", "03")).not.toBeNull();
    expect(renderKeySpellingError("int", "0x10")).not.toBeNull();
    expect(renderKeySpellingError("bool", "true")).toBeNull();
    expect(renderKeySpellingError("bool", "yes")).not.toBeNull();
    expect(renderKeySpellingError("string", "anything")).toBeNull();
    expect(renderKeySpellingError("string", null)).toBeNull();
    expect(renderKeySpellingError("string", { a: 1 })).not.toBeNull();
  });
});

describe("#1880 — renderRowsQuery compares a jsonb column as JSON, and names any table", () => {
  it("reads a filter's text as JSON, as the storage query binds it", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: {
        settings: [
          { id: "a", key: "n", value: 1 },
          { id: "b", key: "s", value: "1" },
          { id: "c", key: "o", value: { x: 1, y: [2] } },
        ],
      },
      distinct: {},
      ownRowsCover: { settings: [{ all: true as const }] },
      ownRowsKinds: { settings: { key: "string", value: "jsonb" } },
    });
    const ids = async (filter: Record<string, unknown>) =>
      ((await q.list("settings", filter)) as { id: string }[]).map((r) => r.id);
    expect(await ids({ value: 1 })).toEqual(["a"]);
    expect(await ids({ value: "1" })).toEqual(["a"]);
    expect(await ids({ value: '"1"' })).toEqual(["b"]);
    expect(await ids({ value: '{"y":[2],"x":1}' })).toEqual(["c"]);
    await expect(q.list("settings", { value: "not json" })).rejects.toThrow("is no JSON value");
    await expect(q.list("settings", { anyOf: { value: [1] } })).rejects.toThrow(
      "anyOf cannot match the jsonb column",
    );
  });
  it("compares a text column exactly and a uuid column in any case, by the column's kind", async () => {
    const uuid = "7b3c0a52-1d2e-4f5a-9b8c-0d1e2f3a4b5c";
    const q = renderRowsQuery(nothing, {
      ownRows: {
        notes: [{ id: "a", key: uuid, ref: uuid, at: "2026-01-01T10:00:00Z" }],
      },
      distinct: {},
      ownRowsCover: { notes: [{ all: true as const }] },
      ownRowsKinds: { notes: { key: "string", ref: "uuid", at: "string", id: "uuid" } },
    });
    expect(await q.list("notes", { key: uuid.toUpperCase() })).toHaveLength(0);
    expect(await q.list("notes", { ref: uuid.toUpperCase() })).toHaveLength(1);
    // A timestamp-shaped text is text: another spelling of the instant is another text.
    expect(await q.list("notes", { at: "2026-01-01T11:00:00+01:00" })).toHaveLength(0);
    expect(await q.list("notes", { at: "2026-01-01T10:00:00Z" })).toHaveLength(1);
  });

  it("answers a table named like an object property", async () => {
    const q = renderRowsQuery(nothing, {
      ownRows: Object.assign(Object.create(null), { constructor: [] }),
      distinct: {},
      ownRowsCover: Object.assign(Object.create(null), { constructor: [{ all: true }] }),
    });
    expect(await q.list("constructor", {})).toEqual([]);
    // Not received at all: the real handle (here: none) is asked.
    await expect(q.list("toString", {})).rejects.toThrow();
  });
});
