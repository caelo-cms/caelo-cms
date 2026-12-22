// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — put one table of a loaded format-2 plugin back the way a
 * format-1 install held it, by SQL only (format-1 plugins no longer
 * load): no admin twin, and in each public database the old table as the
 * format-1 schema emitter created it, with its row security on the plugin
 * and its rows. The plugin's provisioning digests go in every database,
 * as an update brings new DDL, so the next load runs the legacy step and
 * the DDL. Format 1's column types: `string`/`text` → text, `uuid` →
 * uuid, `int` → integer, `jsonb` → jsonb, `timestamp` → `timestamptz NOT
 * NULL DEFAULT now()`, `timestamp_nullable` → timestamptz, `enum:a,b` →
 * text with a CHECK; every table had `id uuid PRIMARY KEY`.
 *
 * {@link rewindAdminTableToFormatOne} does the same for a table format 1
 * kept in the admin's private storage.
 */

import { SQL } from "bun";

/** One public database's old rows: every column named, `id` included. */
type Rows = readonly Readonly<Record<string, unknown>>[];

async function onDb(url: string, pluginId: string, fn: (tx: SQL) => Promise<unknown>) {
  const conn = new SQL(url);
  try {
    await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      await fn(tx as unknown as SQL);
    });
  } finally {
    await conn.end();
  }
}

/**
 * @param opts.columns the old table's column definitions after `id`, as format 1 emitted them
 * @param opts.rows the rows each public database held
 */
export async function rewindToFormatOne(opts: {
  readonly slug: string;
  readonly pluginId: string;
  readonly table: string;
  readonly columns: string;
  readonly rows: { readonly live: Rows; readonly staging: Rows };
}): Promise<void> {
  const schema = `plugin_${opts.slug.replaceAll("-", "_")}`;
  const fq = `"${schema}"."${opts.table}"`;
  const urls = {
    admin: process.env.ADMIN_DATABASE_URL,
    live: process.env.PUBLIC_ADMIN_DATABASE_URL,
    staging: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  };
  if (!urls.admin || !urls.live || !urls.staging) throw new Error("DB URLs required");
  await onDb(urls.admin, opts.pluginId, async (tx) => {
    await tx.unsafe(`DROP TABLE IF EXISTS ${fq}`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
  });
  const scope = `caelo_setting_is('caelo.plugin_id', '${opts.pluginId}')`;
  for (const [url, rows] of [
    [urls.live, opts.rows.live],
    [urls.staging, opts.rows.staging],
  ] as const)
    await onDb(url, opts.pluginId, async (tx) => {
      await tx.unsafe(`DROP TABLE IF EXISTS ${fq}`);
      await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
      await tx.unsafe(`
        CREATE TABLE ${fq} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${opts.columns});
        ALTER TABLE ${fq} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE ${fq} FORCE ROW LEVEL SECURITY;
        CREATE POLICY "${schema}_${opts.table}_plugin_scope" ON ${fq}
          USING (${scope}) WITH CHECK (${scope});`);
      if (rows.length > 0)
        await tx.unsafe(
          `INSERT INTO ${fq} SELECT * FROM jsonb_populate_recordset(NULL::${fq}, ($1::text)::jsonb)`,
          [JSON.stringify(rows)],
        );
    });
}

/**
 * Put an admin table of a loaded format-2 plugin back the way format 1's
 * private storage held it, by SQL: the same table (format 1's admin
 * tables had the same `caelo_` branch and history columns) without the
 * host columns format 2 added, with the columns format 1 had and format 2
 * dropped, and with its rows on the main line. The admin's provisioning
 * digest goes, so the next load runs the legacy step and the admin DDL.
 *
 * @param opts.drop the format-2 columns format 1 did not have (`environment`, `caelo_import_id`, …)
 * @param opts.add format 1's columns that format 2 dropped, each as an SQL column definition
 * @param opts.rows the rows format 1 held, each naming the same columns
 */
export async function rewindAdminTableToFormatOne(opts: {
  readonly slug: string;
  readonly pluginId: string;
  readonly table: string;
  readonly drop: readonly string[];
  readonly add?: readonly string[];
  readonly rows: Rows;
}): Promise<void> {
  const schema = `plugin_${opts.slug.replaceAll("-", "_")}`;
  const fq = `"${schema}"."${opts.table}"`;
  const url = process.env.ADMIN_DATABASE_URL;
  if (!url) throw new Error("DB URLs required");
  await onDb(url, opts.pluginId, async (tx) => {
    for (const column of opts.drop)
      await tx.unsafe(`ALTER TABLE ${fq} DROP COLUMN IF EXISTS "${column}"`);
    for (const def of opts.add ?? []) await tx.unsafe(`ALTER TABLE ${fq} ADD COLUMN ${def}`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
    const columns = Object.keys(opts.rows[0] ?? {});
    if (columns.length > 0) {
      const list = columns.map((c) => `"${c}"`).join(", ");
      await tx.unsafe(
        `INSERT INTO ${fq} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${fq}, ($1::text)::jsonb)`,
        [JSON.stringify(opts.rows)],
      );
    }
  });
}
