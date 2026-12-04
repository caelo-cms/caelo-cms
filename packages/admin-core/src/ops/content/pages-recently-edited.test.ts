// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1852 — `pages.list_recently_edited` reads its headers through the
 * two partial indexes of migration 0995. Postgres uses a partial index
 * only for a query that carries the index's predicate, so the predicate in
 * the op and the one in the migration must be the same text: this fails
 * when one of them changes alone.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NOT_A_PLUGIN_WRITE_PREDICATE } from "./pages-recently-edited.js";

const MIGRATION = resolve(
  import.meta.dir,
  "../../../../migrations/migrations/cms_admin/0995_site_snapshots_content_headers_idx.sql",
);

describe("pages.list_recently_edited and migration 0995", () => {
  it("name the same predicate, in both indexes", () => {
    const sql = readFileSync(MIGRATION, "utf8").replace(/\s+/g, " ");
    const indexes = sql.split("CREATE INDEX CONCURRENTLY").slice(1);
    expect(indexes.map((i) => i.trim().split(" ")[0])).toEqual([
      "site_snapshots_main_created_content_idx",
      "site_snapshots_branch_created_content_idx",
    ]);
    for (const index of indexes) expect(index).toContain(NOT_A_PLUGIN_WRITE_PREDICATE);
  });
});
