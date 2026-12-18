// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { decodePages, decodeVerdicts, encodePages, encodeVerdicts } from "./bundle.js";
import type { PageFaceRow } from "./site-inputs.js";

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function page(n: number, over: Partial<PageFaceRow> = {}): PageFaceRow {
  return {
    id: id(n),
    title: `Page ${n}`,
    shortTitle: `P${n}`,
    parentId: null,
    pageTypeId: id(900),
    properties: {},
    terms: [],
    firstPublishedAt: "2026-12-14T01:10:32.331Z",
    updatedAt: "2026-12-14T11:17:32.331Z",
    published: true,
    path: `/page-${n}`,
    status: "published",
    seo: { md: `About page ${n}`, og: null },
    canonical: null,
    noindex: false,
    live: null,
    ...over,
  };
}

describe("the bundle's pages", () => {
  it("come back from their two segments as they went in", () => {
    const pages: PageFaceRow[] = [
      page(1),
      page(2, {
        parentId: id(1),
        pageTypeId: id(901),
        terms: [`caelo:term/${id(70)}/${id(71)}`, `caelo:term/${id(70)}/${id(72)}`],
        properties: { colour: "red", nested: { n: [1, 2] } },
      }),
      // A draft with no SEO row, a parent outside the table, dates that are no instants.
      page(3, {
        published: false,
        status: "draft",
        seo: null,
        parentId: id(999),
        firstPublishedAt: null,
        updatedAt: "",
        terms: [`caelo:term/${id(70)}/${id(72)}`],
      }),
      page(4, {
        canonical: "https://elsewhere.example/x",
        noindex: true,
        seo: { md: "", og: id(50) },
        live: {
          url: "https://www.example.com/page-4/",
          fingerprint: "abc",
          fingerprintVersion: 2,
          pluginFingerprint: null,
          changedAt: "2026-11-01T00:00:00.000Z",
          liveAt: "2026-11-02T08:30:00.125Z",
        },
      }),
      // A date another clock wrote is kept as its text.
      page(5, { updatedAt: "2026-12-14 11:17:32+00" }),
    ];
    const encoded = encodePages(pages);
    expect(decodePages(encoded.targets, encoded.pages)).toEqual(pages);
  });

  it("the targets segment holds a link's four facts and nothing else", () => {
    const { targets } = encodePages([page(1), page(2, { published: false, status: "draft" })]);
    expect(Buffer.from(targets).toString("utf8")).toBe(
      `["${id(1)}","/page-1",1,"Page 1"]\n["${id(2)}","/page-2",0,"Page 2"]\n`,
    );
  });

  it("refuses segments that do not belong together", () => {
    const a = encodePages([page(1), page(2)]);
    const b = encodePages([page(1)]);
    expect(() => decodePages(a.targets, b.pages)).toThrow();
  });
});

describe("the bundle's verdicts", () => {
  it("keeps the stored runs apart and in order", () => {
    const run = (first: number, count: number) =>
      Buffer.concat(Array.from({ length: count }, (_, i) => Buffer.alloc(32, first + i)));
    const runs = [
      { id: "7", keys: run(1, 3) },
      { id: "9", keys: Buffer.alloc(0) },
      { id: "12", keys: run(40, 1) },
    ];
    const back = decodeVerdicts(encodeVerdicts(runs));
    expect(back.map((r) => Buffer.from(r.keys).toString("hex"))).toEqual(
      runs.map((r) => r.keys.toString("hex")),
    );
    expect(() => decodeVerdicts(encodeVerdicts(runs).subarray(0, 10))).toThrow();
  });
});
