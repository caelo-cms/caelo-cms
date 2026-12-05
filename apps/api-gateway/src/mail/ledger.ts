// SPDX-License-Identifier: MPL-2.0

/**
 * The gateway's mail ledger (epic #1893 part C, cms_public 1066,
 * docs/dev/mail.md): every mail this gateway sends or holds back is one
 * row of `gateway_mail_deliveries`, so the caps hold across instances.
 *
 * Each reservation runs in its own short system transaction under one
 * advisory lock, so two requests at once cannot both take the last slot:
 *
 *   - every mail counts against the site's hourly cap (`site-cap`);
 *   - a mail to an address a visitor typed counts against that address's
 *     daily cap (`recipient-cap`), by the SHA-256 of the address;
 *   - a team message counts against the team's hourly budget. Past it the
 *     message is held; the first held message of a mail after an hour
 *     without a summary reserves one summary mail instead, which stands for
 *     every message held since the last one (#1848).
 *
 * A mail that took a slot and failed still counts: the provider may have
 * spent quota on it. Rows older than 30 days are removed a few at a time by
 * the reservations themselves (no timer: the gateway works only inside a
 * request, CLAUDE.md §11.B).
 */

import type { MailLedger, MailLedgerEntry, MailReservation } from "@caelo-cms/plugin-host/gateway";
import type { DatabaseAdapter } from "@caelo-cms/query-api";
import { type SQL, sql } from "drizzle-orm";

const SYSTEM_CTX = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "gateway-mail-ledger",
};

/** The one lock every reservation serialises on (distinct from the visitor-AI ledger's). */
const LEDGER_LOCK = sql`SELECT pg_advisory_xact_lock(220, 1896)`;

/** Rows that took a slot: the provider was, or may have been, asked to send them. */
const SPENT = sql`outcome IN ('reserved', 'sent', 'failed')`;

/** The caps a reservation is checked against (published settings). */
export interface GatewayMailCaps {
  readonly perRecipientPerDay: number;
  readonly sitePerHour: number;
  readonly teamPerHour: number;
}

type GatewayKind = "team" | "field" | "request";

function gatewayKind(entry: MailLedgerEntry): GatewayKind {
  if (entry.kind === "team" || entry.kind === "field" || entry.kind === "request")
    return entry.kind;
  // A `recipient` (campaign) or `test` mail is the admin's; the gateway never sends one.
  throw new Error(`the gateway sends no "${entry.kind}" mail; the admin sends those`);
}

async function count(tx: { execute(q: SQL): Promise<unknown> }, q: SQL): Promise<number> {
  const rows = (await tx.execute(q)) as unknown as { n: number | string }[];
  return Number(rows[0]?.n ?? 0);
}

/** The ledger of one gateway, under the caps published for it. */
export function gatewayMailLedger(adapter: DatabaseAdapter, caps: GatewayMailCaps): MailLedger {
  return {
    reserve: (entry) =>
      adapter.withPublicTransaction(SYSTEM_CTX, async (tx): Promise<MailReservation> => {
        const kind = gatewayKind(entry);
        await tx.execute(LEDGER_LOCK);
        await tx.execute(sql`
          DELETE FROM gateway_mail_deliveries WHERE id IN (
            SELECT id FROM gateway_mail_deliveries
            WHERE created_at < now() - interval '30 days'
            ORDER BY created_at LIMIT 100)
        `);
        const insert = async (rowKind: string, outcome: string): Promise<string> => {
          const rows = (await tx.execute(sql`
            INSERT INTO gateway_mail_deliveries (plugin_id, mail, kind, recipient_hash, outcome)
            VALUES (${entry.pluginId}::uuid, ${entry.mail}, ${rowKind}, ${entry.recipientHash}, ${outcome})
            RETURNING id::text AS id
          `)) as unknown as { id: string }[];
          const id = rows[0]?.id;
          if (!id) throw new Error("the mail ledger returned no row id");
          return id;
        };
        const siteSpent = await count(
          tx,
          sql`SELECT count(*) AS n FROM gateway_mail_deliveries
              WHERE created_at > now() - interval '1 hour' AND ${SPENT}`,
        );
        if (siteSpent >= caps.sitePerHour) {
          await insert(kind, "capped");
          return { ok: false, reason: "site-cap" };
        }
        if (kind === "team") {
          const teamSpent = await count(
            tx,
            sql`SELECT count(*) AS n FROM gateway_mail_deliveries
                WHERE created_at > now() - interval '1 hour' AND kind = 'team' AND ${SPENT}`,
          );
          if (teamSpent < caps.teamPerHour)
            return { ok: true, id: await insert("team", "reserved") };
          await insert("team", "held");
          const summaries = await count(
            tx,
            sql`SELECT count(*) AS n FROM gateway_mail_deliveries
                WHERE plugin_id = ${entry.pluginId}::uuid AND mail = ${entry.mail}
                  AND kind = 'summary'
                  AND created_at > now() - interval '1 hour'`,
          );
          if (summaries > 0) return { ok: false, reason: "held", summaryDue: null };
          const held = (await tx.execute(sql`
            UPDATE gateway_mail_deliveries SET outcome = 'summarised'
            WHERE plugin_id = ${entry.pluginId}::uuid AND mail = ${entry.mail} AND outcome = 'held'
              AND created_at > now() - interval '30 days'
            RETURNING id
          `)) as unknown as unknown[];
          const id = await insert("summary", "reserved");
          return { ok: false, reason: "held", summaryDue: { id, held: held.length } };
        }
        if (entry.recipientHash === null)
          throw new Error(`a "${kind}" mail needs its recipient's hash`);
        const recipientSpent = await count(
          tx,
          sql`SELECT count(*) AS n FROM gateway_mail_deliveries
              WHERE recipient_hash = ${entry.recipientHash}
                AND created_at > now() - interval '1 day' AND ${SPENT}`,
        );
        if (recipientSpent >= caps.perRecipientPerDay) {
          await insert(kind, "capped");
          return { ok: false, reason: "recipient-cap" };
        }
        return { ok: true, id: await insert(kind, "reserved") };
      }),
    finish: async (id, outcome, detail) => {
      await adapter.withPublicTransaction(SYSTEM_CTX, async (tx) => {
        await tx.execute(sql`
          UPDATE gateway_mail_deliveries
          SET outcome = ${outcome}, error = ${detail.error?.slice(0, 500) ?? null},
              message_id = ${detail.messageId?.slice(0, 200) ?? null}
          WHERE id = ${id}::bigint
        `);
      });
    },
    record: async (entry, outcome, error) => {
      const kind = gatewayKind(entry);
      await adapter.withPublicTransaction(SYSTEM_CTX, async (tx) => {
        await tx.execute(sql`
          INSERT INTO gateway_mail_deliveries (plugin_id, mail, kind, recipient_hash, outcome, error)
          VALUES (${entry.pluginId}::uuid, ${entry.mail}, ${kind}, ${entry.recipientHash},
                  ${outcome}, ${error.slice(0, 500)})
        `);
      });
    },
  };
}
