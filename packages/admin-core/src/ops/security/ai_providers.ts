// SPDX-License-Identifier: MPL-2.0

/**
 * AI provider configuration ops. Each row's API key is encrypted at rest
 * with the project KEK (see security/secret-box.ts) and exposed to the
 * ProviderResolver via a separate, system-only read path. The list op
 * NEVER projects the key bytes — only a `apiKeySource: 'db' | 'env' | null`
 * tag so the admin UI can render a "Source: DB ✓" badge.
 *
 * Writes stay Owner-only — provider config carries secrets and routing
 * decisions. Reads are open to AI ("which provider is active?").
 */

import { defineOperation, type TransactionRunner } from "@caelo-cms/query-api";
import {
  aiProvidersClearKeyInput,
  aiProvidersSetInput,
  err,
  type InstallAiMode,
  ok,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { encryptSecret } from "../../security/secret-box.js";
import { jsonbParam } from "../../sql-helpers.js";

const PROVIDER_NAMES = ["anthropic", "openai", "google", "local-openai-compat"] as const;
type ProviderName = (typeof PROVIDER_NAMES)[number];

import { catalogSlots } from "../../ai/model-catalog.js";
import { providerEnvKey } from "../../ai/provider-env.js";

/**
 * #1460 — serialises the writers of the AI mode for this transaction. Each
 * one decides from the other's table (is there a key? is the mode on?), so
 * without the lock a key saved while the mode is being chosen could commit
 * next to the mode row, which would then hide a valid key.
 */
async function lockInstallAiMode(tx: TransactionRunner): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('caelo.install_ai_mode'))`);
}

const providerRow = z.object({
  id: z.string(),
  name: z.enum(PROVIDER_NAMES),
  displayName: z.string(),
  config: z.record(z.string(), z.unknown()),
  isActive: z.boolean(),
  /**
   * Where the resolver finds the API key for this provider.
   *  - 'db'   — encrypted row in cms_admin (preferred path).
   *  - 'env'  — falls back to providerEnvKey(name) (legacy).
   *  - null   — no key configured anywhere → chat surfaces "configure".
   */
  apiKeySource: z.enum(["db", "env"]).nullable(),
  /** Wall-clock when the encrypted key was last set; NULL when source != 'db'. */
  apiKeySetAt: z.string().nullable(),
  /** #593 — model for translation calls; null = same as the chat model. */
  translationModel: z.string().nullable(),
});

export const listAiProvidersOp = defineOperation({
  name: "ai_providers.list",
  readScope: "request",
  // CLAUDE.md §11: read surface open to AI. Writes stay Owner-only.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}),
  output: z.object({ providers: z.array(providerRow) }),
  handler: async (_ctx, _input, tx) => {
    // SECURITY: explicitly enumerate columns. NEVER include
    // api_key_encrypted / api_key_iv in the projection — the
    // resolver loads those via a separate system-context path.
    const rows = (await tx.execute(sql`
      SELECT
        id::text AS id,
        name,
        display_name,
        config,
        is_active,
        (api_key_encrypted IS NOT NULL) AS has_db_key,
        api_key_set_at,
        translation_model
      FROM ai_providers
      ORDER BY created_at ASC
    `)) as unknown as {
      id: string;
      name: ProviderName;
      display_name: string;
      config: Record<string, unknown>;
      is_active: boolean;
      has_db_key: boolean;
      api_key_set_at: Date | string | null;
      translation_model: string | null;
    }[];
    return ok({
      providers: rows.map((r) => {
        const apiKeySource: "db" | "env" | null = r.has_db_key
          ? "db"
          : providerEnvKey(r.name)
            ? "env"
            : null;
        return {
          id: r.id,
          name: r.name,
          displayName: r.display_name,
          config: r.config,
          isActive: r.is_active,
          apiKeySource,
          apiKeySetAt:
            r.api_key_set_at instanceof Date ? r.api_key_set_at.toISOString() : r.api_key_set_at,
          translationModel: r.translation_model,
        };
      }),
    });
  },
});

export const setAiProvidersOp = defineOperation({
  name: "ai_providers.set",
  readScope: "request",
  // Why human-only: Owner-only — provider config carries secrets and
  // routing decisions. AI can't paste a key.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: aiProvidersSetInput,
  output: z.object({ apiKeyChanged: z.boolean() }),
  handler: async (ctx, rawInput, tx) => {
    await lockInstallAiMode(tx);
    // #1460 — a key pasted on an install without one is the way out of the
    // Power-MCP-only mode, and no further step may follow. Settings → AI
    // only offers "Activate" once a key is stored, so the first save of a
    // key arrives inactive; it activates here.
    const input =
      rawInput.apiKey !== undefined && (await isMcpOnly(tx))
        ? { ...rawInput, isActive: true }
        : rawInput;
    if (input.isActive) {
      // Only one active provider at a time — chat runtime instantiates
      // exactly one. Owner can flip between them.
      await tx.execute(sql`UPDATE ai_providers SET is_active = false WHERE is_active = true`);
    }

    if (input.apiKey !== undefined) {
      // Encrypt + store + bump set_at + insert/upsert atomically.
      const enc = await encryptSecret(input.apiKey);
      // Convert Uint8Array → Buffer so node-postgres binds bytea correctly.
      const ctBuf = Buffer.from(enc.ciphertext);
      const ivBuf = Buffer.from(enc.iv);
      await tx.execute(sql`
        INSERT INTO ai_providers (
          name, display_name, config, is_active,
          api_key_encrypted, api_key_iv, api_key_kek_fp, api_key_set_at
        )
        VALUES (
          ${input.name},
          ${input.displayName},
          ${jsonbParam(input.config)},
          ${input.isActive},
          ${ctBuf},
          ${ivBuf},
          ${enc.kekFingerprint},
          now()
        )
        ON CONFLICT (name) DO UPDATE
          SET display_name      = EXCLUDED.display_name,
              config            = EXCLUDED.config,
              is_active         = EXCLUDED.is_active,
              api_key_encrypted = EXCLUDED.api_key_encrypted,
              api_key_iv        = EXCLUDED.api_key_iv,
              api_key_kek_fp    = EXCLUDED.api_key_kek_fp,
              api_key_set_at    = EXCLUDED.api_key_set_at
      `);
    } else {
      // No key in this update — preserve any existing encrypted triplet.
      await tx.execute(sql`
        INSERT INTO ai_providers (name, display_name, config, is_active)
        VALUES (
          ${input.name},
          ${input.displayName},
          ${jsonbParam(input.config)},
          ${input.isActive}
        )
        ON CONFLICT (name) DO UPDATE
          SET display_name = EXCLUDED.display_name,
              config       = EXCLUDED.config,
              is_active    = EXCLUDED.is_active
      `);
    }

    // #1460 — an active provider with a usable key ends the Power-MCP-only
    // mode, in this transaction. The key may be one stored earlier that this
    // save only activates; a save with no key at all leaves the mode alone.
    if (await anyUsableProvider(tx)) await tx.execute(sql`DELETE FROM mcp_only_mode`);

    // pg_notify so the in-process resolver TTL invalidates instantly
    // (cross-process LISTEN consumer is a P18 follow-up).
    await tx.execute(sql`SELECT pg_notify('caelo_ai_providers', ${input.name})`);

    // Audit `apiKeyChanged: boolean`, NEVER the key value.
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "ai_providers.set",
      input: { ...input, apiKey: input.apiKey === undefined ? undefined : "[redacted]" },
      succeeded: true,
      resultSummary: `name=${input.name} active=${input.isActive} apiKeyChanged=${input.apiKey !== undefined}`,
    });
    return ok({ apiKeyChanged: input.apiKey !== undefined });
  },
});

export const clearAiProviderKeyOp = defineOperation({
  name: "ai_providers.clear_key",
  readScope: "request",
  // Why human-only: credential write; the AI reaches it only through propose_clear_ai_provider_key
  // (Owner-approved).
  // Owner-only — wipes the encrypted key + falls back to env-var (or
  // null source if no env). Requires conscious user click.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: aiProvidersClearKeyInput,
  output: z.object({ cleared: z.boolean() }),
  handler: async (ctx, input, tx) => {
    const result = (await tx.execute(sql`
      UPDATE ai_providers
         SET api_key_encrypted = NULL,
             api_key_iv        = NULL,
             api_key_kek_fp    = NULL,
             api_key_set_at    = NULL
       WHERE name = ${input.name}
         AND api_key_encrypted IS NOT NULL
       RETURNING name
    `)) as unknown as { name: string }[];
    const cleared = result.length > 0;

    if (cleared) {
      await tx.execute(sql`SELECT pg_notify('caelo_ai_providers', ${input.name})`);
    }

    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "ai_providers.clear_key",
      input,
      succeeded: true,
      resultSummary: `name=${input.name} cleared=${cleared}`,
    });
    return ok({ cleared });
  },
});

/**
 * The models a provider's translation model may be set to: its curated
 * catalogue (`model-catalog.json`, the same source as the chat-model
 * picker). Providers without a catalogue (local-openai-compat) offer none,
 * so their translation calls always use the chat model.
 */
export function translationModelChoices(name: ProviderName): readonly string[] {
  return name === "local-openai-compat" ? [] : catalogSlots(name).map((s) => s.id);
}

/**
 * Why `model` cannot be a translation model of `name`, phrased so the
 * caller (Owner form or AI) knows the next step; null when it can.
 */
export function translationModelProblem(name: ProviderName, model: string): string | null {
  const choices = translationModelChoices(name);
  if (choices.includes(model)) return null;
  if (choices.length === 0) {
    return `${name} has no model catalogue, so its translations always use the chat model. Set the model to null (same as chat model).`;
  }
  return `"${model}" is not in the ${name} model catalogue. Choose one of: ${choices.join(", ")} — or null for "same as chat model".`;
}

export const setTranslationModelInput = z
  .object({
    name: z.enum(PROVIDER_NAMES),
    /** null = same as the chat model (the stored default). */
    model: z.string().min(1).max(128).nullable(),
  })
  .strict();

export const setTranslationModelOp = defineOperation({
  name: "ai_providers.set_translation_model",
  readScope: "request",
  // Why human-only: the translation model decides what every translation
  // costs; the AI reaches it only through
  // owner_settings.propose_set_translation_model (Owner-approved, §11.A).
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: setTranslationModelInput,
  output: z.object({ translationModel: z.string().nullable() }),
  handler: async (ctx, input, tx) => {
    const op = "ai_providers.set_translation_model";
    if (input.model !== null) {
      const problem = translationModelProblem(input.name, input.model);
      if (problem) return err({ kind: "HandlerError", operation: op, message: problem });
    }
    const rows = (await tx.execute(sql`
      UPDATE ai_providers SET translation_model = ${input.model}
      WHERE name = ${input.name}
      RETURNING name
    `)) as unknown as { name: string }[];
    if (rows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: op,
        message: `provider ${input.name} is not configured — save it at /settings/ai first.`,
      });
    }
    await tx.execute(sql`SELECT pg_notify('caelo_ai_providers', ${input.name})`);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: op,
      input,
      succeeded: true,
      resultSummary: `name=${input.name} translationModel=${input.model ?? "same as chat model"}`,
    });
    return ok({ translationModel: input.model });
  },
});

/**
 * Whether a provider the resolver can use exists: an active provider with a
 * key (stored or in the environment), or, with no active row at all, the
 * legacy Anthropic env key `getActiveProvider` falls back to.
 */
async function anyUsableProvider(tx: TransactionRunner): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT name, (api_key_encrypted IS NOT NULL) AS has_db_key
    FROM ai_providers
    WHERE is_active = true
  `)) as unknown as { name: ProviderName; has_db_key: boolean }[];
  if (rows.length === 0) return Boolean(providerEnvKey("anthropic"));
  return rows.some((r) => r.has_db_key || Boolean(providerEnvKey(r.name)));
}

