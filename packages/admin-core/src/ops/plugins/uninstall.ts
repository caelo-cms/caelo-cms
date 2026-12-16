// SPDX-License-Identifier: MPL-2.0

/**
 * #393 — gated plugin uninstall (§11.A).
 *
 * Uninstall DROPS the plugin's cms_public AND cms_admin schemas — data
 * loss is the point, and the proposal preview says so explicitly (table
 * list + admin-side row counts). That is squarely the hard-to-revert
 * class the human-confirmation gate exists for: the AI proposes, the
 * Owner approves in-chat, execute applies.
 *
 * Execute order inside one admin tx:
 *   1. archive plugin-shipped skills (rows survive, surface disappears);
 *   2. URL diff composed WITHOUT the plugin → apply moves + 301 fan-out
 *      (the generic #390 engine — pages a URL plugin had reshaped move
 *      back);
 *   3. delete the plugins row (actors FK is ON DELETE SET NULL, so the
 *      audit trail keeps its actor rows; cursors cascade);
 *   4. audit + mark applied.
 * Then, only once that tx has COMMITTED (post-commit effects, #585):
 *   5. deregister the live runtime (tools/workers/prompt/URL slots);
 *   6. drop both schemas through the finalizer the host configured at
 *      bootstrap (idempotent DDL on other pools, not transactional with
 *      this tx).
 * Before #585 steps 5 and 6 ran inside the tx: a failing later statement
 * or commit then left a still-installed plugin with no runtime and no
 * data. Now a rolled-back execute changes nothing, and a failed drop
 * after the commit is reported loudly (error result + failed audit row)
 * with the schema left in place, never half-applied silently.
 */

import { activeDependentsOf, dependentsMessage, loadedPlugins } from "@caelo-cms/plugin-host";
import { afterCommit, defineOperation } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { deletePluginCollectionFiles } from "../../collections/gc.js";
import { applySourceResultProposal } from "../../external-sources/held-proposals.js";
import { requiresApproverPermission } from "../_approver-permission.js";
import {
  DUPLICATE_PROPOSAL_MESSAGE,
  hashProposalPayload,
  isDuplicatePendingError,
  resolveChatSessionId,
} from "../_propose-helpers.js";
import { applyUrlMigrationDiff, computeUrlMigrationDiff } from "../content/url_migrations.js";
import { applyRevokeCapabilityProposal } from "./capability_proposals.js";
import { afterPluginUninstallCommit } from "./host-sync.js";
import { type ManifestTableFields, manifestTableNames } from "./manifest-tables.js";
import { applyApproveReleaseProposal } from "./release_approval.js";

/** Schema-drop hooks, configured by the host at bootstrap (the ops
 *  layer has no adapter handle; DDL on both pools lives there). */
export interface PluginUninstallFinalizer {
  dropPublicSchema(schemaName: string): Promise<void>;
  dropAdminSchema(schemaName: string): Promise<void>;
}

let finalizer: PluginUninstallFinalizer | null = null;

export function configurePluginUninstallFinalizer(f: PluginUninstallFinalizer): void {
  finalizer = f;
}

function pluginSchemaName(slug: string): string {
  return `plugin_${slug.replace(/-/g, "_")}`;
}

