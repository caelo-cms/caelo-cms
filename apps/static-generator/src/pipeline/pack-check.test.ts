// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a pack writes only the files the plan gives its chunk's
 * pages (pack-check.ts). Each case is one way a shard that is not to be
 * trusted could reach beyond its pages: another chunk's page, a site file,
 * a file the build keeps for itself, a script under another's name.
 */

import { describe, expect, it } from "bun:test";
import { pageScriptPath } from "../page-scripts-pass.js";
import type { PackIndex } from "./formats.js";
import {
  MAX_FILES_PER_PAGE,
  type PackPathRules,
  type PlannedPackPage,
  packPathIssues,
  pageScriptNameFits,
} from "./pack-check.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const NF = "00000000-0000-4000-8000-0000000000ff";
const SCRIPT = pageScriptPath("console.log(1)");

const planned = new Map<string, PlannedPackPage>([
  [A, { pageId: A, currentPath: "/blog" }],
  [NF, { pageId: NF, currentPath: "/not-found" }],
]);

/** Every published page's file: the chunk's own and one in another chunk. */
const pageFiles = new Set([
  "blog/index.html",
  "404.html",
  "about/index.html",
  "blog/page/3/index.html",
]);

const directory: PackPathRules = {
  pageUrlStyle: "directory",
  notFoundPageId: NF,
  isPageFile: (p) => pageFiles.has(p),
};

type Files = { path: string; contentType?: string }[];

/** A pack of the chunk's two pages; `blog` has the files given. */
function packOf(
  blogFiles: Files,
  shared: Files = [],
  entries: Record<string, unknown> = {},
): PackIndex {
  const file = (f: { path: string; contentType?: string }) => ({ start: 0, length: 0, ...f });
  const page = (pageId: string, path: string, files: Files, extra: Record<string, unknown>) => ({
    pageId,
    files: files.map(file),
    entries: {
      path,
      outputPath: files[0]?.path,
      ...(files.length > 1 ? { followUps: files.slice(1).map((f) => f.path) } : {}),
      scripts: shared.map((f) => f.path),
      ...extra,
    },
    reads: { keys: [], held: [], pageSets: null, clock: false },
    references: { pages: [], media: [] },
    findings: [],
  });
  return {
    v: 1,
    runId: "00000000-0000-4000-8000-000000000001",
    chunk: 0,
    shared: shared.map(file),
    pages: [
      page(A, "/blog", blogFiles, entries),
      page(NF, "/not-found", [{ path: "404.html" }], { scripts: [] }),
    ],
  } as unknown as PackIndex;
}

