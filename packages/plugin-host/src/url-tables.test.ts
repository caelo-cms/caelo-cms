// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 (decision Q7 A) — declared URL slots: the checks a value passes
 * before it can shape an address, the write gate, and the claims a
 * runtime-installed plugin may make. The reads inside a composing
 * transaction and the collision with a page are covered by
 * admin-core's external-url-slots integration test.
 */

import { describe, expect, it } from "bun:test";
import { validateInstallationPolicy, validatePlugin } from "@caelo-cms/plugin-sandbox";
import {
  type PluginInvocation,
  type PluginManifest,
  type PluginUrlTables,
  URL_TABLE_MAX_VALUES,
} from "@caelo-cms/plugin-sdk";
import {
  checkUrlTableWrite,
  type DeclaredUrlValue,
  declaredValuesProblems,
  decodeDeclaredPrefix,
  urlHostIssue,
  urlSegmentIssue,
} from "./url-tables.js";

const ID = "11111111-1111-4111-8111-111111111111";
const TABLES: PluginUrlTables = {
  pages: { table: "page_markets", valueColumn: "market" },
  values: { table: "markets", valueColumn: "code", segmentColumn: "segment", hostColumn: "host" },
};

const manifest: PluginManifest = {
  slug: "markets",
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    page_markets: {
      description: "page markets.",
      columns: { page_id: "uuid", market: "text" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"], ["market"]],
    },
    markets: {
      description: "markets.",
      columns: { code: "text", segment: "text", host: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: ["set_market"],
  urlTables: TABLES,
  urlContributions: [{ slot: "host" }, { slot: "path-prefix" }],
  requestedCapabilities: ["url_slots"],
  capabilityReasons: { url_slots: "market prefixes" },
  hasBuildData: false,
  hasDeferrals: false,
  hasContentVariants: false,
  hasLinkResolve: false,
  hasShareImages: false,
  hasListResolve: false,
};
const source = `export default {slug:"markets",version:"1.0.0",tier:2,operations:{set_market:async()=>null}};`;

describe("#1729 — a URL segment is a page slug, never a path trick", () => {
  it("accepts a plain segment", () => {
    expect(urlSegmentIssue("de")).toBeNull();
    expect(urlSegmentIssue("en-gb")).toBeNull();
  });

  for (const bad of [
    "..",
    ".",
    "a/b",
    "//",
    "de/",
    "%2e%2e",
    "%2F",
    "de%00",
    "de\u0000",
    "de\n",
    "de\t",
    "‮de",
    "DE",
    "_caelo",
    ".well-known",
    "de.html",
    "-de",
    "de-",
    " de",
    "",
    "a".repeat(65),
  ]) {
    it(`refuses ${JSON.stringify(bad)}`, () => {
      expect(urlSegmentIssue(bad)).toContain("not a path segment");
    });
  }

  it("refuses a segment the site's own services answer under", () => {
    expect(urlSegmentIssue("api")).toContain("reserved");
  });
});

describe("#1729 — a host is one this install serves, written bare", () => {
  const served = new Set(["example.com", "de.example.com"]);
  it("accepts a served host", () => {
    expect(urlHostIssue("de.example.com", served)).toBeNull();
  });
  it("refuses a host the install does not serve", () => {
    expect(urlHostIssue("evil.example.net", served)).toContain("not a domain this install serves");
  });
  for (const bad of [
    "https://de.example.com",
    "de.example.com:8443",
    "user@de.example.com",
    "de.example.com/x",
    "DE.example.com",
    "de.example.com.",
    "de..example.com",
    "localhost",
  ]) {
    it(`refuses ${JSON.stringify(bad)}`, () => {
      expect(urlHostIssue(bad, served)).toContain("not a host name");
    });
  }
});

describe("#1729 — every address names one value", () => {
  const v = (value: string, segment: string | null, host: string | null): DeclaredUrlValue => ({
    id: value,
    value,
    segment,
    host,
  });
  it("accepts distinct values", () => {
    expect(declaredValuesProblems([v("de", "de", null), v("fr", "fr", null)])).toEqual([]);
  });
  it("refuses two values claiming one segment, host or name", () => {
    expect(declaredValuesProblems([v("de", "x", null), v("at", "x", null)])[0]).toContain(
      'both claim the segment "x"',
    );
    expect(declaredValuesProblems([v("de", null, "a.com"), v("at", null, "a.com")])[0]).toContain(
      'both claim the host "a.com"',
    );
    expect(declaredValuesProblems([v("de", "de", null), v("de", "at", null)])[0]).toContain(
      'value "de" has two rows',
    );
  });
  it("decodes a prefixed path back to its value, and nothing else", () => {
    const values = [v("de", "de", null), v("fr", "fr", null)];
    expect(decodeDeclaredPrefix(["de", "preise"], values)).toEqual({
      consumed: 1,
      annotations: { value: "de" },
    });
    expect(decodeDeclaredPrefix(["pricing"], values)).toBeNull();
    expect(decodeDeclaredPrefix([], values)).toBeNull();
  });
});

describe("#1729 — a URL table changes only in an Owner-approved call", () => {
  const list = async () => [];
  for (const origin of ["chat", "owner-panel", "worker", "system", "render", "batch"] as const) {
    it(`refuses a ${origin} write to either table`, async () => {
      const invocation = { origin, actorId: ID } as PluginInvocation;
      for (const table of ["page_markets", "markets"]) {
        await expect(
          checkUrlTableWrite({
            pluginSlug: "markets",
            tables: TABLES,
            invocation,
            write: { method: "insert", table, data: { code: "de" } },
            list,
          }),
        ).rejects.toThrow(/shapes page addresses .* only in a call the Owner approved/);
      }
    });
  }

  it("leaves the plugin's other tables alone", async () => {
    await checkUrlTableWrite({
      pluginSlug: "markets",
      tables: TABLES,
      invocation: { origin: "chat", actorId: ID } as PluginInvocation,
      write: { method: "insert", table: "notes", data: {} },
      list,
    });
  });

  it("refuses a page naming a value that does not exist, and bulk edits", async () => {
    const approved = { origin: "approved", actorId: ID } as PluginInvocation;
    await expect(
      checkUrlTableWrite({
        pluginSlug: "markets",
        tables: TABLES,
        invocation: approved,
        write: { method: "insert", table: "page_markets", data: { page_id: ID, market: "xx" } },
        list,
      }),
    ).rejects.toThrow(/value "xx" is not in markets/);
    await expect(
      checkUrlTableWrite({
        pluginSlug: "markets",
        tables: TABLES,
        invocation: approved,
        write: { method: "updateMany", table: "markets", data: { segment: "x" } },
        list,
      }),
    ).rejects.toThrow(/one at a time/);
  });

  it("refuses removing a value a page still names", async () => {
    const rows: Record<string, Record<string, unknown>[]> = {
      markets: [{ id: ID, code: "de", segment: "de", host: null }],
      page_markets: [{ id: "p", page_id: "22222222-2222-4222-8222-222222222222", market: "de" }],
    };
    await expect(
      checkUrlTableWrite({
        pluginSlug: "markets",
        tables: TABLES,
        invocation: { origin: "approved", actorId: ID } as PluginInvocation,
        write: { method: "delete", table: "markets", id: ID },
        list: (async (table: string) => rows[table] ?? []) as never,
      }),
    ).rejects.toThrow(/still shapes the address of page 22222222/);
  });

  it("refuses a second row for a value, by insert or by rename, and lets an upsert replace its own row", async () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    const rows: Record<string, Record<string, unknown>[]> = {
      markets: [
        { id: ID, code: "de", segment: null, host: null },
        { id: OTHER, code: "at", segment: null, host: null },
      ],
      page_markets: [],
    };
    const gate = (write: Parameters<typeof checkUrlTableWrite>[0]["write"]) =>
      checkUrlTableWrite({
        pluginSlug: "markets",
        tables: TABLES,
        invocation: { origin: "approved", actorId: ID } as PluginInvocation,
        write,
        list: (async (table: string) => rows[table] ?? []) as never,
      });
    await expect(
      gate({ method: "insert", table: "markets", data: { code: "de" } }),
    ).rejects.toThrow(/value "de" has two rows/);
    await expect(
      gate({ method: "update", table: "markets", id: OTHER, data: { code: "de" } }),
    ).rejects.toThrow(/value "de" has two rows/);
    await gate({
      method: "upsert",
      table: "markets",
      key: { code: "de" },
      data: { code: "de", host: null },
    });
  });

  /** A storage `list` over `rows` that honours equality filters, as the handle does. */
  const listOver =
    (rows: Record<string, Record<string, unknown>[]>) =>
    async (table: string, filter: Record<string, unknown> = {}) => {
      const { limit, orderBy: _o, orderDir: _d, ...where } = filter;
      const hits = (rows[table] ?? []).filter((r) =>
        Object.entries(where).every(([k, v]) => r[k] === v),
      );
      return typeof limit === "number" ? hits.slice(0, limit) : hits;
    };
  const approvedGate = (
    rows: Record<string, Record<string, unknown>[]>,
    write: Parameters<typeof checkUrlTableWrite>[0]["write"],
  ) =>
    checkUrlTableWrite({
      pluginSlug: "markets",
      tables: TABLES,
      invocation: { origin: "approved", actorId: ID } as PluginInvocation,
      write,
      list: listOver(rows) as never,
    });

  it("keeps one row per page: a second row for a page is refused, its own row changes", async () => {
    const PAGE = "22222222-2222-4222-8222-222222222222";
    const OTHER_PAGE = "44444444-4444-4444-8444-444444444444";
    const rows: Record<string, Record<string, unknown>[]> = {
      markets: [
        { id: ID, code: "de", segment: null, host: null },
        { id: "m2", code: "at", segment: null, host: null },
      ],
      page_markets: [
        { id: "p1", page_id: PAGE, market: "de" },
        { id: "p2", page_id: OTHER_PAGE, market: "de" },
      ],
    };
    await expect(
      approvedGate(rows, {
        method: "insert",
        table: "page_markets",
        data: { page_id: PAGE, market: "at" },
      }),
    ).rejects.toThrow(/page 22222222-2222-4222-8222-222222222222 already has a row \(p1\)/);
    await expect(
      approvedGate(rows, {
        method: "update",
        table: "page_markets",
        id: "p2",
        data: { page_id: PAGE },
      }),
    ).rejects.toThrow(/already has a row \(p1\)/);
    await approvedGate(rows, {
      method: "update",
      table: "page_markets",
      id: "p1",
      data: { market: "at" },
    });
    await approvedGate(rows, {
      method: "upsert",
      table: "page_markets",
      key: { page_id: PAGE },
      data: { page_id: PAGE, market: "at" },
    });
    // A row written whole names its value.
    const NEW_PAGE = "55555555-5555-4555-8555-555555555555";
    await expect(
      approvedGate(rows, { method: "insert", table: "page_markets", data: { page_id: NEW_PAGE } }),
    ).rejects.toThrow(/names its value \(market\)/);
    await expect(
      approvedGate(rows, {
        method: "upsert",
        table: "page_markets",
        key: { page_id: NEW_PAGE },
        data: { page_id: NEW_PAGE },
      }),
    ).rejects.toThrow(/names its value/);
  });

  it(`refuses a value past ${URL_TABLE_MAX_VALUES}, and lets a table past it be cut back`, async () => {
    const full = (n: number) => ({
      markets: Array.from({ length: n }, (_, i) => ({
        id: `m${String(i).padStart(4, "0")}`,
        code: `v${i}`,
        segment: null,
        host: null,
      })),
      page_markets: [],
    });
    await expect(
      approvedGate(full(URL_TABLE_MAX_VALUES), {
        method: "insert",
        table: "markets",
        data: { code: "one-more" },
      }),
    ).rejects.toThrow(new RegExp(`holds at most ${URL_TABLE_MAX_VALUES} values`));
    await expect(
      approvedGate(full(URL_TABLE_MAX_VALUES), {
        method: "upsert",
        table: "markets",
        key: { code: "one-more" },
        data: { code: "one-more" },
      }),
    ).rejects.toThrow(/holds at most/);
    // An upsert of an existing value adds no row.
    await approvedGate(full(URL_TABLE_MAX_VALUES), {
      method: "upsert",
      table: "markets",
      key: { code: "v3" },
      data: { code: "v3", host: null },
    });
    await approvedGate(full(URL_TABLE_MAX_VALUES + 1), {
      method: "delete",
      table: "markets",
      id: "m0007",
    });
  });

  it("refuses a value row without its value, and lets a broken row be deleted", async () => {
    const rows: Record<string, Record<string, unknown>[]> = {
      markets: [
        { id: ID, code: "de", segment: null, host: null },
        { id: "broken", code: null, segment: null, host: null },
      ],
      page_markets: [],
    };
    for (const code of [null, ""]) {
      await expect(
        approvedGate(rows, { method: "update", table: "markets", id: ID, data: { code } }),
      ).rejects.toThrow(/code takes the value's text/);
    }
    await approvedGate(rows, { method: "delete", table: "markets", id: "broken" });
  });

  it("checks the pages of every value an upsert folds away", async () => {
    const PAGE = "22222222-2222-4222-8222-222222222222";
    const rows: Record<string, Record<string, unknown>[]> = {
      markets: [
        { id: "m1", code: "de", region: "eu", segment: null, host: null },
        { id: "m2", code: "at", region: "eu", segment: null, host: null },
      ],
      page_markets: [{ id: "p1", page_id: PAGE, market: "at" }],
    };
    // Keyed by region, the upsert keeps m1 and deletes m2, which a page names.
    await expect(
      approvedGate(rows, {
        method: "upsert",
        table: "markets",
        key: { region: "eu" },
        data: { region: "eu", code: "de" },
      }),
    ).rejects.toThrow(/value "at" still shapes the address of page 22222222/);
  });

  it("refuses a segment that is no path segment before looking anything up", async () => {
    await expect(
      checkUrlTableWrite({
        pluginSlug: "markets",
        tables: TABLES,
        invocation: { origin: "approved", actorId: ID } as PluginInvocation,
        write: { method: "insert", table: "markets", data: { code: "de", segment: "../de" } },
        list,
      }),
    ).rejects.toThrow(/not a path segment/);
  });
});

describe("#1729 — what a runtime-installed plugin may claim", () => {
  it("stages host and path-prefix declared as tables", () => {
    const v = validatePlugin({ manifest, source, allowExternalCapabilities: true });
    expect(v.failures).toEqual([]);
    expect(() => validateInstallationPolicy(manifest)).not.toThrow();
  });

  for (const slot of ["slug-format", "full-path"] as const) {
    it(`refuses ${slot}, naming the slots it may claim`, () => {
      expect(() =>
        validateInstallationPolicy({ ...manifest, urlContributions: [{ slot }] }),
      ).toThrow(
        new RegExp(
          `"${slot}" is not available to runtime-installed plugins.*may claim host and path-prefix`,
        ),
      );
    });
  }

  it("refuses a claim without its tables", () => {
    const { urlTables: _omit, ...rest } = manifest;
    expect(() =>
      validateInstallationPolicy({ ...rest, urlContributions: [{ slot: "path-prefix" }] }),
    ).toThrow(/declare `urlTables`/);
  });

  it("refuses tables without the indexes the host reads by, or with the wrong claims", () => {
    const unindexed = {
      ...manifest.tables,
      page_markets: { ...manifest.tables.page_markets, indexes: undefined },
    } as PluginManifest["tables"];
    const v = validatePlugin({
      manifest: { ...manifest, tables: unindexed, urlContributions: [{ slot: "host" }] },
      source,
      allowExternalCapabilities: true,
    });
    const hints = v.failures.map((f) => f.hint).join(" | ");
    expect(hints).toContain(
      'declare an index that starts with it — tables.page_markets.indexes: [["page_id"]]',
    );
    expect(hints).toContain('[["market"]]');
    expect(hints).toContain("urlContributions must claim exactly those");
  });

  it("refuses tables whose columns are not declared with their types", () => {
    const v = validatePlugin({
      manifest: {
        ...manifest,
        manifestFormat: 2,
        tables: {
          page_markets: {
            description: "page markets.",
            columns: { page_id: "text", market: "text" },
            direction: { adminOnly: { draft: true } },
          },
          markets: {
            description: "markets.",
            columns: { code: "int" },
            direction: { adminOnly: { draft: true } },
          },
        },
      },
      source,
      allowExternalCapabilities: true,
    });
    const hints = v.failures.map((f) => f.hint).join(" | ");
    expect(hints).toContain(
      'page_markets.page_id (the page a row shapes) must be declared as "uuid"',
    );
    expect(hints).toContain("markets.code (the value) must be declared");
    expect(hints).toContain("markets.segment (the value's path segment)");
  });

  it("refuses URL claims without the url_slots grant", () => {
    const v = validatePlugin({
      manifest: {
        ...manifest,
        requestedCapabilities: [],
        capabilityReasons: {},
      },
      source,
      allowExternalCapabilities: true,
    });
    expect(v.failures.map((f) => f.hint).join(" | ")).toContain("`url_slots` capability");
  });
});
