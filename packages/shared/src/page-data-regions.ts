// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the one render of a page-data region
 * (docs/plugin-page-data.md "Regions"). A build renders each region with
 * it (through the section pass's recorder), and a plugin-data build
 * renders the stored template again with it from the rows that are live
 * now, so the bytes between a region's markers are always this
 * function's output: same template and rows, same bytes.
 *
 * The template is a declared source's section with everything that is not
 * the source's own data frozen to its value (`template-sections.ts`), so
 * the only data it reads is the source's entries.
 */

import type { PluginSourceEntry } from "./lists/render-data.js";
import { createListRenderContext } from "./lists/resolve.js";
import { renderTemplate } from "./template-engine.js";

/** What one region render produced. */
export interface SourceRegionRender {
  readonly html: string;
  /** Failures the render recorded (a refused value): the page's render failures. */
  readonly missing: readonly string[];
}

/**
 * Render a region's stored template over `entries` of declared source
 * `source`, on page `pageId`.
 */
export function renderSourceRegion(input: {
  readonly template: string;
  readonly source: string;
  readonly entries: readonly PluginSourceEntry[];
  readonly pageId: string;
  /** The site language (`{{date.formatted}}` of an entry). */
  readonly siteLanguage: string;
}): SourceRegionRender {
  const lists = createListRenderContext({
    listTypes: new Map(),
    lists: new Map(),
    pageTypes: new Map(),
    pages: new Map(),
    media: new Map(),
    siteLanguage: input.siteLanguage,
    homePageId: null,
  }).forPage(input.pageId, { pluginSources: { [input.source]: input.entries } });
  const out = renderTemplate({ html: input.template, fields: [], lists });
  return { html: out.html, missing: out.missingSlots };
}
