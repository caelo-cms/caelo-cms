// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — a generated site to measure a plugin's feed handlers
 * on before it runs (./measure.ts): pages with their output and audit
 * facts, modules, shared content and lists, the same shape at every size.
 * Deterministic, so two measurements of one artifact agree.
 *
 * Every page has the same few links, texts and headings: what grows with
 * the site is only the number of pages, modules, instances and lists, so
 * a cost per page that grows between two sizes is the handler's.
 */

import type {
  ContentFeedChromePart,
  ContentFeedChromeRefs,
  ContentFeedDraftList,
  ContentFeedDraftPage,
  ContentFeedModule,
  ContentFeedSharedContent,
  PageOutputFacts,
  PluginAuditPageFacts,
} from "@caelo-cms/plugin-sdk";

/** One generated page with the facts a stage-feed call may carry. */
export interface ModelPage {
  readonly pageId: string;
  readonly path: string;
  readonly output: PageOutputFacts;
  readonly audit: PluginAuditPageFacts;
  /** S3 (#1876) — its layout's parts: every page shows the one footer. */
  readonly chrome: ContentFeedChromeRefs;
  readonly draft: ContentFeedDraftPage;
}

/** A generated site of `pages` pages (`modules`, instances and lists in proportion). */
export interface SiteModel {
  readonly pages: readonly ModelPage[];
  readonly modules: readonly ContentFeedModule[];
  readonly sharedContent: readonly ContentFeedSharedContent[];
  readonly lists: readonly ContentFeedDraftList[];
  /** The chrome part every page names (a footer of the chrome module), by hash. */
  readonly chrome: Readonly<Record<string, Required<ContentFeedChromePart>>>;
}

/** The footer every generated page shows: a chrome part, the same at every size. */
function footerPart(moduleId: string): Required<ContentFeedChromePart> {
  const links = [
    { path: "/", text: "Home" },
    { path: "/page-1/", text: "About us" },
  ];
  return {
    hash: "f".repeat(64),
    output: {
      texts: links.map((l) => ({
        text: l.text,
        moduleId,
        contentInstanceId: null,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
        source: "text",
        heading: null,
        anchor: null,
        inForm: false,
        inLink: true,
      })),
      links: links.map((l) => ({
        href: l.path,
        path: l.path,
        targetPageId: null,
        text: l.text,
        moduleId,
        contentInstanceId: null,
        zone: "layout",
        pluginSlug: null,
        pluginSource: null,
      })),
    },
    audit: {
      texts: links.map((l) => ({
        text: l.text,
        moduleId,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
        source: "text",
      })),
      links: links.map((l) => ({
        href: `${BASE}${l.path}`,
        path: l.path,
        hreflang: null,
        text: l.text,
        moduleId,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
      })),
      headings: [],
      images: [],
    },
  } as unknown as Required<ContentFeedChromePart>;
}

const BASE = "https://measure.example";

