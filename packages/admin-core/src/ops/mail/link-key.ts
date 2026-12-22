// SPDX-License-Identifier: MPL-2.0

/**
 * #1432 — the key the admin signs its mail links with (an unsubscribe
 * link of a mail to a list's recipients), read for the plugin host. The
 * admin creates and holds it in cms_admin (`site_settings.mail_link_key`,
 * migration 0635) and publishes it one way to the live gateway, which
 * checks the links with its copy (plugin-host `mail-link-token.ts`).
 */

import { defineOperation } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

export const mailLinkKeyOp = defineOperation({
  name: "public_mail_deliveries.link_config",
  readScope: "request",
  // Why system-only: the plugin host asks on a plugin's behalf for the key
  // the admin's mail links are signed with; a plugin only ever gets the
  // finished link.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ key: z.string().nullable() }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(
      sql`SELECT mail_link_key FROM site_settings WHERE id = 1`,
    )) as unknown as { mail_link_key: string | null }[];
    return ok({ key: rows[0]?.mail_link_key ?? null });
  },
});
