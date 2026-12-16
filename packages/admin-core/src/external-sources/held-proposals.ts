// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — applying a held result of an external source, from the agent's
 * side (CLAUDE.md §11.A, docs/plugin-external-sources.md).
 *
 * A source's result is held when it would empty its table or remove more
 * than half of it, and the hold exists to get a person's decision. The AI
 * cannot make that decision, but it can ask for it:
 *
 * - `plugins.propose_apply_source_result` — the proposal. The card's text
 *   comes from the server's own record of the held result (its counts and
 *   the first keys it would remove), never from the AI's arguments, and the
 *   proposal is bound to the document's digest and to the reader that
 *   produced those counts.
 * - `applySourceResultProposal` — the apply half, called by
 *   `plugins.execute_proposal` for `kind = 'apply_source_result'` after the
 *   operator's Approve. It marks the held result confirmed and, once that
 *   committed, runs the source: the run applies that very document, and a
 *   document that changed in between is judged on its own.
 *
 * A person in Settings → Plugins makes the same decision with one click
 * (`plugin_sources.confirm_held`).
 */

import { declaredSource, hostInfra, loadedPlugins, runPluginSource } from "@caelo-cms/plugin-host";
import { afterCommit, defineOperation } from "@caelo-cms/query-api";
import { type ExecutionContext, err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import {
  DUPLICATE_PROPOSAL_MESSAGE,
  hashProposalPayload,
  isDuplicatePendingError,
  resolveChatSessionId,
} from "../ops/_propose-helpers.js";
import { jsonbParam } from "../sql-helpers.js";
import { activeSource, decideHeldResult, NOT_HELD, readSourceView } from "./ops.js";

type Tx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

const PROPOSE_OP = "plugins.propose_apply_source_result";

export const proposeApplySourceResultInput = z
  .object({
    pluginSlug: z.string().regex(/^[a-z][a-z0-9-]{0,54}$/),
    source: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    digest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe("The held result's digest, as list_plugin_sources names it."),
  })
  .strict();

export const proposeApplySourceResultOp = defineOperation({
  name: PROPOSE_OP,
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: proposeApplySourceResultInput,
  output: z.object({ proposalId: z.string(), preview: z.record(z.string(), z.unknown()) }),
  handler: async (ctx, input, tx) => {
    const found = activeSource(PROPOSE_OP, input.pluginSlug, input.source);
    if (!found.ok) return found.refusal;
    const view = await readSourceView(tx, found.plugin, found.source);
    const held = view.held;
    if (!held || held.digest !== input.digest || held.state === "discarded")
      return err({ kind: "HandlerError", operation: PROPOSE_OP, message: NOT_HELD });
    // The card shows this reader's counts, so the approval is bound to it
    // too: the same document held again under another reader (a new plugin
    // version, other settings) is another result, and this approval is stale.
    const payload = {
      slug: found.plugin.slug,
      pluginId: found.plugin.pluginId,
      source: found.source.name,
      digest: held.digest,
      reader: held.reader,
    };
    const s = held.summary;
    const preview = {
      slug: found.plugin.slug,
      source: found.source.name,
      address: found.source.url,
      table: found.source.fills,
      stored: s.stored,
      result: s.result,
      removed: s.removed,
      inserted: s.inserted,
      updated: s.updated,
      // Keys from the other website's document: shown as text.
      firstRemovedKeys: s.removedKeys,
      effect: `${s.removed} of ${s.stored} entries are removed, ${s.inserted} added and ${s.updated} changed, so the list matches the document at ${found.source.url}. ${
        view.goesLive === "minutes"
          ? "The change is on the live site within minutes."
          : "The change goes live with the next Publish live."
      }`,
    };
    const chatSessionId = await resolveChatSessionId(tx, ctx.chatBranchId, ctx.chatTaskId);
    let inserted: { id: string }[];
    try {
      inserted = (await tx.execute(sql`
        INSERT INTO plugin_pending_actions
          (kind, proposed_by, plugin_id, payload, preview, status, chat_session_id, payload_hash)
        VALUES (
          'apply_source_result',
          ${ctx.actorId}::uuid,
          ${found.plugin.pluginId}::uuid,
          ${jsonbParam(payload)},
          ${jsonbParam(preview)},
          'pending',
          ${chatSessionId === null ? null : sql`${chatSessionId}::uuid`},
          ${await hashProposalPayload({ kind: "apply_source_result", ...payload })}
        )
        RETURNING id::text AS id
      `)) as unknown as { id: string }[];
    } catch (e) {
      if (isDuplicatePendingError(e))
        return err({
          kind: "HandlerError",
          operation: PROPOSE_OP,
          message: DUPLICATE_PROPOSAL_MESSAGE,
        });
      throw e;
    }
    const proposalId = inserted[0]?.id;
    if (!proposalId)
      return err({ kind: "HandlerError", operation: PROPOSE_OP, message: "insert returned no id" });
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: PROPOSE_OP,
      input,
      succeeded: true,
      entityId: found.plugin.pluginId,
      resultSummary: `${found.plugin.slug}/${found.source.name}: apply held result (${s.removed} removed)`,
    });
    return ok({ proposalId, preview });
  },
});

/**
 * Apply an approved `apply_source_result` row: the held result the proposal
 * names is confirmed, and the source runs right after the commit. Refused as
 * stale when that result is no longer held (it was decided, or the document
 * changed and a new result is held).
 */
export async function applySourceResultProposal(
  ctx: ExecutionContext,
  tx: Tx,
  proposalId: string,
  rawPayload: unknown,
) {
  const payload = z
    .object({
      slug: z.string(),
      pluginId: z.string().uuid(),
      source: z.string(),
      digest: z.string(),
      reader: z.string(),
    })
    .parse(rawPayload);
  const confirmed = await decideHeldResult(
    tx,
    payload.pluginId,
    payload.source,
    { digest: payload.digest, reader: payload.reader },
    "confirmed",
  );
  if (!confirmed)
    return err({
      kind: "HandlerError" as const,
      operation: "plugins.execute_proposal",
      message: `stale proposal: ${NOT_HELD}. Reject it and propose again if a result is still held.`,
    });
  await tx.execute(sql`
    UPDATE plugin_pending_actions
       SET status = 'applied', decided_by = ${ctx.actorId}::uuid, decided_at = now()
     WHERE id = ${proposalId}::uuid
  `);
  await recordAudit(tx, {
    actorId: ctx.actorId,
    requestId: ctx.requestId,
    operation: "plugins.execute_proposal",
    input: { proposalId },
    succeeded: true,
    entityId: proposalId,
    resultSummary: `confirmed the held result of ${payload.slug}/${payload.source}`,
  });
  afterCommit(tx, {
    label: `apply the confirmed result of ${payload.slug}/${payload.source}`,
    entityId: proposalId,
    run: async () => {
      const plugin = loadedPlugins.bySlug(payload.slug);
      const source = plugin ? declaredSource(plugin, payload.source) : undefined;
      // Not running here: the next scheduled run on a server that runs it applies the result.
      if (!plugin || !source) return;
      const r = await runPluginSource(hostInfra(), plugin, source, { trigger: "manual" });
      if (r.outcome === "failed")
        console.error(
          `[plugin-sources] ${payload.slug}/${payload.source}: the confirmed result could not be applied yet (${r.message}); the next scheduled run tries again`,
        );
    },
  });
  return ok({ slug: payload.slug });
}
