// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — the draft feed's handler, on an in-memory store: it
 * judges what a call hands over (no core handle at all), compares a change
 * exactly and a full pass as a rebuild does, keeps a version that only
 * lacks its source's first meta description, re-checks the chrome a call
 * touches, asks for every item again when the languages change or a
 * version goes, and collects orphaned list rows in two calls.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedDraftArgs,
  type ContentFeedDraftItem,
  type ContentFeedDraftPage,
  indexCheckedQuery,
  type PluginAdminQuery,
} from "@caelo-cms/plugin-sdk";
import { sourceFingerprint } from "./chrome.js";
import { BACKFILLED_HASH, judgeDraftChanges } from "./draft-feed.js";
import plugin from "./index.js";
import { pageSourceFingerprint, pageSourceOfDraft } from "./page-translation.js";

type Row = Record<string, unknown> & { id: string };

/** A store of the plugin's tables in memory, as `ctx.adminQuery` answers. */
function memoryStore(seed: Record<string, Row[]>) {
  const tables = new Map(Object.entries(seed).map(([t, rows]) => [t, rows.map((r) => ({ ...r }))]));
  const rowsOf = (t: string) => {
    if (!tables.has(t)) tables.set(t, []);
    return tables.get(t) as Row[];
  };
  let next = 1;
  const matches = (row: Row, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => {
      if (["limit", "orderBy", "orderDir", "afterId"].includes(k)) return true;
      if (k === "anyOf")
        return Object.entries(v as Record<string, unknown[]>).every(([c, vs]) =>
          vs.includes(row[c] as never),
        );
      return (row[k] ?? null) === v;
    });
  const insert = async (table: string, values: Record<string, unknown>) => {
    const row = { id: `00000000-0000-4000-a000-${String(next++).padStart(12, "0")}`, ...values };
    rowsOf(table).push(row);
    return row;
  };
  const q = indexCheckedQuery(plugin, "tables", {
    list: async (table: string, filter: Record<string, unknown> = {}) => {
      const after = filter.afterId as string | undefined;
      return rowsOf(table)
        .filter((r) => matches(r, filter) && (after === undefined || r.id > after))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, (filter.limit as number | undefined) ?? 1000)
        .map((r) => ({ ...r }));
    },
    update: async (table: string, id: string, values: Record<string, unknown>) => {
      const row = rowsOf(table).find((r) => r.id === id);
      if (row) Object.assign(row, values);
      return row;
    },
    updateMany: async (table: string, ids: string[], values: Record<string, unknown>) => {
      for (const r of rowsOf(table)) if (ids.includes(r.id)) Object.assign(r, values);
      return { updated: ids.length };
    },
    delete: async (table: string, id: string) => {
      tables.set(
        table,
        rowsOf(table).filter((r) => r.id !== id),
      );
    },
    insert,
    upsert: async (
      table: string,
      key: Record<string, unknown>,
      values: Record<string, unknown>,
      opts: { ifExists?: string } = {},
    ) => {
      const found = rowsOf(table).find((r) => matches(r, key));
      if (found) {
        if (opts.ifExists !== "keep") Object.assign(found, values);
        return found;
      }
      return insert(table, { ...key, ...values });
    },
  });
  return {
    q: q as unknown as PluginAdminQuery,
    rows: (t: string) => rowsOf(t),
  };
}

const id = (n: number, k = "8") => `00000000-0000-4000-${k}000-${String(n).padStart(12, "0")}`;
const SRC = id(1);
const DE = id(2);
const GROUP = id(3, "9");

/** A page with one text placement, as `details: ["content"]` carries it. */
function page(pageId: string, body: string, meta = ""): ContentFeedDraftPage {
  return {
    id: pageId,
    title: `Title ${pageId.slice(-2)}`,
    shortTitle: "T",
    pageType: "page",
    properties: {},
    seo: { metaDescription: meta, seoTitle: "", ogTitle: "", ogDescription: "" },
    placements: [
      {
        blockName: "content",
        position: 0,
        moduleSlug: "text",
        contentInstanceId: id(90),
        fields: [{ name: "body", kind: "text" }],
        values: { body },
        nested: [],
      },
    ],
  };
}

const fingerprint = (p: ContentFeedDraftPage) =>
  pageSourceFingerprint(pageSourceOfDraft(p, new Map(), new Map()));

function variants(sourceHash: string | null) {
  return [
    {
      id: id(11),
      group_id: GROUP,
      page_id: SRC,
      locale_code: "en",
      translation_status: "source",
      source_hash: null,
    },
    {
      id: id(12),
      group_id: GROUP,
      page_id: DE,
      locale_code: "de",
      translation_status: "up_to_date",
      source_hash: sourceHash,
    },
  ];
}

function item<T>(
  itemId: string,
  content: T | null,
  reason: ContentFeedDraftItem<T>["reason"],
  ownRows: Record<string, Row[]> = {},
): ContentFeedDraftItem<T> {
  return { id: itemId, reason, content, ownRows };
}

