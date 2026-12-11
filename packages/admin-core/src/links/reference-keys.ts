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
  page_seo: [
    "a page's SEO fields, which no link reads: that page alone is checked again, not the pages that link to it",
  ],
  page_layout: ["a page's own content: that page is checked again, no other"],
  content_instance: [
    "a shared content instance's values: every page that shows it is checked again, no other",
  ],
  module: ["a module's markup: every page that shows it is checked again"],
  list: ["the shared menu: every page that shows it is checked again"],
  // #1960 — the pages whose references name the image (by id, or by the
  // slug it has now: `reachOf` adds it).
  media: [
    "an image a page links, deleted: that page is checked again",
    "an upload no page names: no page is checked again",
  ],
  media_variant: [
    "an upload no page names: no page is checked again",
    "a new rendition of an image a page links: that page is checked again",
  ],
};

/**
 * Review of #1926 — the key prefixes a reach of the check can name (the
 * keys of the precise kinds, their catch-alls, a page's face, the lookup's
 * digests): only those are stored. A key of another prefix comes from a kind
 * that checks every page; when one becomes precise, its prefix joins here
 * and `REFERENCE_CHECK_EPOCH` (reference-records.ts) is raised, so the
 * records are written again with it. `reference-keys.test.ts` fails on a
 * reach that names a prefix not stored.
 */
export const STORED_KEY_PREFIXES: ReadonlySet<string> = new Set([
  "module",
  "instance",
  "list",
  "lists",
  "target",
  "path",
  "group",
  "lookup",
  "media",
  "mediaSlug",
]);

/** Whether a page's record keeps `key` ({@link STORED_KEY_PREFIXES}). */
export function storedKey(key: string): boolean {
  return STORED_KEY_PREFIXES.has(keyPrefix(key));
}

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

/** Key prefixes that name a plugin's own data (`<prefix>:<plugin id>/<table>…`). */
const PLUGIN_DATA_PREFIXES: ReadonlySet<string> = new Set([
  "pluginTable",
  "pluginRow",
  "pluginReaders",
]);

/** What one changed key asks of the reference check. */
export type ReferenceKeyReach =
  | { readonly reach: "pages" }
  | { readonly reach: "every-page"; readonly cause: string }
  /**
   * Data of a plugin the check reads: what the check reads of it (the
   * languages and groups, the link locations' values) is compared by its
   * digest (`reference-records.ts`), which decides.
   */
  | { readonly reach: "plugin" }
  | { readonly reach: "none" };

/**
 * What a changed key of the Stage asks of the reference check: check the
 * pages whose references read it, check every page (a `full:` key, a kind
 * not proven here), compare what a plugin the check reads hands it (its
 * data changed), or nothing (data of a plugin no reference reads).
 *
 * @param referencePlugins the ids of the plugins whose data the check reads
 *   (`referenceCheckPluginIds`).
 * @param proven the kinds followed page by page (a test passes fewer).
 */
export function referenceKeyReach(
  key: string,
  referencePlugins: ReadonlySet<string>,
  proven: Readonly<Partial<Record<JournalKind, readonly string[]>>> = REFERENCE_PRECISE_KINDS,
): ReferenceKeyReach {
  if (key.startsWith("full:")) return { reach: "every-page", cause: key.slice("full:".length) };
  const prefix = keyPrefix(key);
  // A plugin's table, whole or a row of it as its render points read it
  // (#1880: `pluginRow:`, `pluginReaders:`): the plugin's data.
  if (PLUGIN_DATA_PREFIXES.has(prefix) || prefix === "placeholder") {
    const rest = key.slice(prefix.length + 1);
    const pluginId = prefix === "placeholder" ? rest : rest.slice(0, rest.indexOf("/"));
    return referencePlugins.has(pluginId) ? { reach: "plugin" } : { reach: "none" };
  }
  const kinds = KINDS_OF_PREFIX.get(prefix);
  if (kinds === undefined) {
    return { reach: "every-page", cause: `a change the link check does not know (${prefix})` };
  }
  const unproven = [...kinds].filter((k) => proven[k] === undefined);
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
 * itself and its kind's catch-all (`module:*` reads every module). Review
 * of #1926 — a page change reaches the links to the page only when what a
 * link reads of it moved (its face, compared with the record's:
 * `reference-records.ts`), not at every edit of it.
 */
export function reachedKeys(key: string): string[] {
  return [key, `${keyPrefix(key)}:*`];
}

/**
 * Review of #1926 — what links to page `pageId` read whose face moved
 * (`before` the record's, `after` now; null: no page): the links to it,
 * the literal paths it answered and answers, and the language groups it
 * left and joined (a sibling lookup reads who is in a group).
 */
export function faceKeys(
  pageId: string,
  before: { readonly path: string; readonly group: string | null } | null,
  after: { readonly path: string; readonly group: string | null } | null,
): string[] {
  const out = new Set([`target:${pageId}`]);
  for (const face of [before, after]) {
    if (face === null) continue;
    out.add(`path:${face.path}`);
    if (face.group !== null) out.add(`group:${face.group}`);
  }
  return [...out].sort();
}
