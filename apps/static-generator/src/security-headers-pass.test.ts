// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { composeSiteHeaders, DEFAULT_SITE_SECURITY_POLICY } from "@caelo-cms/shared";
import { PageScripts, pageScriptPath } from "./page-scripts-pass.js";
import { CspScanner, inlineScriptHash } from "./security-headers-pass.js";

const scan = (html: string) => {
  const scanner = new CspScanner("https://www.example.com");
  scanner.scanPage(html, "/index.html");
  return scanner.facts();
};

describe("CspScanner", () => {
  it("names what a page loads, by kind", () => {
    const facts = scan(`
      <link rel="stylesheet" href="https://css.vendor.com/a.css">
      <link rel="preload" as="font" href="https://fonts.vendor.com/a.woff2">
      <script src="https://js.vendor.com/a.js"></script>
      <img src="https://media.example-cdn.com/a.jpg" srcset="https://img2.vendor.com/a.jpg 1x, /b.jpg 2x">
      <video src="https://video.vendor.com/a.mp4" poster="https://poster.vendor.com/a.jpg">
        <source src="https://source.vendor.com/a.webm">
      </video>
      <picture><source srcset="https://pic.vendor.com/a.webp"></picture>
      <iframe src="https://www.youtube-nocookie.com/embed/x"></iframe>
      <form action="https://forms.vendor.com/post"></form>
      <embed src="https://pdf.vendor.com/a.pdf">
      <img src="/local.jpg"><img src="data:image/png;base64,AAAA">`);
    expect(facts.origins.style).toEqual(["https://css.vendor.com"]);
    expect(facts.origins.font).toEqual(["https://fonts.vendor.com"]);
    expect(facts.origins.script).toEqual(["https://js.vendor.com"]);
    expect(facts.origins.img).toEqual([
      "https://img2.vendor.com",
      "https://media.example-cdn.com",
      "https://pic.vendor.com",
      "https://poster.vendor.com",
    ]);
    expect(facts.origins.media).toEqual(["https://source.vendor.com", "https://video.vendor.com"]);
    expect(facts.origins.frame).toEqual(["https://www.youtube-nocookie.com"]);
    expect(facts.origins.form).toEqual(["https://forms.vendor.com"]);
    expect(facts.objectOrigins).toEqual(["https://pdf.vendor.com"]);
  });

  it("leaves out a host no header may carry: a placeholder, a quote, a directive", () => {
    const facts = scan(`
      <img src="https://{env.SECRET}.example.com/x.png">
      <img src='https://a"b.example.com/x.png'>
      <script src="https://a;script-src.example.com/x.js"></script>
      <img src="https://ok.vendor.com/x.png">`);
    expect(facts.origins.img).toEqual(["https://ok.vendor.com"]);
    expect(facts.origins.script).toBeUndefined();
  });

  it("reads CSS: fonts, imports, backgrounds, style attributes", () => {
    const facts = scan(`
      <style>
        @import url("https://css.vendor.com/x.css");
        @font-face { font-family: X; src: url(https://fonts.vendor.com/x.woff2); }
        .hero { background: url('https://img.vendor.com/hero.jpg'); }
      </style>
      <div style="background-image:url(//img2.vendor.com/a.png)"></div>`);
    expect(facts.origins.style).toEqual(["https://css.vendor.com"]);
    expect(facts.origins.font).toEqual(["https://fonts.vendor.com"]);
    expect(facts.origins.img).toEqual(["https://img.vendor.com", "https://img2.vendor.com"]);
  });

  it("tells font faces from the CSS around them: any case, any spacing, never closed", () => {
    const facts = scan(`
      <style>
        .a { background: url(https://img-a.vendor.com/a.png); }
        @FONT-FACE{src:url(https://fonts-a.vendor.com/a.woff2)}
        .b { background: url(https://img-b.vendor.com/b.png); }
        @font-face
        { src: url("https://fonts-b.vendor.com/b.woff2") }
        .c { background: url(https://img-c.vendor.com/c.png); }
        @font-face { src: url(https://never-closed.vendor.com/c.woff2);
      </style>`);
    expect(facts.origins.font).toEqual([
      "https://fonts-a.vendor.com",
      "https://fonts-b.vendor.com",
    ]);
    // A block with no `}` is no font face, so its URL counts with the rest.
    expect(facts.origins.img).toEqual([
      "https://img-a.vendor.com",
      "https://img-b.vendor.com",
      "https://img-c.vendor.com",
      "https://never-closed.vendor.com",
    ]);
  });

  it("reads a sheet of font faces that are never closed in linear time", () => {
    // A pattern over the whole block reads on to the end of the sheet from
    // each of these 50,000: several seconds, against a few milliseconds.
    const sheet = `${"@font-face{".repeat(50_000)}url(https://img.vendor.com/a.png)`;
    const t0 = performance.now();
    const facts = scan(`<style>${sheet}</style>`);
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(facts.origins.img).toEqual(["https://img.vendor.com"]);
    expect(facts.origins.font).toBeUndefined();
  });

  it("hashes executable inline scripts over their exact text, and no data block", () => {
    const body = "console.log('a < b && \"c\"');\n";
    const facts = scan(
      `<script>${body}</script><script type="application/ld+json">{"a":1}</script>`,
    );
    const expected = createHash("sha256").update(body, "utf8").digest("base64");
    expect(facts.inlineScriptHashes).toEqual([`'sha256-${expected}'`]);
  });

  it("a withheld module's script is hashed as the consent runtime runs it", () => {
    const body = "run('ü')";
    const encoded = Buffer.from(body, "utf8").toString("base64");
    const facts = scan(
      `<template data-caelo-deferred-content><iframe src="https://maps.vendor.com/x"></iframe></template>
       <script type="text/plain" data-caelo-deferred-script="m1" data-caelo-encoding="base64">${encoded}</script>
       <script type="text/plain" data-caelo-deferred-script="m2">plain()</script>`,
    );
    expect(facts.inlineScriptHashes).toEqual(
      [inlineScriptHash(body), inlineScriptHash("plain()")].sort(),
    );
    expect(facts.origins.frame).toEqual(["https://maps.vendor.com"]);
  });

  it("reports what no hash can allow, counted per page", () => {
    const scanner = new CspScanner("https://www.example.com");
    scanner.scanPage('<button onclick="go()">x</button><a href="javascript:go()">y</a>', "/a");
    scanner.scanPage('<button onclick="go()">x</button>', "/b");
    scanner.scanPage('<base href="https://evil.example.org/">', "/c");
    scanner.scanPage(
      '<base href="https://www.example.com/"><script src="data:text/javascript,1"></script>',
      "/d",
    );
    const blockers = scanner.facts().blockers;
    expect(blockers.find((b) => b.kind === "inline-handler")).toEqual({
      kind: "inline-handler",
      detail: "onclick",
      pages: ["/a", "/b"],
      pageCount: 2,
    });
    expect(blockers.map((b) => b.kind).sort()).toEqual([
      "data-script",
      "foreign-base",
      "inline-handler",
      "javascript-url",
    ]);
  });

  it("leaves custom elements' on-attributes and `once` alone", () => {
    expect(scan('<my-widget onready="x"></my-widget><div once="1"></div>').blockers).toEqual([]);
  });

  it("takes in what plugins say their client code reaches", () => {
    const scanner = new CspScanner("https://www.example.com");
    scanner.addPlugin("consent-manager", {
      origins: { script: ["https://*.googletagmanager.com"] },
      inlineScripts: ["gtag()"],
    });
    const facts = scanner.facts();
    expect(facts.origins.script).toEqual(["https://*.googletagmanager.com"]);
    expect(facts.inlineScriptHashes).toEqual([inlineScriptHash("gtag()")]);
    expect(facts.plugins).toEqual([
      { slug: "consent-manager", origins: ["https://*.googletagmanager.com"], inlineScripts: 1 },
    ]);
  });

  it("a same-origin object is 'self', and a data block's src widens no script-src", () => {
    const facts = scan(`
      <object data="/media/doc.pdf"></object>
      <script type="application/ld+json" src="https://data.vendor.com/a.json"></script>
      <script type="importmap" src="https://map.vendor.com/m.json"></script>`);
    expect(facts.objectOrigins).toEqual(["'self'"]);
    expect(facts.origins.script).toBeUndefined();
  });

  it("the policy of a 50,000-page-style site stays in budget: no per-page hash", async () => {
    const written = new Map<string, string>();
    const scripts = new PageScripts(async (path, body) => {
      written.set(path, body);
    });
    const scanner = new CspScanner("https://www.example.com");
    // Distinct module sets, as a site with many templates has them.
    const pages = Array.from({ length: 500 }, (_, i) => ({
      html: `<body><script defer data-source="modules">run(${i})</script></body>`,
    }));
    await scripts.externalize(pages);
    for (const p of pages) scanner.scanPage(p.html, "/p");
    const set = composeSiteHeaders(DEFAULT_SITE_SECURITY_POLICY, scanner.facts());
    expect(set.facts.inlineScriptHashes).toEqual([]);
    expect(set.cspCut).toBe(false);
    expect(written.size).toBe(500);
  });
});

