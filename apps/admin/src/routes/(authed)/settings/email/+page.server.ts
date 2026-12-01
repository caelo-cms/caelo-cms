// SPDX-License-Identifier: MPL-2.0

/**
 * P12 review pass — Owner-only email transport config.
 * Edits the singleton `email_config` row every mail is sent with (the
 * plugin host's `ctx.email.send`, the mail outbox, reset links): SMTP,
 * Resend or none. `email_config.set` checks the settings and names what is
 * missing, so this action only shapes the form into the stored config.
 */

import { describeError } from "@caelo-cms/admin-core";
import { execute } from "@caelo-cms/query-api";
import { fail } from "@sveltejs/kit";
import { requirePermission } from "#lib/server/guards.js";
import { getQueryContext } from "#lib/server/query.js";
import type { Actions, PageServerLoad } from "./$types";

/** #1337 — the Owner's caps on visitor mail (`mail_caps.get`). */
interface MailCaps {
  perRecipientPerDay: number;
  livePerHour: number;
  stagingPerHour: number;
}

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, "settings.write");
  const { adapter, registry } = getQueryContext();
  const capsResult = await execute(registry, adapter, locals.ctx, "mail_caps.get", {});
  if (!capsResult.ok) throw new Error(`mail_caps.get: ${describeError(capsResult.error)}`);
  const mailCaps = (capsResult.value as { caps: MailCaps }).caps;
  const r = await execute(registry, adapter, locals.ctx, "email_config.get", {});
  if (!r.ok) {
    return {
      config: {
        transport: "none" as const,
        fromAddress: "",
        config: {} as Record<string, unknown>,
        updatedAt: new Date(0).toISOString(),
      },
      error: r.error.kind,
      mailCaps,
    };
  }
  return {
    config: (
      r.value as {
        config: {
          transport: "none" | "smtp" | "resend" | "ses";
          fromAddress: string;
          config: Record<string, unknown>;
          updatedAt: string;
        };
      }
    ).config,
    error: null,
    mailCaps,
  };
};

/**
 * The form's SMTP fields as the stored shape, `{ host, port, secure,
 * auth?: { user, pass } }` (#1836). Not validated here: the op names every
 * missing or contradictory field.
 */
function smtpConfigFromForm(form: FormData): Record<string, unknown> {
  const text = (key: string) => {
    const v = form.get(key);
    return typeof v === "string" ? v.trim() : "";
  };
  const user = text("smtpUser");
  // A password is taken as typed: spaces can be part of it.
  const passValue = form.get("smtpPass");
  const pass = typeof passValue === "string" ? passValue : "";
  return {
    host: text("smtpHost"),
    port: Number(text("smtpPort")),
    secure: text("smtpEncryption") === "tls",
    ...(user || pass ? { auth: { user, pass } } : {}),
  };
}

export const actions: Actions = {
  save: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const transport = form.get("transport");
    const fromAddress = form.get("fromAddress");
    const apiKey = form.get("apiKey");
    // `ses` passes through so email_config.set refuses it with the way to
    // reach SES over SMTP instead.
    if (typeof transport !== "string" || !["none", "smtp", "resend", "ses"].includes(transport)) {
      return fail(400, { error: "transport must be one of none / smtp / resend" });
    }
    let cfg: Record<string, unknown> = {};
    if (transport === "resend") {
      if (typeof apiKey !== "string" || apiKey.length < 8) {
        return fail(400, { error: "Resend API key required" });
      }
      cfg = { apiKey };
    } else if (transport === "smtp") {
      cfg = smtpConfigFromForm(form);
    }
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "email_config.set", {
      transport,
      fromAddress: typeof fromAddress === "string" ? fromAddress : "",
      config: cfg,
    });
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    return { ok: true, message: "Email config saved. The next mail goes out with it." };
  },
  testSend: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const to = form.get("to");
    if (typeof to !== "string" || !to.includes("@")) {
      return fail(400, { error: "Provide a valid 'to' address." });
    }
    // One code path for the panel and the AI's send_test_email tool.
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "email_config.send_test", { to });
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    const v = r.value as { messageId: string };
    return { ok: true, message: `Sent test email (id ${v.messageId}).` };
  },
  /** #1337 — the Owner sets the caps on visitor mail directly (the AI proposes). */
  saveCaps: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const num = (k: string) => Number.parseInt(String(form.get(k) ?? ""), 10);
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "mail_caps.set", {
      perRecipientPerDay: num("perRecipientPerDay"),
      livePerHour: num("livePerHour"),
      stagingPerHour: num("stagingPerHour"),
    });
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    return { ok: true, message: "Mail caps saved." };
  },
  /** #1337 — the sending domain's DNS records as the provider sees them. */
  checkDomain: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "email_config.sender_domain", {
      verify: form.get("verify") === "1",
    });
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    return {
      domainStatus: r.value as {
        found: boolean;
        domain: string;
        status?: string;
        verificationStarted?: boolean;
        records?: Array<{
          purpose: string;
          type: string;
          name: string;
          value: string;
          priority: number | null;
          status: string;
        }>;
      },
    };
  },
};