/** A stable uuid-shaped id for `kind` and `n`. */
export function modelId(kind: number, n: number): string {
  const hex = n.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8${kind.toString(16).padStart(3, "0")}-${hex}`;
}

/** Generate the site (see the file header). */
export function siteModel(pageCount: number): SiteModel {
  const moduleCount = Math.max(4, Math.ceil(pageCount / 10));
  const modules: ContentFeedModule[] = Array.from({ length: moduleCount }, (_, i) => ({
    id: modelId(2, i),
    slug: `block-${i}`,
    displayName: `Block ${i}`,
    kind: i === 0 ? "chrome" : "content",
    html: `<section><h2>{{title}}</h2><p>{{body}}</p></section>`,
    css: "",
    js: "",
    fields: [
      { name: "title", kind: "text" },
      { name: "body", kind: "richtext" },
    ],
  }));
  const sharedContent: ContentFeedSharedContent[] = Array.from({ length: pageCount }, (_, i) => {
    const module = modules[i % moduleCount] as ContentFeedModule;
    return {
      id: modelId(3, i),
      moduleId: module.id,
      slug: `content-${i}`,
      displayName: `Content ${i}`,
      values: { title: `Section ${i}`, body: `<p>Body of section ${i}.</p>` },
      shownOn: [modelId(1, i)],
      module: {
        id: module.id,
        slug: module.slug,
        displayName: module.displayName ?? module.slug,
        fields: [
          { name: "title", kind: "text" },
          { name: "body", kind: "richtext" },
        ],
      },
    };
  });
  const listCount = Math.max(2, Math.ceil(pageCount / 50));
  const lists: ContentFeedDraftList[] = Array.from({ length: listCount }, (_, i) => ({
    id: modelId(4, i),
    slug: `list-${i}`,
    name: `List ${i}`,
    type: "menu",
    role: i === 0 ? "navigation" : "vocabulary",
    items: Array.from({ length: 5 }, (_, j) => ({
      id: modelId(5, i * 10 + j),
      node: "entry",
      values: { label: `Entry ${j}`, link: { href: `/page-${j}/` } },
      children: [],
    })),
  }));
  const pages = Array.from({ length: pageCount }, (_, i) => modelPage(i, pageCount, sharedContent));
  const footer = footerPart((modules[0] as ContentFeedModule).id);
  return { pages, modules, sharedContent, lists, chrome: { [footer.hash]: footer } };
}

function modelPage(
  i: number,
  pageCount: number,
  sharedContent: readonly ContentFeedSharedContent[],
): ModelPage {
  const pageId = modelId(1, i);
  const path = i === 0 ? "/" : `/page-${i}/`;
  const instance = sharedContent[i] as ContentFeedSharedContent;
  const linked = [1, 2, 3].map((d) => (i + d) % pageCount);
  const links = linked.map((n) => ({
    pageId: modelId(1, n),
    path: n === 0 ? "/" : `/page-${n}/`,
    text: `Page ${n}`,
  }));
  const output: PageOutputFacts = {
    pageId,
    url: `${BASE}${path}`,
    path,
    lang: "en",
    title: `Page ${i}`,
    shortTitle: null,
    metaDescription: `What page ${i} is about.`,
    pageType: "article",
    properties: {},
    terms: { tags: [`tag-${i % 7}`] },
    breadcrumb: ["Home", `Page ${i}`],
    noindex: false,
    notFoundPage: false,
    hasDeferredContent: false,
    truncated: false,
    modules: [
      {
        moduleId: instance.moduleId,
        name: "Block",
        kind: "content",
        zone: "page",
        contentInstanceId: instance.id,
        placementCount: 1,
        contentPlacementCount: 1,
      },
    ],
    texts: [0, 1, 2].map((t) => ({
      text: t === 0 ? `Section ${i}` : `Paragraph ${t} of page ${i}, with a few words to index.`,
      moduleId: instance.moduleId,
      contentInstanceId: instance.id,
      listItem: null,
      pluginSlug: null,
      pluginSource: null,
      source: "text",
      heading: t === 0 ? 2 : null,
      anchor: null,
      inForm: false,
      inLink: false,
    })),
    links: links.map((l) => ({
      href: l.path,
      path: l.path,
      targetPageId: l.pageId,
      text: l.text,
      moduleId: instance.moduleId,
      contentInstanceId: instance.id,
      zone: "page",
      pluginSlug: null,
      pluginSource: null,
    })),
    outputHash: `h-${i}`,
  } as unknown as PageOutputFacts;
  const audit = {
    pageId,
    path,
    lang: "en",
    title: `Page ${i}`,
    metaDescription: `What page ${i} is about.`,
    canonical: { href: `${BASE}${path}`, path },
    robots: null,
    ogLocale: null,
    ogLocaleAlternates: [],
    alternates: [],
    sitemapAlternates: "no-sitemap",
    links: links.map((l) => ({
      href: `${BASE}${l.path}`,
      path: l.path,
      hreflang: null,
      text: l.text,
      moduleId: instance.moduleId,
      listItem: null,
      pluginSlug: null,
      pluginSource: null,
    })),
    texts: [
      {
        text: `Section ${i}`,
        moduleId: instance.moduleId,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
        source: "text",
      },
    ],
    headings: [{ level: 1, text: `Page ${i}` }],
    images: [],
    jsonLd: [],
    socialMeta: [],
    truncated: false,
    truncatedFacts: [],
  } as unknown as PluginAuditPageFacts;
  const draft: ContentFeedDraftPage = {
    id: pageId,
    slug: i === 0 ? "" : `page-${i}`,
    title: `Page ${i}`,
    status: "published",
    pageType: "article",
    placements: [
      {
        blockName: "content",
        position: 0,
        moduleSlug: `block-${i}`,
        contentInstanceId: instance.id,
        fields: [
          { name: "title", kind: "text" },
          { name: "body", kind: "richtext" },
        ],
        values: instance.values as Record<string, unknown>,
        nested: [],
      },
    ],
    seo: {
      metaDescription: `What page ${i} is about.`,
      seoTitle: "",
      ogTitle: "",
      ogDescription: "",
    },
  };
  return { pageId, path, output, audit, chrome: { before: [], after: ["f".repeat(64)] }, draft };
}
