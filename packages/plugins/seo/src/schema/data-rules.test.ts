// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type {
  PageOutputFacts,
  PluginAuditPageFacts,
  PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import {
  authorPathsOf,
  graphNodes,
  mainNode,
  pageDataFindings,
  structuredDataAuditRule,
} from "./data-rules.js";
import { mappingOfRow, type SchemaMapping } from "./mapping.js";
import { SCHEMA_TYPES } from "./types.js";

const URL_ = "https://example.com";

function facts(
  path: string,
  graph: unknown[],
  over: Partial<PluginAuditPageFacts> = {},
): PluginAuditPageFacts {
  return {
    pageId: "00000000-0000-4000-8000-000000000001",
    path,
    lang: "en",
    title: "T",
    metaDescription: "D",
    canonical: null,
    robots: null,
    ogLocale: null,
    ogLocaleAlternates: [],
    alternates: [],
    sitemapAlternates: null,
    links: [],
    texts: [],
    headings: [],
    images: [],
    jsonLd: [
      {
        kind: "parsed",
        data: { "@context": "https://schema.org", "@graph": graph },
        moduleId: null,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
      },
    ],
    socialMeta: [],
    truncated: false,
    truncatedFacts: [],
    ...over,
  } as unknown as PluginAuditPageFacts;
}

const heading = (text: string) => ({
  level: 1,
  text,
  moduleId: null,
  listItem: null,
  pluginSlug: null,
  pluginSource: null,
});

const blog: SchemaMapping = {
  pageType: "post",
  schemaType: "BlogPosting",
  roles: { authors: "prop:author" },
};
const personMapping: SchemaMapping = { pageType: "author", schemaType: "ProfilePage", roles: {} };
const overview: SchemaMapping = { pageType: "topic", schemaType: "CollectionPage", roles: {} };

function spec(m: SchemaMapping) {
  const s = SCHEMA_TYPES[m.schemaType];
  if (!s) throw new Error(m.schemaType);
  return s;
}

function rules(f: PluginAuditPageFacts, m: SchemaMapping): string[] {
  return pageDataFindings(f, m, spec(m)).map((x) => x.rule);
}

describe("graph reading", () => {
  it("finds the page's own node by type and @id, not an author's Person", () => {
    const nodes = graphNodes([
      {
        "@graph": [
          { "@type": "Person", "@id": `${URL_}/team/ana#person`, name: "Ana" },
          { "@type": "Person", "@id": `${URL_}/team/bo/#person`, name: "Bo" },
        ],
      },
    ]);
    expect(mainNode(nodes, "Person", "/team/bo")?.name).toBe("Bo");
    expect(mainNode(nodes, "Person", "/blog/x")).toBeNull();
  });
});

