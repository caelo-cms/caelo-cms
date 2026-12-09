// SPDX-License-Identifier: MPL-2.0

/**
 * The mail section of a release (epic #1893 part C, docs/dev/mail.md):
 * what a Stage freezes, and Publish live ships, of the site's mail design.
 *
 * Mail templates and the frame are site content, so they are draft state:
 * a chat's change waits on its branch, a Stage freezes the main line, the
 * staging gateway sends with it from then on, and the live gateway gets it
 * with the Publish live that ships that Stage. Frozen per release:
 *
 *   - the active theme's `mail_frame`, the site's name and the theme's
 *     logo (`published_mail_frame`);
 *   - per plugin with declared `mails`, the site's template overrides
 *     (its `caelo_mail_templates` host table) and, for every team mail,
 *     the addresses it goes to and the switches that decide whether it
 *     carries the row (`caelo_mail_team`), both into
 *     `published_plugin_rows` (shared mail-release.ts);
 *   - the SHA-256 of every team address: the site's users and the team
 *     recipients above (`published_staging_mail_team`, written to the
 *     staging database only). The staging gateway mails no one else.
 *
 * Identifiers from a manifest are checked before they reach SQL, as the
 * publisher checks the tables and columns of a plugin's
 * `publish: { when: "release" }` tables (`assertReleaseProjection`,
 * public-projection.ts): the migration job reads declarations straight
 * from the database.
 *
 * Every read is a main-line read of the plugin's own schema under its id
 * (the tables' row security admits only it).
 */

import { createHash } from "node:crypto";
import {
  MAIL_TEAM_TABLE,
  MAIL_TEMPLATES_TABLE,
  MAX_TEAM_ADDRESSES,
  mailLookupKeyString,
  mailTemplateOverride,
} from "@caelo-cms/shared/mail-release";
import { type SQL, sql } from "drizzle-orm";

/** A transaction the publisher reads and writes in. */
export interface ReleaseExtensionTx {
  execute(query: SQL): Promise<unknown>;
}

type Row = Record<string, unknown>;

/** The mail section of a frozen release. */
export interface MailRelease {
  readonly frame: string | null;
  readonly siteName: string | null;
  /** The active theme's logo as a site path (`/_caelo/media/<slug>`), or null. */
  readonly logoPath: string | null;
  /** SHA-256 of every team address, for the staging gateway. */
  readonly stagingTeam: readonly string[];
}

const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const MAIL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const CONFIG_PATH_RE = /^[a-z][a-z0-9_]{0,47}(?:\.[a-z][a-z0-9_]{0,47}){0,3}$/;
const ADDRESS_RE = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,253}$/;

interface Lookup {
  readonly table: string;
  readonly match: Readonly<Record<string, string>>;
  readonly column: string;
}

interface DeclaredMail {
  readonly name: string;
  readonly team: string | Lookup | null;
  readonly rowSwitch: Lookup | null;
}

async function rows(tx: ReleaseExtensionTx, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)) as unknown as Row[];
}

function quoted(...parts: string[]): string {
  return parts.map((p) => `"${p}"`).join(".");
}

function lookupOf(value: unknown, where: string): Lookup | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as { table?: unknown; match?: unknown; column?: unknown };
  const match = (v.match ?? {}) as Record<string, unknown>;
  if (
    typeof v.table !== "string" ||
    !IDENT_RE.test(v.table) ||
    typeof v.column !== "string" ||
    !IDENT_RE.test(v.column) ||
    Object.keys(match).length === 0 ||
    !Object.entries(match).every(
      ([k, c]) => IDENT_RE.test(k) && typeof c === "string" && IDENT_RE.test(c),
    )
  ) {
    throw new Error(`mail release: ${where} is not a valid table lookup`);
  }
  return { table: v.table, match: match as Record<string, string>, column: v.column };
}

