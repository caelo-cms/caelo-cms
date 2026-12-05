// SPDX-License-Identifier: MPL-2.0

/**
 * owner_settings.{propose_set_ai_budget, propose_set_ai_pricing,
 * propose_set_gateway_settings, propose_set_translation_model,
 * execute_proposal, reject_proposal, list_pending} — the §11.A gate for
 * Owner settings the agent had no path to at all. The plugin AI cost cap
 * and gateway cookie-secret proposals live in `owner_settings_security.ts`,
 * the staging gate's in `owner_settings_staging.ts` (#650), and apply
 * through the same `execute_proposal`.
 *
 * `ai_budgets.set`, `ai_pricing.set`, `gateway.set_settings` and
 * `ai_providers.set_translation_model` stay human+system (see the `Why
 * human-only` notes at each op): a spend cap, a billing rate, the model
 * every translation is billed at and the public write surface's abuse
 * defences are decisions whose mistakes cost money or let abuse through
 * before anyone notices. So
 * the AI proposes and the operator approves in the chat (CLAUDE.md §11.A,
 * Plan B); `execute_proposal` then runs the existing op's handler on the
 * queued payload inside the same transaction, so the apply logic (pricing
 * cache invalidation, gateway pg_notify, audit)
 * is the one the Owner panel already uses, not a copy of it.
 *
 * Every propose op validates the payload against exactly what the apply
 * step accepts and computes a before→after preview, so the click is never
 * spent on a proposal that could not apply and the operator sees what
 * changes. The gateway proposal is a PATCH: only the named fields change,
 * merged onto the row as it is at approve time, so an Owner edit made in
 * between is not reverted by an old proposal.
 */

import { defineOperation } from "@caelo-cms/query-api";
import { type ExecutionContext, ok, type ProposalStatus, proposalStatus } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { lookupPricing } from "../ai/pricing-cache.js";
import { recordAudit } from "../audit.js";
import { requiresApproverPermission } from "./_approver-permission.js";
import {
  gatewaySettingsInput,
  getGatewaySettingsOp,
  powCostText,
  setGatewaySettingsOp,
} from "./gateway.js";
import { applyGatewayMailProposal } from "./mail/gateway.js";
import { applyMailCapsProposal } from "./mail_caps.js";
import {
  errorMessage,
  handlerError,
  type OwnerSettingsKind,
  ownerSettingsKind,
  proposeOutput,
  queueProposal,
  type Tx,
} from "./owner_settings_queue.js";
import { applyOwnerSecurityProposal, OWNER_SECURITY_KINDS } from "./owner_settings_security.js";
import { applyOwnerStagingProposal, OWNER_STAGING_KINDS } from "./owner_settings_staging.js";
import { aiBudgetCellInput, listAiBudgetsOp, setAiBudgetOp } from "./security/ai_budgets.js";
import { aiPricingRowInput, listAiPricingOp, setAiPricingOp } from "./security/ai_pricing.js";
import {
  listAiProvidersOp,
  setTranslationModelOp,
  translationModelProblem,
} from "./security/ai_providers.js";
import { applySecurityHeadersProposal, SECURITY_HEADERS_NEXT_STEP } from "./security_headers.js";
import { applyVisitorAiProposal } from "./visitor_ai.js";

type Ctx = ExecutionContext;

/** Microcents (1e-8 USD) → "$1.23" for previews the operator reads. */
function usd(microcents: number | null): string | null {
  return microcents === null ? null : `$${(microcents / 100_000_000).toFixed(2)}`;
}

/** Microcents → "$0.04" with sub-cent precision kept (image prices). */
function usdExact(microcents: number): string {
  return `$${Number((microcents / 100_000_000).toFixed(6))}`;
}

/** Per-1K-token microcents → "$3/MTok", the unit providers publish. */
function perMTok(microcents: number | null | undefined): string | null {
  return microcents === null || microcents === undefined
    ? null
    : `$${Number((microcents / 100_000).toFixed(4))}/MTok`;
}

// ─── inputs ──────────────────────────────────────────────────────────

/**
 * A proposed budget cell. `warnAtPct` is optional here (unlike the Owner
 * form's default of 0.8): omitted means "keep the cell's current
 * threshold", resolved at propose time and stored, so asking only for a
 * new cap never silently resets a customised warning level.
 */
const proposedBudgetCell = aiBudgetCellInput.extend({
  warnAtPct: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Fraction of the cap at which the chat warns; omit = keep current."),
});

