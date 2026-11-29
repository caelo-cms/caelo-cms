// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — what this plugin last wrote into a language page's own fields,
 * so a value someone set on purpose is never overwritten.
 *
 * A language version's module content and page properties are the
 * page's own core fields: the translation writes them through core's
 * named ops on the chat's branch (snapshotted, audited, live only with a
 * Stage and Publish live). An editor or the AI may also give a language
 * version its own value there on purpose — an SVG with other text or
 * another graphic, a wording of their own (`update_pages_many`,
 * `set_page_module_content_many`, …). The page cannot tell the two
 * apart, so this ledger keeps, per page and field, the digest of the
 * source text the plugin worked from and of the value it wrote:
 *
 *   - the page's value is what the plugin wrote → **automatic**: the next
 *     translation may replace it (and does when the source changed);
 *   - the page's value is anything else → **own version**: kept, never
 *     offered to the translator, shown as such in intl_status (with a
 *     notice once the source changed since);
 *   - the plugin wrote a copy of the source (create_variant) and nothing
 *     replaced it → **untranslated**.
 *
 * A field without a row was written before this ledger existed: it is
 * automatic (or untranslated while it still equals the source), and the
 * next translation records it. `translate_variant`'s `resumeAutomatic`
 * names fields to hand back to the translator; their next write records
 * them as automatic again.
 *
 * Rows live in plugin storage (branch-aware, #508): a chat's write and
 * its ledger row land on the chat's branch together and go live with its
 * Stage, and an undo reverts both.
 */

import type { PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import { textHash } from "./list-translation.js";
import { stableJson } from "./stable-json.js";
import { listAll } from "./store-reads.js";

/** Plugin table of the ledger. */
export const FIELD_WRITES_TABLE = "translated_fields";

/** How the plugin came to write a field. */
export type FieldWriteKind = "copy" | "translation" | "move";

/** One ledger row. */
export interface FieldWriteRow {
  readonly id: string;
  readonly page_id: string;
  /** {@link propRef} or {@link contentRef}. */
  readonly field: string;
  /** Digest of the source text the write was made from. */
  readonly source_hash: string | null;
  /** Digest of the value written. */
  readonly written_hash: string;
  readonly written_by: FieldWriteKind;
  /**
   * #1821 review — while a write is under way, the digest of the value the
   * page held before it. The ledger is recorded before the page is written
   * and settled after: a page write that failed in between leaves the old
   * value, which this names, so it never reads as an own version.
   */
  readonly prior_hash: string | null;
}

/** What a field of a language page holds. */
export type FieldState = "automatic" | "own" | "untranslated";

/** The ledger key of a page property (`props.<name>`). */
export function propRef(name: string): string {
  return `props.${name}`;
}

/**
 * The ledger key of a module content field on the language page: the
 * variant's slot (`<block>|<position>[|<nested path>]`) and the field's
 * path (`hero_title`, `items[<entry id>].label`).
 */
export function contentRef(variantSlotKey: string, path: string): string {
  return `content:${variantSlotKey}:${path}`;
}

/** Digest of a field value as the ledger compares it (an absent value has one too). */
export function valueDigest(value: unknown): string {
  return textHash(typeof value === "string" ? value : stableJson(value ?? null));
}

/**
 * The state of one field from its ledger row, its current value and the
 * source's current value.
 */
export function fieldStateOf(
  row: Pick<FieldWriteRow, "written_hash" | "written_by" | "prior_hash"> | undefined,
  current: unknown,
  source: unknown,
): FieldState {
  const untranslated = valueDigest(current) === valueDigest(source);
  if (row === undefined) return untranslated ? "untranslated" : "automatic";
  if (valueDigest(current) !== row.written_hash) {
    // A write that did not land: the page still holds what it held before.
    if (row.prior_hash != null && valueDigest(current) === row.prior_hash) {
      return untranslated ? "untranslated" : "automatic";
    }
    return "own";
  }
  return row.written_by === "copy" ? "untranslated" : "automatic";
}

/** Whether the source changed since the plugin last wrote the field. */
export function sourceChangedSince(
  row: Pick<FieldWriteRow, "source_hash"> | undefined,
  source: unknown,
): boolean {
  return row?.source_hash != null && row.source_hash !== valueDigest(source);
}

/** The ledger of one page, by field. */
export async function loadFieldWrites(
  q: PluginAdminQuery,
  pageId: string,
): Promise<Map<string, FieldWriteRow>> {
  const rows = (await listAll(q, FIELD_WRITES_TABLE, {
    page_id: pageId,
  })) as unknown as FieldWriteRow[];
  return new Map(rows.map((r) => [r.field, r]));
}

/** One write to record. */
export interface FieldWrite {
  readonly field: string;
  /** The source text the write was made from (its digest is recorded). */
  readonly source: unknown;
  /**
   * #1821 review — the source digest to record instead, when the write
   * carries an older translation (a stored row's own `source_hash`): a
   * stale translation stays stale.
   */
  readonly sourceHash?: string | null;
  readonly written: unknown;
  readonly by: FieldWriteKind;
  /** The value the page holds before the write. */
  readonly prior: unknown;
}

/**
 * Record what the plugin is about to write into `pageId`'s fields (one
 * row per field), BEFORE it writes the page: the row names both the new
 * value and the one the page holds now, so a failed page write leaves no
 * false own version ({@link FieldWriteRow.prior_hash}). Call
 * {@link settleFieldWrites} once the page is written.
 */
export async function recordFieldWrites(
  q: PluginAdminQuery,
  pageId: string,
  writes: readonly FieldWrite[],
): Promise<void> {
  for (const w of writes) {
    const prior = valueDigest(w.prior);
    const written = valueDigest(w.written);
    await q.upsert(
      FIELD_WRITES_TABLE,
      { page_id: pageId, field: w.field },
      {
        source_hash: w.sourceHash !== undefined ? w.sourceHash : valueDigest(w.source),
        written_hash: written,
        written_by: w.by,
        prior_hash: prior === written ? null : prior,
      },
    );
  }
}

/** The page holds the written values now: drop the prior digests {@link recordFieldWrites} kept. */
export async function settleFieldWrites(
  q: PluginAdminQuery,
  pageId: string,
  writes: readonly FieldWrite[],
): Promise<void> {
  for (const w of writes) {
    if (valueDigest(w.prior) === valueDigest(w.written)) continue;
    await q.upsert(FIELD_WRITES_TABLE, { page_id: pageId, field: w.field }, { prior_hash: null });
  }
}
