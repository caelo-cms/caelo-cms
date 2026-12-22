// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — a delete by key matches rows as SQL equality does: a string key
 * is case-sensitive (`/Author` is not `/author`), a uuid matches in any case.
 */

import { describe, expect, it } from "bun:test";
import { matching } from "./answers.js";

const P = "0000000a-0000-4000-8000-000000000001";

describe("a delete key's rows", () => {
  it("compares strings exactly and uuids in any case", () => {
    const rows = [
      { id: "1", page_id: P, author_path: "/author" },
      { id: "2", page_id: P, author_path: "/Author" },
    ];
    expect(matching(rows, { page_id: P.toUpperCase(), author_path: "/author" })).toEqual([rows[0]]);
    expect(matching(rows, { page_id: P, author_path: "/AUTHOR" })).toEqual([]);
  });
});
