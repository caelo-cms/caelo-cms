// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — each variant row carries its language's display name
 * (`page_variants.label`): the text the language switcher shows. Core
 * reads the `language_links` source from this table alone (./switcher.ts),
 * so the name must be on the row; no read path looks it up or guesses it.
 *
 * Who keeps it:
 *   - every insert of a variant row takes its language's name (`labelOf`);
 *   - `set_locales` relabels the rows of a renamed language on the same
 *     branch as the rename, so both reach the live site with the same
 *     Publish live;
 *   - the draft feed relabels on main what a rename could not see: a
 *     version that reached main with an older name (created on another
 *     branch while the rename was pending), and after a change of the
 *     languages every row (its full pass's last call);
 *   - `onActivate` fills, once, the rows written before the column
 *     existed: it reads `label IS NULL` by the column's index, which finds
 *     nothing on every later boot.
 * A row of a built page that still has no name, or an older one, is a
 * Stage finding (`variant-label-stale`).
 */

import type { PluginAdminQuery, PluginAuditFinding } from "@caelo-cms/plugin-sdk";
import type { LocaleRow, PageVariantRow } from "./index.js";
import { chunked, listAll } from "./store-reads.js";

/** What the label upkeep reads of a variant row. */
export type LabelledRow = Pick<PageVariantRow, "id" | "page_id" | "locale_code" | "label">;

/**
 * The label a new variant row of `localeCode` gets: the language's
 * display name.
 *
 * @throws when the language is not registered — a variant of an unknown
 *   language has no name to show (and no URL either).
 */
export function labelOf(locales: ReadonlyMap<string, LocaleRow>, localeCode: string): string {
  const locale = locales.get(localeCode);
  if (!locale) {
    throw new Error(
      `locale "${localeCode}" is not registered — call set_locales first (list current codes via intl_status)`,
    );
  }
  return locale.display_name;
}

/**
 * The rows whose label is not their language's display name, grouped by
 * the label they need. Rows of an unregistered language are left alone:
 * only a page in the trash keeps one (set_locales refuses to drop a
 * language live pages use), and it renders nowhere. Pure.
 */
export function labelUpdates(
  rows: readonly LabelledRow[],
  locales: ReadonlyMap<string, LocaleRow>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const name = locales.get(row.locale_code)?.display_name;
    if (name === undefined || row.label === name) continue;
    const ids = out.get(name);
    if (ids) ids.push(row.id);
    else out.set(name, [row.id]);
  }
  return out;
}

/**
 * Write {@link labelUpdates}' answer: one `updateMany` per name and 1000
 * rows.
 *
 * @returns how many rows were relabelled.
 */
async function writeLabels(q: PluginAdminQuery, updates: Map<string, string[]>): Promise<number> {
  let written = 0;
  for (const [label, ids] of updates) {
    for (const part of chunked(ids)) {
      await q.updateMany("page_variants", part, { label });
      written += part.length;
    }
  }
  return written;
}

/**
 * Relabel `rows` (as read on the caller's line) to their languages'
 * current names.
 *
 * @returns how many rows were relabelled.
 */
export function relabelRows(
  q: PluginAdminQuery,
  locales: ReadonlyMap<string, LocaleRow>,
  rows: readonly LabelledRow[],
): Promise<number> {
  return writeLabels(q, labelUpdates(rows, locales));
}

/**
 * set_locales: relabel every row of the languages in `codes` (renamed),
 * and fill any row without a label, on the caller's branch.
 *
 * @returns how many rows were relabelled.
 */
export async function relabelLocales(
  q: PluginAdminQuery,
  locales: ReadonlyMap<string, LocaleRow>,
  codes: readonly string[],
): Promise<number> {
  const rows: LabelledRow[] = [];
  for (const code of codes) {
    rows.push(...((await listAll(q, "page_variants", { locale_code: code })) as LabelledRow[]));
  }
  rows.push(...((await listAll(q, "page_variants", { label: null })) as LabelledRow[]));
  return relabelRows(q, locales, rows);
}

/**
 * onActivate: fill the rows written before `label` existed. The read of
 * rows without a label goes by the column's index, so a later boot finds
 * nothing and reads no languages.
 *
 * @param readLocales the registry, read only when a row needs it.
 * @returns how many rows were filled.
 */
export async function fillMissingLabels(
  q: PluginAdminQuery,
  readLocales: () => Promise<ReadonlyMap<string, LocaleRow>>,
): Promise<number> {
  const rows = (await listAll(q, "page_variants", { label: null })) as LabelledRow[];
  if (rows.length === 0) return 0;
  return relabelRows(q, await readLocales(), rows);
}

/**
 * The Stage finding for a built page whose variant row shows no language
 * name, or an older one, in the language switcher. Pure.
 *
 * @param builtPages the pages of the staged build.
 */
export function variantLabelFindings(
  locales: ReadonlyMap<string, LocaleRow>,
  variants: readonly LabelledRow[],
  builtPages: ReadonlySet<string>,
): PluginAuditFinding[] {
  const out: PluginAuditFinding[] = [];
  for (const row of variants) {
    if (!builtPages.has(row.page_id)) continue;
    const name = locales.get(row.locale_code)?.display_name;
    if (name === undefined || row.label === name) continue;
    out.push({
      rule: "variant-label-stale",
      severity: row.label === null ? "error" : "warning",
      pageId: row.page_id,
      message:
        row.label === null
          ? `Language name missing: the language switch links this page's ${name} version without a name, so visitors see an empty link.`
          : `Language name outdated: the language switch names this page's ${name} version "${row.label}", the language's name before it was renamed.`,
      fix: {
        tool: "stage_changes",
        hint: "Stage again: after each Stage the plugin gives every language version its language's current name. If the finding stays, report it with bug_report.",
      },
    });
  }
  return out;
}
