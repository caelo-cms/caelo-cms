// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JOURNAL_KINDS, JOURNALED_TABLES } from "../change-journal.js";
import {
  changeKeys,
  PRECISE_KINDS,
  PRECISE_RENDER_READS,
  pluginTableKey,
  STAGE_CLASSES,
} from "./journal-keys.js";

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

  it("names a page dependency key for every live table of a precise kind, and builds everything for the others", () => {
    for (const [table, spec] of Object.entries(JOURNALED_TABLES)) {
      if (spec.mode !== "row" || STAGE_CLASSES[spec.kind].class !== "page") continue;
      const meaning = changeKeys(change(table, { parentId: parent }));
      if (PRECISE_KINDS[spec.kind] !== undefined)
        expect("keys" in meaning && meaning.keys.length > 0, table).toBe(true);
      else
        expect("fullBuild" in meaning && meaning.fullBuild, table).toContain(
          "does not yet follow page by page",
        );
    }
  });

  it("names, for every precise kind, oracle mutation tests that exist (decision A)", () => {
    const oracle = [
      "incremental-stage",
      "incremental-stage-plugins",
      "incremental-stage-seo",
      "incremental-stage-observers",
      "incremental-stage-media",
    ]
      .map((f) =>
        readFileSync(
          join(import.meta.dir, `../../../admin-core/src/__tests__/${f}.integration.test.ts`),
          "utf8",
        ),
      )
      .join("\n");
    for (const [kind, tests] of Object.entries(PRECISE_KINDS)) {
      expect(STAGE_CLASSES[kind as keyof typeof STAGE_CLASSES].class, kind).toBe("page");
      expect((tests ?? []).length, kind).toBeGreaterThan(0);
      for (const name of tests ?? [])
        expect({
          kind,
          name,
          found: new RegExp(
            `precise\\(\\s*${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
          ).test(oracle),
        }).toEqual({
          kind,
          name,
          found: true,
        });
    }
  });

  it("#1880 — names, for every render-read kind, a plugin-oracle proof of that kind", () => {
    const oracle = readFileSync(
      join(
        import.meta.dir,
        "../../../admin-core/src/__tests__/incremental-stage-plugins.integration.test.ts",
      ),
      "utf8",
    );
    for (const [kind, tests] of Object.entries(PRECISE_RENDER_READS)) {
      expect(tests.length, kind).toBeGreaterThan(0);
      for (const name of tests)
        expect({
          kind,
          name,
          found: new RegExp(
            `preciseRead\\(\\s*${JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},\\s*${JSON.stringify(kind)},`,
          ).test(oracle),
        }).toEqual({ kind, name, found: true });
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
    expect(changeKeys(change("content_instances", { parentId: parent }))).toEqual({
      keys: [`instance:${id}`],
    });
    expect(changeKeys(change("modules"))).toEqual({ keys: [`module:${id}`] });
    expect(changeKeys(change("lists"))).toEqual({ keys: [`list:${id}`, "lists:*"] });
  });

  it("review of #1972 — a media update of its use counter only names no key; any other column does", () => {
    const media = (op: string, changedColumns: string[] | null) => ({
      ...change("media_assets"),
      op,
      changedColumns,
    });
    expect(changeKeys(media("update", ["last_used_at", "usage_count"]))).toEqual({ keys: [] });
    expect(changeKeys(media("update", ["updated_at", "usage_count"]))).toEqual({ keys: [] });
    expect(changeKeys(media("update", ["alt", "usage_count"]))).toEqual({
      keys: [`media:${id}`, "media:*"],
    });
    // Unknown columns, and an insert or a delete, name the image as before.
    expect(changeKeys(media("update", null))).toEqual({ keys: [`media:${id}`, "media:*"] });
    expect(changeKeys(media("insert", null))).toEqual({ keys: [`media:${id}`, "media:*"] });
    expect(changeKeys(media("delete", null))).toEqual({ keys: [`media:${id}`, "media:*"] });
    // Another kind's column of the same name is no exception.
    expect(
      changeKeys({ ...change("modules"), op: "update", changedColumns: ["usage_count"] }),
    ).toEqual({ keys: [`module:${id}`] });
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
