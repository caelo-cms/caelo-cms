// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the facts the `quality:facts` consumer takes in the shard
 * are the facts an audit takes that reads the same page from staging.
 *
 * The audit reads module code through `modules.list` (stored references
 * shown as paths) and list types through `list_types.list`; the shard has
 * the stored definition and the bundle's list types. Both sides must hand
 * the facts steps the same template and the same field names, or a page's
 * facts differ where nobody looks: a module whose template links a page by
 * reference, a list field whose entries carry the list type's keys, the
 * 404 page, both URL styles.
 */

import { describe, expect, it } from "bun:test";
import { CAELO_VERSION } from "@caelo-cms/shared";
import type {
  ConsumerContext,
  ModuleDefinition,
  RenderedPage,
  SiteSegment,
} from "@caelo-cms/static-generator/shard";
import { fileHash } from "@caelo-cms/static-generator/shard";
import type { StagedPage } from "../../checks/check.js";
import { CORE_FACTS_SHARED } from "../../checks/core-facts.js";
import { joinFacts } from "../../checks/page-facts-parts.js";
import { AUDIT_FACTS_EPOCH, auditPagesOf } from "../../checks/page-facts-pipeline.js";
import { createCoreCheckRegistry } from "../../checks/registry.js";
import {
  entryKeysOfListType,
  moduleFieldNames,
  prepareStructure,
  type StructureModule,
} from "../../checks/structure-analysis.js";
import { stagedUrlOfPage } from "../../staged-url.js";
import { decodeChunkFacts, STAGE_FACTS_CONSUMER } from "../chunk-facts.js";
import { chunkFactsOf, factsConsumer, stageFactsStamp, stageFactsVersion } from "../consumer.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ABOUT = id(2);
const MENU_MODULE = id(50);
const CARDS_MODULE = id(51);
const GONE_MODULE = id(52);
const LIST_ITEM = `${id(70)}/${id(71)}`;

/** The list type a module's `list` field names, as the bundle and `list_types.list` carry it. */
const MENU_TYPE = {
  slug: "menu",
  name: "Menu",
  purpose: "Navigation",
  role: "navigation",
  root: { allow: ["entry"] },
  nodes: {
    entry: {
      label: "Entry",
      fields: [
        { name: "label", type: "text" },
        { name: "link", type: "link" },
        { name: "style", type: "select", options: ["plain", "button"] },
      ],
      children: { name: "sub", allow: ["entry"] },
    },
  },
};

/** The modules as stored: a template that links a page by reference, a list field, free markup. */
const STORED: readonly {
  id: string;
  html: string;
  fields: { name: string; kind: string; listType?: string }[];
}[] = [
  {
    id: MENU_MODULE,
    html: `<nav class="menu"><a class="home" href="caelo:page/${ABOUT}">About</a><ul>{{#entries}}<li><a href="{{link}}">{{label}}</a>{{#sub}}<a href="{{link}}">{{label}}</a>{{/sub}}</li>{{/entries}}</ul></nav>`,
    fields: [{ name: "entries", kind: "list", listType: "menu" }],
  },
  {
    id: CARDS_MODULE,
    html: '<section class="cards"><h2>{{title}}</h2>{{body}}</section>',
    fields: [
      { name: "title", kind: "text" },
      { name: "body", kind: "richtext" },
    ],
  },
];

const definitionOf = (m: (typeof STORED)[number]): ModuleDefinition => ({
  moduleId: m.id,
  version: "1",
  slug: `m-${m.id.slice(-2)}`,
  displayName: `Module ${m.id.slice(-2)}`,
  html: m.html,
  css: "",
  js: "",
  fieldsJson: JSON.stringify(m.fields),
  fields: undefined,
  updatedAt: 0,
});

