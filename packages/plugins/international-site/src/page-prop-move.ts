// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — the one-time move of page property translations into their
 * language pages.
 *
 * Until #1819 this plugin kept a language version's property
 * translations in its own table (`page_prop_translations`) and laid them
 * over the page at render time (the `list-resolve` overlay, a plugin
 * value the host checked). Since then a language version's properties are
 * its own core fields (./field-writes.ts): nothing renders those rows any
 * more. The move writes each stored translation into its page through
 * `pages.update`, on the caller's chat branch (snapshotted per page,
 * audited, live only with a Stage and Publish live), and records it in
 * the ledger.
 *
 * Where it runs: `translate_all_stale` (every page) and `translate_variant`
 * (its page) move first, then translate — no tool of its own (the tool
 * rulebook), and the Stage audit and intl_status name translate_all_stale
 * while rows wait. Not the draft feed's handler or the plugin's upgrade: those
 * run as the system on the main line with no chat, and a plugin never
 * writes core pages live (CLAUDE.md §2).
 *
 * A stored translation was a plugin value, so a core field gets only what
 * the old overlay let through (#1821 review): a text property its escaped
 * text (what visitors saw), a rich text property only a value that is
 * prose or keeps its source's markup — rebuilt on the source's markup
 * (`translationOnSource`). Any other row is left out, reported, and its
 * page marked out of date so the next translation does it.
 *
 * Per row (the page's own value always wins):
 *   - a translation recorded in the ledger since → the row is obsolete;
 *   - the page holds exactly the value to write → recorded, not written;
 *   - the page holds the source's copy (create_variant's) or nothing →
 *     written;
 *   - the page holds anything else → someone set it on purpose: kept,
 *     recorded as an own version (intl_status shows it), listed in keptOwn.
 * The ledger carries the row's OWN source digest: a translation made from
 * an older source stays stale (`sourceChanged`), and its page out of date.
 *
 * Each page is moved on its own: a failure is reported with the page and
 * leaves its rows for the next call. Rows of a page in the trash are kept
 * (an undo brings the page back) but count toward no notice; rows of a
 * page deleted for good are dropped. A handled row is deleted (a tombstone
 * on the branch: an undo of the chat brings it back), so a second call
 * finds nothing.
 */

import { translationMarkupProblem, translationOnSource } from "@caelo-cms/plugin-sdk";
import type { ChromeDeps } from "./chrome-ops.js";
import {
  type FieldWrite,
  loadFieldWrites,
  propRef,
  recordFieldWrites,
  settleFieldWrites,
  valueDigest,
} from "./field-writes.js";
import type { PageVariantRow } from "./index.js";
import type { PageInfo, PagePropTranslationRow } from "./list-translation-ops.js";
import { loadPageTypes } from "./page-translation.js";
import { chunked, listAll, listWhereAnyOf } from "./store-reads.js";
import { onePerPageProp } from "./translation-rows.js";

/** The retired table. */
const LEGACY_TABLE = "page_prop_translations";

/**
 * How many stored translations still wait for the move: rows with a value,
 * not orphaned, of a page the caller can see. A page in the trash keeps its
 * rows (an undo brings it back) but they wait for nothing a translation
 * could do, so they do not count (#1821 review).
 */
export async function pendingPropertyMoves(deps: Pick<ChromeDeps, "q" | "cms">): Promise<number> {
  const rows: PagePropTranslationRow[] = [];
  for (const status of ["translated", "needs_update"] as const) {
    rows.push(
      ...((await listAll(deps.q, LEGACY_TABLE, { status })) as unknown as PagePropTranslationRow[]),
    );
  }
  const withValue = rows.filter((r) => r.value !== null);
  if (withValue.length === 0) return 0;
  const live = new Set<string>();
  for (const part of chunked([...new Set(withValue.map((r) => r.page_id))])) {
    for (const p of (
      await deps.cms.call<{ pages: { id: string }[] }>("pages.list", { pageIds: part })
    ).pages) {
      live.add(p.id);
    }
  }
  return withValue.filter((r) => live.has(r.page_id)).length;
}

/** A stored translation the move kept out of its page. */
export interface KeptOwnValue {
  readonly pageId: string;
  readonly title: string;
  readonly property: string;
  /** The stored translation, which the page did not take. */
  readonly storedTranslation: string;
}

/** What one move did. */
export interface PropertyMoveOutcome {
  /** Translations written into their pages. */
  readonly moved: number;
  /** Pages that already held the translation (recorded only). */
  readonly alreadyInPage: number;
  /** Rows nothing needed (no value, orphaned, superseded): deleted. */
  readonly dropped: number;
  /** The page's own value won (see the file header). */
  readonly keptOwn: readonly KeptOwnValue[];
  /** Rows whose markup a page may not take: left to the next translation of their page. */
  readonly refused: readonly { pageId: string; property: string; rule: string }[];
  /** Pages whose move failed: their rows stay for the next call. */
  readonly failed: readonly { pageId: string; error: string }[];
  /** Rows kept for pages in the trash (an undo brings them back). */
  readonly waiting: number;
}

/** No stored translation left: the outcome of a move with nothing to do. */
export const NOTHING_MOVED: PropertyMoveOutcome = Object.freeze({
  moved: 0,
  alreadyInPage: 0,
  dropped: 0,
  keptOwn: [],
  refused: [],
  failed: [],
  waiting: 0,
});

/** As the old overlay showed a text property: a plugin text value, HTML-escaped where it stood. */
function asShownText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Move the stored page property translations into their pages (see the
 * file header); `pageIds` limits it to those language pages.
 */
export async function movePagePropertyTranslations(
  deps: ChromeDeps,
  opts: { readonly pageIds?: readonly string[] } = {},
): Promise<PropertyMoveOutcome> {
  const { q, cms } = deps;
  const all = (opts.pageIds
    ? await listWhereAnyOf(q, LEGACY_TABLE, "page_id", [...opts.pageIds])
    : await listAll(q, LEGACY_TABLE)) as unknown as PagePropTranslationRow[];
  if (all.length === 0) return NOTHING_MOVED;
  // Rows that lost a #1659 key clash go with the rest of their page.
  const rows = onePerPageProp(all).rows;
  const pageIds = [...new Set(all.map((r) => r.page_id))];
  const variants = (await listWhereAnyOf(
    q,
    "page_variants",
    "page_id",
    pageIds,
  )) as unknown as PageVariantRow[];
  const variantByPage = new Map(variants.map((v) => [v.page_id, v]));
  const sourceByGroup = new Map(
    (
      (await listWhereAnyOf(q, "page_variants", "group_id", [
        ...new Set(variants.map((v) => v.group_id)),
      ])) as unknown as PageVariantRow[]
    )
      .filter((v) => v.translation_status === "source")
      .map((v) => [v.group_id, v.page_id]),
  );
  const pageById = new Map<string, PageInfo>();
  for (const part of chunked([...new Set([...pageIds, ...sourceByGroup.values()])])) {
    for (const p of (await cms.call<{ pages: PageInfo[] }>("pages.list", { pageIds: part }))
      .pages) {
      pageById.set(p.id, p);
    }
  }
  const pageTypes = await loadPageTypes(deps);

  let moved = 0;
  let alreadyInPage = 0;
  let dropped = 0;
  let waiting = 0;
  const keptOwn: KeptOwnValue[] = [];
  const refused: { pageId: string; property: string; rule: string }[] = [];
  const failed: { pageId: string; error: string }[] = [];
  for (const pageId of pageIds) {
    const pageRows = all.filter((r) => r.page_id === pageId);
    const page = pageById.get(pageId);
    if (!page) {
      // In the trash (its variant row stays until it is deleted for good):
      // its translations wait for it. Deleted for good (the variant row went
      // with it): nothing is left to move them to.
      if (variantByPage.has(pageId)) {
        waiting += pageRows.length;
      } else {
        for (const r of pageRows) await q.delete(LEGACY_TABLE, r.id);
        dropped += pageRows.length;
      }
      continue;
    }
    const kept = rows.filter((r) => r.page_id === pageId);
    const counts = { moved: 0, alreadyInPage: 0, dropped: pageRows.length - kept.length };
    const pageKept: KeptOwnValue[] = [];
    const pageRefused: { pageId: string; property: string; rule: string }[] = [];
    try {
      const variant = variantByPage.get(pageId);
      const source = variant ? pageById.get(sourceByGroup.get(variant.group_id) ?? "") : undefined;
      const defs = pageTypes.get(page.pageType)?.properties ?? [];
      const ledger = await loadFieldWrites(q, pageId);
      const write: Record<string, string> = {};
      const records: FieldWrite[] = [];
      let stale = false;
      for (const r of kept) {
        const def = defs.find((d) => d.name === r.field);
        const usable =
          variant !== undefined &&
          variant.translation_status !== "source" &&
          variant.locale_code === r.locale_code &&
          r.status !== "orphaned" &&
          // A copy is no translation: only a later translation (or move)
          // supersedes the stored one.
          (ledger.get(propRef(r.field))?.written_by ?? "copy") === "copy";
        if (!usable || r.value === null || def === undefined) {
          counts.dropped += 1;
          continue;
        }
        const sourceValue = source?.properties[r.field];
        const sourceText = typeof sourceValue === "string" ? sourceValue : "";
        const value =
          def.type === "richtext" ? translationOnSource(sourceText, r.value) : asShownText(r.value);
        if (value === null) {
          pageRefused.push({
            pageId,
            property: r.field,
            rule: translationMarkupProblem(sourceText, r.value) ?? "markup",
          });
          stale = true;
          continue;
        }
        if (r.source_hash !== valueDigest(sourceValue)) stale = true;
        const current = page.properties[r.field];
        const entry = {
          field: propRef(r.field),
          source: sourceValue,
          sourceHash: r.source_hash,
          written: value,
          by: "move" as const,
          prior: current,
        };
        if (valueDigest(current) === valueDigest(value)) {
          records.push(entry);
          counts.alreadyInPage += 1;
        } else if (
          current === undefined ||
          current === null ||
          current === "" ||
          valueDigest(current) === valueDigest(sourceValue)
        ) {
          write[r.field] = value;
          records.push(entry);
          counts.moved += 1;
        } else {
          // The page's own value wins; the ledger names the stored
          // translation as what the plugin "wrote", so the page reads as an
          // own version from now on.
          records.push({ ...entry, prior: value });
          pageKept.push({
            pageId,
            title: page.title,
            property: r.field,
            storedTranslation: r.value,
          });
        }
      }
      await recordFieldWrites(q, pageId, records);
      if (Object.keys(write).length > 0) {
        await cms.call("pages.update", { pageId, properties: write });
      }
      await settleFieldWrites(q, pageId, records);
      // Out of date: a stored translation of an older source, or one the
      // page could not take — the next translation of the page does them.
      if (stale && variant && variant.translation_status === "up_to_date") {
        await q.update("page_variants", variant.id, { translation_status: "needs_update" });
      }
      for (const r of pageRows) await q.delete(LEGACY_TABLE, r.id);
      moved += counts.moved;
      alreadyInPage += counts.alreadyInPage;
      dropped += counts.dropped;
      keptOwn.push(...pageKept);
      refused.push(...pageRefused);
    } catch (e) {
      failed.push({ pageId, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { moved, alreadyInPage, dropped, keptOwn, refused, failed, waiting };
}

/** Whether a move did anything worth a line in a tool result. */
export function movedAnything(o: PropertyMoveOutcome): boolean {
  return (
    o.moved +
      o.alreadyInPage +
      o.dropped +
      o.keptOwn.length +
      o.refused.length +
      o.failed.length +
      o.waiting >
    0
  );
}
