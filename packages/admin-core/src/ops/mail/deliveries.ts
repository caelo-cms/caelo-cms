// SPDX-License-Identifier: MPL-2.0

/**
 * The admin's ledger of the declared mails it sends itself (epic #1893
 * part C, docs/dev/mail.md): mails of admin operations, campaigns and test
 * mails, counted in `public_mail_deliveries` (cms_admin 0610, 1058) with
 * the outbox's mails, so one per-recipient cap and one hourly cap hold for
 * every road the admin sends on.
 *
 * - A mail to an address (`field`, `request`, `recipient`) counts against
 *   that address's cap per 24 hours (`mail_delivery_caps`).
 * - A team message (several addresses, no hash) and a test mail to the
 *   acting human count only against the site's hourly cap.
 * - Every mail but a test mail counts against the plugin's own daily cap
 *   (#1735): the lower of the cap approved with its running version and
 *   the Owner's own cap for it (plugin-caps.ts). A plugin with mails and
 *   no cap approved sends nothing.
 * - A mail that could not be sent at all (no transport, unrenderable) is a
 *   row too, so Settings → Email can say mails are being missed.
 *
 * System-only: the admin's sender is the only caller.
 */

import { defineOperation } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { readMailCaps } from "../mail_caps.js";
import { RECIPIENT_WINDOW_HOURS } from "../mail_outbox.js";
import { bindingMailCap, countPluginMailsLast24h, readPluginMailCaps } from "./plugin-caps.js";

const entry = z
  .object({
    pluginId: z.string().uuid(),
    mail: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    kind: z.enum(["team", "field", "request", "recipient", "test"]),
    recipientHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
  })
  .strict()
  .refine((e) => e.kind === "team" || e.recipientHash !== null, {
    message: "only a team message has no recipient hash",
  });

/** Kinds whose recipient has a cap per 24 hours. */
const CAPPED_KINDS = new Set(["field", "request", "recipient"]);

/** Why the ledger refused a mail. */
const MAIL_REFUSALS = ["recipient-cap", "site-cap", "plugin-cap", "plugin-no-cap"] as const;

export const reserveDeclaredMailOp = defineOperation({
  name: "public_mail_deliveries.reserve_declared",
  readScope: "request",
  // Why system-only: the admin's mail sender books its own sends.
  actorScope: ["system"],
  database: "cms_admin",
  input: entry,
  output: z.union([
    z.object({ deliveryId: z.string() }).strict(),
    z
      .object({
        refused: z.enum(MAIL_REFUSALS),
        /** For `plugin-cap`: the cap that binds, which the plugin's count reached. */
        cap: z.number().int().optional(),
        /** For `plugin-cap`: which cap binds, the one approved with the plugin or the Owner's. */
        capSource: z.enum(["granted", "owner"]).optional(),
        /** For `plugin-cap` from the Owner's cap: the cap approved with the plugin. */
        grantedCap: z.number().int().optional(),
        /** For `plugin-cap`: the plugin's mails counted in the last 24 hours. */
        count: z.number().int().optional(),
      })
      .strict(),
  ]),
  handler: async (_ctx, input, tx) => {
    // The outbox drain's lock: both roads book against one cap, and
    // parallel sends of one plugin cannot overshoot its daily cap.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('public_mail_deliveries:live'))`);
    if (input.kind !== "test") {
      const pluginCaps = await readPluginMailCaps(tx, input.pluginId);
      const binding = bindingMailCap(pluginCaps);
      if (binding === null) return ok({ refused: "plugin-no-cap" as const });
      const count = await countPluginMailsLast24h(tx, input.pluginId);
      if (count >= binding.cap) {
        return ok({
          refused: "plugin-cap" as const,
          cap: binding.cap,
          capSource: binding.source,
          count,
          ...(binding.source === "owner" && pluginCaps.granted !== null
            ? { grantedCap: pluginCaps.granted }
            : {}),
        });
      }
    }
    const caps = await readMailCaps(tx);
    const site = (await tx.execute(sql`
      SELECT count(*)::int AS n FROM public_mail_deliveries
      WHERE environment = 'live' AND created_at > now() - interval '1 hour'
        AND outcome <> 'not-set-up'
    `)) as unknown as { n: number }[];
    if ((site[0]?.n ?? 0) >= caps.livePerHour) return ok({ refused: "site-cap" as const });
    if (CAPPED_KINDS.has(input.kind) && input.recipientHash !== null) {
      const mine = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM public_mail_deliveries
        WHERE environment = 'live' AND recipient_hash = ${input.recipientHash}
          AND created_at > now() - make_interval(hours => ${RECIPIENT_WINDOW_HOURS})
          AND outcome <> 'not-set-up'
      `)) as unknown as { n: number }[];
      if ((mine[0]?.n ?? 0) >= caps.perRecipientPerDay) {
        return ok({ refused: "recipient-cap" as const });
      }
    }
    const inserted = (await tx.execute(sql`
      INSERT INTO public_mail_deliveries (environment, recipient_hash, plugin_id, template, kind)
      VALUES ('live', ${input.recipientHash}, ${input.pluginId}::uuid, ${input.mail}, ${input.kind})
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const id = inserted[0]?.id;
    if (!id) {
      return err({
        kind: "HandlerError",
        operation: "public_mail_deliveries.reserve_declared",
        message: "the delivery ledger row was not written",
      });
    }
    return ok({ deliveryId: id });
  },
});

export const finishDeclaredMailOp = defineOperation({
  name: "public_mail_deliveries.finish_declared",
  readScope: "request",
  // Why system-only: the admin's mail sender records its own outcomes.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      deliveryId: z.string().regex(/^[0-9]{1,19}$/),
      outcome: z.enum(["sent", "failed"]),
      messageId: z.string().max(200).nullable(),
      error: z.string().max(500).nullable(),
    })
    .strict(),
  output: z.object({ updated: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const r = (await tx.execute(sql`
      UPDATE public_mail_deliveries
      SET outcome = ${input.outcome}, message_id = ${input.messageId}, error = ${input.error}
      WHERE id = ${input.deliveryId}::bigint AND outcome = 'reserved'
      RETURNING id
    `)) as unknown as unknown[];
    return ok({ updated: r.length });
  },
});

export const recordDeclaredMailOp = defineOperation({
  name: "public_mail_deliveries.record_declared",
  readScope: "request",
  // Why system-only: the admin's mail sender records the mails it could not send.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      entry,
      outcome: z.enum(["not-set-up", "failed"]),
      error: z.string().max(500),
    })
    .strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const e = input.entry;
    await tx.execute(sql`
      INSERT INTO public_mail_deliveries
        (environment, recipient_hash, plugin_id, template, kind, outcome, error)
      VALUES ('live', ${e.recipientHash}, ${e.pluginId}::uuid, ${e.mail}, ${e.kind},
              ${input.outcome}, ${input.error})
    `);
    return ok({});
  },
});