function call(part: Partial<ContentFeedDraftArgs>): ContentFeedDraftArgs {
  return {
    feed: "draft",
    branchId: null,
    pass: null,
    final: false,
    more: null,
    run: {
      lists: {},
      listsByRole: {},
      ownTables: { locales: [], settings: [] },
      listTypes: [],
      pageTypes: [],
      layoutPlacements: [],
      pluginTexts: { sources: [], failed: [] },
      liveBuild: null,
    },
    modules: [],
    sharedContent: [],
    lists: [],
    pages: [],
    ownRowChanges: [],
    ...part,
  };
}

const PASS = { id: "draft-pass:x", reason: "version" as const, done: 0, total: 2 };

describe("international-site on the draft feed (#1843 wave 4c)", () => {
  it("flags a version whose source changed, judging the changed page only", async () => {
    const before = page(SRC, "<p>Old copy</p>");
    const store = memoryStore({ page_variants: variants(await fingerprint(before)) });
    const rows = store.rows("page_variants");
    const now = page(SRC, "<p>New copy</p>");
    await judgeDraftChanges(
      store.q,
      call({
        pages: [
          item(SRC, now, "shows", { page_variants: rows }),
          item(DE, page(DE, "<p>Kopie</p>"), "group", { page_variants: rows }),
        ],
      }),
    );
    expect(store.rows("page_variants").find((r) => r.page_id === DE)?.translation_status).toBe(
      "needs_update",
    );
  });

  it("a source that only came with its group is no change of it", async () => {
    // A version with no fingerprint is flagged by any change of its source;
    // a version's own edit brings the source along, which changed nothing.
    const store = memoryStore({ page_variants: variants(null) });
    const rows = store.rows("page_variants");
    await judgeDraftChanges(
      store.q,
      call({
        pages: [
          item(DE, page(DE, "<p>Kopie, bearbeitet</p>"), "changed", { page_variants: rows }),
          item(SRC, page(SRC, "<p>Copy</p>"), "group", { page_variants: rows }),
        ],
      }),
    );
    expect(store.rows("page_variants").find((r) => r.page_id === DE)?.translation_status).toBe(
      "up_to_date",
    );
  });

  it("a change compares exactly, a full pass as a rebuild does", async () => {
    const src = page(SRC, "<p>Copy</p>");
    const backfilled = `${BACKFILLED_HASH}${await fingerprint(src)}`;
    const pass = memoryStore({ page_variants: variants(backfilled) });
    await judgeDraftChanges(
      pass.q,
      call({
        pass: PASS,
        pages: [item(SRC, src, "pass", { page_variants: pass.rows("page_variants") })],
      }),
    );
    expect(pass.rows("page_variants")[1]?.translation_status).toBe("up_to_date");
    const change = memoryStore({ page_variants: variants(backfilled) });
    await judgeDraftChanges(
      change.q,
      call({ pages: [item(SRC, src, "changed", { page_variants: change.rows("page_variants") })] }),
    );
    expect(change.rows("page_variants")[1]?.translation_status).toBe("needs_update");
  });

  it("a source's first meta description is adopted when the version has its own", async () => {
    const without = page(SRC, "<p>Copy</p>");
    const store = memoryStore({ page_variants: variants(await fingerprint(without)) });
    const rows = store.rows("page_variants");
    const filled = page(SRC, "<p>Copy</p>", "A first description.");
    await judgeDraftChanges(
      store.q,
      call({
        pages: [
          item(SRC, filled, "changed", { page_variants: rows }),
          item(DE, page(DE, "<p>Kopie</p>", "Eine eigene."), "group", { page_variants: rows }),
        ],
      }),
    );
    const de = store.rows("page_variants")[1];
    expect(de?.translation_status).toBe("up_to_date");
    expect(de?.source_hash).toBe(await fingerprint(filled));
  });

  it("re-checks the layout chrome and the call's shared instances; never an independent variant", async () => {
    const fields = [{ name: "tagline", kind: "text", default: "Hello" }];
    const LAYOUT = id(40, "7");
    const CTA = id(41, "7");
    const store = memoryStore({
      chrome_variants: [
        {
          id: id(21),
          target_key: `layout:${LAYOUT}:header:0`,
          locale_code: "de",
          mode: "translated",
          translation_status: "up_to_date",
          source_hash: sourceFingerprint(fields, { tagline: "Hello" }),
        },
        {
          id: id(22),
          target_key: `instance:${CTA}`,
          locale_code: "de",
          mode: "translated",
          translation_status: "up_to_date",
          source_hash: sourceFingerprint([{ name: "title", kind: "text" }], { title: "Old" }),
        },
        {
          id: id(23),
          target_key: `instance:${CTA}`,
          locale_code: "fr",
          mode: "independent",
          translation_status: "up_to_date",
          source_hash: "anything",
        },
      ],
    });
    const changed = [{ name: "tagline", kind: "text", default: "Hello there", label: "Tagline" }];
    const args = call({
      modules: [item(id(42, "7"), null, "changed")],
      sharedContent: [
        item(
          CTA,
          {
            id: CTA,
            moduleId: id(43, "7"),
            values: { title: "New" },
            shownOn: [SRC],
            module: {
              id: id(43, "7"),
              slug: "cta",
              displayName: "CTA",
              fields: [{ name: "title", kind: "text" }],
            },
          },
          "changed",
        ),
      ],
    });
    await judgeDraftChanges(store.q, {
      ...args,
      run: {
        ...args.run,
        layoutPlacements: [
          {
            layoutId: LAYOUT,
            layoutSlug: "main",
            blockName: "header",
            index: 0,
            moduleId: id(42, "7"),
            moduleSlug: "header",
            moduleName: "Header",
            fields: changed,
            values: { tagline: "Hello there" },
          },
        ],
      },
    });
    expect(store.rows("chrome_variants").map((r) => r.translation_status)).toEqual([
      "needs_update",
      "needs_update",
      "up_to_date",
    ]);
  });

  it("asks for every item again when the languages change or a version goes, never in a pass", async () => {
    const store = memoryStore({});
    const lang = call({
      ownRowChanges: [{ table: "locales", id: id(30), row: { id: id(30), code: "fr" } }],
    });
    expect(await judgeDraftChanges(store.q, lang)).toEqual({ requestFullPass: true });
    const gone = call({ ownRowChanges: [{ table: "page_variants", id: id(31), row: null }] });
    expect(await judgeDraftChanges(store.q, gone)).toEqual({ requestFullPass: true });
    expect(await judgeDraftChanges(store.q, { ...lang, pass: PASS })).toBeUndefined();
  });

  it("relabels a version that reached main with an older language name, and every version at a pass's end (#1893)", async () => {
    const locales = [
      { id: id(40), code: "en", display_name: "English", is_default: true },
      { id: id(41), code: "de", display_name: "Deutsch", is_default: false },
    ];
    const store = memoryStore({
      page_variants: variants(null).map((v, i) => ({
        ...v,
        label: i === 0 ? "English" : "German",
      })),
    });
    const withLocales = (part: Partial<ContentFeedDraftArgs>) => {
      const base = call(part);
      return { ...base, run: { ...base.run, ownTables: { locales, settings: [] } } };
    };
    const de = store.rows("page_variants")[1] as Row;
    await judgeDraftChanges(
      store.q,
      withLocales({ ownRowChanges: [{ table: "page_variants", id: de.id, row: { ...de } }] }),
    );
    expect(store.rows("page_variants").map((r) => r.label)).toEqual(["English", "Deutsch"]);

    // A rename landed: the pass's last call relabels every version.
    const renamed = [{ ...locales[0], display_name: "Englisch" }, locales[1]];
    const final = withLocales({ pass: PASS, final: true });
    await judgeDraftChanges(store.q, {
      ...final,
      run: { ...final.run, ownTables: { locales: renamed, settings: [] } },
    });
    expect(store.rows("page_variants").map((r) => r.label)).toEqual(["Englisch", "Deutsch"]);
  });

  it("collects orphaned rows a production build made live in two calls", async () => {
    const LIST = id(50, "6");
    const orphanedAt = "2026-11-01T10:00:00.000Z";
    const store = memoryStore({
      list_value_translations: [
        {
          id: id(51),
          locale_code: "de",
          address: `list/${LIST}/item/${id(52)}/label`,
          target: `list:${LIST}`,
          value: "Alt",
          source_hash: "h",
          status: "orphaned",
          orphaned_at: orphanedAt,
        },
      ],
      settings: [],
    });
    const live = { startedAt: "2026-11-02T10:00:00.000Z" };
    const first = call({});
    const answer = await judgeDraftChanges(store.q, {
      ...first,
      run: { ...first.run, liveBuild: live },
    });
    expect(answer).toEqual({ needs: { lists: [LIST], sharedContent: [] } });
    // The list is gone: its orphaned row goes, and the build is collected.
    await judgeDraftChanges(store.q, {
      ...first,
      run: { ...first.run, liveBuild: live },
      more: {
        modules: [],
        sharedContent: [],
        lists: [item(LIST, null, "needed")],
        pages: [],
        ownRowChanges: [],
        ownRows: {},
      },
    });
    expect(store.rows("list_value_translations")).toEqual([]);
    expect(store.rows("settings").map((r) => r.value)).toEqual([{ liveAt: live.startedAt }]);
    // Once per build.
    expect(
      await judgeDraftChanges(store.q, { ...first, run: { ...first.run, liveBuild: live } }),
    ).toBeUndefined();
  });
});
