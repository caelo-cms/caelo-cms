// SPDX-License-Identifier: MPL-2.0

/**
 * What a release carries of the site's mail design (epic #1893 part C,
 * docs/dev/mail.md): shared by the admin's publisher (migrations
 * release-extensions.ts), the gateway that reads it and the plugin host.
 *
 * A Stage freezes, and Publish live ships, per plugin with declared mails:
 *
 *   - `caelo_mail_templates` rows: the site's override of a mail's
 *     template (`{ mail, template }`); a mail without a row sends the
 *     plugin's default;
 *   - `caelo_mail_team` rows: who a team mail goes to (`kind: "team"`,
 *     `addresses`) and, for a mail whose row values a form switches on or
 *     off, that switch (`kind: "switch"`, `on`), each under the lookup key
 *     of the row it belongs to (`key`; `"[]"` for a configuration leaf).
 *
 * Both land in `published_plugin_rows`; the frame, the site's name and its
 * logo in `published_mail_frame`. The gateway parses every row with these
 * schemas: the public database is attacker-writable (CLAUDE.md §2).
 */

import { z } from "zod";

/** `published_plugin_rows.table_name` of the site's template overrides. */
export const MAIL_TEMPLATES_TABLE = "caelo_mail_templates";
/** `published_plugin_rows.table_name` of team addresses and row switches. */
export const MAIL_TEAM_TABLE = "caelo_mail_team";

/** Most team addresses one team mail goes to (the `emails` leaf's limit). */
export const MAX_TEAM_ADDRESSES = 10;

/** A lookup key as one stable string: the lookup columns, sorted, with the row's values. */
export function mailLookupKeyString(key: Readonly<Record<string, string>>): string {
  return JSON.stringify(
    Object.keys(key)
      .sort()
      .map((k) => [k, key[k]]),
  );
}

const mailName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** A site's template of one mail, as stored and as published. */
export const mailTemplateOverride = z
  .object({
    subject: z.string().min(1).max(200),
    text: z.array(z.string().min(1).max(2000)).min(1).max(20),
    html: z.string().min(1).max(102_400).optional(),
  })
  .strict();

/** A published `caelo_mail_templates` row. */
export const publishedMailTemplateRow = z
  .object({ mail: mailName, template: mailTemplateOverride })
  .strict();

/** A published `caelo_mail_team` row. */
export const publishedMailTeamRow = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("team"),
      mail: mailName,
      key: z.string().max(2000),
      addresses: z.array(z.string().max(254)).max(MAX_TEAM_ADDRESSES),
    })
    .strict(),
  z
    .object({
      kind: z.literal("switch"),
      mail: mailName,
      key: z.string().max(2000),
      on: z.boolean(),
    })
    .strict(),
]);

/** A published `caelo_mail_team` row. */
export type PublishedMailTeamRow = z.infer<typeof publishedMailTeamRow>;

/** A site's template of one mail. */
export type MailTemplateOverride = z.infer<typeof mailTemplateOverride>;