/** The same modules as the audit's sources hand them out: `modules.list` shows a reference as its path. */
const entryKeys = new Map([["menu", entryKeysOfListType(MENU_TYPE)]]);
const AS_LISTED: StructureModule[] = STORED.map((m) => ({
  id: m.id,
  slug: `m-${m.id.slice(-2)}`,
  displayName: `Module ${m.id.slice(-2)}`,
  html: m.html.replace(`caelo:page/${ABOUT}`, "/about"),
  js: "",
  css: "",
  kind: "content",
  defaultModuleIds: [],
  ...moduleFieldNames(m.fields, entryKeys),
}));

/** The page script two of the pages name: a file of the batch that no page owns. */
const SCRIPT = "_assets/page-script.0123456789abcdef.js";
const SCRIPT_TEXT = "document.querySelector('.menu').hidden = false;";
const SHARED_FILES = new Map([[SCRIPT, SCRIPT_TEXT]]);
const SCRIPT_TAG = `<script defer data-source="modules" src="/${SCRIPT}"></script>`;

const card = (title: string) =>
  `<div class="card"><div class="card-body"><h3>${title}</h3><p>Text of ${title}.</p></div><span class="tag">new</span></div>`;

/** A page as both sides get it: the menu (a shared list's entries), cards with free markup, JSON-LD. */
const pageHtml = (title: string, extra = "") =>
  `<!doctype html><html lang="en"><head><title>${title}</title><link rel="canonical" href="https://example.test/${title}"><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebPage","@id":"https://example.test/${title}"}]}</script></head><body><header><nav class="menu" data-caelo-module-id="${MENU_MODULE}"><a class="home" href="/about">About</a><ul><li data-caelo-list-item="${LIST_ITEM}"><a href="/pricing">Pricing</a><a href="/pricing/teams">Teams</a></li></ul></nav></header><main><section class="cards" data-caelo-module-id="${CARDS_MODULE}"><h2>${title}</h2>${card("Alpha")}${card("Beta")}<p><a href="/about">About</a> <a href="/pricing">Pricing</a> <a href="/nothing">Gone</a> <img src="/_assets/a.png" alt=""></p></section><div data-caelo-module-id="${GONE_MODULE}"><p>No module has this id.</p></div>${extra}</main></body></html>`;

const PAGES = [
  { pageId: id(1), path: "/", html: pageHtml("home", SCRIPT_TAG) },
  {
    pageId: ABOUT,
    path: "/about",
    html: pageHtml("about", `<a href="team">relative</a>${SCRIPT_TAG}`),
  },
  { pageId: id(3), path: "/lost", html: pageHtml("lost") },
];
const NOT_FOUND = id(3);

function contextOf(style: "directory" | "no-extension"): ConsumerContext {
  const site = {
    target: { pageUrlStyle: style },
    notFoundPageId: NOT_FOUND,
    listTypes: [{ id: id(90), def: MENU_TYPE }],
  } as unknown as SiteSegment;
  const definitions = new Map(STORED.map((m) => [m.id, definitionOf(m)]));
  return {
    targets: {
      page: (pageId) =>
        pageId === ABOUT
          ? { id: ABOUT, path: "/about", status: "published", title: "About" }
          : undefined,
      media: () => undefined,
    },
    env: "staging",
    site,
    module: (moduleId) => definitions.get(moduleId),
    sharedFile: (relPath) => SHARED_FILES.get(relPath),
  } as ConsumerContext;
}

const rendered = (p: (typeof PAGES)[number]): RenderedPage =>
  ({
    pageId: p.pageId,
    path: p.path,
    title: p.path,
    files: [
      { relPath: "x", html: p.html, followUp: false, hash: fileHash(Buffer.from(p.html, "utf8")) },
    ],
    entries: {},
    extracted: { links: [], failures: [], keys: [] },
  }) as unknown as RenderedPage;

const never = async (): Promise<never> => {
  throw new Error("not read by a facts step");
};

