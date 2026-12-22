// SPDX-License-Identifier: MPL-2.0

/**
 * What the admin published for this gateway's mails (epic #1893 part C,
 * docs/dev/mail.md): the settings (sender, SMTP server, caps, site
 * address, link key), the release's mail design (frame, site name, logo)
 * and a plugin's template overrides, team addresses and row switches.
 *
 * Read per send, in one short transaction: a visitor's write triggers at
 * most a few mails, and reading fresh means a Stage or Publish live
 * applies to the very next mail. Everything is parsed: the public database
 * is attacker-writable (CLAUDE.md §2), so a broken row is refused, never
 * sent.
 */

import type { DatabaseAdapter } from "@caelo-cms/query-api";
import {
  MAIL_TEAM_TABLE,
  MAIL_TEMPLATES_TABLE,
  type MailTemplateOverride,
  type PublishedMailTeamRow,
  publishedMailTeamRow,
  publishedMailTemplateRow,
} from "@caelo-cms/shared/mail-release";
import { sql } from "drizzle-orm";
import { z } from "zod";

const SYSTEM_CTX = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "gateway-mail",
};

const settingsRow = z.object({
  mail_from: z.string().max(400).nullable(),
  mail_smtp: z
    .object({
      host: z.string().min(1).max(253),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(),
    })
    .strict()
    .nullable(),
  mail_per_recipient_per_day: z.number().int().min(1).max(100).nullable(),
  mail_site_per_hour: z.number().int().min(1).max(100_000).nullable(),
  mail_team_per_hour: z.number().int().min(1).max(1000).nullable(),
  mail_site_url: z.string().max(300).nullable(),
  mail_link_key: z.string().nullable(),
});

const frameRow = z.object({
  frame: z.string().max(102_400).nullable(),
  site_name: z.string().max(300).nullable(),
  logo_path: z.string().max(500).nullable(),
});

/** This gateway's mail settings. */
export interface GatewayMailSettings {
  /** The sender header value; null: this environment sends no mail. */
  readonly from: string | null;
  readonly smtp: { readonly host: string; readonly port: number; readonly secure: boolean } | null;
  readonly caps: {
    readonly perRecipientPerDay: number;
    readonly sitePerHour: number;
    readonly teamPerHour: number;
  };
  readonly siteUrl: string | null;
  readonly linkKey: string | null;
}

/** The release's mail design and one plugin's mail rows. */
export interface PublishedMail {
  readonly settings: GatewayMailSettings;
  readonly frame: string | null;
  readonly siteName: string | null;
  readonly logoPath: string | null;
  readonly overrides: ReadonlyMap<string, MailTemplateOverride>;
  readonly team: readonly PublishedMailTeamRow[];
}

/** Why the published mail state cannot be used, for the ledger's record. */
export class PublishedMailError extends Error {
  override readonly name = "PublishedMailError";
}

/** Read this gateway's published mail state for one plugin. */
export async function readPublishedMail(
  adapter: DatabaseAdapter,
  pluginId: string,
): Promise<PublishedMail> {
  return adapter.withPublicTransaction(SYSTEM_CTX, async (tx) => {
    const settings = (await tx.execute(sql`
      SELECT mail_from, mail_smtp, mail_per_recipient_per_day, mail_site_per_hour,
             mail_team_per_hour, mail_site_url, mail_link_key
      FROM published_gateway_settings WHERE id = 1
    `)) as unknown as unknown[];
    const s = settingsRow.safeParse(settings[0]);
    if (!s.success)
      throw new PublishedMailError(
        settings.length === 0
          ? "the admin has not published the gateway settings yet"
          : "the published mail settings have an unknown shape",
      );
    const frames = (await tx.execute(
      sql`SELECT frame, site_name, logo_path FROM published_mail_frame WHERE id = 1`,
    )) as unknown as unknown[];
    const f = frames.length === 0 ? null : frameRow.safeParse(frames[0]);
    if (f && !f.success)
      throw new PublishedMailError("the published mail frame has an unknown shape");
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`);
    const rows = (await tx.execute(sql`
      SELECT table_name, row FROM published_plugin_rows
      WHERE plugin_id = ${pluginId}::uuid
        AND table_name IN (${MAIL_TEMPLATES_TABLE}, ${MAIL_TEAM_TABLE})
    `)) as unknown as { table_name: string; row: unknown }[];
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
    const overrides = new Map<string, MailTemplateOverride>();
    const team: PublishedMailTeamRow[] = [];
    for (const r of rows) {
      if (r.table_name === MAIL_TEMPLATES_TABLE) {
        const t = publishedMailTemplateRow.safeParse(r.row);
        if (!t.success)
          throw new PublishedMailError("a published mail template has an unknown shape");
        overrides.set(t.data.mail, t.data.template);
      } else {
        const t = publishedMailTeamRow.safeParse(r.row);
        if (!t.success) throw new PublishedMailError("a published team row has an unknown shape");
        team.push(t.data);
      }
    }
    const v = s.data;
    return {
      settings: {
        from: v.mail_from,
        smtp: v.mail_smtp,
        caps: {
          perRecipientPerDay: v.mail_per_recipient_per_day ?? 1,
          sitePerHour: v.mail_site_per_hour ?? 1,
          teamPerHour: v.mail_team_per_hour ?? 1,
        },
        siteUrl: v.mail_site_url,
        linkKey: v.mail_link_key,
      },
      frame: f?.data.frame ?? null,
      siteName: f?.data.site_name ?? null,
      logoPath: f?.data.logo_path ?? null,
      overrides,
      team,
    };
  });
}

/** Which of `hashes` belong to the site's team as of the last Stage (staging only). */
export async function stagingTeamHashes(
  adapter: DatabaseAdapter,
  hashes: readonly string[],
): Promise<Set<string>> {
  const wanted = hashes.filter((h) => /^[0-9a-f]{64}$/.test(h));
  if (wanted.length === 0) return new Set();
  return adapter.withPublicTransaction(SYSTEM_CTX, async (tx) => {
    const found = (await tx.execute(sql`
      SELECT recipient_hash FROM published_staging_mail_team
      WHERE recipient_hash IN (SELECT jsonb_array_elements_text((${JSON.stringify(wanted)}::text)::jsonb))
    `)) as unknown as { recipient_hash: string }[];
    return new Set(found.map((r) => r.recipient_hash));
  });
}
