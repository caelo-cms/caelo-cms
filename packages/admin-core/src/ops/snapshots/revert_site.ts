// SPDX-License-Identifier: MPL-2.0

import { defineOperation } from "@caelo-cms/query-api";
import { err, ok, revertSiteInput } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { replacePageTerms } from "../../lists/page-terms.js";
import { applyListEntityRow, type ListSnapshotEntity } from "../../lists/store.js";
import { applyPageSeoState } from "../../seo/page-seo.js";
import {
  emitSnapshot,
  loadModuleState,
  loadPageLayoutState,
  loadPageState,
  loadTemplateState,
  moduleOriginSet,
  parseAndUpgradeListState,
  parseAndUpgradeListTypeState,
  parseAndUpgradeModuleState,
  parseAndUpgradePageLayoutState,
  parseAndUpgradePageState,
  parseAndUpgradePageTypeState,
  parseAndUpgradeStaticFileState,
  parseAndUpgradeTemplateState,
  SnapshotSchemaError,
} from "../../snapshots/index.js";
import { jsonbParam } from "../../sql-helpers.js";
import { approverRefusal } from "../_approver-permission.js";
import { recomputeCurrentPathsWithMoves } from "../content/current-path.js";
import { applyPathMoveEffects } from "../content/path-moves.js";
import { applyStaticFileState } from "../static_files.js";

/**
 * Restores every entity that has a row under the target snapshot. Atomic
 * (one tx); the new merged snapshot's revert_of points at the target.
 *
 * Per CMS_REQUIREMENTS §5: "no merge or branch support — single linear
 * history per site". The revert is appended to the timeline rather than
 * destructively rewinding it.
 */