/** #1460 — whether the Owner chose to run this install without an AI key. */
export async function isMcpOnly(tx: TransactionRunner): Promise<boolean> {
  const rows = (await tx.execute(sql`SELECT 1 FROM mcp_only_mode LIMIT 1`)) as unknown as unknown[];
  return rows.length > 0;
}

export const getInstallAiModeOp = defineOperation({
  name: "ai_providers.get_mode",
  readOnly: true,
  readScope: "request",
  // Open read: the first-run gate (+layout.server.ts) calls this on every
  // navigation, and Live Edit and Settings follow what it says.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ mode: z.enum(["provider", "mcp_only", "unset"]) }),
  handler: async (_ctx, _input, tx) => {
    const mode: InstallAiMode = (await isMcpOnly(tx))
      ? "mcp_only"
      : (await anyUsableProvider(tx))
        ? "provider"
        : "unset";
    return ok({ mode });
  },
});

export const setMcpOnlyOp = defineOperation({
  name: "ai_providers.set_mcp_only",
  readScope: "request",
  // Why human-only: whether this install runs an AI of its own is the
  // Owner's decision at first run (/welcome/ai), and it turns the Live Edit
  // chat off. An AI that runs has a key, so it never needs this call, and
  // an external agent has no standing to decide it.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ mode: z.literal("mcp_only") }),
  handler: async (ctx, input, tx) => {
    const operation = "ai_providers.set_mcp_only";
    await lockInstallAiMode(tx);
    if (await anyUsableProvider(tx)) {
      return err({
        kind: "HandlerError",
        operation,
        message:
          "This install has a usable AI key, so it cannot run in Power-MCP-only mode. Remove the key under Settings → AI (/settings/ai) first.",
      });
    }
    await tx.execute(sql`INSERT INTO mcp_only_mode (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation,
      input,
      succeeded: true,
      resultSummary: "mode=mcp_only",
    });
    return ok({ mode: "mcp_only" as const });
  },
});