export const proposeUninstallPluginOp = defineOperation({
  name: "plugins.propose_uninstall",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      slug: z.string().min(1).max(120),
      reason: z.string().max(500).optional(),
    })
    .strict(),
  output: z.object({
    proposalId: z.string(),
    preview: z.record(z.string(), z.unknown()),
  }),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, tier, status, manifest_json
      FROM plugins WHERE slug = ${input.slug} LIMIT 1
    `)) as unknown as { id: string; tier: number; status: string; manifest_json: unknown }[];
    const plugin = rows[0];
    if (!plugin) {
      return err({
        kind: "HandlerError",
        operation: "plugins.propose_uninstall",
        message: `no plugin with slug "${input.slug}"`,
      });
    }
    const dependents = await activeDependentsOf(tx, input.slug);
    if (dependents.length > 0) {
      return err({
        kind: "HandlerError",
        operation: "plugins.propose_uninstall",
        message: dependentsMessage(input.slug, dependents, "uninstalled"),
      });
    }
    const manifest = (plugin.manifest_json ?? {}) as ManifestTableFields & {
      urlContributions?: Array<{ slot: string }>;
      tools?: unknown[];
      workers?: unknown[];
    };
    const tableNames = manifestTableNames(manifest);

    // Data-loss preview: admin-side row counts are queryable here; the
    // cms_public tables are named from the manifest (its rows live on
    // the other pool — named, not counted, but unambiguously "dropped").
    // Counted as the plugin (its tables' row policy), a table not
    // provisioned (yet) as 0.
    const schemaName = pluginSchemaName(input.slug);
    const adminTables: Record<string, number> = {};
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${plugin.id}, true)`);
    for (const table of tableNames.admin) {
      if (!/^[a-z_][a-z0-9_]*$/.test(table)) continue;
      const exists = (await tx.execute(
        sql`SELECT to_regclass(${`"${schemaName}"."${table}"`}) IS NOT NULL AS ok`,
      )) as unknown as { ok: boolean }[];
      if (!exists[0]?.ok) {
        adminTables[table] = 0;
        continue;
      }
      const c = (await tx.execute(
        sql.raw(`SELECT COUNT(*)::int AS n FROM "${schemaName}"."${table}"`),
      )) as unknown as { n: number }[];
      adminTables[table] = c[0]?.n ?? 0;
    }
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
    const skills = (await tx.execute(sql`
      SELECT slug FROM skills WHERE plugin_id = ${plugin.id}::uuid AND status != 'archived'
    `)) as unknown as { slug: string }[];

    const payload = { slug: input.slug, pluginId: plugin.id, reason: input.reason ?? null };
    const preview = {
      slug: input.slug,
      dataLoss: true,
      adminSchemaTables: adminTables,
      publicSchemaTables: tableNames.public,
      urlSlotsReleased: (manifest.urlContributions ?? []).map((c) => c.slot),
      skillsArchived: skills.map((s) => s.slug),
      toolsRemoved: (manifest.tools ?? []).length,
      workersRemoved: (manifest.workers ?? []).length,
      warning:
        "Uninstalling DROPS both plugin schemas — every row in the tables above is permanently deleted. Pages whose URLs the plugin reshaped move back with 301 redirects.",
      ...(input.reason ? { reason: input.reason } : {}),
    };
    const chatSessionId = await resolveChatSessionId(tx, ctx.chatBranchId, ctx.chatTaskId);
    try {
      const inserted = (await tx.execute(sql`
        INSERT INTO plugin_pending_actions
          (kind, proposed_by, plugin_id, payload, preview, status, chat_session_id, payload_hash)
        VALUES (
          'uninstall',
          ${ctx.actorId}::uuid,
          ${plugin.id}::uuid,
          (${JSON.stringify(payload)}::text)::jsonb,
          (${JSON.stringify(preview)}::text)::jsonb,
          'pending',
          ${chatSessionId}::uuid,
          ${await hashProposalPayload(payload)}
        )
        RETURNING id::text AS id
      `)) as unknown as { id: string }[];
      const proposalId = inserted[0]?.id;
      if (!proposalId) throw new Error("plugins.propose_uninstall: insert returned no id");
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "plugins.propose_uninstall",
        input,
        succeeded: true,
        entityId: plugin.id,
        resultSummary: `skills=${skills.length} urlSlots=${(manifest.urlContributions ?? []).length}`,
      });
      return ok({ proposalId, preview });
    } catch (e) {
      if (isDuplicatePendingError(e)) {
        return err({
          kind: "HandlerError",
          operation: "plugins.propose_uninstall",
          message: DUPLICATE_PROPOSAL_MESSAGE,
        });
      }
      throw e;
    }
  },
});

