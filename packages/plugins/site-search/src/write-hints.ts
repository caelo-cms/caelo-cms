// SPDX-License-Identifier: MPL-2.0

/**
 * What the site search tells the AI about module markup it wrote, and what
 * the Stage's `plugin-module-contract` check asks about a copy of the
 * results template made from an older version (epic #1893).
 *
 * The browser script reads the page; it never builds the results page's
 * structure. A results section without its list or hit template shows
 * nothing, one without the counting marker never counts a search (popular
 * suggestions stay empty), and the format-1 placeholder
 * `data-caelo-plugin="site-search"` renders nothing at all since the
 * popular queries became page data.
 */

import type { PluginWrite } from "@caelo-cms/plugin-sdk";
import { COUNTING_SOURCE, POPULAR_SOURCE } from "./tables.js";
import { RESULTS_TEMPLATE } from "./template.js";

/** Most sentences one call returns (the SDK's limit). */
const MAX_HINTS = 5;

const COPY_TEMPLATE = `list_module_templates shows the site-search template "${RESULTS_TEMPLATE}" with the whole contract`;

/** The results contract's parts the script cannot work without. */
const RESULTS_PARTS: ReadonlyArray<{ readonly re: RegExp; readonly label: string }> = [
  { re: /data-caelo-search-list\b/, label: "a `data-caelo-search-list` list" },
  { re: /<template\b[^>]*data-caelo-search-hit\b/, label: "a `<template data-caelo-search-hit>`" },
];

/** The placeholder of site-search 1.x, which the build no longer fills. */
export const PLACEHOLDER = /<[a-z][^>]*data-caelo-plugin\s*=\s*["']site-search["'][^>]*>/i;
const RESULTS = /data-caelo-search-results\b/;
/** A search form: `data-caelo-search` itself, not one of its `-…` siblings. */
const SEARCH_FORM = /<form\b[^>]*\sdata-caelo-search(?=[\s=>/])/i;
const SEARCH_INPUT = /data-caelo-search-input\b|<input\b[^>]*\sname\s*=\s*["']q["']/i;

/**
 * The hints for these writes: at most five sentences, each naming what is
 * missing and the next step. Empty when the markup fits.
 */
export function searchWriteHints(writes: readonly PluginWrite[]): string[] {
  const hints = new Set<string>();
  for (const w of writes) {
    if (w.kind !== "module") continue;
    const html = w.html;
    if (PLACEHOLDER.test(html))
      hints.add(
        `The <div data-caelo-plugin="site-search"> placeholder shows nothing any more: remove it. The popular searches and the counting marker are part of the results section now (${COPY_TEMPLATE}).`,
      );
    if (RESULTS.test(html)) {
      const missing = RESULTS_PARTS.filter((p) => !p.re.test(html)).map((p) => p.label);
      if (missing.length > 0)
        hints.add(
          `This search results section lacks ${missing.join(" and ")}: the results cannot show. Add them inside the data-caelo-search-results element (${COPY_TEMPLATE}).`,
        );
      if (!html.includes(`{{#${COUNTING_SOURCE}}}`) || !html.includes("data-caelo-search-counting"))
        hints.add(
          `This search results section never counts a search, so popular suggestions stay empty: add {{#${COUNTING_SOURCE}}}{{#counting}}<span data-caelo-search-counting hidden></span>{{/counting}}{{/${COUNTING_SOURCE}}} inside it.`,
        );
      if (!html.includes(`{{#${POPULAR_SOURCE}}}`))
        hints.add(
          `This search results section carries no popular searches, so the empty search field offers none: add <ul data-caelo-search-popular hidden>{{#${POPULAR_SOURCE}}}<li data-lang="{{lang}}">{{text}}</li>{{/${POPULAR_SOURCE}}}</ul> inside it.`,
        );
    }
    if (SEARCH_FORM.test(html) && !SEARCH_INPUT.test(html))
      hints.add(
        'This search form has no field the search can read: give its input data-caelo-search-input (and name="q" unless the form uses data-caelo-search-mode="hash").',
      );
  }
  return [...hints].slice(0, MAX_HINTS);
}
