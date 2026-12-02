// SPDX-License-Identifier: MPL-2.0

/**
 * The mail transports (P12; moved here from admin-core for epic #1893 part
 * C, so the gateway sends with the same code as the admin).
 *
 * Builds an `EmailTransport` from a transport row: the admin's singleton
 * `email_config` row, or a gateway's own key file with its published
 * sender (docs/dev/mail.md):
 *   - `resend` — one fetch to api.resend.com; zero deps.
 *   - `smtp`   — any mail provider's SMTP submission port, through
 *                nodemailer (#1836, `smtp.ts`).
 *   - `none`   — no transport; the caller says no mail goes out.
 *
 * `ses` is accepted by the admin's table but not implemented: every write
 * path refuses it (`email_config.set`, `email_config.propose_set`, the
 * panel) and points at SES's SMTP interface, which the `smtp` transport
 * speaks.
 *
 * Every send carries a text part next to the HTML, and an optional abort
 * signal: the gateway sends inside the visitor's request and gives up
 * after its bound, so a slow provider never holds the answer.
 */

import type { EmailTransport } from "../../dispatch.js";
import { makeSmtpTransport } from "./smtp.js";
import { checkSmtpConfig } from "./smtp-config.js";

/** A transport's settings: which transport, the sender, and its config (key or SMTP settings). */
export interface EmailConfigRow {
  readonly transport: "none" | "smtp" | "resend" | "ses";
  readonly fromAddress: string;
  readonly config: Record<string, unknown>;
}

/**
 * Why SES cannot be configured, with the way to send through it anyway.
 * One text for every write path that refuses it.
 */
export const SES_NOT_IMPLEMENTED =
  "the SES transport is not implemented: send through SES's SMTP interface instead — transport smtp, host email-smtp.<region>.amazonaws.com, port 587, secure false, auth.user = the SES SMTP user name (the Owner enters the SES SMTP password)";

/**
 * The transport for this config, or undefined for `none`. A config that
 * cannot deliver (see {@link emailDeliveryProblem}) gets a transport whose
 * every send throws that reason, so a caller that only sends still fails
 * with the step to take.
 */
export function buildEmailTransport(cfg: EmailConfigRow): EmailTransport | undefined {
  if (cfg.transport === "none") return undefined;
  if (cfg.transport === "resend") return makeResendTransport(cfg);
  if (cfg.transport === "smtp") {
    const smtp = checkSmtpConfig(cfg.config, "stored");
    if (!smtp.ok) {
      return makeRefusingTransport(
        `the SMTP settings cannot be used (${smtp.problem}); save them again at Settings → Email`,
      );
    }
    return makeSmtpTransport(smtp.config, cfg.fromAddress);
  }
  return makeRefusingTransport(SES_NOT_IMPLEMENTED);
}

/**
 * Why this config cannot deliver mail, or null when it can. A caller that
 * must tell the user "no mail will arrive" (the `/forgot` page, plugin
 * activation, the mail outbox) asks this instead of checking for a
 * transport. "Can deliver" means complete settings; whether the provider
 * accepts them only a send shows (`email_config.send_test`).
 */
export function emailDeliveryProblem(cfg: EmailConfigRow): string | null {
  if (cfg.transport === "none") return "no email transport is set up";
  if (cfg.transport === "ses") return 'the "ses" email transport is not implemented';
  if (cfg.transport === "smtp") {
    const smtp = checkSmtpConfig(cfg.config, "stored");
    return smtp.ok ? null : `the SMTP settings are incomplete: ${smtp.problem}`;
  }
  if (!(cfg.config as { apiKey?: string }).apiKey) return "the Resend transport has no API key";
  return null;
}

function makeResendTransport(cfg: EmailConfigRow): EmailTransport {
  const apiKey = (cfg.config as { apiKey?: string }).apiKey;
  if (!apiKey) {
    return makeRefusingTransport("the Resend transport has no API key; add it at Settings → Email");
  }
  return {
    send: async ({ to, subject, html, text, replyTo, headers, signal }) => {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: cfg.fromAddress,
          to: [to],
          subject,
          html,
          ...(text !== undefined ? { text } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
          ...(headers ? { headers } : {}),
        }),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`resend send failed (${res.status}): ${body.slice(0, 500)}`);
      }
      const json = (await res.json().catch(() => ({}))) as { id?: string };
      return { messageId: json.id ?? `resend-${Date.now()}` };
    },
  };
}

function makeRefusingTransport(reason: string): EmailTransport {
  return {
    send: async () => {
      throw new Error(`email transport cannot send: ${reason}`);
    },
  };
}
