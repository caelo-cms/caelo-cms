// SPDX-License-Identifier: MPL-2.0

/**
 * §11.A gated tools for the Owner settings the agent previously could not
 * touch at all: AI budgets, AI pricing, gateway settings, the translation
 * model (#593), a plugin's AI cost cap and the gateway cookie secret. Each wraps an `owner_settings.propose_*` op
 * (owner_settings_pending.ts); after the operator's in-chat Approve the
 * chat-runner chains `owner_settings.execute_proposal`, which applies the
 * existing `ai_budgets.set` / `ai_pricing.set` / `gateway.set_settings` /
 * `ai_providers.set_translation_model` handler.
 * Over the Power-MCP the same tools queue the proposal and the Owner
 * approves it at /settings/owner-settings/pending.
 *
 * The three read tools below are their companions: the AI reads the
 * current caps / rates / gateway knobs before proposing a change, instead
 * of proposing blind or asking the operator what is configured.
 * `get_mail_caps` also shows each plugin's daily mail cap, which only the
 * Owner lowers, at Settings → Plugins (#1735, `plugins.set_mail_cap`).
 *
 * Telemetry consent deliberately has no tool — see the `Why human-only`
 * note on `telemetry.set`.
 */

import { execute } from "@caelo-cms/query-api";
import { z } from "zod";
import { type getGatewaySettingsOp, powCostText } from "../../ops/gateway.js";
import type { listPluginMailCapsOp, PluginMailCapEntry } from "../../ops/mail/plugin-caps.js";
import { type getMailCapsOp, proposeMailCapsInput } from "../../ops/mail_caps.js";
import {
  proposeAiBudgetInput,
  proposeAiPricingInput,
  proposeGatewaySettingsInput,
  proposeTranslationModelInput,
} from "../../ops/owner_settings_pending.js";
import {
  proposePluginAiCostCapInput,
  proposeRotateCookieSecretInput,
} from "../../ops/owner_settings_security.js";
import type { aiBudgetsStatusOp } from "../../ops/security/ai_budgets.js";
import type { listAiPricingOp } from "../../ops/security/ai_pricing.js";
import { describeError, toolError } from "./_describe-error.js";
import { makeProposeTool } from "./_make-propose-tool.js";
import { makeReadTool } from "./_make-read-tool.js";
import type { ToolDefinitionWithHandler } from "./dispatch.js";
import { generateInputSchema } from "./generate-input-schema.js";

const PENDING_QUEUE = "/settings/owner-settings/pending";

export const proposeSetAiBudgetTool = makeProposeTool({
  toolName: "propose_set_ai_budget",
  opName: "owner_settings.propose_set_ai_budget",
  pendingQueuePath: PENDING_QUEUE,
  when:
    "Propose AI spend caps per chat session, per day site-wide or per day per person; text and image separately.\n" +
    "USE FOR: operator names a budget, or a budget gate blocked/warned and they want it changed. Read current caps first (`get_ai_budgets`).\n" +
    "DO NOT USE FOR: one migration run's ceiling -> `set_migration_budget`.\n" +
    "CORE RULES: several cells -> ONE call. Never propose an amount the operator did not name — the click confirms their number, not yours.",
  schema: proposeAiBudgetInput,
  summarize: (_input, preview) => `AI budget: ${String(preview.summary ?? "change caps")}`,
});

export const proposeSetAiPricingTool = makeProposeTool({
  toolName: "propose_set_ai_pricing",
  opName: "owner_settings.propose_set_ai_pricing",
  pendingQueuePath: PENDING_QUEUE,
  when:
    "Propose AI pricing rows (billing rate per provider/model; drives cost tracking + every budget gate).\n" +
    "USE FOR: a tool reports 'no ai_pricing row' / UNPRICED spend, or the provider changed prices. Read rows in force first (`list_ai_pricing`).\n" +
    "CORE RULES: several rows -> ONE call. Rates from the provider's published price list or the operator — never guess; unknown -> ask. Dated prices (intro, announced change) -> one row per window with validFrom/validTo + distinct effectiveFrom.",
  schema: proposeAiPricingInput,
  summarize: (_input, preview) => `AI pricing: ${String(preview.summary ?? "set rates")}`,
});

export const proposeSetGatewaySettingsTool = makeProposeTool({
  toolName: "propose_set_gateway_settings",
  opName: "owner_settings.propose_set_gateway_settings",
  pendingQueuePath: PENDING_QUEUE,
  when:
    "Propose public API gateway settings: captcha / proof-of-work on visitor writes (forms, comments, signups) and max body size.\n" +
    "DO NOT USE FOR: per-plugin rate limits -> `tune_rate_limit`.\n" +
    "CORE RULES: read current values (`get_gateway_settings`), send ONLY what changes (rest kept); fails if nothing would change. A proof-of-work target is a wait for every visitor write: a lower value or more digits is harder (000fff ≈ 4,096 tries, 0000 ≈ 65,536, each extra 0 x16); name the wait from the proposal's powCost to the operator.",
  schema: proposeGatewaySettingsInput,
  summarize: (_input, preview) => `gateway: ${String(preview.summary ?? "settings change")}`,
});

