// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  hasPageUpdatedToken,
  makeDateFormatter,
  pageUpdatedToken,
  pageUpdatedTokenIds,
  setPageUpdatedDates,
} from "./page-updated.js";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

describe("{{page.updated_at}} tokens (#1900)", () => {
  const html = `<time datetime="${pageUpdatedToken(P1, "iso")}">Stand: ${pageUpdatedToken(P1, "formatted")}</time><li>${pageUpdatedToken(P2, "formatted")}</li>`;

  it("names the pages whose date the output shows, once each", () => {
    expect(pageUpdatedTokenIds(html)).toEqual([P1, P2]);
    expect(hasPageUpdatedToken(html)).toBe(true);
    // No state carries over from one call to the next.
    expect(hasPageUpdatedToken(html)).toBe(true);
    expect(pageUpdatedTokenIds(html)).toEqual([P1, P2]);
    expect(hasPageUpdatedToken("caelo-page-updated-not-a-token")).toBe(false);
  });

  it("refuses an id it could never replace", () => {
    expect(() => pageUpdatedToken("p1", "iso")).toThrow("not a lowercase UUID");
    expect(() => pageUpdatedToken("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", "iso")).toThrow(
      "not a lowercase UUID",
    );
  });

  it("puts each page's date in the form the template asked for", () => {
    const dates: Record<string, string> = {
      [P1]: "2026-12-02T08:38:58.388Z",
      [P2]: "2026-11-12T10:00:00.000Z",
    };
    const out = setPageUpdatedDates(html, (id) => dates[id] as string, makeDateFormatter("de"));
    expect(out).toBe(
      '<time datetime="2026-12-02T08:38:58.388Z">Stand: 2. Dezember 2026</time><li>12. November 2026</li>',
    );
    expect(hasPageUpdatedToken(out)).toBe(false);
  });

  it("never lets a token through: a page the caller cannot date fails", () => {
    expect(() =>
      setPageUpdatedDates(
        html,
        () => {
          throw new Error("undated");
        },
        makeDateFormatter("en"),
      ),
    ).toThrow("undated");
  });

  it("escapes what a date format returns", () => {
    const out = setPageUpdatedDates(
      pageUpdatedToken(P1, "formatted"),
      () => "2026-12-02T00:00:00.000Z",
      () => `<b>"x"</b>`,
    );
    expect(out).toBe("&lt;b&gt;&quot;x&quot;&lt;/b&gt;");
  });
});