describe("CspScanner — pages merged in any order", () => {
  it("gives the same facts whatever order the pages' facts are merged in, past every cap too", () => {
    // More blockers and origin-bound scripts than the scanner keeps, spread
    // over pages, so what it keeps past the caps must not depend on order.
    const pages = Array.from({ length: 120 }, (_, i) => ({
      path: `/p/${String(i).padStart(3, "0")}`,
      facts: {
        o: { img: [`https://cdn${i % 7}.example`] },
        obj: [],
        h: [`sha256-${i % 13}`],
        ob: [`fetch("https://www.example.com/api/${i}")`],
        b: [
          { k: "inline-handler" as const, d: `on${i % 60}` },
          { k: "javascript-url" as const, d: `javascript:${i % 3}` },
        ],
      },
    }));
    const merged = (order: typeof pages) => {
      const scanner = new CspScanner("https://www.example.com");
      for (const p of order) scanner.mergePage(p.facts, p.path);
      return scanner.facts();
    };
    const forward = merged(pages);
    const reversed = merged([...pages].reverse());
    const shuffled = merged(
      [...pages].sort((a, b) => (a.facts.ob[0] ?? "").localeCompare(b.facts.ob[0] ?? "") * -1),
    );
    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
    expect(forward.blockers).toHaveLength(50);
    expect(forward.originBoundScripts).toHaveLength(50);
    // Each blocker names its first pages by path.
    for (const b of forward.blockers) expect(b.pages).toEqual([...b.pages].sort());

    // Epic #1872 — the same pages taken in as partials of parts of the
    // site (a segment each), the parts in any order: the same facts.
    const byParts = (parts: number, reverse: boolean) => {
      const partials = Array.from({ length: parts }, (_, at) => {
        const part = new CspScanner("https://www.example.com");
        const mine = pages.filter((_p, i) => i % parts === at);
        for (const p of reverse ? [...mine].reverse() : mine) part.mergePage(p.facts, p.path);
        // A partial is data: it goes through JSON in the store.
        return JSON.parse(JSON.stringify(part.partial())) as ReturnType<CspScanner["partial"]>;
      });
      const scanner = new CspScanner("https://www.example.com");
      for (const partial of reverse ? partials.reverse() : partials) scanner.mergePartial(partial);
      return scanner.facts();
    };
    expect(byParts(7, false)).toEqual(forward);
    expect(byParts(16, true)).toEqual(forward);
    expect(byParts(1, false)).toEqual(forward);
  });

  it("counts a blocker once per page however often the page shows it", () => {
    const scanner = new CspScanner("https://www.example.com");
    scanner.scanPage('<a onclick="a()">1</a><b onclick="b()">2</b>', "/a/index.html");
    scanner.scanPage('<a onclick="c()">3</a>', "/b/index.html");
    const [b] = scanner.facts().blockers;
    expect(b?.pageCount).toBe(2);
    expect(b?.pages).toEqual(["/a/index.html", "/b/index.html"]);
  });
});

