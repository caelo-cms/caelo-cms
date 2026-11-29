// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — the one-time move of page property translations into their
 * language pages.
 *
 * Until #1819 this plugin kept a language version's property
 * translations in its own table (`page_prop_translations`) and laid them
 * over the page at render time (the `list-resolve` overlay). Since then a
 * language version's properties are its own core fields
 * (./field-writes.ts): nothing renders those rows any more. This op writes
 * each stored translation into its page — one draft change on the
 * caller's chat branch, through `pages.update` (snapshotted, audited, live
 * only with a Stage and Publish live) — and records it in the ledger.
 *
 * Why an op, not the change consumer or the plugin's upgrade: those run
 * as the system on the main line with no chat, and a plugin never writes
 * core pages live (CLAUDE.md §2). A chat's call puts the move in the draft
 * the operator Stages; the Stage audit and intl_status name it until it
 * ran.
 *
 * Per stored translation (the page's own value always wins):
 *   - the plugin's ledger has a translation of the field → it was
 *     translated since: the stored row is obsolete and goes;
 *   - the page holds exactly the translation → recorded, nothing written;
 *   - the page holds the source's copy (create_variant's) or nothing →
 *     the translation is written into the page;
 *   - the page holds anything else → someone set it on purpose: it is
 *     kept, recorded as an own version (intl_status shows it), and the
 *     result lists it as a conflict.
 * Every handled row is deleted (a tombstone on the branch: an undo of the
 * chat brings it back), so a second call finds nothing: idempotent.
 */

import type { PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import type { ChromeDeps } from "./chrome-ops.js";
import {
  type FieldWrite,
  loadFieldWrites,
  propRef,
  recordFieldWrites,
  valueDigest,
} from "./field-writes.js";
import type { PageVariantRow } from "./index.js";
import type { PageInfo, PagePropTranslationRow } from "./list-translation-ops.js";
import { chunked, listAll, listWhereAnyOf } from "./store-reads.js";
import { onePerPageProp } from "./translation-rows.js";

/** The retired table. */
const LEGACY_TABLE = "page_prop_translations";

/** How many stored translations still wait for the move (rows with a value, not orphaned). */
export async function pendingPropertyMoves(q: PluginAdminQuery): Promise<number> {
  let n = 0;
  for (const status of ["translated", "needs_update"] as const) {
    const rows = (await listAll(q, LEGACY_TABLE, {
      status,
    })) as unknown as PagePropTranslationRow[];
    n += rows.filter((r) => r.value !== null).length;
  }
  return n;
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
  readonly nextStep: string;
}

/** Move every stored page property translation into its page (see the file header). */
export async function movePagePropertyTranslations(deps: ChromeDeps): Promise<PropertyMoveOutcome> {
  const { q, cms } = deps;
  const rows = onePerPageProp(
    (await listAll(q, LEGACY_TABLE)) as unknown as PagePropTranslationRow[],
  );
  // Rows that lost a #1659 key clash are deleted with the rest.
  const all = (await listAll(q, LEGACY_TABLE)) as unknown as PagePropTranslationRow[];
  const keptIds = new Set(rows.rows.map((r) => r.id));
  const pageIds = [...new Set(rows.rows.map((r) => r.page_id))];
  const variants = (await listWhereAnyOf(
    q,
    "page_variants",
    "page_id",
    pageIds,
  )) as unknown as PageVariantRow[];
  const variantByPage = new Map(variants.map((v) => [v.page_id, v]));
  const groups = [...new Set(variants.map((v) => v.group_id))];
  const sourceByGroup = new Map(
    ((await listWhereAnyOf(q, "page_variants", "group_id", groups)) as unknown as PageVariantRow[])
      .filter((v) => v.translation_status === "source")
      .map((v) => [v.group_id, v.page_id]),
  );
  const pageById = new Map<string, PageInfo>();
  const wanted = [...new Set([...pageIds, ...sourceByGroup.values()])];
  for (const part of chunked(wanted)) {
    for (const p of (await cms.call<{ pages: PageInfo[] }>("pages.list", { pageIds: part }))
      .pages) {
      pageById.set(p.id, p);
    }
  }

  let moved = 0;
  let alreadyInPage = 0;
  let dropped = 0;
  const keptOwn: KeptOwnValue[] = [];
  const byPage = new Map<string, PagePropTranslationRow[]>();
  for (const r of rows.rows) byPage.set(r.page_id, [...(byPage.get(r.page_id) ?? []), r]);
  for (const [pageId, pageRows] of byPage) {
    const page = pageById.get(pageId);
    const variant = variantByPage.get(pageId);
    const source = variant ? pageById.get(sourceByGroup.get(variant.group_id) ?? "") : undefined;
    const ledger = await loadFieldWrites(q, pageId);
    const write: Record<string, string> = {};
    const records: FieldWrite[] = [];
    for (const r of pageRows) {
      const usable =
        page !== undefined &&
        variant !== undefined &&
        variant.translation_status !== "source" &&
        variant.locale_code === r.locale_code &&
        r.value !== null &&
        r.status !== "orphaned" &&
        // A copy is not a translation: only a later translation (or move)
        // supersedes the stored one.
        (ledger.get(propRef(r.field))?.written_by ?? "copy") === "copy";
      if (!usable || r.value === null) {
        dropped += 1;
        continue;
      }
      const current = page.properties[r.field];
      const sourceValue = source?.properties[r.field];
      const entry = { field: propRef(r.field), source: sourceValue, by: "move" as const };
      if (valueDigest(current) === valueDigest(r.value)) {
        records.push({ ...entry, written: r.value });
        alreadyInPage += 1;
      } else if (
        current === undefined ||
        current === null ||
        current === "" ||
        valueDigest(current) === valueDigest(sourceValue)
      ) {
        write[r.field] = r.value;
        records.push({ ...entry, written: r.value });
        moved += 1;
      } else {
        // The page's own value wins; the ledger names the stored
        // translation as what the plugin "wrote", so the page reads as an
        // own version from now on.
        records.push({ ...entry, written: r.value });
        keptOwn.push({
          pageId,
          title: page.title,
          property: r.field,
          storedTranslation: r.value,
        });
      }
    }
    if (Object.keys(write).length > 0) {
      await cms.call("pages.update", { pageId, properties: write });
    }
    await recordFieldWrites(q, pageId, records);
  }
  for (const r of all) {
    await q.delete(LEGACY_TABLE, r.id);
    if (!keptIds.has(r.id)) dropped += 1;
  }
  return {
    moved,
    alreadyInPage,
    dropped,
    keptOwn,
    nextStep:
      moved > 0 || keptOwn.length > 0
        ? `The moved translations are a draft change: Stage to see them.${keptOwn.length > 0 ? ' keptOwn lists language pages whose own value was kept: they show as own versions in intl_status({ pageId }); to take the stored translation instead, write it with update_pages_many, or hand the field back to the translator with translate_variant({ variantPageId, resumeAutomatic: ["props.<name>"] }).' : ""}`
        : "Nothing was left to move.",
  };
}
