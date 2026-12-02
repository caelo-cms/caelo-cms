// SPDX-License-Identifier: MPL-2.0

/**
 * P12 review pass — email transport singleton.
 *
 * The plugin host's `ctx.email.send` is dispatched to whatever transport
 * this row names: `none`, `smtp` or `resend`. `ses` is in the table's
 * CHECK but not implemented, so every write refuses it (#1836). Owner-only
 * writes; reads open to everyone (the system needs to read it at boot to
 * construct the transport).
 */

import { defineOperation } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import { resendSenderDomain, SenderDomainError, senderDomainOf } from "../email/sender-domain.js";
import { checkSmtpConfig } from "../email/smtp-config.js";
import {
  buildEmailTransport,
  emailDeliveryProblem,
  SES_NOT_IMPLEMENTED,
} from "../email/transport.js";

const transportEnum = z.enum(["none", "smtp", "resend", "ses"]);

const emailConfigShape = z.object({
  transport: transportEnum,
  fromAddress: z.string(),
  config: z.record(z.string(), z.unknown()),
  updatedAt: z.string(),
});

/** The value a redacted transport secret reads as: it says "set", never what. */
const REDACTED_SECRET = "[redacted]";

/**
 * Key names that hold transport credentials (SMTP `auth.pass`, Resend
 * `apiKey`, SES `accessKeyId` / `secretAccessKey`) — matched by name at any
 * depth so a future transport's `token` or `clientSecret` is covered
 * without a list to keep in sync.
 */
const SECRET_KEY = /pass(word)?|secret|api[-_]?key|access[-_]?key|token|credential/i;

/**
 * #588 — `config_json` with every credential value replaced by
 * {@link REDACTED_SECRET}. Presence survives (a set key still reads as set),
 * the value does not, so an AI or plugin caller can tell "the API key is
 * configured" without ever holding it (CLAUDE.md §7).
 */
