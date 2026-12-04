// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  indexCheckedQuery,
  type ListResolveSource,
  type PluginAdminQuery,
} from "@caelo-cms/plugin-sdk";
import plugin, { type LocaleRow } from "./index.js";
import { pluginTextsKeptAsIs } from "./kept-texts.js";
import { textHash } from "./list-translation.js";

const address = (id: string) => `source/consent_categories/item/${id}/label`;

const locale = (code: string, isDefault: boolean): [string, LocaleRow] => [
  code,
  {
    id: `l-${code}`,
    code,
    display_name: code,
    url_strategy: "subdirectory",
    url_host: null,
    is_default: isDefault,
  },
];

const LOCALES = new Map([locale("de", true), locale("en", false), locale("fr", false)]);

/** What consent-manager offers for translation (the run input `pluginTexts`). */
const SOURCES = [
  {
    name: "consent_categories",
    label: "Consent categories",
    fields: [
      {
        name: "label",
        label: "Label",
        type: "text",
        ext: { "international-site": { translate: true } },
      },
    ],
    entries: [
      { id: "marketing", values: { label: "Marketing" } },
      { id: "necessary", values: { label: "Notwendig" } },
    ],
  },
] as unknown as ListResolveSource[];

/**
 * The store applies the host's read rule (#1536): a read no declared index
 * drives throws the host's error instead of answering.
 */
function store(rows: readonly Record<string, unknown>[]): PluginAdminQuery {
  return indexCheckedQuery(plugin, "adminSchema", {
    list: async (_table: string, filter: Record<string, unknown> = {}) =>
      rows.filter((r) => filter.locale_code === undefined || r.locale_code === filter.locale_code),
  }) as unknown as PluginAdminQuery;
}

const keptOf = (rows: readonly Record<string, unknown>[]) =>
  pluginTextsKeptAsIs(store(rows), LOCALES, SOURCES);

describe("#1323 — plugin texts a translation keeps as they are", () => {
  it("#1536: reads per language, as the table's index (locale_code, address) needs", async () => {
    // Before the fix this read went out by address alone, and the host
    // refused it: Stage's audit errored and Publish live stayed blocked.
    const filters: Record<string, unknown>[] = [];
    const q = indexCheckedQuery(plugin, "adminSchema", {
      list: async (_table: string, filter: Record<string, unknown> = {}) => {
        filters.push(filter);
        return [];
      },
    });
    await pluginTextsKeptAsIs(q as unknown as PluginAdminQuery, LOCALES, SOURCES);
    expect(filters.map((f) => f.locale_code).sort()).toEqual(["en", "fr"]);
    await expect(
      q.list("list_value_translations", { anyOf: { address: [address("marketing")] } }),
    ).rejects.toThrow(
      'plugin_storage.list: no index covers this read of "list_value_translations" (it filters by address)',
    );
  });

  it("names a current translation that reads like its source, per language", async () => {
    const kept = await keptOf([
      {
        id: "a",
        locale_code: "en",
        address: address("marketing"),
        value: "Marketing",
        source_hash: textHash("Marketing"),
      },
      {
        id: "b",
        locale_code: "en",
        address: address("necessary"),
        value: "Necessary",
        source_hash: textHash("Notwendig"),
      },
    ]);
    expect([...(kept.get("en") ?? [])]).toEqual(["marketing"]);
  });

  it("#1659: of two rows of one key, only the one every reader takes counts", async () => {
    // What two writers left before #1659: an older copy that reads like the
    // source and the later translation the page shows. The page does not
    // keep "Marketing", so "Marketing" elsewhere must not pass as kept.
    const kept = await keptOf([
      {
        id: "b",
        locale_code: "en",
        address: address("marketing"),
        value: "Marketing",
        source_hash: textHash("Marketing"),
        status: "translated",
        created_at: "2026-11-01T10:00:00.000Z",
      },
      {
        id: "a",
        locale_code: "en",
        address: address("marketing"),
        value: "Promotion",
        source_hash: textHash("Marketing"),
        status: "translated",
        created_at: "2026-11-02T10:00:00.000Z",
      },
    ]);
    expect(kept.size).toBe(0);
  });

  it("an outdated translation proves nothing", async () => {
    const kept = await keptOf([
      {
        id: "a",
        locale_code: "en",
        address: address("marketing"),
        value: "Marketing",
        source_hash: textHash("Werbung"),
      },
    ]);
    expect(kept.size).toBe(0);
  });
});