export const proposeAiBudgetInput = z
  .object({ budgets: z.array(proposedBudgetCell).min(1).max(6) })
  .strict()
  .refine(
    (v) => new Set(v.budgets.map((b) => `${b.scope}/${b.operationType}`)).size === v.budgets.length,
    { message: "each (scope, operationType) may appear only once", path: ["budgets"] },
  );

export const proposeAiPricingInput = z
  .object({ rows: z.array(aiPricingRowInput).min(1).max(20) })
  .strict()
  .refine(
    (v) =>
      new Set(
        v.rows.map((r) => `${r.provider}/${r.model}/${r.operationType}/${r.effectiveFrom ?? ""}`),
      ).size === v.rows.length,
    {
      message: "each (provider, model, operationType, effectiveFrom) may appear only once",
      path: ["rows"],
    },
  );

export const proposeGatewaySettingsInput = gatewaySettingsInput
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "name at least one setting to change" });

/**
 * The AI names only the model (or null = same as chat model); the provider
 * is the active one at propose time, stored in the queued payload so the
 * approve applies to the provider the preview described even if the
 * active provider changes in between.
 */
export const proposeTranslationModelInput = z
  .object({
    model: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .describe(
        "Catalogue id from `list_ai_providers`, exactly (smaller 'fast' model = cheaper); null = same as chat model (default).",
      ),
  })
  .strict();

const queuedTranslationModel = z
  .object({
    name: z.enum(["anthropic", "openai", "google", "local-openai-compat"]),
    model: z.string().min(1).max(128).nullable(),
  })
  .strict();

// ─── propose_set_ai_budget ───────────────────────────────────────────

export const proposeSetAiBudgetOp = defineOperation({
  name: "owner_settings.propose_set_ai_budget",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeAiBudgetInput,
  output: proposeOutput,
  handler: async (ctx, input, tx) => {
    const current = await listAiBudgetsOp.handler(ctx, {}, tx);
    if (!current.ok) return handlerError("owner_settings.propose_set_ai_budget", "read failed");
    const byKey = new Map(current.value.rows.map((r) => [`${r.scope}/${r.operationType}`, r]));
    const resolved = {
      budgets: input.budgets.map((b) => ({
        ...b,
        warnAtPct: b.warnAtPct ?? byKey.get(`${b.scope}/${b.operationType}`)?.warnAtPct ?? 0.8,
      })),
    };
    const changes = resolved.budgets.map((b) => {
      const cur = byKey.get(`${b.scope}/${b.operationType}`);
      return {
        scope: b.scope,
        operationType: b.operationType,
        from: cur
          ? {
              capMicrocents: cur.capMicrocents,
              capUsd: usd(cur.capMicrocents) ?? "unlimited",
              warnAtPct: cur.warnAtPct,
            }
          : null,
        to: {
          capMicrocents: b.capMicrocents,
          capUsd: usd(b.capMicrocents) ?? "unlimited",
          warnAtPct: b.warnAtPct,
        },
      };
    });
    const summary = changes
      .map((c) => `${c.scope}/${c.operationType} cap → ${c.to.capUsd}`)
      .join("; ");
    return queueProposal(
      tx,
      ctx,
      "set_ai_budget",
      resolved,
      { changes, summary },
      "owner_settings.propose_set_ai_budget",
      summary,
    );
  },
});

// ─── propose_set_ai_pricing ──────────────────────────────────────────