describe("PageScripts", () => {
  it("moves the page script into a content-hashed file, each body once", async () => {
    const written = new Map<string, string>();
    const scripts = new PageScripts(async (path, body) => {
      written.set(path, body);
    });
    const body = "a();";
    const pages = [
      { html: `<p></p><script defer data-source="modules">${body}</script></body>` },
      { html: `<script defer data-source="modules">${body}</script>` },
    ];
    await scripts.externalize(pages);
    await scripts.externalize([{ html: `<script defer data-source="modules">${body}</script>` }]);
    const path = pageScriptPath(body);
    expect(path).toMatch(/^_assets\/page-script\.[0-9a-f]{16}\.js$/);
    expect(pages[0]?.html).toBe(
      `<p></p><script defer data-source="modules" src="/${path}"></script></body>`,
    );
    expect([...written]).toEqual([[path, body]]);
    expect(scripts.fileCount).toBe(1);
  });

  it("replaces the data: form too, which a CSP would refuse", async () => {
    const written = new Map<string, string>();
    const scripts = new PageScripts(async (path, body) => {
      written.set(path, body);
    });
    const body = 'x("</script>")';
    const encoded = Buffer.from(body, "utf8").toString("base64");
    const pages = [
      {
        html: `<script defer data-source="modules" src="data:text/javascript;base64,${encoded}"></script>`,
      },
    ];
    await scripts.externalize(pages);
    expect(pages[0]?.html).toBe(
      `<script defer data-source="modules" src="/${pageScriptPath(body)}"></script>`,
    );
    expect(written.get(pageScriptPath(body))).toBe(body);
  });

  it("leaves a plugin's script and a parked module script alone", async () => {
    const scripts = new PageScripts(async () => {});
    const html =
      '<script defer src="/_caelo/plugin/a/b.js"></script><script type="text/plain" data-caelo-deferred-script="m">x</script>';
    const pages = [{ html }];
    await scripts.externalize(pages);
    expect(pages[0]?.html).toBe(html);
  });
});
