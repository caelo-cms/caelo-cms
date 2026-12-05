// SPDX-License-Identifier: MPL-2.0

/**
 * What the admin's own mails are sent with (epic #1893 part C): the mail
 * design of the live release, read from the frozen state the live pointer
 * names in cms_admin (migrations release-extensions.ts), never back from
 * the public database; and the live site's link origin and signing key.
 * A campaign or an operation's mail looks exactly like the live gateway's
 * mails, and a draft change reaches it with Publish live, as everywhere.
 */

import { readLiveMailDesign } from "@caelo-cms/migrations/release-extensions";
import { defineOperation } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import {
  MAIL_TEAM_TABLE,
  MAIL_TEMPLATES_TABLE,
  publishedMailTeamRow,
  publishedMailTemplateRow,
} from "@caelo-cms/shared/mail-release";
import { sql } from "drizzle-orm";
import { z } from "zod";

export const liveMailDesignOp = defineOperation({
  name: "mail_design.live",
  readScope: "request",
  // Why system-only: the admin's mail sender asks on a plugin's behalf;
  // the link key in the answer never reaches a plugin or the AI.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ pluginId: z.string().uuid() }).strict(),
  output: z.object({
    frame: z.string().nullable(),
    siteName: z.string().nullable(),
    logoPath: z.string().nullable(),
    overrides: z.array(publishedMailTemplateRow),
    team: z.array(publishedMailTeamRow),
    origin: z.string().nullable(),
    linkKey: z.string().nullable(),
  }),
  handler: async (_ctx, input, tx) => {
    const design = await readLiveMailDesign(tx, input.pluginId);
    const overrides = [];
    const team = [];
    for (const r of design.rows) {
      if (r.table_name === MAIL_TEMPLATES_TABLE)
        overrides.push(publishedMailTemplateRow.parse(r.row));
      else if (r.table_name === MAIL_TEAM_TABLE) team.push(publishedMailTeamRow.parse(r.row));
    }
    const base = (await tx.execute(
      sql`SELECT site_base_url FROM site_defaults WHERE id = 1`,
    )) as unknown as { site_base_url: string | null }[];
    const raw = base[0]?.site_base_url ?? null;
    const url = raw && URL.canParse(raw) ? new URL(raw) : null;
    const key = (await tx.execute(
      sql`SELECT mail_link_key FROM site_settings WHERE id = 1`,
    )) as unknown as { mail_link_key: string | null }[];
    return ok({
      frame: design.mail?.frame ?? null,
      siteName: design.mail?.siteName ?? null,
      logoPath: design.mail?.logoPath ?? null,
      overrides,
      team,
      origin: url && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : null,
      linkKey: key[0]?.mail_link_key ?? null,
    });
  },
});
