// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — what a list-resolve plugin's overlay of a unit (a content's local
 * list, a plugin source, a page's properties) depends on, from its
 * declaration alone.
 */

import { describe, expect, it } from "bun:test";
import { CATCH_ALL } from "@caelo-cms/shared";
import type { LoadedPlugin } from "./dispatch.js";
import { listOverlayUnitReads } from "./render-own-rows.js";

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