export const revertSiteOp = defineOperation({
  name: "snapshots.revert_site",
  // Why site-wide: a site revert rewinds every entity of the site.
  readScope: "site",
  // Why human-only: Owner-only — atomic site-wide content rewind, large blast radius.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: revertSiteInput,
  output: z.object({ siteSnapshotId: z.string() }),
  handler: async (ctx, input, tx) => {
    const exists = (await tx.execute(sql`
      SELECT 1 FROM site_snapshots WHERE id = ${input.snapshotId}::uuid LIMIT 1
    `)) as unknown as { exists: number }[];
    if (exists.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "snapshots.revert_site",
        message: "snapshot not found",
        refusal: true,
      });
    }

    type Row = { entity_id: string; state: unknown };
    const ms = (await tx.execute(sql`
      SELECT module_id::text AS entity_id, state FROM module_snapshots
      WHERE site_snapshot_id = ${input.snapshotId}::uuid
    `)) as unknown as Row[];
    const ts = (await tx.execute(sql`
      SELECT template_id::text AS entity_id, state FROM template_snapshots
      WHERE site_snapshot_id = ${input.snapshotId}::uuid
    `)) as unknown as Row[];
    const ps = (await tx.execute(sql`
      SELECT page_id::text AS entity_id, state FROM page_snapshots
      WHERE site_snapshot_id = ${input.snapshotId}::uuid
    `)) as unknown as Row[];
    const pls = (await tx.execute(sql`
      SELECT page_id::text AS entity_id, state FROM page_layout_snapshots
      WHERE site_snapshot_id = ${input.snapshotId}::uuid
    `)) as unknown as Row[];

    // Epic #1107 — list types, lists and page types under the target.
    const listEntityRows: {
      kind: "listType" | "list" | "pageType";
      table: string;
      column: string;
    }[] = [
      { kind: "listType", table: "list_type_snapshots", column: "list_type_id" },
      { kind: "list", table: "list_snapshots", column: "list_id" },
      { kind: "pageType", table: "page_type_snapshots", column: "page_type_id" },
    ];
    const listStates: ListSnapshotEntity[] = [];
    try {
      for (const spec of listEntityRows) {
        const rows = (await tx.execute(sql`
          SELECT ${sql.raw(spec.column)}::text AS entity_id, state FROM ${sql.raw(spec.table)}
          WHERE site_snapshot_id = ${input.snapshotId}::uuid
        `)) as unknown as Row[];
        for (const r of rows) {
          const raw = r.state;
          if (spec.kind === "listType") {
            listStates.push({
              kind: "listType",
              entityId: r.entity_id,
              state: parseAndUpgradeListTypeState(raw),
            });
          } else if (spec.kind === "list") {
            listStates.push({
              kind: "list",
              entityId: r.entity_id,
              state: parseAndUpgradeListState(raw),
            });
          } else {
            listStates.push({
              kind: "pageType",
              entityId: r.entity_id,
              state: parseAndUpgradePageTypeState(raw),
            });
          }
        }
      }
    } catch (e) {
      if (e instanceof SnapshotSchemaError) {
        return err({
          kind: "HandlerError",
          operation: "snapshots.revert_site",
          message: e.message,
        });
      }
      throw e;
    }

    // Issue #1461 — static files under the target.
    let staticFileStates: {
      kind: "staticFile";
      entityId: string;
      state: ReturnType<typeof parseAndUpgradeStaticFileState>;
    }[];
    try {
      const rows = (await tx.execute(sql`
        SELECT static_file_id::text AS entity_id, state FROM static_file_snapshots
        WHERE site_snapshot_id = ${input.snapshotId}::uuid
      `)) as unknown as Row[];
      staticFileStates = rows.map((r) => ({
        kind: "staticFile",
        entityId: r.entity_id,
        state: parseAndUpgradeStaticFileState(r.state),
      }));
    } catch (e) {
      if (e instanceof SnapshotSchemaError) {
        return err({
          kind: "HandlerError",
          operation: "snapshots.revert_site",
          message: e.message,
        });
      }
      throw e;
    }

    // A site revert needs only the content permission, but it would write
    // static files, which only someone entitled to approve them may change.
    if (staticFileStates.length > 0) {
      const refusal = await approverRefusal(tx, ctx, "snapshots.revert_site", ["settings.write"]);
      if (refusal) {
        return err({
          kind: "HandlerError",
          operation: "snapshots.revert_site",
          message: `${refusal} This snapshot changes static files.`,
        });
      }
    }

    // Validate every state payload up-front so a schema-mismatch fails the
    // whole revert before we touch live tables — atomic semantics still hold
    // (handler is inside one tx) but failing early gives a cleaner error.
    let parsedModules: {
      entity_id: string;
      state: ReturnType<typeof parseAndUpgradeModuleState>;
    }[];
    let parsedTemplates: {
      entity_id: string;
      state: ReturnType<typeof parseAndUpgradeTemplateState>;
    }[];
    let parsedPages: { entity_id: string; state: ReturnType<typeof parseAndUpgradePageState> }[];
    let parsedLayouts: {
      entity_id: string;
      state: ReturnType<typeof parseAndUpgradePageLayoutState>;
    }[];
    try {
      parsedModules = ms.map((r) => ({
        entity_id: r.entity_id,
        state: parseAndUpgradeModuleState(r.state),
      }));
      parsedTemplates = ts.map((r) => ({
        entity_id: r.entity_id,
        state: parseAndUpgradeTemplateState(r.state),
      }));
      parsedPages = ps.map((r) => ({
        entity_id: r.entity_id,
        state: parseAndUpgradePageState(r.state),
      }));
      parsedLayouts = pls.map((r) => ({
        entity_id: r.entity_id,
        state: parseAndUpgradePageLayoutState(r.state),
      }));
    } catch (e) {
      if (e instanceof SnapshotSchemaError) {
        return err({
          kind: "HandlerError",
          operation: "snapshots.revert_site",
          message: e.message,
        });
      }
      throw e;
    }

    for (const r of parsedModules) {
      const t = r.state;
      // #1746 — a snapshot without description / kind leaves them as they are.
      await tx.execute(sql`
        UPDATE modules SET
          slug = ${t.slug}, display_name = ${t.displayName},
          description = COALESCE(${t.description ?? null}::text, description),
          kind = COALESCE(${t.kind ?? null}::text, kind),
          type = ${t.type}, html = ${t.html},
          css = ${t.css}, js = ${t.js}, deleted_at = ${t.deletedAt},${moduleOriginSet(t.origin)}
          updated_at = now()
        WHERE id = ${r.entity_id}::uuid
      `);
    }
    for (const r of parsedTemplates) {
      const t = r.state;
      await tx.execute(sql`
        UPDATE templates SET
          slug = ${t.slug}, display_name = ${t.displayName}, html = ${t.html},
          css = ${t.css}, deleted_at = ${t.deletedAt}, updated_at = now()
        WHERE id = ${r.entity_id}::uuid
      `);
      await tx.execute(sql`DELETE FROM template_blocks WHERE template_id = ${r.entity_id}::uuid`);
      for (const b of t.blocks) {
        await tx.execute(sql`
          INSERT INTO template_blocks (template_id, name, display_name, position)
          VALUES (${r.entity_id}::uuid, ${b.name}, ${b.displayName}, ${b.position})
        `);
      }
    }
    // Types before lists before pages: a restored list / page may name a
    // type the same revert restores.
    for (const e of listStates) await applyListEntityRow(tx, ctx.actorId, e, null);
    for (const r of parsedPages) {
      const t = r.state;
      await tx.execute(sql`
        UPDATE pages SET
          slug = ${t.slug}, title = ${t.title}, short_title = ${t.shortTitle},
          template_id = ${t.templateId}::uuid, status = ${t.status},
          ${t.parentPageId === undefined ? sql`` : sql`parent_page_id = ${t.parentPageId}::uuid,`}
          page_type_id = ${t.pageTypeId}::uuid, page_type_confirmed = ${t.pageTypeConfirmed},
          properties = ${jsonbParam(t.properties)},
          deleted_at = ${t.deletedAt}, updated_at = now(), version = version + 1
        WHERE id = ${r.entity_id}::uuid
      `);
      await replacePageTerms(tx, r.entity_id, t.terms);
      // #1156 — SEO is part of the page's state (absent on older snapshots).
      if (t.seo) await applyPageSeoState(tx, r.entity_id, t.seo, ctx.actorId);
    }
    // Restored slugs / parents move URLs (subtrees included): recompose
    // and give every moved URL its 301.
    if (parsedPages.length > 0) {
      const recomputed = await recomputeCurrentPathsWithMoves(
        tx,
        parsedPages.map((r) => r.entity_id),
        // Revert writes live rows, so the live (main) tree is what moved.
        { chatBranchId: null },
      );
      await applyPathMoveEffects(ctx, tx, recomputed.moves, "auto", "revert");
    }
    for (const r of parsedLayouts) {
      const t = r.state;
      // v0.12.0 — page_modules now carries content_instance_id NOT NULL.
      // Prefer the snapshot's `placements` array (v0.12+ writers always
      // populate it); fall back to minting fresh unsynced content_instances
      // for pre-v0.12 snapshots whose state only carries `moduleIds`.
      await tx.execute(sql`DELETE FROM page_modules WHERE page_id = ${r.entity_id}::uuid`);
      for (const block of t.blocks) {
        const placements = block.placements ?? [];
        if (placements.length > 0) {
          let position = 0;
          for (const p of placements) {
            await tx.execute(sql`
              INSERT INTO page_modules
                (page_id, block_name, position, module_id, content_instance_id, sync_mode)
              VALUES (
                ${r.entity_id}::uuid,
                ${block.blockName},
                ${position},
                ${p.moduleId}::uuid,
                ${p.contentInstanceId}::uuid,
                ${p.syncMode}
              )
            `);
            position += 1;
          }
        } else {
          let position = 0;
          for (const moduleId of block.moduleIds) {
            const minted = (await tx.execute(sql`
              INSERT INTO content_instances (module_id, "values")
              VALUES (${moduleId}::uuid, '{}'::jsonb)
              RETURNING id::text AS id
            `)) as unknown as { id: string }[];
            const newCiId = minted[0]?.id;
            if (!newCiId) {
              throw new Error(
                `revert_site: failed to mint content_instance for legacy pageLayout snapshot (page=${r.entity_id} block=${block.blockName} pos=${position})`,
              );
            }
            await tx.execute(sql`
              INSERT INTO page_modules
                (page_id, block_name, position, module_id, content_instance_id, sync_mode)
              VALUES (
                ${r.entity_id}::uuid,
                ${block.blockName},
                ${position},
                ${moduleId}::uuid,
                ${newCiId}::uuid,
                'unsynced'
              )
            `);
            position += 1;
          }
        }
      }
    }

    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "snapshots.revert_site",
      input,
      succeeded: true,
      entityId: input.snapshotId,
      resultSummary: `m=${ms.length},t=${ts.length},p=${ps.length},pl=${pls.length},lists=${listStates.length}`,
    });

    // Build fresh state for the audit snapshot. Falls back to the validated
    // target state if the live row isn't reachable (shouldn't happen — the
    // revert just wrote it — but defensive).
    const newModules = await Promise.all(
      parsedModules.map(async (r) => ({
        moduleId: r.entity_id,
        state: (await loadModuleState(tx, r.entity_id)) ?? r.state,
      })),
    );
    const newTemplates = await Promise.all(
      parsedTemplates.map(async (r) => ({
        templateId: r.entity_id,
        state: (await loadTemplateState(tx, r.entity_id)) ?? r.state,
      })),
    );
    const newPages = await Promise.all(
      parsedPages.map(async (r) => ({
        pageId: r.entity_id,
        state: await (async () => {
          const loaded = await loadPageState(tx, r.entity_id);
          // #1156 — the restored SEO is part of what this revert wrote.
          return loaded ? { ...loaded, ...(r.state.seo ? { seo: r.state.seo } : {}) } : r.state;
        })(),
      })),
    );
    const newLayouts = await Promise.all(
      parsedLayouts.map(async (r) => ({
        pageId: r.entity_id,
        state: await loadPageLayoutState(tx, r.entity_id),
      })),
    );

    const entities: import("../../snapshots/index.js").SnapshotEntity[] = [
      ...newModules.map((m): import("../../snapshots/index.js").SnapshotEntity => ({
        kind: "module",
        entityId: m.moduleId,
        state: m.state,
      })),
      ...newTemplates.map((t): import("../../snapshots/index.js").SnapshotEntity => ({
        kind: "template",
        entityId: t.templateId,
        state: t.state,
      })),
      ...newPages.map((p): import("../../snapshots/index.js").SnapshotEntity => ({
        kind: "page",
        entityId: p.pageId,
        state: p.state,
      })),
      ...newLayouts.map((l): import("../../snapshots/index.js").SnapshotEntity => ({
        kind: "pageLayout",
        entityId: l.pageId,
        state: l.state,
      })),
      ...listStates,
      ...staticFileStates,
    ];
    for (const f of staticFileStates)
      await applyStaticFileState(tx, ctx.actorId, f.entityId, f.state);
    const result = await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "snapshots.revert_site",
      description: `revert site → snapshot ${input.snapshotId.slice(0, 8)}`,
      revertOf: input.snapshotId,
      entities,
    });
    return ok({ siteSnapshotId: result.siteSnapshotId });
  },
});
