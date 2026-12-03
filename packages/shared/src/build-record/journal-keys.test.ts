// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { JOURNAL_KINDS, JOURNALED_TABLES } from "../change-journal.js";
import { changeKeys, pluginTableKey, STAGE_CLASSES } from "./journal-keys.js";

const id = "11111111-1111-4111-8111-111111111111";
const parent = "22222222-2222-4222-8222-222222222222";

function change(table: string, extra: { parentId?: string | null; pluginId?: string | null } = {}) {
  const spec = JOURNALED_TABLES[table];
  return {
    table,
    kind: spec?.kind ?? table.split(".")[0] ?? table,
    rowId: id,
    parentId: extra.parentId ?? null,
    pluginId: extra.pluginId ?? null,
  };
}

describe("the Stage's journal classification (#1878)", () => {
  it("classifies every journal kind, and no kind it does not know", () => {
    expect(Object.keys(STAGE_CLASSES).sort()).toEqual([...JOURNAL_KINDS].sort());
    for (const [kind, cls] of Object.entries(STAGE_CLASSES)) {
      if (cls.class === "siteKey" || cls.class === "siteFiles" || cls.class === "none") {
        expect(cls.why.length, kind).toBeGreaterThan(10);
      }
      if (cls.class === "fullBuild") expect(cls.cause.length, kind).toBeGreaterThan(10);
    }
  });

  it("names a page dependency key for every live table of a page kind", () => {
    for (const [table, spec] of Object.entries(JOURNALED_TABLES)) {
      if (spec.mode !== "row" || STAGE_CLASSES[spec.kind].class !== "page") continue;
      const meaning = changeKeys(change(table, { parentId: parent }));
      expect("keys" in meaning && meaning.keys.length > 0, table).toBe(true);
    }
  });

  it("names nothing for a snapshot row: the live row's change is journaled itself", () => {
    for (const [table, spec] of Object.entries(JOURNALED_TABLES)) {
      if (spec.mode === "row") continue;
      expect(changeKeys(change(table)), table).toEqual({ keys: [] });
    }
  });

  it("maps each kind to the key the render records", () => {
    expect(changeKeys(change("pages"))).toEqual({ keys: [`page:${id}`] });
    expect(changeKeys(change("page_modules"))).toEqual({ keys: [`page:${id}`] });
    expect(changeKeys(change("page_module_content", { parentId: parent }))).toEqual({
      keys: [`page:${parent}`],
    });
    expect(changeKeys(change("content_instances", { parentId: parent }))).toEqual({
      keys: [`instance:${id}`],
    });
    expect(changeKeys(change("modules"))).toEqual({ keys: [`module:${id}`] });
    expect(changeKeys(change("layout_modules"))).toEqual({ keys: [`layout:${id}`] });
    expect(changeKeys(change("lists"))).toEqual({ keys: [`list:${id}`, "lists:*"] });
    expect(changeKeys(change("media_crops", { parentId: parent }))).toEqual({
      keys: [`media:${parent}`, "media:*"],
    });
  });

  it("builds everything on a change the record cannot follow, and names it", () => {
    const plugin = changeKeys(change("plugins"));
    expect("fullBuild" in plugin && plugin.fullBuild).toContain("plugin");
    expect(
      changeKeys({ table: "x", kind: "not_a_kind", rowId: id, parentId: null, pluginId: null }),
    ).toEqual({
      fullBuild: "a change of an unknown kind (not_a_kind)",
    });
  });

  it("keys a plugin's data by the plugin and the table it wrote", () => {
    expect(
      changeKeys({
        table: "plugin_comments.threads",
        kind: "plugin_storage",
        rowId: id,
        parentId: null,
        pluginId: parent,
      }),
    ).toEqual({ keys: [pluginTableKey(parent, "threads")] });
    expect(
      changeKeys({
        table: "plugin_row_snapshots",
        kind: "plugin_row",
        rowId: id,
        parentId: "threads",
        pluginId: parent,
      }),
    ).toEqual({ keys: [] });
  });
});
