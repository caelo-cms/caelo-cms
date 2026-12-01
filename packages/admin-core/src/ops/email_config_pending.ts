// SPDX-License-Identifier: MPL-2.0

/**
 * v0.2.25 — email_config.{propose_set, execute_proposal,
 * reject_proposal, list_pending}.
 *
 * Same propose/execute shape as the other *_pending ops. New pattern: the AI's
 * proposal NEVER contains transport secrets (smtp password, resend
 * apiKey). The Owner supplies the secret inline via the form action
 * at approve time; execute_proposal merges it into the config and
 * calls setEmailConfigOp. This is the template for the same flow on
 * ai_providers (api keys) and mcp_tokens (token plaintext).
 *
 * Why this pattern instead of letting AI store + propose the secret:
 * a proposal sits in the DB until approved. Storing a credential as
 * jsonb plaintext during that window is a security regression even if
 * the row is FORCE-RLS'd; the credential lives in WAL, backups, and
 * any read path that misses the redaction. Cleaner: AI never writes a
 * secret; the secret enters at approve time on the Owner's keyboard.
 */

import { defineOperation } from "@caelo-cms/query-api";
import { err, ok, type ProposalStatus, proposalStatus } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import { checkSmtpConfig } from "../email/smtp-config.js";
import { SES_NOT_IMPLEMENTED } from "../email/transport.js";
import { jsonbParam } from "../sql-helpers.js";
import { requiresApproverPermission } from "./_approver-permission.js";
import {
  DUPLICATE_PROPOSAL_MESSAGE,
  hashProposalPayload,
  isDuplicatePendingError,
  resolveChatSessionId,
} from "./_propose-helpers.js";
import { setEmailConfigOp } from "./email_config.js";

const transportEnum = z.enum(["none", "smtp", "resend", "ses"]);

// Strict propose-time schema: AI may not include credential fields.
// The validator below rejects payloads that smuggle them through.
const proposeSetInput = z
  .object({
    transport: transportEnum,
    fromAddress: z.string().max(254),
    config: z.record(z.string(), z.unknown()),
  })
  .strict();

/** Returns true iff `config` contains any field we treat as a secret
 *  for the proposed transport. We reject these at propose time so the
 *  AI never persists credential material — even an "I had to fill it
 *  with a placeholder" entry in payload jsonb is unacceptable. */
function containsTransportSecret(
  transport: z.infer<typeof transportEnum>,
  config: Record<string, unknown>,
): boolean {
  if (transport === "smtp") {
    const auth = config.auth as Record<string, unknown> | undefined;
    if (auth && (auth.pass !== undefined || auth.password !== undefined)) return true;
    // The login misplaced at the top level is still a secret in the payload.
    if (config.pass !== undefined || config.password !== undefined) return true;
  }
  if (transport === "resend") {
    if (config.apiKey !== undefined) return true;
  }
  return false;
}

/** Returns the list of credential field names the Owner will need to
 *  supply at approve time, given the proposed transport + config. */
function requiredOwnerSecrets(
  transport: z.infer<typeof transportEnum>,
  config: Record<string, unknown>,
): string[] {
  if (transport === "smtp") {
    // SMTP needs a password only when auth.user is set (anonymous
    // SMTP relays exist and are valid for some test setups).
    const auth = config.auth as Record<string, unknown> | undefined;
    return auth?.user ? ["smtpPassword"] : [];
  }
  if (transport === "resend") return ["resendApiKey"];
  return [];
}

/** What the approval form calls each secret, for the error that asks for it. */
const SECRET_LABEL: Record<string, string> = {
  smtpPassword: "SMTP password",
  resendApiKey: "Resend API key",
};