/** The declared mails of a stored manifest, as far as the release needs them. */
export function declaredMailsOf(manifest: unknown): DeclaredMail[] {
  const mails = (manifest as { mails?: unknown } | null)?.mails;
  if (mails === undefined || mails === null) return [];
  if (typeof mails !== "object") throw new Error("mail release: manifest.mails is not an object");
  const out: DeclaredMail[] = [];
  for (const [name, decl] of Object.entries(mails as Record<string, unknown>)) {
    if (!MAIL_NAME_RE.test(name)) throw new Error(`mail release: invalid mail name "${name}"`);
    const d = (decl ?? {}) as { to?: { team?: unknown }; rowValues?: unknown };
    let team: DeclaredMail["team"] = null;
    if (d.to && "team" in d.to) {
      if (typeof d.to.team === "string") {
        if (!CONFIG_PATH_RE.test(d.to.team))
          throw new Error(`mail release: mails.${name}.to.team is not a configuration path`);
        team = d.to.team;
      } else {
        team = lookupOf(d.to.team, `mails.${name}.to.team`);
      }
    }
    const rv = d.rowValues as { switch?: unknown } | boolean | undefined;
    const rowSwitch =
      rv !== null && typeof rv === "object" && rv.switch !== undefined
        ? lookupOf(rv.switch, `mails.${name}.rowValues.switch`)
        : null;
    out.push({ name, team, rowSwitch });
  }
  return out;
}

