// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — what a list-resolve plugin's overlay of a unit (a content's local
 * list, a plugin source, a page's properties) depends on, from its
 * declaration alone.
 */

import { describe, expect, it } from "bun:test";
import {
  type PluginAdminQuery,
  type PluginTableDecl,
  renderRowsQuery,
} from "@caelo-cms/plugin-sdk";
import { CATCH_ALL } from "@caelo-cms/shared";
import type { LoadedPlugin } from "./dispatch.js";
import {
  listOverlayUnitReads,
  renderColumnKinds,
  setListUnitReadsOffForTest,
} from "./render-own-rows.js";

const plugin = (listResolve: object) =>
  ({
    slug: "langs",
    pluginId: "p1",
    definition: { renderOwnRows: { listResolve } },
  }) as unknown as LoadedPlugin;

describe("#1880 — list overlay unit reads", () => {
  it("follows any page's link face when the plugin reads pages.list (a batch's paths are not per page)", () => {
    const reads = listOverlayUnitReads(
      plugin({ core: [{ operation: "pages.list", pages: "scope" }] }),
    );
    expect(reads?.keys).toContain(CATCH_ALL.targets);
  });

  it("keeps the translations by list address per unit, the rest as whole tables", () => {
    const reads = listOverlayUnitReads(
      plugin({
        byKey: [
          { table: "translations", column: "address", as: "address" },
          { table: "versions", column: "page_id" },
        ],
      }),
    );
    expect(reads?.address).toEqual([{ table: "translations", column: "address" }]);
    expect(reads?.keys).toEqual(
      expect.arrayContaining(["pluginTable:p1/versions", "pluginReaders:p1/translations"]),
    );
  });
});

describe("#1970 — what a kind of list unit's overlay reads", () => {
  const declared = {
    byKey: [
      { table: "translations", column: "address", as: "address" },
      { table: "versions", column: "page_id" },
    ],
    tables: ["locales"],
    core: [
      { operation: "pages.list", pages: "scope" },
      { operation: "pages.list_shared_content", pages: "scope" },
    ],
    units: { source: { tables: ["locales"] } },
  };

  it("takes only what the declaration names for that kind: a source no page's face or placement", () => {
    const reads = listOverlayUnitReads(plugin(declared));
    expect(reads?.units.source).toEqual(
      [
        "pluginReaders:p1/locales",
        "pluginReaders:p1/translations",
        "pluginTable:p1/caelo_config",
        "pluginTable:p1/caelo_entity_config",
        "pluginTable:p1/locales",
      ].sort(),
    );
    // A kind the declaration does not name takes everything, as before.
    expect(reads?.units.instance).toBeUndefined();
    expect(reads?.keys).toEqual(
      expect.arrayContaining([CATCH_ALL.targets, CATCH_ALL.placements, "pluginTable:p1/versions"]),
    );
  });

  it("takes everything with the per-unit reads off (the oracle's negative control)", () => {
    setListUnitReadsOffForTest(true);
    try {
      expect(listOverlayUnitReads(plugin(declared))?.units).toEqual({});
    } finally {
      setListUnitReadsOffForTest(false);
    }
  });
});

describe("#1880 — the column kinds a declared call carries", () => {
  const decl = {
    description: "Form answers.",
    columns: {
      form_id: "uuid",
      answers: { fields: { table: "forms", key: "id", definition: "fields", rowKey: "form_id" } },
      notify: { list: "email", max: 5 },
    },
    direction: { adminOnly: { draft: false } },
  } as unknown as PluginTableDecl;

  it("names each column as it is stored: a form's answers jsonb, a list its array", () => {
    expect({ ...renderColumnKinds(decl) }).toEqual({
      form_id: "uuid",
      answers: "jsonb",
      notify: "list:email",
      id: "uuid",
      created_at: "timestamp",
    });
  });

  it("matches a form's answers as the storage query does: by JSON value, not by text", async () => {
    const q = renderRowsQuery({} as PluginAdminQuery, {
      ownRows: { replies: [{ id: "a", form_id: "f", answers: { a: 1, b: 2 } }] },
      distinct: {},
      ownRowsCover: { replies: [{ all: true as const }] },
      ownRowsKinds: { replies: renderColumnKinds(decl) },
    });
    expect(await q.list("replies", { answers: '{"b":2,"a":1}' })).toHaveLength(1);
    expect(await q.list("replies", { answers: '{"a":1}' })).toHaveLength(0);
  });
});
