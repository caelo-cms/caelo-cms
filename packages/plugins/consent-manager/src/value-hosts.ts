// SPDX-License-Identifier: MPL-2.0

/**
 * #1269 — the third-party hosts in content values, stored per content
 * instance, so judging a module reads no instance.
 *
 * A module's hosts are its source's (markup, CSS, JavaScript, field
 * defaults) plus, for every placement, the hosts of the values under the
 * keys its markup loads (`moduleSourceHosts`, `valueHostsByKey`). Reading
 * every instance of a module to find them made each content write cost
 * the module's whole usage: 50,000 rows for the page module of a 50k-page
 * site, on every write. So the value half is derived state here, one row
 * per instance, key and host, written where the content feed's draft feed
 * hands this plugin an instance change (feed.ts), and rebuilt by its full
 * pass. An instance holding no external URL has no row, so the rows grow
 * with embedded vendor URLs, not with pages.
 *
 * Branch-aware like every private table: a change on a chat's branch
 * writes its rows on that branch, and they publish with it.
 */

import { BULK_KEYS_MAX, type PluginAdminQuery } from "@caelo-cms/plugin-sdk";

/** One stored host of one instance's values. */
interface ValueHostRow {
  id: string;
  module_id: string;
  instance_id: string;
  key: string;
  host: string;
}

/**
 * Per module, the stored hosts of its instances' values under `keysOf`
 * (the keys the module's markup loads): one read per 10,000 modules.
 */
export async function valueHostsOfModules(
  q: PluginAdminQuery,
  keysOf: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const loading = [...keysOf].filter(([, keys]) => keys.length > 0).map(([id]) => id);
  for (let i = 0; i < loading.length; i += BULK_KEYS_MAX) {
    const rows = await q.readByKeys<string, ValueHostRow>(
      "value_hosts",
      "module_id",
      loading.slice(i, i + BULK_KEYS_MAX),
    );
    for (const r of rows) {
      if (!keysOf.get(r.module_id)?.includes(r.key)) continue;
      const set = out.get(r.module_id) ?? new Set<string>();
      set.add(r.host);
      out.set(r.module_id, set);
    }
  }
  return out;
}