/** A row id that stays the same release to release for the same mail and key. */
function stableId(...parts: string[]): string {
  const h = createHash("sha256").update(parts.join("\0")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function valueAt(values: unknown, path: string): unknown {
  let at: unknown = values;
  for (const part of path.split(".")) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((a): a is string => typeof a === "string")
    .map((a) => a.normalize("NFC").trim().toLowerCase())
    .filter((a) => a.length <= 254 && ADDRESS_RE.test(a))
    .slice(0, MAX_TEAM_ADDRESSES);
}

function hashOf(address: string): string {
  return createHash("sha256").update(address.normalize("NFC").trim().toLowerCase()).digest("hex");
}

async function tableExists(
  tx: ReleaseExtensionTx,
  schema: string,
  table: string,
): Promise<boolean> {
  const found = await rows(
    tx,
    sql`SELECT 1 AS x FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = ${table}`,
  );
  return found.length > 0;
}

/** Main-line rows of a lookup table: the lookup columns and the wanted column. */
async function lookupRows(
  tx: ReleaseExtensionTx,
  schema: string,
  lookup: Lookup,
): Promise<Array<{ key: string; value: unknown }>> {
  const keyColumns = Object.keys(lookup.match).sort();
  const select = [
    ...keyColumns.map((c) => `t.${quoted(c)}::text AS ${quoted(`k_${c}`)}`),
    `t.${quoted(lookup.column)} AS v`,
  ];
  const found = await rows(
    tx,
    sql`SELECT ${sql.raw(select.join(", "))} FROM ${sql.raw(quoted(schema, lookup.table))} t
        WHERE t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL`,
  );
  return found.map((r) => ({
    key: mailLookupKeyString(
      Object.fromEntries(keyColumns.map((c) => [c, String(r[`k_${c}`] ?? "")])),
    ),
    value: r.v,
  }));
}

/** An active plugin, with its stored manifest. */
export interface MailReleasePlugin {
  readonly id: string;
  readonly slug: string;
  readonly manifest: unknown;
}

/**
 * Read the mail section of the current main line. `missing` is told about
 * a plugin whose tables are not provisioned yet (the caller decides
 * whether that refuses the freeze or leaves the plugin out).
 */
export async function readMailRelease(
  tx: ReleaseExtensionTx,
  plugins: readonly MailReleasePlugin[],
  missing: (slug: string, what: string) => void,
): Promise<{ mail: MailRelease; pluginRows: Row[] }> {
  const theme = (
    await rows(
      tx,
      sql`SELECT t.mail_frame,
                 (SELECT m.slug FROM media_assets m WHERE m.id = t.logo_media_id AND m.deleted_at IS NULL) AS logo_slug
          FROM themes t WHERE t.is_active LIMIT 1`,
    )
  )[0] as { mail_frame: string | null; logo_slug: string | null } | undefined;
  const site = (await rows(tx, sql`SELECT site_name FROM site_defaults WHERE id = 1`))[0] as
    | { site_name: string | null }
    | undefined;
  const team = new Set<string>();
  for (const u of await rows(tx, sql`SELECT email FROM users WHERE deleted_at IS NULL`)) {
    if (typeof u.email === "string" && u.email.length > 0) team.add(hashOf(u.email));
  }
  const pluginRows: Row[] = [];
  for (const plugin of plugins) {
    const mails = declaredMailsOf(plugin.manifest);
    if (mails.length === 0) continue;
    const schema = `plugin_${plugin.slug.replace(/-/g, "_")}`;
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${plugin.id}, true)`);
    try {
      if (await tableExists(tx, schema, MAIL_TEMPLATES_TABLE)) {
        for (const r of await rows(
          tx,
          sql`SELECT t.id::text AS id, t.mail, t.template FROM ${sql.raw(quoted(schema, MAIL_TEMPLATES_TABLE))} t
              WHERE t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL`,
        )) {
          // An empty template is "the plugin's default": nothing to publish.
          const parsed = mailTemplateOverride.safeParse(r.template);
          if (!parsed.success || !mails.some((m) => m.name === r.mail)) continue;
          pluginRows.push({
            plugin_id: plugin.id,
            table_name: MAIL_TEMPLATES_TABLE,
            row_id: String(r.id),
            row: { mail: r.mail, template: parsed.data },
          });
        }
      } else {
        missing(plugin.slug, MAIL_TEMPLATES_TABLE);
      }
      let config: Record<string, unknown> | null = null;
      for (const mail of mails) {
        if (typeof mail.team === "string") {
          if (config === null) {
            config = {};
            if (await tableExists(tx, schema, "caelo_config")) {
              for (const r of await rows(
                tx,
                sql`SELECT t."values" AS v FROM ${sql.raw(quoted(schema, "caelo_config"))} t
                    WHERE t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL`,
              ))
                Object.assign(config, (r.v ?? {}) as Record<string, unknown>);
            } else {
              missing(plugin.slug, "caelo_config");
            }
          }
          const found = addresses(valueAt(config, mail.team));
          for (const a of found) team.add(hashOf(a));
          pluginRows.push({
            plugin_id: plugin.id,
            table_name: MAIL_TEAM_TABLE,
            row_id: stableId(plugin.id, mail.name, "team", "[]"),
            row: { kind: "team", mail: mail.name, key: "[]", addresses: found },
          });
        } else if (mail.team !== null) {
          if (!(await tableExists(tx, schema, mail.team.table))) {
            missing(plugin.slug, mail.team.table);
          } else {
            for (const r of await lookupRows(tx, schema, mail.team)) {
              const found = addresses(r.value);
              for (const a of found) team.add(hashOf(a));
              pluginRows.push({
                plugin_id: plugin.id,
                table_name: MAIL_TEAM_TABLE,
                row_id: stableId(plugin.id, mail.name, "team", r.key),
                row: { kind: "team", mail: mail.name, key: r.key, addresses: found },
              });
            }
          }
        }
        if (mail.rowSwitch !== null) {
          if (!(await tableExists(tx, schema, mail.rowSwitch.table))) {
            missing(plugin.slug, mail.rowSwitch.table);
          } else {
            for (const r of await lookupRows(tx, schema, mail.rowSwitch)) {
              pluginRows.push({
                plugin_id: plugin.id,
                table_name: MAIL_TEAM_TABLE,
                row_id: stableId(plugin.id, mail.name, "switch", r.key),
                row: { kind: "switch", mail: mail.name, key: r.key, on: r.value === true },
              });
            }
          }
        }
      }
    } finally {
      await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
    }
  }
  return {
    mail: {
      frame: theme?.mail_frame ?? null,
      siteName: site?.site_name ?? null,
      logoPath: theme?.logo_slug ? `/_caelo/media/${theme.logo_slug}` : null,
      stagingTeam: [...team].sort(),
    },
    pluginRows,
  };
}

/** Whether a frozen state's mail section has the shape this file writes. */
export function isMailRelease(value: unknown): value is MailRelease {
  const v = value as Partial<MailRelease> | null;
  return (
    v !== null &&
    typeof v === "object" &&
    (v.frame === null || typeof v.frame === "string") &&
    (v.siteName === null || typeof v.siteName === "string") &&
    (v.logoPath === null || typeof v.logoPath === "string") &&
    Array.isArray(v.stagingTeam)
  );
}

/**
 * Write a release's mail section into one public database. A state frozen
 * before the section existed carries none: the frame row is removed (the
 * gateway uses the neutral frame) and staging mails no one.
 */
export async function writeMailRelease(
  tx: ReleaseExtensionTx,
  mail: MailRelease | undefined,
  target: "live" | "staging",
): Promise<void> {
  await tx.execute(sql`DELETE FROM published_mail_frame`);
  if (mail) {
    await tx.execute(
      sql`INSERT INTO published_mail_frame (id, frame, site_name, logo_path)
          VALUES (1, ${mail.frame}, ${mail.siteName}, ${mail.logoPath})`,
    );
  }
  if (target !== "staging") return;
  await tx.execute(sql`DELETE FROM published_staging_mail_team`);
  const team = mail?.stagingTeam ?? [];
  for (let i = 0; i < team.length; i += 1000) {
    const chunk = team.slice(i, i + 1000).filter((h) => /^[0-9a-f]{64}$/.test(h));
    if (chunk.length === 0) continue;
    await tx.execute(
      sql`INSERT INTO published_staging_mail_team (recipient_hash)
          SELECT jsonb_array_elements_text((${JSON.stringify(chunk)}::text)::jsonb)
          ON CONFLICT DO NOTHING`,
    );
  }
}

/** The `published_gateway_settings` columns of an environment's mail settings. */
export const GATEWAY_MAIL_SETTINGS_COLUMNS =
  "mail_from, mail_smtp, mail_per_recipient_per_day, mail_site_per_hour, mail_team_per_hour, mail_site_url";
/** Their `jsonb_to_recordset` types. */
export const GATEWAY_MAIL_SETTINGS_RECORDSET =
  "mail_from text, mail_smtp jsonb, mail_per_recipient_per_day int, mail_site_per_hour int, mail_team_per_hour int, mail_site_url text";

/**
 * Each environment's mail settings (cms_admin `gateway_mail_config`) as
 * `published_gateway_settings` columns: the sender as one header value
 * (`"Name" <address>`), the SMTP server, the caps and the site address
 * mails link to. An environment without a sender publishes `mail_from`
 * NULL: its gateway sends no mail. Not release content: like the rest of
 * the gateway's settings, it applies with the next settings publish.
 */
export async function readGatewayMailSettings(
  tx: ReleaseExtensionTx,
  siteUrls: { readonly live: string | null; readonly staging: string | null },
): Promise<{ live: Row; staging: Row }> {
  const found = await rows(
    tx,
    sql`SELECT environment, from_address, from_name, smtp_host, smtp_port, smtp_secure,
               per_recipient_per_day, site_per_hour, team_per_hour
        FROM gateway_mail_config`,
  );
  const of = (environment: "live" | "staging"): Row => {
    const r = found.find((f) => f.environment === environment);
    if (!r) {
      throw new Error(
        `gateway_mail_config has no "${environment}" row: run the database migrations (cms_admin 1180 creates both)`,
      );
    }
    const address = typeof r.from_address === "string" ? r.from_address : null;
    const name = typeof r.from_name === "string" ? r.from_name : null;
    return {
      mail_from: address === null ? null : name === null ? address : `"${name}" <${address}>`,
      mail_smtp:
        typeof r.smtp_host === "string"
          ? { host: r.smtp_host, port: r.smtp_port, secure: r.smtp_secure }
          : null,
      mail_per_recipient_per_day: r.per_recipient_per_day,
      mail_site_per_hour: r.site_per_hour,
      mail_team_per_hour: r.team_per_hour,
      mail_site_url: siteUrls[environment],
    };
  };
  return { live: of("live"), staging: of("staging") };
}

/**
 * The mail design the live site was last released with, for the mails the
 * admin sends itself (operation mails, campaigns): the frame, site name and
 * logo, and one plugin's template overrides and team rows. Read from the
 * frozen state the live pointer names in cms_admin, never back from the
 * public database. Null `mail` before the first release carried it.
 */
export async function readLiveMailDesign(
  tx: ReleaseExtensionTx,
  pluginId: string,
): Promise<{ mail: MailRelease | null; rows: Row[] }> {
  const found = await rows(
    tx,
    sql`SELECT r.state->'mail' AS mail,
               COALESCE((SELECT jsonb_agg(jsonb_build_object('table_name', x->>'table_name', 'row', x->'row'))
                         FROM jsonb_array_elements(r.state->'pluginRows') x
                         WHERE x->>'plugin_id' = ${pluginId}
                           AND x->>'table_name' IN (${MAIL_TEMPLATES_TABLE}, ${MAIL_TEAM_TABLE})),
                        '[]'::jsonb) AS rows
        FROM projection_release_pointers p
        JOIN projection_releases r ON r.run_id = p.run_id
        WHERE p.environment = 'live'`,
  );
  const r = found[0] as { mail: unknown; rows: Row[] } | undefined;
  if (!r) return { mail: null, rows: [] };
  return { mail: isMailRelease(r.mail) ? r.mail : null, rows: r.rows };
}
