// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedArgs,
  type ContentFeedChromePart,
  contentFeedManifest,
  wholePageFacts,
  withWholePages,
} from "./content-feed.js";
import type { PluginAuditPageFacts } from "./index.js";
import type { PageOutputFacts } from "./page-output.js";

const text = (t: string) => ({ text: t }) as unknown as PageOutputFacts["texts"][number];
const link = (t: string) => ({ text: t }) as unknown as PageOutputFacts["links"][number];
const output = (texts: string[]) =>
  ({
    pageId: "p",
    texts: texts.map(text),
    links: texts.map(link),
    outputHash: "own",
  }) as unknown as PageOutputFacts;
const audit = (texts: string[]) =>
  ({
    pageId: "p",
    title: "T",
    texts: texts.map((t) => ({ text: t })),
    links: [],
    headings: texts.map((t) => ({ level: 2, text: t })),
    images: [],
  }) as unknown as PluginAuditPageFacts;
const part = (hash: string, t: string): ContentFeedChromePart => ({
  hash,
  output: { texts: [text(t)], links: [link(t)] },
  audit: {
    texts: [{ text: t }],
    links: [],
    headings: [{ level: 2, text: t }],
    images: [],
  } as unknown as NonNullable<ContentFeedChromePart["audit"]>,
});

describe("wholePageFacts (S3, #1876)", () => {
  const chrome = { h: part("h", "Header"), f: part("f", "Footer") };
  const page = {
    pageId: "p",
    output: output(["Body"]),
    audit: audit(["Body"]),
    chrome: { before: ["h"], after: ["f"] },
  };

  it("puts the parts back around the page's own facts, in order", () => {
    const whole = wholePageFacts(page, chrome);
    expect(whole.output?.texts.map((t) => t.text)).toEqual(["Header", "Body", "Footer"]);
    expect(whole.output?.links.map((l) => l.text)).toEqual(["Header", "Body", "Footer"]);
    expect(whole.audit?.headings.map((h) => h.text)).toEqual(["Header", "Body", "Footer"]);
    // Page-wide facts are the page's own.
    expect(whole.audit?.title).toBe("T");
  });

  it("gives the whole page a digest of its own facts and its parts (review of #1952, N2)", () => {
    expect(wholePageFacts(page, chrome).output?.outputHash).toBe("h.own.f");
    const otherFooter = { ...page, chrome: { before: ["h"], after: ["h"] } };
    expect(wholePageFacts(otherFooter, chrome).output?.outputHash).toBe("h.own.h");
  });

  it("leaves a page without parts as it is", () => {
    const own = { pageId: "p", output: output(["Body"]) };
    expect(wholePageFacts(own, {}).output).toBe(own.output);
  });

  it("fails loudly when the call lacks a part the page names", () => {
    expect(() => wholePageFacts(page, { h: chrome.h })).toThrow(/does not carry/);
  });

  it("rebuilds every page of a call, its more pages too", () => {
    const args = {
      pages: [page],
      more: { pages: [page], ownRows: {} },
      chrome,
    } as unknown as ContentFeedArgs;
    const whole = withWholePages(args);
    expect(whole.pages[0]?.output?.texts.length).toBe(3);
    expect(whole.more?.pages[0]?.audit?.headings.length).toBe(3);
  });
});

describe("the chrome declaration", () => {
  const sub = (s: Record<string, unknown>) =>
    contentFeedManifest.safeParse({ operation: "feed", subscriptions: [s] });

  it("is taken on staged pages with output or audit", () => {
    expect(
      sub({ name: "p", feed: "stage", items: "pages", details: ["output"], chrome: "items" })
        .success,
    ).toBe(true);
  });

  it("is refused where no page facts come", () => {
    const r = sub({
      name: "p",
      feed: "stage",
      items: "pages",
      details: ["settings"],
      chrome: "pages",
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("chrome says how");
  });
});