export const proposeEmailConfigSetOp = defineOperation({
  name: "email_config.propose_set",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeSetInput,
  output: z.object({
    proposalId: z.string(),
    preview: z.record(z.string(), z.unknown()),
    requiresSecrets: z.array(z.string()),
  }),
  handler: async (ctx, input, tx) => {
    const refuse = (message: string) =>
      err({ kind: "HandlerError" as const, operation: "email_config.propose_set", message });
    // #1836 — nothing reaches the Owner's approval that could not send.
    if (input.transport === "ses") return refuse(SES_NOT_IMPLEMENTED);
    if (containsTransportSecret(input.transport, input.config)) {
      return refuse(
        "config contains transport secret material — credentials are supplied by the Owner at approve time, not in the proposal payload",
      );
    }
    if (input.transport !== "none" && input.fromAddress.trim() === "") {
      return refuse("fromAddress is required for non-`none` transports");
    }
    if (input.transport === "smtp") {
      const smtp = checkSmtpConfig(input.config, "proposal");
      if (!smtp.ok) return refuse(`the SMTP settings cannot be used: ${smtp.problem}`);
    }
    const requiresSecrets = requiredOwnerSecrets(input.transport, input.config);
    const preview = {
      transport: input.transport,
      fromAddress: input.fromAddress,
      config: input.config,
      requiresSecrets,
    };
    const payloadHash = await hashProposalPayload(input);
    const chatSessionId = await resolveChatSessionId(tx, ctx.chatBranchId, ctx.chatTaskId);
    let rows: { id: string }[];
    try {
      rows = (await tx.execute(sql`
        INSERT INTO email_config_pending_actions
          (proposed_by, payload, preview, status, chat_session_id, payload_hash)
        VALUES (
          ${ctx.actorId}::uuid,
          ${jsonbParam(input)},
          ${jsonbParam(preview)},
          'pending',
          ${chatSessionId === null ? null : sql`${chatSessionId}::uuid`},
          ${payloadHash}
        )
        RETURNING id::text AS id
      `)) as unknown as { id: string }[];
    } catch (e) {
      if (isDuplicatePendingError(e)) {
        return err({
          kind: "HandlerError",
          operation: "email_config.propose_set",
          message: DUPLICATE_PROPOSAL_MESSAGE,
        });
      }
      throw e;
    }
    const proposalId = rows[0]?.id;
    if (!proposalId) {
      return err({
        kind: "HandlerError",
        operation: "email_config.propose_set",
        message: "insert returned no id",
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "email_config.propose_set",
      input,
      succeeded: true,
      entityId: proposalId,
      resultSummary: `transport=${input.transport}`,
    });
    return ok({ proposalId, preview, requiresSecrets });
  },
});

// ─── execute / reject / list_pending ─────────────────────────────────

const executeEmailConfigProposalOpDefinition = defineOperation({
  name: "email_config.execute_proposal",
  readScope: "request",
  // Why human-only: the Owner's Approve/Reject click of the §11.A gate — the AI proposes, it can
  // never approve or reject its own proposal.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      proposalId: z.string().uuid(),
      // Owner-supplied secrets, merged into the proposal's config at
      // execute time. None of these reach the proposal payload.
      smtpPassword: z.string().max(2048).optional(),
      resendApiKey: z.string().max(2048).optional(),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, payload, status
      FROM email_config_pending_actions
      WHERE id = ${input.proposalId}::uuid LIMIT 1
    `)) as unknown as Array<{ id: string; payload: unknown; status: string }>;
    const row = rows[0];
    if (!row) {
      return err({
        kind: "HandlerError",
        operation: "email_config.execute_proposal",
        message: "proposal not found",
      });
    }
    if (row.status !== "pending") {
      return err({
        kind: "HandlerError",
        operation: "email_config.execute_proposal",
        message: `proposal is already ${row.status}`,
      });
    }
    const payload = row.payload as {
      transport: z.infer<typeof transportEnum>;
      fromAddress: string;
      config: Record<string, unknown>;
    };
    // #1836 — the in-chat Approve sends no secret, so a proposal that needs
    // one is refused here with the place that asks for it; it stays pending.
    const missing = requiredOwnerSecrets(payload.transport, payload.config).filter(
      (name) => input[name as keyof typeof input] === undefined,
    );
    if (missing.length > 0) {
      const labels = missing.map((name) => SECRET_LABEL[name] ?? name).join(" and ");
      return err({
        kind: "HandlerError",
        operation: "email_config.execute_proposal",
        message: `not applied: this transport needs the ${labels}, which only the approval form at /settings/email/pending asks for. The proposal stays pending (do not propose it again): approve it there and enter the ${labels}.`,
      });
    }
    const merged = mergeOwnerSecrets(payload.transport, payload.config, input);
    const r = await setEmailConfigOp.handler(
      ctx,
      { transport: payload.transport, fromAddress: payload.fromAddress, config: merged },
      tx,
    );
    if (!r.ok) {
      const msg =
        typeof r.error === "object" && r.error && "message" in r.error
          ? String((r.error as { message: unknown }).message)
          : "unknown";
      return err({
        kind: "HandlerError",
        operation: "email_config.execute_proposal",
        message: `underlying email_config.set failed: ${msg}`,
      });
    }
    await tx.execute(sql`
      UPDATE email_config_pending_actions
      SET status = 'applied',
          decided_at = now(),
          decided_by = ${ctx.actorId}::uuid
      WHERE id = ${input.proposalId}::uuid
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "email_config.execute_proposal",
      // Strip secrets from the audit input.
      input: { proposalId: input.proposalId, secretsProvided: collectSecretNames(input) },
      succeeded: true,
      entityId: input.proposalId,
      resultSummary: `transport=${payload.transport}`,
    });
    return ok({});
  },
});

