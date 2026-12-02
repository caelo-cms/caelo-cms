// SPDX-License-Identifier: MPL-2.0

/**
 * How each gateway sends the mails a visitor triggers (epic #1893 part C,
 * cms_admin 1057 `gateway_mail_config`, docs/dev/mail.md): the sender, the
 * SMTP server of an SMTP key, and the caps, per environment. The key itself
 * never passes these ops: a human pastes it under Settings → Email and the
 * admin adds it to the environment's secret (email/gateway-mail-key.ts);
 * `gateway_mail.record_key` notes which kind of key is stored and when.
 *
 * The settings reach the gateways with the next settings publish (the
 * table's trigger marks the section). They are money and abuse knobs, so
 * `gateway_mail.set` is human+system and the AI proposes through the
 * owner-settings gate (`owner_settings.propose_set_gateway_mail`, kind
 * `set_gateway_mail`, §11.A).
 */

import { checkSmtpConfig } from "@caelo-cms/plugin-host";
import { defineOperation } from "@caelo-cms/query-api";
import { type ExecutionContext, err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { parseUntrustedRows } from "../../untrusted/public-data.js";
import {
  errorMessage,
  handlerError,
  proposeOutput,
  queueProposal,
  type Tx,
} from "../owner_settings_queue.js";

const environment = z.enum(["live", "staging"]);
/** A gateway environment. */
export type GatewayMailEnvironment = z.infer<typeof environment>;

const address = z
  .string()
  .max(254)
  .regex(/^[^@\s<>"]{1,64}@[^@\s<>"]{1,253}$/, "a plain address like mail@send.example.com");
const fromName = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^\r\n<>"]+$/, "a sender name without quotes, angle brackets or line breaks");
const smtpServer = z
  .object({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
  })
  .strict();

/** One environment's settings as the ops read and write them. */
export const gatewayMailSettingsShape = z
  .object({
    fromAddress: address.nullable(),
    fromName: fromName.nullable(),
    smtp: smtpServer.nullable(),
    perRecipientPerDay: z.number().int().min(1).max(100),
    sitePerHour: z.number().int().min(1).max(100_000),
    teamPerHour: z.number().int().min(1).max(1000),
  })
  .strict();
/** One environment's settings. */
export type GatewayMailSettings = z.infer<typeof gatewayMailSettingsShape>;

/** What is known about the stored key (never the key). */
const keyStatus = z.object({
  transport: z.enum(["resend", "smtp"]).nullable(),
  setAt: z.string().nullable(),
});

const settingsWithKey = gatewayMailSettingsShape.extend({ key: keyStatus });

interface ConfigRow {
  environment: GatewayMailEnvironment;
  from_address: string | null;
  from_name: string | null;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_secure: boolean | null;
  per_recipient_per_day: number;
  site_per_hour: number;
  team_per_hour: number;
  key_transport: "resend" | "smtp" | null;
  key_set_at: string | null;
}

/**
 * Both environments' settings. The rows are seeded by migration 1057; a
 * missing one is a broken install, said loudly (no default at read time).
 */
export async function readGatewayMail(
  tx: Tx,
): Promise<Record<GatewayMailEnvironment, z.infer<typeof settingsWithKey>>> {
  const rows = (await tx.execute(sql`
    SELECT environment, from_address, from_name, smtp_host, smtp_port, smtp_secure,
           per_recipient_per_day, site_per_hour, team_per_hour, key_transport,
           to_char(key_set_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS key_set_at
    FROM gateway_mail_config
  `)) as unknown as ConfigRow[];
  const of = (env: GatewayMailEnvironment) => {
    const r = rows.find((x) => x.environment === env);
    if (!r) {
      throw new Error(
        `gateway_mail_config has no "${env}" row: run the database migrations (cms_admin 1057 seeds both)`,
      );
    }
    return {
      fromAddress: r.from_address,
      fromName: r.from_name,
      smtp:
        r.smtp_host !== null && r.smtp_port !== null && r.smtp_secure !== null
          ? { host: r.smtp_host, port: r.smtp_port, secure: r.smtp_secure }
          : null,
      perRecipientPerDay: r.per_recipient_per_day,
      sitePerHour: r.site_per_hour,
      teamPerHour: r.team_per_hour,
      key: { transport: r.key_transport, setAt: r.key_set_at },
    };
  };
  return { live: of("live"), staging: of("staging") };
}

export const getGatewayMailOp = defineOperation({
  name: "gateway_mail.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ live: settingsWithKey, staging: settingsWithKey }),
  handler: async (_ctx, _input, tx) => ok(await readGatewayMail(tx)),
});

/** A change to one environment: only the named settings change. */
export const gatewayMailPatch = z
  .object({
    environment,
    fromAddress: address.nullable().optional(),
    fromName: fromName.nullable().optional(),
    smtp: smtpServer.nullable().optional(),
    perRecipientPerDay: z.number().int().min(1).max(100).optional(),
    sitePerHour: z.number().int().min(1).max(100_000).optional(),
    teamPerHour: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

/** Why an SMTP server cannot be used (the transport's own rules), or null. */
function smtpProblem(smtp: GatewayMailSettings["smtp"]): string | null {
  if (smtp === null) return null;
  const r = checkSmtpConfig(smtp, "proposal");
  return r.ok ? null : `the SMTP server cannot be used: ${r.problem}`;
}

export const setGatewayMailOp = defineOperation({
  name: "gateway_mail.set",
  readScope: "request",
  // Why human-only: a raised cap spends the provider's quota and the
  // sending domain's reputation before anyone notices (CLAUDE.md §11.A);
  // the AI proposes with owner_settings.propose_set_gateway_mail.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: gatewayMailPatch,
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const op = "gateway_mail.set";
    const current = (await readGatewayMail(tx))[input.environment];
    const next: GatewayMailSettings = {
      fromAddress: input.fromAddress === undefined ? current.fromAddress : input.fromAddress,
      fromName: input.fromName === undefined ? current.fromName : input.fromName,
      smtp: input.smtp === undefined ? current.smtp : input.smtp,
      perRecipientPerDay: input.perRecipientPerDay ?? current.perRecipientPerDay,
      sitePerHour: input.sitePerHour ?? current.sitePerHour,
      teamPerHour: input.teamPerHour ?? current.teamPerHour,
    };
    const problem = smtpProblem(next.smtp);
    if (problem) return handlerError(op, `${problem}. Fix the server and save again.`);
    if (current.key.transport === "smtp" && next.smtp === null) {
      return handlerError(
        op,
        "an SMTP login is stored for this gateway, so it needs its SMTP server: keep the server, or store a Resend key first",
      );
    }
    await tx.execute(sql`
      UPDATE gateway_mail_config SET
        from_address = ${next.fromAddress},
        from_name = ${next.fromName},
        smtp_host = ${next.smtp?.host ?? null},
        smtp_port = ${next.smtp?.port ?? null},
        smtp_secure = ${next.smtp?.secure ?? null},
        per_recipient_per_day = ${next.perRecipientPerDay},
        site_per_hour = ${next.sitePerHour},
        team_per_hour = ${next.teamPerHour},
        updated_at = now(),
        updated_by = ${ctx.actorId}::uuid
      WHERE environment = ${input.environment}
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: op,
      input,
      succeeded: true,
      resultSummary: `${input.environment}: sender ${next.fromAddress ?? "none"}, ${next.perRecipientPerDay}/day per address, ${next.sitePerHour}/h, team ${next.teamPerHour}/h`,
    });
    return ok({});
  },
});

export const recordGatewayMailKeyOp = defineOperation({
  name: "gateway_mail.record_key",
  readScope: "request",
  // Why human-only: only the person who pasted the key stores it
  // (email/gateway-mail-key.ts); this records which kind of key it was.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ environment, transport: z.enum(["resend", "smtp"]).nullable() }).strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const updated = (await tx.execute(sql`
      UPDATE gateway_mail_config SET
        key_transport = ${input.transport},
        key_set_at = ${input.transport === null ? null : sql`now()`},
        updated_at = now(),
        updated_by = ${ctx.actorId}::uuid
      WHERE environment = ${input.environment}
      RETURNING environment
    `)) as unknown as unknown[];
    if (updated.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "gateway_mail.record_key",
        message: `gateway_mail_config has no "${input.environment}" row: run the database migrations (1057 seeds it)`,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "gateway_mail.record_key",
      input,
      succeeded: true,
      resultSummary: `${input.environment}: ${input.transport ?? "no"} key stored`,
    });
    return ok({});
  },
});

/** The AI's proposal: the environment and the settings that change. */
export const proposeGatewayMailInput = gatewayMailPatch
  .omit({ smtp: true })
  .refine((v) => Object.keys(v).length > 1, {
    message: "name at least one setting to change besides `environment`",
  });

export const proposeSetGatewayMailOp = defineOperation({
  name: "owner_settings.propose_set_gateway_mail",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeGatewayMailInput,
  output: proposeOutput,
  handler: async (ctx, input, tx) => {
    const op = "owner_settings.propose_set_gateway_mail";
    const current = (await readGatewayMail(tx))[input.environment];
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of [
      "fromAddress",
      "fromName",
      "perRecipientPerDay",
      "sitePerHour",
      "teamPerHour",
    ] as const) {
      const to = input[key];
      if (to !== undefined && to !== current[key]) changes[key] = { from: current[key], to };
    }
    if (Object.keys(changes).length === 0) {
      return handlerError(
        op,
        `the ${input.environment} gateway's mail settings already have these values — nothing to propose.`,
      );
    }
    const summary = `${input.environment} gateway mail: ${Object.entries(changes)
      .map(([k, c]) => `${k} ${String(c.from)} → ${String(c.to)}`)
      .join(", ")}`;
    return queueProposal(tx, ctx, "set_gateway_mail", input, { changes, summary }, op, summary);
  },
});

/**
 * Apply an approved `set_gateway_mail` proposal inside the approving
 * transaction, through `gateway_mail.set`. Returns an error message, or
 * null when applied.
 */
export async function applyGatewayMailProposal(
  ctx: ExecutionContext,
  tx: Tx,
  payload: unknown,
): Promise<string | null> {
  const patch = proposeGatewayMailInput.parse(payload);
  const r = await setGatewayMailOp.handler(ctx, patch, tx);
  return r.ok ? null : `gateway_mail.set failed: ${errorMessage(r.error)}`;
}

const healthRow = z.object({
  outcome: z.enum(["reserved", "sent", "failed", "capped", "held", "summarised", "not-set-up"]),
  n: z.number().int().min(0),
});
const errorRow = z.object({ error: z.string().max(500) });

export const gatewayMailHealthOp = defineOperation({
  name: "gateway_mail.health",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_public",
  input: z.object({}).strict(),
  output: z.object({
    /** Mails of the live gateway in the last 24 hours, by outcome. */
    last24h: z.record(z.string(), z.number()),
    /** The latest distinct send errors, as the gateway wrote them: untrusted text. */
    recentErrors: z.array(z.string()),
    /** Rows that failed validation (the ledger is attacker-writable, #635). */
    dropped: z.number(),
  }),
  handler: async (_ctx, _input, tx) => {
    const counts = parseUntrustedRows(
      "gateway_mail.health",
      healthRow,
      (await tx.execute(sql`
        SELECT outcome, count(*)::int AS n FROM gateway_mail_deliveries
        WHERE created_at > now() - interval '24 hours' GROUP BY outcome
      `)) as unknown as unknown[],
    );
    const errors = parseUntrustedRows(
      "gateway_mail.health",
      errorRow,
      (await tx.execute(sql`
        SELECT error FROM (
          SELECT error, max(created_at) AS at FROM gateway_mail_deliveries
          WHERE created_at > now() - interval '24 hours' AND outcome IN ('failed', 'not-set-up')
            AND error IS NOT NULL
          GROUP BY error
        ) e ORDER BY at DESC LIMIT 3
      `)) as unknown as unknown[],
    );
    return ok({
      last24h: Object.fromEntries(counts.rows.map((r) => [r.outcome, r.n])),
      recentErrors: errors.rows.map((r) => r.error),
      dropped: counts.dropped + errors.dropped,
    });
  },
});