export const proposeSetAiPricingOp = defineOperation({
  name: "owner_settings.propose_set_ai_pricing",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeAiPricingInput,
  output: proposeOutput,
  handler: async (ctx, input, tx) => {
    const current = await listAiPricingOp.handler(ctx, {}, tx);
    if (!current.ok) return handlerError("owner_settings.propose_set_ai_pricing", "read failed");
    const byKey = new Map(
      current.value.rows.map((r) => [`${r.provider}/${r.model}/${r.operationType}`, r]),
    );
    // Text rates are per 1K tokens (shown $/MTok); an image row's input
    // rate is the price of ONE generated image (call-cost.ts multiplies it
    // by imageCount), so it is shown per image.
    const rate = (r: {
      operationType: "text" | "image";
      inputMicrocents: number;
      outputMicrocents: number | null;
      cachedMicrocents: number | null;
      cacheCreationMicrocents?: number | null;
      longPromptThresholdTokens?: number | null;
      longPromptMultiplier?: number | null;
    }) =>
      r.operationType === "image"
        ? { perImage: `${usdExact(r.inputMicrocents)}/image` }
        : {
            input: perMTok(r.inputMicrocents),
            output: perMTok(r.outputMicrocents),
            cacheRead: perMTok(r.cachedMicrocents),
            cacheWrite: perMTok(r.cacheCreationMicrocents),
            longPrompt:
              r.longPromptThresholdTokens == null
                ? "none"
                : `every rate x${r.longPromptMultiplier} over ${r.longPromptThresholdTokens} prompt tokens`,
          };
    const changes = input.rows.map((r) => {
      const cur = byKey.get(`${r.provider}/${r.model}/${r.operationType}`);
      return {
        provider: r.provider,
        model: r.model,
        operationType: r.operationType,
        from: cur ? rate(cur) : null,
        // An omitted pair carries over on apply (ai_pricing.set), so show that.
        to: rate(
          r.longPromptThresholdTokens === undefined && cur
            ? {
                ...r,
                longPromptThresholdTokens: cur.longPromptThresholdTokens,
                longPromptMultiplier: cur.longPromptMultiplier,
              }
            : r,
        ),
        effectiveFrom: r.effectiveFrom ?? "on approval",
        validFrom: r.validFrom ?? null,
        validTo: r.validTo ?? null,
      };
    });
    const summary = changes
      .map(
        (c) =>
          `${c.provider}/${c.model} (${c.operationType}) ${"perImage" in c.to ? c.to.perImage : `input ${c.to.input}${c.to.longPrompt === "none" ? "" : `, ${c.to.longPrompt}`}`}`,
      )
      .join("; ");
    return queueProposal(
      tx,
      ctx,
      "set_ai_pricing",
      input,
      { changes, summary },
      "owner_settings.propose_set_ai_pricing",
      summary,
    );
  },
});

// ─── propose_set_gateway_settings ────────────────────────────────────

type GatewayPatch = z.infer<typeof proposeGatewaySettingsInput>;

/** The current settings row merged with `patch`, validated as a full row. */
async function mergedGatewaySettings(ctx: Ctx, tx: Tx, patch: GatewayPatch) {
  const current = await getGatewaySettingsOp.handler(ctx, {}, tx);
  if (!current.ok) return { ok: false as const, message: "could not read gateway settings" };
  const { cookieSecretSet: _secret, updatedAt: _at, ...base } = current.value.settings;
  const merged = gatewaySettingsInput.safeParse({ ...base, ...patch });
  if (!merged.success) {
    return {
      ok: false as const,
      message: merged.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    };
  }
  return { ok: true as const, base, merged: merged.data };
}

export const proposeSetGatewaySettingsOp = defineOperation({
  name: "owner_settings.propose_set_gateway_settings",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeGatewaySettingsInput,
  output: proposeOutput,
  handler: async (ctx, input, tx) => {
    const op = "owner_settings.propose_set_gateway_settings";
    const m = await mergedGatewaySettings(ctx, tx, input);
    if (!m.ok) return handlerError(op, m.message);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [key, to] of Object.entries(input)) {
      const from = (m.base as Record<string, unknown>)[key];
      if (JSON.stringify(from) !== JSON.stringify(to)) changes[key] = { from, to };
    }
    if (Object.keys(changes).length === 0) {
      return handlerError(
        op,
        "every named setting already has that value — nothing to change. Read the current values with get_gateway_settings first.",
      );
    }
    const summary = Object.entries(changes)
      .map(([k, c]) => `${k}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`)
      .join("; ");
    // #1864 — the Owner approves the wait a visitor gets, not a hex string.
    const powCost =
      m.merged.captchaProvider === "pow" &&
      (changes.captchaPowTargetPrefix !== undefined || changes.captchaProvider !== undefined)
        ? powCostText(m.merged.captchaPowTargetPrefix)
        : null;
    const shown = powCost ? `${summary} (proof-of-work ${powCost})` : summary;
    return queueProposal(
      tx,
      ctx,
      "set_gateway_settings",
      input,
      { changes, summary: shown, ...(powCost ? { powCost } : {}) },
      op,
      shown,
    );
  },
});

// ─── propose_set_translation_model ───────────────────────────────────

/**
 * "$1/MTok in · $5/MTok out" for a text model, or "unpriced". Reads through
 * `lookupPricing` — the exact lookup `chat.record_ai_call` bills with
 * (model wildcard, validity window) — so the preview shows the rate the
 * calls will actually be charged at.
 */
async function textRate(tx: Tx, provider: string, model: string): Promise<string> {
  const row = await lookupPricing(tx, provider, model, "text");
  if (!row) return "unpriced (no ai_pricing row — propose one with propose_set_ai_pricing)";
  return `${perMTok(row.inputMicrocents)} in · ${perMTok(row.outputMicrocents) ?? "n/a"} out`;
}