/** #589 — the approver must hold settings.write (see _approver-permission.ts). */
export const executeEmailConfigProposalOp = requiresApproverPermission(
  ["settings.write"],
  executeEmailConfigProposalOpDefinition,
);

export const rejectEmailConfigProposalOp = defineOperation({
  name: "email_config.reject_proposal",
  readScope: "request",
  // Why human-only: the Owner's Approve/Reject click of the §11.A gate — the AI proposes, it can
  // never approve or reject its own proposal.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      proposalId: z.string().uuid(),
      reason: z.string().min(1).max(500).optional(),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    await tx.execute(sql`
      UPDATE email_config_pending_actions
      SET status = 'rejected',
          decided_at = now(),
          decided_by = ${ctx.actorId}::uuid,
          decision_reason = ${input.reason ?? null}
      WHERE id = ${input.proposalId}::uuid AND status = 'pending'
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "email_config.reject_proposal",
      input,
      succeeded: true,
      entityId: input.proposalId,
      resultSummary: input.reason ?? "(no reason)",
    });
    return ok({});
  },
});

const proposalRowSchema = z.object({
  id: z.string(),
  proposedBy: z.string(),
  payload: z.record(z.string(), z.unknown()),
  preview: z.record(z.string(), z.unknown()),
  status: proposalStatus,
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  decidedBy: z.string().nullable(),
  decisionReason: z.string().nullable(),
});

export const listPendingEmailConfigProposalsOp = defineOperation({
  name: "email_config.list_pending",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  output: z.object({ proposals: z.array(proposalRowSchema) }),
  handler: async (_ctx, input, tx) => {
    const limit = input.limit ?? 50;
    const rows = (await tx.execute(sql`
      SELECT
        id::text AS id, proposed_by::text AS proposed_by,
        payload, preview, status,
        created_at, decided_at, decided_by::text AS decided_by, decision_reason
      FROM email_config_pending_actions
      WHERE status = 'pending'
      ORDER BY created_at DESC
      LIMIT ${limit}
    `)) as unknown as Array<{
      id: string;
      proposed_by: string;
      payload: unknown;
      preview: unknown;
      status: ProposalStatus;
      created_at: string | Date;
      decided_at: string | Date | null;
      decided_by: string | null;
      decision_reason: string | null;
    }>;
    return ok({
      proposals: rows.map((r) => ({
        id: r.id,
        proposedBy: r.proposed_by,
        payload: r.payload as Record<string, unknown>,
        preview: r.preview as Record<string, unknown>,
        status: r.status,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        decidedAt: r.decided_at
          ? r.decided_at instanceof Date
            ? r.decided_at.toISOString()
            : String(r.decided_at)
          : null,
        decidedBy: r.decided_by,
        decisionReason: r.decision_reason,
      })),
    });
  },
});

// ─── helpers ─────────────────────────────────────────────────────────

function mergeOwnerSecrets(
  transport: z.infer<typeof transportEnum>,
  config: Record<string, unknown>,
  secrets: { smtpPassword?: string; resendApiKey?: string },
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...config };
  if (transport === "smtp" && secrets.smtpPassword !== undefined) {
    const auth = (merged.auth as Record<string, unknown> | undefined) ?? {};
    merged.auth = { ...auth, pass: secrets.smtpPassword };
  }
  if (transport === "resend" && secrets.resendApiKey !== undefined) {
    merged.apiKey = secrets.resendApiKey;
  }
  return merged;
}

function collectSecretNames(input: { smtpPassword?: string; resendApiKey?: string }): string[] {
  const names: string[] = [];
  if (input.smtpPassword !== undefined) names.push("smtpPassword");
  if (input.resendApiKey !== undefined) names.push("resendApiKey");
  return names;
}