const executeUninstallPluginOpDefinition = defineOperation({
  name: "plugins.execute_proposal",
  readScope: "request",
  // Why human-only (+system): §11.A — dropping schemas is data loss and a
  // revoked grant disables the plugin; the Owner's click is the whole
  // point of the gate.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ proposalId: z.string().uuid() }).strict(),
  // One executor for the uniform `propose_*` plugin tools (uninstall,
  // revoke_capability, approve_release, apply_source_result); the result
  // fields depend on the row's kind.
  // Activation keeps its own executor (`plugins.execute_activation`).
  output: z.object({
    slug: z.string(),
    pagesMoved: z.number().optional(),
    redirectsCreated: z.number().optional(),
    skillsArchived: z.number().optional(),
    revokedCapability: z.string().optional(),
    disabled: z.boolean().optional(),
    approvedCapabilities: z.array(z.string()).optional(),
  }),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, kind, status, payload
      FROM plugin_pending_actions
      WHERE id = ${input.proposalId}::uuid
      FOR UPDATE
    `)) as unknown as { id: string; kind: string; status: string; payload: unknown }[];
    const row = rows[0];
    if (!row) {
      return err({
        kind: "HandlerError",
        operation: "plugins.execute_proposal",
        message: "proposal not found",
      });
    }
    if (row.status !== "pending") {
      return err({
        kind: "HandlerError",
        operation: "plugins.execute_proposal",
        message: `proposal is '${row.status}', not pending`,
      });
    }
    if (row.kind === "revoke_capability") {
      return applyRevokeCapabilityProposal(ctx, tx, input.proposalId, row.payload);
    }
    if (row.kind === "approve_release") {
      return applyApproveReleaseProposal(ctx, tx, row.payload);
    }
    // #1990 — a held result of an external source, confirmed by the approver.
    if (row.kind === "apply_source_result") {
      return applySourceResultProposal(ctx, tx, input.proposalId, row.payload);
    }
    // Anything else that is not an uninstall (an activation row) must
    // never fall through to the schema-dropping path below.
    if (row.kind !== "uninstall") {
      return err({
        kind: "HandlerError",
        operation: "plugins.execute_proposal",
        message: `proposal is a '${row.kind}' action — apply it with its own executor`,
      });
    }
    const payload = row.payload as { slug: string; pluginId: string };
    const slug = payload.slug;
    // Re-checked at the click: a dependent may have been activated since
    // the proposal was made.
    const dependents = await activeDependentsOf(tx, slug);
    if (dependents.length > 0) {
      return err({
        kind: "HandlerError",
        operation: "plugins.execute_proposal",
        message: dependentsMessage(slug, dependents, "uninstalled"),
      });
    }
    if (!finalizer) {
      return err({
        kind: "HandlerError",
        operation: "plugins.execute_proposal",
        message:
          "no uninstall finalizer configured — the host must call configurePluginUninstallFinalizer at bootstrap",
      });
    }

    // Preserve provenance even for an already archived guide. The FK clears
    // plugin_id on deletion; a null id must not turn it into a standalone skill.
    await tx.execute(sql`
      UPDATE skills SET plugin_owner_slug = ${slug}, activated_at = NULL
      WHERE plugin_id = ${payload.pluginId}::uuid
    `);
    // 1. Archive plugin-shipped skills (rows survive; surface gone).
    const archived = (await tx.execute(sql`
      UPDATE skills SET status = 'archived', decided_by = ${ctx.actorId}::uuid, decided_at = now()
      WHERE plugin_id = ${payload.pluginId}::uuid AND status != 'archived'
      RETURNING id
    `)) as unknown as { id: string }[];

    // 2. URL fan-out through the generic #390 engine, composed as if the
    // plugin were already gone: it is still registered in the running
    // host and leaves it only after this tx commits (step 5).
    const wasLoaded = loadedPlugins.bySlug(slug) !== undefined;
    const diff = await computeUrlMigrationDiff(tx, { without: slug });
    const { redirectsCreated } = await applyUrlMigrationDiff(ctx, tx, diff);

    // 3. Row removal (actors keep their audit trail via ON DELETE SET
    // NULL; plugin_event_cursors cascade).
    await tx.execute(sql`
      DELETE FROM plugin_schema_migrations WHERE plugin_id = ${payload.pluginId}::uuid
    `);
    await tx.execute(sql`DELETE FROM plugins WHERE id = ${payload.pluginId}::uuid`);
    // #1894 — approvals of its releases given ahead go with it: a plugin
    // installed again under the slug is approved anew when it is activated.
    await tx.execute(sql`DELETE FROM plugin_release_preapprovals WHERE slug = ${slug}`);

    // 4. Mark + audit.
    await tx.execute(sql`
      UPDATE plugin_pending_actions
         SET status = 'applied', decided_by = ${ctx.actorId}::uuid, decided_at = now()
       WHERE id = ${input.proposalId}::uuid
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "plugins.execute_proposal",
      input,
      succeeded: true,
      entityId: payload.pluginId,
      resultSummary: `uninstalled slug=${slug} loaded=${wasLoaded} pages=${diff.length} skills=${archived.length}`,
    });

    // 5. + 6. After the commit, in this order: the plugin stops running
    // before its tables go away.
    afterPluginUninstallCommit(tx, slug, payload.pluginId);
    const schemaName = pluginSchemaName(slug);
    const drops = finalizer;
    afterCommit(tx, {
      label: `drop the public data schema "${schemaName}" of uninstalled plugin "${slug}"`,
      entityId: payload.pluginId,
      run: () => drops.dropPublicSchema(schemaName),
    });
    afterCommit(tx, {
      label: `drop the admin data schema "${schemaName}" of uninstalled plugin "${slug}"`,
      entityId: payload.pluginId,
      run: () => drops.dropAdminSchema(schemaName),
    });
    // #1648 — its search indexes and change files go with its tables.
    afterCommit(tx, {
      label: `delete the collection files of uninstalled plugin "${slug}"`,
      entityId: payload.pluginId,
      run: async () => {
        await deletePluginCollectionFiles(slug);
      },
    });

    return ok({
      slug,
      pagesMoved: diff.length,
      redirectsCreated,
      skillsArchived: archived.length,
    });
  },
});

/** #589 — the approver must hold settings.write, plugins.install (see _approver-permission.ts). */
export const executeUninstallPluginOp = requiresApproverPermission(
  ["settings.write", "plugins.install"],
  executeUninstallPluginOpDefinition,
);