export const proposeSetTranslationModelOp = defineOperation({
  name: "owner_settings.propose_set_translation_model",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeTranslationModelInput,
  output: proposeOutput,
  handler: async (ctx, input, tx) => {
    const op = "owner_settings.propose_set_translation_model";
    const providers = await listAiProvidersOp.handler(ctx, {}, tx);
    if (!providers.ok) return handlerError(op, "could not read AI providers");
    const active = providers.value.providers.find((p) => p.isActive);
    if (!active) {
      return handlerError(
        op,
        "no active AI provider — the Owner configures one at /settings/ai before a translation model can be chosen.",
      );
    }
    if (input.model !== null) {
      const problem = translationModelProblem(active.name, input.model);
      if (problem) return handlerError(op, problem);
    }
    if (input.model === active.translationModel) {
      return handlerError(
        op,
        `the translation model is already ${input.model ?? "the chat model"} — nothing to change.`,
      );
    }
    const chatModel = typeof active.config.model === "string" ? active.config.model : null;
    if (chatModel === null) {
      return handlerError(
        op,
        `the active provider ${active.name} has no chat model stored — the Owner saves it at /settings/ai first.`,
      );
    }
    const describe = async (model: string | null) => ({
      model,
      label: model === null ? `same as chat model (${chatModel})` : model,
      rate: await textRate(tx, active.name, model ?? chatModel),
    });
    const from = await describe(active.translationModel);
    const to = await describe(input.model);
    const summary = `translation model (${active.name}): ${from.label} → ${to.label}`;
    return queueProposal(
      tx,
      ctx,
      "set_translation_model",
      { name: active.name, model: input.model },
      { provider: active.name, changes: { translationModel: { from, to } }, summary },
      op,
      summary,
    );
  },
});

// ─── execute / reject / list_pending ─────────────────────────────────

const executeOwnerSettingsProposalOpDefinition = defineOperation({
  name: "owner_settings.execute_proposal",
  readScope: "request",
  // Why human-only (+system): §11.A — this is the operator's Approve. The
  // AI reaches it only through the gated tool, after the click.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ proposalId: z.string().uuid() }).strict(),
  output: z.object({
    kind: ownerSettingsKind,
    summary: z.string(),
    /** #678 — what to do next (e.g. "Stage so the new staging host serves something"). */
    nextStep: z.string().optional(),
  }),
  handler: async (ctx, input, tx) => {
    const op = "owner_settings.execute_proposal";
    let nextStep: string | undefined;
    const rows = (await tx.execute(sql`
      SELECT kind, payload, preview, status
      FROM owner_settings_pending_actions
      WHERE id = ${input.proposalId}::uuid
      FOR UPDATE
    `)) as unknown as Array<{
      kind: OwnerSettingsKind;
      payload: unknown;
      preview: unknown;
      status: string;
    }>;
    const row = rows[0];
    if (!row) return handlerError(op, "proposal not found");
    if (row.status !== "pending") return handlerError(op, `proposal is already ${row.status}`);

    if (OWNER_SECURITY_KINDS.has(row.kind)) {
      const problem = await applyOwnerSecurityProposal(ctx, tx, row.kind, row.payload);
      if (problem) return handlerError(op, problem);
    } else if (OWNER_STAGING_KINDS.has(row.kind)) {
      const applied = await applyOwnerStagingProposal(ctx, tx, row.kind, row.payload);
      if ("error" in applied) return handlerError(op, applied.error);
      nextStep = applied.nextStep;
    } else if (row.kind === "set_security_headers") {
      const problem = await applySecurityHeadersProposal(ctx, tx, row.payload);
      if (problem) return handlerError(op, problem);
      nextStep = SECURITY_HEADERS_NEXT_STEP;
    } else if (row.kind === "set_mail_caps") {
      const problem = await applyMailCapsProposal(ctx, tx, row.payload);
      if (problem) return handlerError(op, problem);
    } else if (row.kind === "set_gateway_mail") {
      const problem = await applyGatewayMailProposal(ctx, tx, row.payload);
      if (problem) return handlerError(op, problem);
    } else if (row.kind === "set_visitor_ai") {
      const problem = await applyVisitorAiProposal(ctx, tx, row.payload);
      if (problem) return handlerError(op, problem);
    } else if (row.kind === "set_ai_budget") {
      const payload = proposeAiBudgetInput.parse(row.payload);
      for (const cell of payload.budgets) {
        const r = await setAiBudgetOp.handler(
          ctx,
          { ...cell, warnAtPct: cell.warnAtPct ?? 0.8 },
          tx,
        );
        if (!r.ok) return handlerError(op, `ai_budgets.set failed: ${errorMessage(r.error)}`);
      }
    } else if (row.kind === "set_ai_pricing") {
      const payload = proposeAiPricingInput.parse(row.payload);
      for (const pricing of payload.rows) {
        const r = await setAiPricingOp.handler(ctx, pricing, tx);
        if (!r.ok) return handlerError(op, `ai_pricing.set failed: ${errorMessage(r.error)}`);
      }
    } else if (row.kind === "set_translation_model") {
      const payload = queuedTranslationModel.parse(row.payload);
      const r = await setTranslationModelOp.handler(ctx, payload, tx);
      if (!r.ok) {
        return handlerError(
          op,
          `ai_providers.set_translation_model failed: ${errorMessage(r.error)}`,
        );
      }
    } else if (row.kind === "set_gateway_settings") {
      const patch = proposeGatewaySettingsInput.parse(row.payload);
      const m = await mergedGatewaySettings(ctx, tx, patch);
      if (!m.ok) return handlerError(op, m.message);
      const r = await setGatewaySettingsOp.handler(ctx, m.merged, tx);
      if (!r.ok) return handlerError(op, `gateway.set_settings failed: ${errorMessage(r.error)}`);
    } else {
      return handlerError(op, `unknown proposal kind ${String(row.kind)}`);
    }

    // #678 — the next step computed at apply time (e.g. "nothing is staged
    // yet — Stage") rides on the row, so an external agent polling the
    // decision (mcp_approval_handoffs) gets it too, not only this caller.
    await tx.execute(sql`
      UPDATE owner_settings_pending_actions
      SET status = 'applied', decided_at = now(), decided_by = ${ctx.actorId}::uuid,
          preview = CASE WHEN ${nextStep ?? null}::text IS NULL THEN preview
                         ELSE preview || jsonb_build_object('appliedNextStep', ${nextStep ?? null}::text)
                    END
      WHERE id = ${input.proposalId}::uuid
    `);
    const summary = String((row.preview as { summary?: unknown }).summary ?? row.kind);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: op,
      input,
      succeeded: true,
      entityId: input.proposalId,
      resultSummary: `${row.kind}: ${summary}`.slice(0, 500),
    });
    return ok({ kind: row.kind, summary, ...(nextStep ? { nextStep } : {}) });
  },
});