/** The facts an audit takes that reads the pages from its staged origin. */
async function auditFacts(style: "directory" | "no-extension") {
  const checks = createCoreCheckRegistry({
    structure: { modules: async () => AS_LISTED, layouts: never, pageIndex: never },
    links: {
      modules: never,
      layouts: never,
      redirects: never,
      siteUrls: never,
      reportedDraftLinks: never,
      neverLivePageIds: never,
    },
    references: { issues: never },
    render: { failures: never },
    moduleContract: { copies: never },
  })
    .findingChecks()
    .map((c) => c.check);
  const staged: StagedPage[] = PAGES.map((p) => ({
    pageId: p.pageId,
    path: p.path,
    url: stagedUrlOfPage(
      "http://127.0.0.1:41234",
      { currentPath: p.path, isNotFoundPage: p.pageId === NOT_FOUND },
      style,
    ),
    html: p.html,
    ...(p.pageId === NOT_FOUND ? { notFoundPage: true as const } : {}),
  }));
  return new Map((await auditPagesOf(checks, staged)).map((p) => [p.pageId, p.facts]));
}

/** The facts the consumer attaches, joined back per page. */
function consumerFacts(style: "directory" | "no-extension") {
  const { header, body } = decodeChunkFacts(chunkFactsOf(PAGES.map(rendered), contextOf(style)));
  const parts = new Map(Object.entries(body.parts));
  return {
    header,
    body,
    facts: new Map(
      Object.entries(body.pages).map(([pageId, kept]) => [
        pageId,
        joinFacts(kept.facts, parts, CORE_FACTS_SHARED),
      ]),
    ),
  };
}