function redactTransportSecrets(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (SECRET_KEY.test(key) && value !== undefined && value !== null && value !== "") {
      out[key] = REDACTED_SECRET;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = redactTransportSecrets(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export const getEmailConfigOp = defineOperation({
  name: "email_config.get",
  readOnly: true,
  readScope: "request",
  // Open to the AI so it can see whether email is set up; transport
  // secrets are redacted for every actor that is not a human or the
  // system (#588) — only the Owner's panel and the transport builder
  // ever see them.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ config: emailConfigShape }),
  handler: async (ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT transport, from_address, config_json, updated_at
      FROM email_config WHERE id = 1 LIMIT 1
    `)) as unknown as {
      transport: "none" | "smtp" | "resend" | "ses";
      from_address: string;
      config_json: Record<string, unknown>;
      updated_at: string | Date;
    }[];
    const r = rows[0];
    if (!r) {
      // Migration seeds the row, but if a fresh DB skips that we still
      // return the safe default so callers don't crash.
      return ok({
        config: {
          transport: "none" as const,
          fromAddress: "",
          config: {},
          updatedAt: new Date(0).toISOString(),
        },
      });
    }
    return ok({
      config: {
        transport: r.transport,
        fromAddress: r.from_address,
        config:
          ctx.actorKind === "human" || ctx.actorKind === "system"
            ? r.config_json
            : redactTransportSecrets(r.config_json),
        updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
      },
    });
  },
});

export const setEmailConfigOp = defineOperation({
  name: "email_config.set",
  readScope: "request",
  // Why human-only: transport credentials (API key / SMTP password); the AI reaches it through
  // propose_set_email_config, whose secrets the Owner supplies at approval.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      transport: transportEnum,
      fromAddress: z.string().max(254),
      config: z.record(z.string(), z.unknown()),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const refuse = (message: string) =>
      err({ kind: "HandlerError" as const, operation: "email_config.set", message });
    if (input.transport === "ses") return refuse(SES_NOT_IMPLEMENTED);
    if (input.transport !== "none" && input.fromAddress.trim() === "") {
      return refuse("fromAddress is required for non-`none` transports");
    }
    // #1836 — a transport is saved only with settings it can send with, so
    // a broken one fails here and not on the first mail.
    if (input.transport === "smtp") {
      const smtp = checkSmtpConfig(input.config, "stored");
      if (!smtp.ok) return refuse(`the SMTP settings cannot be used: ${smtp.problem}`);
    }
    if (input.transport === "resend") {
      const cfg = input.config as { apiKey?: unknown };
      if (typeof cfg.apiKey !== "string" || cfg.apiKey.length < 8) {
        return refuse("resend transport requires { apiKey: string }");
      }
    }
    if (
      emailDeliveryProblem({
        transport: input.transport,
        fromAddress: input.fromAddress,
        config: input.config,
      }) !== null
    ) {
      // #1337 / #1334 — a plugin that `requires: ["email"]` cannot be
      // activated without a working transport; switching to one that cannot
      // deliver (`none`; the checks above refuse every other) under a running one
      // would leave its confirmation and reset mails queued forever
      // (password accounts that can never be verified). §2: refuse and name
      // the step instead of degrading silently.
      const needing = (await tx.execute(sql`
        SELECT slug FROM plugins
        WHERE status = 'active'
          AND jsonb_typeof(manifest_json -> 'requires') = 'array'
          AND (manifest_json -> 'requires') ? 'email'
        ORDER BY slug
      `)) as unknown as { slug: string }[];
      if (needing.length > 0) {
        const slugs = needing.map((r) => `"${r.slug}"`).join(", ");
        return err({
          kind: "HandlerError",
          operation: "email_config.set",
          message: `the mail transport cannot be switched to one that does not deliver while ${slugs} ${needing.length === 1 ? "sends" : "send"} mail (sign-up confirmations, password resets): deactivate ${needing.length === 1 ? "it" : "them"} at Settings → Plugins first, or keep a transport configured`,
        });
      }
    }
    // The migration seeds row id=1 with `transport='none'`, so an UPDATE
    // is the right path. INSERT (with implicit id from the IDENTITY
    // generator) is the fresh-DB fallback. Postgres rejects explicit id
    // writes on `GENERATED ALWAYS AS IDENTITY` columns; sticking to
    // UPDATE + INSERT(no-id) sidesteps that entirely.
    // Bind config as a JSON string + cast to jsonb. Drizzle binds raw
    // JS objects as Postgres jsonb arrays sometimes; the explicit
    // string + cast is safer + matches the existing site_defaults
    // pattern.
    const configJson = sql.raw(`'${JSON.stringify(input.config).replace(/'/g, "''")}'::jsonb`);
    const updated = (await tx.execute(sql`
      UPDATE email_config SET
        transport    = ${input.transport},
        from_address = ${input.fromAddress},
        config_json  = ${configJson},
        updated_at   = now(),
        updated_by   = ${ctx.actorId}::uuid
      WHERE id = 1
      RETURNING id
    `)) as unknown as Array<{ id: number }>;
    if (updated.length === 0) {
      await tx.execute(sql`
        INSERT INTO email_config (transport, from_address, config_json, updated_by)
        VALUES (
          ${input.transport},
          ${input.fromAddress},
          ${configJson},
          ${ctx.actorId}::uuid
        )
      `);
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "email_config.set",
      input: { transport: input.transport, fromAddress: input.fromAddress }, // omit secrets
      succeeded: true,
      resultSummary: `transport=${input.transport}`,
    });
    return ok({});
  },
});

/** Subject of the transport self-test — fixed so the op cannot carry content. */
export const EMAIL_TEST_SUBJECT = "Caelo email transport test";
const EMAIL_TEST_HTML = "<p>If you're reading this, the configured transport works.</p>";

function emailDomain(address: string): string {
  // `Name <a@b.c>` and bare `a@b.c` both reduce to `b.c`.
  const bare = address.match(/<([^>]+)>/)?.[1] ?? address;
  return bare
    .slice(bare.lastIndexOf("@") + 1)
    .trim()
    .toLowerCase();
}

/**
 * Send the fixed transport self-test email through the CURRENTLY stored
 * config (the panel's "Send test" button and the AI's `send_test_email`).
 * Built per call from the row — not the boot-time transport — so a test
 * right after a config change exercises the new settings.
 *
 * AI actors may only mail an address on the sender's own domain (the
 * `fromAddress` domain): the subject and body are fixed, but an
 * unrestricted AI-triggered send would still let injected instructions use
 * the site's mail reputation against third parties. The Owner can test any
 * recipient from Settings → Email.
 */