/** #589 — the approver must hold settings.write (see _approver-permission.ts). */
export const executeOwnerSettingsProposalOp = requiresApproverPermission(
  ["settings.write"],
  executeOwnerSettingsProposalOpDefinition,
);

export const rejectOwnerSettingsProposalOp = defineOperation({
  name: "owner_settings.reject_proposal",
  readScope: "request",
  // Why human-only (+system): §11.A — the operator's Reject.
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
      UPDATE owner_settings_pending_actions
      SET status = 'rejected',
          decided_at = now(),
          decided_by = ${ctx.actorId}::uuid,
          decision_reason = ${input.reason ?? null}
      WHERE id = ${input.proposalId}::uuid AND status = 'pending'
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "owner_settings.reject_proposal",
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
  kind: ownerSettingsKind,
  proposedBy: z.string(),
  payload: z.record(z.string(), z.unknown()),
  preview: z.record(z.string(), z.unknown()),
  status: proposalStatus,
  createdAt: z.string(),
  chatSessionId: z.string().nullable(),
});

export const listPendingOwnerSettingsProposalsOp = defineOperation({
  name: "owner_settings.list_pending",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
  output: z.object({ proposals: z.array(proposalRowSchema) }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, kind, proposed_by::text AS proposed_by, payload, preview,
             status, created_at, chat_session_id::text AS chat_session_id
      FROM owner_settings_pending_actions
      WHERE status = 'pending'
      ORDER BY created_at DESC
      LIMIT ${input.limit ?? 50}
    `)) as unknown as Array<{
      id: string;
      kind: OwnerSettingsKind;
      proposed_by: string;
      payload: unknown;
      preview: unknown;
      status: ProposalStatus;
      created_at: string | Date;
      chat_session_id: string | null;
    }>;
    return ok({
      proposals: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        proposedBy: r.proposed_by,
        payload: r.payload as Record<string, unknown>,
        preview: r.preview as Record<string, unknown>,
        status: r.status,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        chatSessionId: r.chat_session_id,
      })),
    });
  },
});