export const proposeSetTranslationModelTool = makeProposeTool({
  toolName: "propose_set_translation_model",
  opName: "owner_settings.propose_set_translation_model",
  pendingQueuePath: PENDING_QUEUE,
  when:
    "Propose the model page translations (international-site plugin) run on, within the active AI provider; chat model unaffected.\n" +
    "USE FOR: cheaper/faster/better translations, or back to the chat model. Read chat model, current translation model + catalogue first (`list_ai_providers`). Preview shows both models' per-MTok rates.",
  schema: proposeTranslationModelInput,
  summarize: (_input, preview) => String(preview.summary ?? "translation model change"),
});

export const proposeSetPluginAiCostCapTool = makeProposeTool({
  toolName: "propose_set_plugin_ai_cost_cap",
  opName: "owner_settings.propose_set_plugin_ai_cost_cap",
  pendingQueuePath: PENDING_QUEUE,
  when:
    "Propose ONE plugin's AI spend cap per rolling 24h (beyond it its AI calls are refused).\n" +
    "USE FOR: operator names a cap, or `get_plugin` (current cap + spend; read first) shows it at/near its cap. Never propose an amount the operator did not name.\n" +
    "DO NOT USE FOR: site-wide caps -> `propose_set_ai_budget`.",
  schema: proposePluginAiCostCapInput,
  summarize: (_input, preview) => String(preview.summary ?? "plugin AI cost cap change"),
});

export const proposeRotateGatewayCookieSecretTool = makeProposeTool({
  toolName: "propose_rotate_gateway_cookie_secret",
  opName: "owner_settings.propose_rotate_gateway_cookie_secret",
  pendingQueuePath: PENDING_QUEUE,
  when: "Propose rotating the secret the public gateway signs visitor cookies with. ONLY when the operator asks or it may have leaked (logs, backup, former contractor): irreversible — every visitor re-identified, rate-limit + captcha state restart, signed-in visitors sign in again. You never see the secret.",
  schema: proposeRotateCookieSecretInput,
  summarize: () => "rotate the gateway cookie secret",
});

export const proposeSetMailCapsTool = makeProposeTool({
  toolName: "propose_set_mail_caps",
  opName: "owner_settings.propose_set_mail_caps",
  pendingQueuePath: PENDING_QUEUE,
  when:
    "Propose the caps on mail the admin sends (campaigns, admin team mails, test mails): per recipient per 24h, per hour for the site. Visitor mail (sign-up, reset, opt-in, form notice) has the gateway's caps: `propose_set_gateway_mail`.\n" +
    "USE FOR: the operator names new caps, or admin mails are refused at a cap they want raised. Read current caps first (`get_mail_caps`).\n" +
    "CORE RULES: send ONLY the caps that change (rest kept). Never propose a number the operator did not name.",
  schema: proposeMailCapsInput,
  summarize: (_input, preview) => String(preview.summary ?? "mail caps change"),
});

// ─── read companions ─────────────────────────────────────────────────

const noInput = z.object({}).strict();
type OpValue<O extends { output: z.ZodType }> = z.infer<O["output"]>;

/** Microcents (1e-8 USD) → "$1.23"; null → "unlimited". */
function usd(microcents: number | null): string {
  return microcents === null ? "unlimited" : `$${(microcents / 100_000_000).toFixed(2)}`;
}

export const getAiBudgetsTool = makeReadTool({
  name: "get_ai_budgets",
  description:
    "Read AI spend caps + today's spend (per session / day site-wide / day per person; text + image), in USD and microcents. Use before `propose_set_ai_budget` or to explain a budget warning/block.",
  opName: "ai_budgets.status",
  input: noInput,
  // day-per-actor spend is recorded against the human operator, not the AI
  // actor — read it as the operator so the row describes THEIR budget.
  runAsOperator: true,
  format: (value) => {
    const rows = (value as OpValue<typeof aiBudgetsStatusOp>).rows;
    if (rows.length === 0) return "No AI budgets configured — every scope is unlimited.";
    return rows
      .map(
        (r) =>
          `${r.scope}/${r.operationType}: cap ${usd(r.capMicrocents)} (${r.capMicrocents ?? "null"}µ¢), ` +
          `warnAtPct ${r.warnAtPct}, spent ${r.spentMicrocents === null ? "n/a (per session)" : usd(r.spentMicrocents)}, status ${r.status}`,
      )
      .join("\n");
  },
});