export const sendTestEmailOp = defineOperation({
  name: "email_config.send_test",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ to: z.string().email().max(254) }).strict(),
  output: z.object({ messageId: z.string(), transport: transportEnum }),
  // Issue #1254 — the provider call (SMTP / HTTP) runs with no transaction
  // held: the config is read in one short transaction, the audit row is
  // written in another after the send.
  transaction: "none",
  handler: async (ctx, input, tx) => {
    const rows = (await tx.transaction((t) =>
      t.execute(sql`
        SELECT transport, from_address, config_json
        FROM email_config WHERE id = 1 LIMIT 1
      `),
    )) as unknown as {
      transport: "none" | "smtp" | "resend" | "ses";
      from_address: string;
      config_json: Record<string, unknown>;
    }[];
    const row = rows[0];
    const fail = (message: string) =>
      err({ kind: "HandlerError" as const, operation: "email_config.send_test", message });
    if (!row || row.transport === "none") {
      return fail(
        "email transport is `none` — sends are no-ops. Configure a transport first (propose_set_email_config, transport 'smtp' or 'resend'), then test again.",
      );
    }
    if (ctx.actorKind === "ai" && emailDomain(input.to) !== emailDomain(row.from_address)) {
      return fail(
        `the AI can only send the test to an address on the sender's domain (@${emailDomain(row.from_address)}). ` +
          "Pick such an address, or ask the operator to test other recipients from Settings → Email.",
      );
    }
    const transport = buildEmailTransport({
      transport: row.transport,
      fromAddress: row.from_address,
      config: row.config_json,
    });
    if (!transport) {
      return fail(`transport \`${row.transport}\` sends nothing — configure 'smtp' or 'resend'.`);
    }
    let messageId: string;
    try {
      ({ messageId } = await transport.send({
        to: input.to,
        subject: EMAIL_TEST_SUBJECT,
        html: EMAIL_TEST_HTML,
      }));
    } catch (e) {
      await tx.transaction((t) =>
        recordAudit(t, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: "email_config.send_test",
          input: { toDomain: emailDomain(input.to) },
          succeeded: false,
          resultSummary: `transport=${row.transport} failed`,
        }),
      );
      return fail(`send failed: ${(e as Error).message}`);
    }
    await tx.transaction((t) =>
      recordAudit(t, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "email_config.send_test",
        input: { toDomain: emailDomain(input.to) },
        succeeded: true,
        resultSummary: `transport=${row.transport} messageId=${messageId}`,
      }),
    );
    return ok({ messageId, transport: row.transport });
  },
});

const senderRecord = z.object({
  purpose: z.string(),
  type: z.string(),
  name: z.string(),
  value: z.string(),
  priority: z.number().int().nullable(),
  status: z.string(),
});

/**
 * #1337 (E12) — the DNS records the mail provider needs for the sending
 * domain and whether it found them (Settings → Email and the AI's
 * `check_email_domain`). With `verify`, the provider is asked to check the
 * records again first. Reads the stored config per call, like the test
 * send, and reveals no credential.
 */
export const senderDomainOp = defineOperation({
  name: "email_config.sender_domain",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ verify: z.boolean() }).strict(),
  output: z.union([
    z.object({
      found: z.literal(true),
      domain: z.string(),
      status: z.string(),
      verificationStarted: z.boolean(),
      records: z.array(senderRecord),
    }),
    z.object({ found: z.literal(false), domain: z.string() }),
  ]),
  // The provider call runs with no transaction held (#1254).
  transaction: "none",
  handler: async (ctx, input, tx) => {
    const rows = (await tx.transaction((t) =>
      t.execute(sql`SELECT transport, from_address, config_json FROM email_config WHERE id = 1`),
    )) as unknown as {
      transport: "none" | "smtp" | "resend" | "ses";
      from_address: string;
      config_json: Record<string, unknown>;
    }[];
    const row = rows[0];
    const fail = (message: string) =>
      err({ kind: "HandlerError" as const, operation: "email_config.sender_domain", message });
    if (!row || row.transport !== "resend") {
      return fail(
        `the sending domain's DNS records are read from Resend's API, so this check needs the Resend transport (the current one is \`${row?.transport ?? "none"}\`). With SMTP, the mail provider's own panel lists the SPF and DKIM records to create.`,
      );
    }
    const apiKey = (row.config_json as { apiKey?: unknown }).apiKey;
    if (typeof apiKey !== "string" || apiKey.length === 0) {
      return fail("the Resend transport has no API key — the Owner adds it at Settings → Email");
    }
    const domain = senderDomainOf(row.from_address);
    if (!domain) return fail("the transport has no from-address — set one at Settings → Email");
    try {
      const status = await resendSenderDomain({ apiKey, domain, verify: input.verify });
      if (input.verify) {
        await tx.transaction((t) =>
          recordAudit(t, {
            actorId: ctx.actorId,
            requestId: ctx.requestId,
            operation: "email_config.sender_domain",
            input: { verify: true, domain },
            succeeded: true,
            resultSummary: status.found ? `status=${status.status}` : "not found",
          }),
        );
      }
      return ok(status);
    } catch (e) {
      if (e instanceof SenderDomainError) return fail(e.message);
      return fail(`could not reach Resend: ${(e as Error).message.slice(0, 200)}`);
    }
  },
});