describe("#1872 — the facts taken in the shard", () => {
  for (const style of ["directory", "no-extension"] as const) {
    it(`equal the facts an audit takes that reads the pages (${style} URLs)`, async () => {
      const fromAudit = await auditFacts(style);
      const fromShard = consumerFacts(style);
      expect([...fromShard.facts.keys()].sort()).toEqual([...fromAudit.keys()].sort());
      for (const [pageId, facts] of fromAudit) {
        // JSON on both sides: kept facts come back through JSON.
        expect({ pageId, facts: JSON.parse(JSON.stringify(fromShard.facts.get(pageId))) }).toEqual({
          pageId,
          facts: JSON.parse(JSON.stringify(facts)),
        });
      }
    });
  }

  it("read each module's template as the audit reads it: a stored reference as its path", () => {
    // The digest a page notes of a module is the digest of the template
    // and field names its facts read. The audit's is taken of what
    // `modules.list` hands out; the shard's must be the same, also for the
    // module whose template links a page by reference.
    const audit = prepareStructure(AS_LISTED).digests;
    const { body, facts } = consumerFacts("directory");
    for (const moduleId of [MENU_MODULE, CARDS_MODULE]) {
      expect(body.pages[id(1)]?.deps[`structure/module:${moduleId}`]).toBe(
        audit.get(moduleId) as string,
      );
    }
    // A root whose module is gone has no known template.
    const structure = facts.get(id(1))?.structure as {
      roots: { moduleId: string; known?: unknown }[];
    };
    expect(structure.roots.find((r) => r.moduleId === GONE_MODULE)?.known).toBeUndefined();
    expect(structure.roots.find((r) => r.moduleId === MENU_MODULE)?.known).toBeDefined();
  });

  it("names each page's address, file hash and noted templates, and what took the facts", () => {
    const { header, body } = consumerFacts("directory");
    expect(header.pages).toEqual(PAGES.map((p) => p.pageId));
    expect(header.taken).toEqual(stageFactsStamp());
    expect(body.pages[id(1)]).toMatchObject({ path: "/", urlPath: "/", notFound: false });
    expect(body.pages[ABOUT]).toMatchObject({ path: "/about", urlPath: "/about/" });
    expect(body.pages[NOT_FOUND]).toMatchObject({
      path: "/lost",
      urlPath: "/404.html",
      notFound: true,
    });
    for (const p of PAGES) {
      expect(body.pages[p.pageId]?.hash).toBe(fileHash(Buffer.from(p.html, "utf8")));
    }
    expect(Object.keys(body.pages[id(1)]?.deps ?? {}).sort()).toEqual(
      [CARDS_MODULE, GONE_MODULE, MENU_MODULE].map((m) => `structure/module:${m}`).sort(),
    );
    // A module that is gone noted "" (its template is unknown).
    expect(body.pages[id(1)]?.deps[`structure/module:${GONE_MODULE}`]).toBe("");
    expect(consumerFacts("no-extension").body.pages[ABOUT]?.urlPath).toBe("/about");
  });

  it("keeps the chrome's facts once for the chunk", () => {
    const { body } = consumerFacts("directory");
    const refs = Object.values(body.pages).map(
      (p) => (p.facts.links as { links: { $parts: string[] } }).links.$parts,
    );
    // Every page carries the menu's links as the same part.
    const shared = refs.reduce((a, b) => a.filter((d) => b.includes(d)));
    expect(shared.length).toBeGreaterThan(0);
    for (const digest of shared) expect(body.parts[digest]).toBeDefined();
  });

  it("carries the module script its pages name, once, by the path they name it", () => {
    const { body } = consumerFacts("directory");
    expect(body.scripts).toEqual({ [`/${SCRIPT}`]: SCRIPT_TEXT });
    // A batch whose pages name no script file carries none.
    const none = decodeChunkFacts(
      chunkFactsOf([rendered(PAGES[2] as (typeof PAGES)[number])], contextOf("directory")),
    );
    expect(none.body.scripts).toBeUndefined();
  });

  it("names a failed step with its page and leaves that check out of the page's facts", () => {
    const whole = contextOf("directory");
    // The structure step throws when it asks for the cards module.
    const throwing: ConsumerContext = {
      ...whole,
      module: (moduleId) => {
        if (moduleId === CARDS_MODULE) throw new Error("no definition");
        return whole.module(moduleId);
      },
    };
    const { body } = decodeChunkFacts(chunkFactsOf(PAGES.map(rendered), throwing));
    for (const kept of Object.values(body.pages)) {
      expect(kept.failed).toEqual({ structure: "no definition" });
      expect(Object.keys(kept.facts).sort()).toEqual(["links", "structured-data"]);
    }
  });
});

describe("#1872 — the consumer", () => {
  it("attaches and answers no finding", async () => {
    expect(factsConsumer.name).toBe(STAGE_FACTS_CONSUMER);
    expect(factsConsumer.attaches).toBe(true);
    const out = await factsConsumer.consume(PAGES.map(rendered), contextOf("directory"));
    expect(out.findings).toEqual([]);
    expect(out.attachment).toBeInstanceOf(Uint8Array);
  });

  it("has a version another process computes alike from the source", async () => {
    const version = stageFactsVersion();
    expect(factsConsumer.version).toBe(version);
    // Typed `string`: a release commit stamps CAELO_VERSION with its own literal.
    const unreleased: string = "0.0.0";
    if (CAELO_VERSION === unreleased) {
      // Off a release tag: the epoch, the release and a digest of the facts code.
      expect(version).toMatch(/^\d+\/0\.0\.0\/[0-9a-f]{24}$/);
    } else {
      // On a release commit (a release candidate too): the epoch and the release.
      expect(version).toBe(`${AUDIT_FACTS_EPOCH}/${CAELO_VERSION}`);
    }
    const child = Bun.spawnSync([
      "bun",
      "-e",
      `import { stageFactsVersion } from ${JSON.stringify(new URL("../consumer.ts", import.meta.url).pathname)}; process.stdout.write(stageFactsVersion());`,
    ]);
    expect(child.stdout.toString()).toBe(version);
  }, 120_000);
});