describe("article rules", () => {
  const article = (over: Record<string, unknown> = {}) => ({
    "@type": "BlogPosting",
    "@id": `${URL_}/blog/x#article`,
    headline: "Why we test",
    author: [{ "@id": `${URL_}/team/ana#person` }],
    ...over,
  });
  it("passes an article whose headline is its h1 and names an author", () => {
    expect(
      rules(facts("/blog/x", [article()], { headings: [heading("Why we test")] as never }), blog),
    ).toEqual([]);
  });
  it("reads a headline past punctuation at its ends (review #6)", () => {
    const f = facts("/blog/x", [article({ headline: "Why we test?" })], {
      headings: [heading("Why we test")] as never,
    });
    expect(rules(f, blog)).toEqual([]);
  });
  it("finds a name markup split into runs, punctuation where the split put it (second review #1)", () => {
    const run = (text: string) => ({
      text,
      moduleId: null,
      listItem: null,
      pluginSlug: null,
      pluginSource: null,
    });
    const person = (name: string, texts: string[]) =>
      facts("/team/ana", [{ "@type": "Person", "@id": `${URL_}/team/ana#person`, name }], {
        texts: texts.map(run) as never,
      });
    const nameRules = (f: PluginAuditPageFacts) =>
      pageDataFindings(f, personMapping, spec(personMapping))
        .map((x) => x.rule)
        .filter((r) => r === "structured-data-not-visible");
    // <p><strong>Dr.</strong> Anna Berg</p>
    expect(nameRules(person("Dr. Anna Berg", ["Dr.", "Anna Berg"]))).toEqual([]);
    // Anna Berg,&nbsp;PhD: the entity splits the text.
    expect(nameRules(person("Anna Berg, PhD", ["Anna Berg,", "", "PhD"]))).toEqual([]);
    // A name the page does not show stays a finding.
    expect(nameRules(person("Ben Okafor", ["Dr.", "Anna Berg"]))).toEqual([
      "structured-data-not-visible",
    ]);
    // A script without spaces: <b>株式会社</b>トヨタ (third review #1).
    expect(nameRules(person("株式会社トヨタ", ["株式会社", "トヨタ"]))).toEqual([]);
    // Letters written as entities split a word: Jos&eacute; Garc&iacute;a.
    expect(nameRules(person("José García", ["Jos", "é", " Garc", "í", "a"]))).toEqual([]);
    // Still a finding when the page shows neither.
    expect(nameRules(person("株式会社ホンダ", ["株式会社", "トヨタ"]))).toEqual([
      "structured-data-not-visible",
    ]);
    expect(nameRules(person("José Martín", ["Jos", "é", " Garc", "í", "a"]))).toEqual([
      "structured-data-not-visible",
    ]);
  });
  it("never quotes half of a character (review #8)", () => {
    const long = `${"x".repeat(79)}😀😀 end`;
    const found = pageDataFindings(
      facts("/blog/x", [article({ headline: long })], { headings: [heading("Other")] as never }),
      blog,
      spec(blog),
    );
    expect(found[0]?.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
  it("finds a headline the page does not show", () => {
    expect(
      rules(facts("/blog/x", [article()], { headings: [heading("Other")] as never }), blog),
    ).toEqual(["structured-data-not-visible"]);
  });
  it("judges nothing a cut text list does not prove", () => {
    expect(
      rules(facts("/blog/x", [article()], { truncatedFacts: ["texts"] as never }), blog),
    ).toEqual([]);
  });
  it("finds an article without author where the type names authors", () => {
    const f = facts("/blog/x", [article({ author: undefined })], {
      headings: [heading("Why we test")] as never,
    });
    expect(rules(f, blog)).toEqual(["article-author-missing"]);
    expect(rules(f, { ...blog, roles: {} })).toEqual([]);
  });
});

describe("person and overview rules", () => {
  it("finds a person's page without biography, portrait or profile link", () => {
    const f = facts(
      "/team/ana",
      [{ "@type": "Person", "@id": `${URL_}/team/ana#person`, name: "Ana" }],
      {
        headings: [heading("Ana")] as never,
      },
    );
    const found = pageDataFindings(f, personMapping, spec(personMapping));
    expect(found.map((x) => x.rule)).toEqual(["author-page-incomplete"]);
    expect(found[0]?.message).toContain("has no biography, portrait or profile link");
    // A team member's or speaker's page need not be an author's (review #5).
    expect(found[0]?.severity).toBe("warning");
  });
  it("finds a person without a name as missing a required property", () => {
    const f = facts("/team/ana", [
      {
        "@type": "Person",
        "@id": `${URL_}/team/ana#person`,
        description: "Writes.",
        image: "x.jpg",
        sameAs: ["https://example.org/ana"],
      },
    ]);
    expect(rules(f, personMapping)).toEqual(["structured-data-required"]);
  });
  it("finds an overview that lists nothing, and passes one that lists pages", () => {
    const empty = facts("/topics/tea", [
      { "@type": "CollectionPage", "@id": `${URL_}/topics/tea#webpage` },
    ]);
    expect(rules(empty, overview)).toEqual(["overview-empty"]);
    const full = facts("/topics/tea", [
      { "@type": "CollectionPage", "@id": `${URL_}/topics/tea#webpage` },
      {
        "@type": "ItemList",
        "@id": `${URL_}/topics/tea#items`,
        itemListElement: [{ "@type": "ListItem", position: 1, url: `${URL_}/blog/x` }],
      },
    ]);
    expect(rules(full, overview)).toEqual([]);
  });
  it("takes a remote job's jobLocationType for its jobLocation (review #3)", () => {
    const job: SchemaMapping = { pageType: "job", schemaType: "JobPosting", roles: {} };
    const node = (over: Record<string, unknown>) => ({
      "@type": "JobPosting",
      "@id": `${URL_}/jobs/dev#job`,
      title: "Developer",
      description: "Build things.",
      datePosted: "2026-11-01",
      hiringOrganization: { "@id": `${URL_}/#organization` },
      ...over,
    });
    const remote = node({
      jobLocationType: "TELECOMMUTE",
      applicantLocationRequirements: { "@type": "Country", name: "DE" },
    });
    expect(rules(facts("/jobs/dev", [remote]), job)).toEqual([]);
    expect(rules(facts("/jobs/dev", [node({})]), job)).toEqual(["structured-data-required"]);
    // Remote without a country: Google wants the countries applicants may live in (second review #2).
    const nowhere = pageDataFindings(
      facts("/jobs/dev", [node({ jobLocationType: "TELECOMMUTE" })]),
      job,
      spec(job),
    );
    expect(nowhere.map((x) => x.rule)).toEqual(["structured-data-required"]);
    expect(nowhere[0]?.message).toContain("applicantLocationRequirements");
  });
  it("leaves a JSON-LD block that is no JSON to core's check (review #4)", () => {
    const f = facts(
      "/topics/tea",
      [
        { "@type": "CollectionPage", "@id": `${URL_}/topics/tea#webpage` },
        {
          "@type": "ItemList",
          "@id": `${URL_}/topics/tea#items`,
          itemListElement: [{ "@type": "ListItem", position: 1, url: `${URL_}/blog/x` }],
        },
      ],
      {},
    );
    const withBroken = {
      ...f,
      jsonLd: [
        ...f.jsonLd,
        {
          kind: "invalid",
          error: "Unexpected token",
          moduleId: "m",
          listItem: null,
          pluginSlug: null,
          pluginSource: null,
        },
      ],
    } as unknown as PluginAuditPageFacts;
    expect(rules(withBroken, overview)).toEqual([]);
  });
});

describe("the structured data rule family", () => {
  const ARTICLE = "00000000-0000-4000-8000-000000000001";
  const ANA = "00000000-0000-4000-8000-0000000000a1";
  const SITE = {
    pages: [],
    runId: "00000000-0000-4000-8000-0000000000ff",
    pageUrlStyle: "directory" as const,
  };
  const POST_MAPPING = mappingOfRow({
    id: "m1",
    page_type: "post",
    schema_type: "BlogPosting",
    roles: { authors: "prop:author" },
  } as never);
  /** The family with readers over a fixed page index: the author page, noindex or not. */
  const familyWith = (noindexAuthor: boolean) => {
    const asked: string[][] = [];
    const rule = structuredDataAuditRule({
      authorPaths: async () => ["/team/ana"],
      pagesAt: async (_ctx, paths) => {
        asked.push([...paths]);
        return [{ pageId: ANA, path: "/team/ana", indexable: !noindexAuthor }];
      },
    });
    return { rule, asked };
  };
  const ctx = {} as PluginContextTier1;
  const article = facts(
    "/blog/x",
    [
      {
        "@type": "BlogPosting",
        "@id": `${URL_}/blog/x/#article`,
        headline: "Why we test",
        author: { "@id": `${URL_}/team/ana/#person` },
      },
    ],
    { pageId: ARTICLE, headings: [heading("Why we test")] as never },
  );

  it("names a noindex author page once, on that page (the whole-site part)", async () => {
    // The feed keeps the authors each article names; the site part reads them.
    expect(
      authorPathsOf(
        article,
        { pageType: "post", noindex: false },
        new Map([["post", POST_MAPPING]]),
      ),
    ).toEqual(["/team/ana"]);
    const noindex = familyWith(true);
    const found = await noindex.rule.site?.(ctx, SITE);
    expect(found?.map((f) => [f.rule, f.pageId])).toEqual([["author-page-noindex", ANA]]);
    expect(noindex.asked).toEqual([["/team/ana"]]);
    expect(await familyWith(false).rule.site?.(ctx, SITE)).toEqual([]);
  });

  // Pages of the other mapped types, through the family (it decides which
  // pages are judged).
  const familyCtx = (
    rows: { page_type: string; schema_type: string }[],
    info: Record<string, { pageType: string; noindex?: boolean }>,
  ) => ({
    mappings: new Map(
      rows.map(
        (r, i) => [r.page_type, mappingOfRow({ id: `m${i}`, roles: {}, ...r } as never)] as const,
      ),
    ),
    info,
  });
  const TOPIC = "00000000-0000-4000-8000-0000000000c1";
  const emptyTopic = (over: Partial<PluginAuditPageFacts> = {}) =>
    facts("/topics/tea", [{ "@type": "CollectionPage", "@id": `${URL_}/topics/tea#webpage` }], {
      pageId: TOPIC,
      ...over,
    });
  const topicCtx = (noindex = false) =>
    familyCtx([{ page_type: "topic", schema_type: "CollectionPage" }], {
      [TOPIC]: { pageType: "topic", noindex },
    });
  const page = familyWith(false).rule.page;
  const run = async (fam: ReturnType<typeof familyCtx>, f: PluginAuditPageFacts) =>
    (
      page?.(
        {
          audit: f,
          output: {
            pageId: f.pageId,
            path: f.path,
            pageType: fam.info[f.pageId]?.pageType ?? null,
            noindex: fam.info[f.pageId]?.noindex ?? false,
          } as unknown as PageOutputFacts,
        },
        { mappings: fam.mappings, topics: new Map() },
      ) ?? []
    ).map((x) => x.rule);

  it("judges an indexable empty overview, and none kept out of search (review #1)", async () => {
    expect(await run(topicCtx(), emptyTopic())).toEqual(["overview-empty"]);
    // What the overview-empty fix advises: noindex until it lists pages.
    expect(await run(topicCtx(), emptyTopic({ robots: "noindex, follow" }))).toEqual([]);
    expect(await run(topicCtx(true), emptyTopic())).toEqual([]);
  });

  it("judges no noindex JobPosting, which core leaves undated (review #1)", async () => {
    const JOB = "00000000-0000-4000-8000-0000000000d1";
    const job = facts(
      "/jobs/dev",
      [{ "@type": "JobPosting", "@id": `${URL_}/jobs/dev#job`, title: "Dev", description: "x" }],
      { pageId: JOB, robots: "noindex" },
    );
    const ctx = familyCtx([{ page_type: "job", schema_type: "JobPosting" }], {
      [JOB]: { pageType: "job" },
    });
    expect(await run(ctx, job)).toEqual([]);
  });

  it("judges no page whose canonical names another URL (review #2)", async () => {
    const PERSON = "00000000-0000-4000-8000-0000000000e1";
    // Core writes the page's nodes under its canonical URL.
    const ana = (canonicalPath: string) =>
      facts("/team/ana", [{ "@type": "Person", "@id": `${URL_}${canonicalPath}/#person` }], {
        pageId: PERSON,
        canonical: { href: `${URL_}${canonicalPath}/`, path: canonicalPath },
      });
    const ctx = familyCtx([{ page_type: "author", schema_type: "ProfilePage" }], {
      [PERSON]: { pageType: "author" },
    });
    expect(await run(ctx, ana("/people/ana"))).toEqual([]);
    // Canonical to itself: judged (here a Person without a name).
    expect(await run(ctx, ana("/team/ana"))).toEqual([
      "structured-data-required",
      "author-page-incomplete",
    ]);
  });

  it("finds the main node of a page whose canonical spells it with index.html (second review #4a)", async () => {
    const PERSON = "00000000-0000-4000-8000-0000000000e2";
    const ctx = familyCtx([{ page_type: "author", schema_type: "ProfilePage" }], {
      [PERSON]: { pageType: "author" },
    });
    // Core's facts key the canonical as /team/ana; the node sits under the spelling it carries.
    const f = facts(
      "/team/ana",
      [
        {
          "@type": "Person",
          "@id": `${URL_}/team/ana/index.html#person`,
          name: "Ana",
          description: "Writes.",
          image: "x.jpg",
          sameAs: ["https://example.org/ana"],
        },
      ],
      {
        pageId: PERSON,
        canonical: { href: `${URL_}/team/ana/index.html`, path: "/team/ana" },
        headings: [heading("Ana")] as never,
      },
    );
    expect(await run(ctx, f)).toEqual([]);
  });

  it("judges no graph the facts budget cut (review #7)", async () => {
    expect(await run(topicCtx(), emptyTopic({ truncatedFacts: ["jsonLd"] as never }))).toEqual([]);
  });

  it("judges nothing on a site without a mapping", async () => {
    expect(await run(familyCtx([], { [ARTICLE]: { pageType: "post" } }), article)).toEqual([]);
    expect(authorPathsOf(article, { pageType: "post", noindex: false }, new Map())).toEqual([]);
  });
});