export const listAiPricingTool = makeReadTool({
  name: "list_ai_pricing",
  description:
    "List AI pricing rows in force (text rates = microcents/1K tokens; image input = microcents/image). Use before `propose_set_ai_pricing` or when a model is reported unpriced.",
  opName: "ai_pricing.list",
  input: noInput,
  format: (value) => {
    const rows = (value as OpValue<typeof listAiPricingOp>).rows;
    if (rows.length === 0) return "No AI pricing rows — every AI call is recorded at cost 0.";
    return rows
      .map(
        (r) =>
          `${r.provider}/${r.model} (${r.operationType}): input=${r.inputMicrocents} output=${r.outputMicrocents ?? "null"} ` +
          `cacheRead=${r.cachedMicrocents ?? "null"} cacheWrite=${r.cacheCreationMicrocents ?? "null"} ` +
          (r.longPromptThresholdTokens === null
            ? ""
            : `over ${r.longPromptThresholdTokens} prompt tokens every rate x${r.longPromptMultiplier} `) +
          `effectiveFrom=${r.effectiveFrom} window=${r.validFrom ?? "open"}..${r.validTo ?? "open"}`,
      )
      .join("\n");
  },
});

export const getGatewaySettingsTool = makeReadTool({
  name: "get_gateway_settings",
  description:
    "Read public API gateway settings (captcha, proof-of-work with `powCost`: the tries and the wait a target costs a visitor on a phone, max body) and `refreshPings`: per gateway, whether it took the admin's last refresh ping after a publish (lastErrorAt later than lastOkAt = it missed it and may serve older published state; tell the operator the reason). Use before `propose_set_gateway_settings`.",
  opName: "gateway.get_settings",
  input: noInput,
  format: (value) => {
    const v = value as OpValue<typeof getGatewaySettingsOp>;
    const { cookieSecretSet: _secret, ...s } = v.settings;
    // #1864 — what the proof-of-work target costs a visitor, in words.
    const powCost = s.captchaProvider === "pow" ? powCostText(s.captchaPowTargetPrefix) : null;
    return JSON.stringify({ ...s, ...(powCost ? { powCost } : {}), refreshPings: v.refreshPings });
  },
});

/** One plugin's daily mail cap, as the AI reads it. */
function pluginMailCapLine(p: PluginMailCapEntry): string {
  if (p.effectiveDailyCap === null) {
    return `plugin ${p.slug}: no daily mail cap approved with its running version, so it sends no declared mail (a new version that declares capabilityConstraints.email.maxDailySends, approved by the Owner, gets one)`;
  }
  const which =
    p.binds === "owner"
      ? `the Owner's cap; ${p.grantedDailyCap} approved with it`
      : p.ownerDailyCap === null
        ? "approved with it; the Owner set no lower one"
        : `approved with it; the Owner's ${p.ownerDailyCap} is not lower`;
  const reached = p.sentLast24h >= p.effectiveDailyCap ? " — CAP REACHED, its mails are held" : "";
  return `plugin ${p.slug}: ${p.effectiveDailyCap} mails a day (${which}), ${p.sentLast24h} counted in the last 24h${reached}`;
}

export const getMailCapsTool: ToolDefinitionWithHandler<z.infer<typeof noInput>> = {
  name: "get_mail_caps",
  description:
    "Read the caps on mail the admin sends (campaigns, admin team mails, test mails): per recipient per 24h, per hour for the site, and each plugin's daily mail cap with its count. Use before `propose_set_mail_caps`, or when such mail is reported missing. Visitor mail has the gateway's caps: `get_gateway_mail`.",
  schema: noInput,
  inputSchema: generateInputSchema(noInput),
  handler: async (ctx, _input, toolCtx) => {
    const site = await execute(toolCtx.registry, toolCtx.adapter, ctx, "mail_caps.get", {});
    if (!site.ok)
      return toolError(site.error, `mail_caps.get failed: ${describeError(site.error)}`);
    const plugins = await execute(
      toolCtx.registry,
      toolCtx.adapter,
      ctx,
      "plugins.list_mail_caps",
      {},
    );
    if (!plugins.ok) {
      return toolError(
        plugins.error,
        `plugins.list_mail_caps failed: ${describeError(plugins.error)}`,
      );
    }
    const c = (site.value as OpValue<typeof getMailCapsOp>).caps;
    const list = (plugins.value as OpValue<typeof listPluginMailCapsOp>).plugins;
    const lines = [
      `per recipient: ${c.perRecipientPerDay} per 24h; the site: ${c.livePerHour} per hour`,
      ...(list.length === 0 ? ["no plugin declares mails"] : list.map(pluginMailCapLine)),
    ];
    if (list.length > 0) {
      lines.push(
        "A plugin's daily cap: only the Owner lowers or clears it, at Settings → Plugins (no tool); a higher one needs a new plugin version the Owner approves.",
      );
    }
    return { ok: true, content: lines.join("\n"), value: { caps: c, plugins: list } };
  },
};
