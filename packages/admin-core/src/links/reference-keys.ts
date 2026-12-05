// SPDX-License-Identifier: MPL-2.0

/**
 * #1926 — which changes the Stage's reference check follows page by page.
 *
 * The check keeps per page what its references read
 * (`stage_reference_pages`, read keys in the build record's vocabulary,
 * `reference-records.ts`) and checks again only the pages a changed key
 * reaches. The changed keys are the Stage's own (`stage_changed_keys`,
 * `changeKeys` of the change journal). A kind the build follows page by page
 * (`PRECISE_KINDS`) arrives as keys; every other kind as a `full:` key.
 *
 * The same discipline as the build: a kind is followed page by page only
 * where a mutation test proves it — a page that reads the kind only through
 * that path, changed, gives the same records as a check of every page
 * (`reference-records.integration.test.ts`). A key any other kind can give
 * checks every page again, in chunks. `reference-keys.test.ts` fails on a
 * proof name no test has, on a kind claimed here the build does not follow,
 * and on a key of an unproven kind that does not check every page.
 */

import { changeKeys, JOURNALED_TABLES, type JournalKind, STAGE_CLASSES } from "@caelo-cms/shared";

/**
 * The kinds the reference check follows page by page, each with the
 * mutation tests that prove it (test names in
 * `reference-records.integration.test.ts`).
 */
export const REFERENCE_PRECISE_KINDS: Readonly<Partial<Record<JournalKind, readonly string[]>>> = {
  page: [
    "a page's address: the pages that link to it are checked again",
    "a page unpublished: the pages that link to it are checked again",
    "a new page at a path some content names: that content's pages are checked again",
  ],
  page_seo: ["a page's meta description: that page is checked again, no other"],
  page_layout: ["a page's own content: that page is checked again, no other"],
  content_instance: ["a page's own content: that page is checked again, no other"],
  module: ["a module's markup: every page that shows it is checked again"],
  list: ["the shared menu: every page that shows it is checked again"],
};

/** The prefix of a read key (`page` of `page:<id>`, `lists` of `lists:*`). */
export function keyPrefix(key: string): string {
  const i = key.indexOf(":");
  return i < 0 ? key : key.slice(0, i);
}

/**
 * Per key prefix, the journal kinds whose changes give it (derived from
 * `changeKeys` itself, so a kind the build starts following arrives here).
 */
const KINDS_OF_PREFIX: ReadonlyMap<string, ReadonlySet<JournalKind>> = (() => {
  const out = new Map<string, Set<JournalKind>>();
  for (const [table, spec] of Object.entries(JOURNALED_TABLES)) {
    if (spec.mode === "snapshot" || spec.mode === "header") continue;
    if (STAGE_CLASSES[spec.kind]?.class !== "page") continue;
    const meaning = changeKeys({
      table,
      kind: spec.kind,
      rowId: "00000000-0000-0000-0000-000000000000",
      parentId: "00000000-0000-0000-0000-000000000001",
      pluginId: null,
    });
    if (!("keys" in meaning)) continue;
    for (const key of meaning.keys) {
      const kinds = out.get(keyPrefix(key)) ?? new Set<JournalKind>();
      kinds.add(spec.kind);
      out.set(keyPrefix(key), kinds);
    }
  }
  return out;
})();

/** What one changed key asks of the reference check. */
export type ReferenceKeyReach =
  | { readonly reach: "pages" }
  | { readonly reach: "every-page"; readonly cause: string }
  | { readonly reach: "none" };

/**
 * What a changed key of the Stage asks of the reference check: check the
 * pages whose references read it, check every page (a `full:` key, a kind
 * not proven here, data of a plugin the check reads), or nothing (data of
 * a plugin no reference reads).
 *
 * @param referencePlugins the ids of the plugins whose data the check reads
 *   (`referenceCheckPluginIds`).
 */
export function referenceKeyReach(
  key: string,
  referencePlugins: ReadonlySet<string>,
): ReferenceKeyReach {
  if (key.startsWith("full:")) return { reach: "every-page", cause: key.slice("full:".length) };
  const prefix = keyPrefix(key);
  if (prefix === "pluginTable" || prefix === "placeholder") {
    const rest = key.slice(prefix.length + 1);
    const pluginId = prefix === "pluginTable" ? rest.slice(0, rest.indexOf("/")) : rest;
    return referencePlugins.has(pluginId)
      ? {
          reach: "every-page",
          cause: "a plugin whose data the link check reads changed it",
        }
      : { reach: "none" };
  }
  const kinds = KINDS_OF_PREFIX.get(prefix);
  if (kinds === undefined) {
    return { reach: "every-page", cause: `a change the link check does not know (${prefix})` };
  }
  const unproven = [...kinds].filter((k) => REFERENCE_PRECISE_KINDS[k] === undefined);
  if (unproven.length > 0) {
    return {
      reach: "every-page",
      cause: `${unproven.sort().join(", ")} changed, which the link check does not yet follow page by page`,
    };
  }
  return { reach: "pages" };
}

/**
 * The read keys whose readers a precise changed key reaches: the key
 * itself and its kind's catch-all (`module:*` reads every module). A page
 * change also reaches the links to it and the literal paths it answers
 * (its current one; the old one is a `target:` reader already, since a
 * literal that resolved to the page recorded the page).
 */
export function reachedKeys(key: string, pathOf: (pageId: string) => string | null): string[] {
  const prefix = keyPrefix(key);
  const out = [key, `${prefix}:*`];
  if (prefix === "page") {
    const id = key.slice("page:".length);
    out.push(`target:${id}`);
    const path = pathOf(id);
    if (path !== null) out.push(`path:${path}`);
  }
  return out;
}
