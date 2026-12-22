// SPDX-License-Identifier: MPL-2.0

/**
 * #1323 — the texts of other plugins a translation keeps as they are
 * ("Marketing" is that in German and English), per language. A translator
 * decided that; comparing a page with its source cannot tell, so the
 * untranslated-text rule (audit-rules.ts) leaves such a text alone.
 *
 * #1845 — judged where it is used: the stage feed's handler reads it on
 * every call that judges pages (its inputs are a run input, the texts other
 * plugins offer, and the plugin's own translation rows of them), so the
 * pages of a call are judged by the translations as they are now. It is
 * stored nowhere: the whole-site audit call is read-only, and a stored copy
 * would lag behind the translations it was derived from.
 */

import type { ListResolveSource, PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import type { LocaleRow } from "./index.js";
import { collectSources } from "./list-translation.js";
import type { ValueTranslationRow } from "./list-translation-ops.js";
import { listWhereAnyOf } from "./store-reads.js";
import { onePerValueAddress } from "./translation-rows.js";

/** Per language, the lower-cased plugin texts a current translation keeps as they are. */
export type KeptTexts = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The plugin texts whose current translation reads the same as the source.
 *
 * Read per language: the table's index leads with `locale_code`
 * (`["locale_code", "address"]`), so a read by address alone is one no
 * index can drive, and the host refuses it (#1292, #1536). A language
 * version only ever holds translations of its non-default languages. No
 * read when no plugin offers a text.
 *
 * @param pluginSources the texts other plugins offer (the run input
 *   `pluginTexts`, as `lists.plugin_source_texts` gives them).
 */
export async function pluginTextsKeptAsIs(
  q: PluginAdminQuery,
  locales: ReadonlyMap<string, LocaleRow>,
  pluginSources: readonly ListResolveSource[],
): Promise<KeptTexts> {
  if (pluginSources.length === 0) return new Map();
  const { units } = collectSources({
    listTypes: new Map(),
    lists: [],
    instances: [],
    pluginSources: [...pluginSources],
  });
  if (units.length === 0) return new Map();
  const addresses = units.map((u) => u.address);
  const rows: ValueTranslationRow[] = [];
  for (const l of [...locales.values()].filter((x) => !x.is_default)) {
    rows.push(
      ...((await listWhereAnyOf(q, "list_value_translations", "address", addresses, {
        locale_code: l.code,
      })) as unknown as ValueTranslationRow[]),
    );
  }
  const unitByAddress = new Map(units.map((u) => [u.address, u]));
  const out = new Map<string, Set<string>>();
  // #1659 — rows that share a key read as the one every reader takes.
  for (const r of onePerValueAddress(rows).rows) {
    const u = unitByAddress.get(r.address);
    if (!u || r.source_hash !== u.hash || r.value?.trim() !== u.text.trim()) continue;
    const kept = out.get(r.locale_code) ?? new Set<string>();
    kept.add(u.text.trim().toLowerCase());
    out.set(r.locale_code, kept);
  }
  return out;
}