describe("#1872 — a pack writes only its pages' planned files", () => {
  it("passes the files the render writes: page 1, its follow-up pages, the 404 page, a page script", () => {
    const pack = packOf(
      [{ path: "blog/index.html" }, { path: "blog/page/2/index.html" }],
      [{ path: SCRIPT }],
    );
    expect(packPathIssues(pack, planned, directory)).toEqual([]);
  });

  it("passes page files without an extension with the content type the render gives them", () => {
    const rules: PackPathRules = { ...directory, pageUrlStyle: "no-extension" };
    const pack = packOf([
      { path: "blog", contentType: "text/html; charset=utf-8" },
      { path: "blog/page/2", contentType: "text/html; charset=utf-8" },
    ]);
    expect(packPathIssues(pack, planned, rules)).toEqual([]);
  });

  it("refuses a page of another chunk (its file would be served, its record would say it is not)", () => {
    const issues = packPathIssues(packOf([{ path: "about/index.html" }]), planned, directory);
    expect(issues.join()).toContain(
      "writes about/index.html where its file blog/index.html belongs",
    );
  });

  it("refuses another page's file as a follow-up page and as a script", () => {
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }, { path: "about/index.html" }]),
        planned,
        directory,
      ).join(),
    ).toContain("where its file blog/page/2/index.html belongs");
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }], [{ path: "about/index.html" }]),
        planned,
        directory,
      ).join(),
    ).toContain("about/index.html is no page script");
  });

  it("refuses a follow-up page that is a published page's file", () => {
    const pack = packOf([
      { path: "blog/index.html" },
      { path: "blog/page/2/index.html" },
      { path: "blog/page/3/index.html" },
    ]);
    expect(packPathIssues(pack, planned, directory).join()).toContain(
      "follow-up page 3 of /blog writes another page's blog/page/3/index.html",
    );
  });

  it.each([
    "_redirects",
    "_headers",
    "robots.txt",
    "_content-types.json",
    "routing-manifest.json",
    "_static-files.json",
    "_security-headers.json",
    "sitemap.xml",
    "cdn_manifest.json",
    "_caelo-asset-references.json",
  ])("refuses the site's or the build's own %s, as a page file and as a script", (name) => {
    expect(packPathIssues(packOf([{ path: name }]), planned, directory)).not.toEqual([]);
    expect(
      packPathIssues(packOf([{ path: "blog/index.html" }], [{ path: name }]), planned, directory),
    ).not.toEqual([]);
    expect(
      packPathIssues(packOf([{ path: "blog/index.html" }, { path: name }]), planned, directory),
    ).not.toEqual([]);
  });

  it("refuses a page planned at the build's own file in the no-extension style", () => {
    const rules: PackPathRules = { ...directory, pageUrlStyle: "no-extension" };
    const plan = new Map([[A, { pageId: A, currentPath: "/_caelo-asset-references.json" }]]);
    const pack = packOf([{ path: "_caelo-asset-references.json" }]);
    (pack.pages as unknown[]).pop();
    (pack.pages[0]?.entries as { path: string }).path = "/_caelo-asset-references.json";
    expect(packPathIssues(pack, plan, rules).join()).toContain("the build's own");
  });

  it("refuses a content type the render does not give", () => {
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html", contentType: "application/javascript" }]),
        planned,
        directory,
      ).join(),
    ).toContain("names the content type application/javascript");
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }], [{ path: SCRIPT, contentType: "text/html" }]),
        planned,
        directory,
      ).join(),
    ).toContain("is no page script");
  });

  it("refuses entries that name other files than the page writes", () => {
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }], [], { outputPath: "about/index.html" }),
        planned,
        directory,
      ).join(),
    ).toContain("the entries of page /blog name other files");
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }], [], { followUps: ["blog/page/2/index.html"] }),
        planned,
        directory,
      ).join(),
    ).toContain("the entries of page /blog name other files");
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }], [], { path: "/about" }),
        planned,
        directory,
      ).join(),
    ).toContain("the entries of page /blog name other files");
  });

  it("refuses a script no page of the chunk names, and a path twice", () => {
    const pack = packOf([{ path: "blog/index.html" }], [{ path: SCRIPT }], { scripts: [] });
    expect(packPathIssues(pack, planned, directory).join()).toContain("is named by no page");
    expect(
      packPathIssues(
        packOf([{ path: "blog/index.html" }], [{ path: SCRIPT }, { path: SCRIPT }]),
        planned,
        directory,
      ).join(),
    ).toContain("is in the pack twice");
  });

  it("refuses a page with no file or more than the cap", () => {
    expect(packPathIssues(packOf([]), planned, directory).join()).toContain("has 0 files");
    const many = Array.from({ length: MAX_FILES_PER_PAGE + 1 }, (_, i) => ({
      path: i === 0 ? "blog/index.html" : `blog/page/${i + 1}/index.html`,
    }));
    expect(packPathIssues(packOf(many), planned, directory).join()).toContain(
      `has ${MAX_FILES_PER_PAGE + 1} files`,
    );
  });

  it("a page script's name holds its bytes: other bytes under the name are refused", () => {
    expect(pageScriptNameFits(SCRIPT, Buffer.from("console.log(1)"))).toBe(true);
    expect(pageScriptNameFits(SCRIPT, Buffer.from("fetch('https://evil.example')"))).toBe(false);
    // Bytes that are not UTF-8 never fit a name made of text.
    expect(pageScriptNameFits(SCRIPT, Buffer.from([0x63, 0xff, 0xfe]))).toBe(false);
  });
});
