// SPDX-License-Identifier: MPL-2.0

/**
 * Empty every table of a plugin's schema (`plugin_<slug>`) in each given
 * database, as the plugin (its tables' row policy). A format-2 plugin
 * (epic #1893) keeps admin twins of all its tables in cms_admin and the
 * outside twins of its collect, both and publish-now tables in each public
 * database; a suite that loads it empties all of them, or it leaks the
 * rows of one run into the next. The host's own tables in the schema
 * (`caelo_*`: the plugin's configuration, its mail templates) stay. The
 * plugin must be loaded (its row names the id the tables' policy is set
 * to); a schema not provisioned yet is skipped.
 */

import { SQL } from "bun";

export async function wipePluginTableRows(urls: readonly string[], slug: string): Promise<void> {
  const schema = `plugin_${slug.replaceAll("-", "_")}`;
  const adminUrl = process.env.ADMIN_DATABASE_URL;
  if (!adminUrl) throw new Error("ADMIN_DATABASE_URL required");
  const admin = new SQL(adminUrl);
  let pluginId: string | null = null;
  try {
    pluginId = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const rows = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${slug}`) as {
        id: string;
      }[];
      return rows[0]?.id ?? null;
    });
  } finally {
    await admin.end();
  }
  if (pluginId === null) return;
  for (const url of urls) {
    const sql = new SQL(url);
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
        const tables = (await tx`SELECT table_name FROM information_schema.tables
                                  WHERE table_schema = ${schema} AND table_type = 'BASE TABLE'
                                    AND table_name NOT LIKE 'caelo\\_%'`) as {
          table_name: string;
        }[];
        for (const t of tables) await tx.unsafe(`DELETE FROM "${schema}"."${t.table_name}"`);
      });
    } finally {
      await sql.end();
    }
  }
}
