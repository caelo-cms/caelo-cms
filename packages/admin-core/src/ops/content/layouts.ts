// SPDX-License-Identifier: MPL-2.0

/**
 * P6.7.6 — layouts ops. The layout layer sits above templates: every
 * template binds to one layout via `templates.layout_id`, and
 * `layout_modules` attaches modules to the layout's blocks (header /
 * footer / etc.) so chrome reaches every page using any template
 * bound to that layout.
 *
 * Layout creation is Owner-only — `actorScope: ["human","system"]` —
 * so AI tool calls reject at the validator and surface a permission
 * message back to the user. Per CLAUDE.md §2 no-fallbacks invariant,
 * the renderer never substitutes a missing layout; it errors loudly.
 */

import { defineOperation, textArray, uuidArray } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { branchVisibilityFilter, requireUsableEntity } from "../../branch.js";
import { canonicaliseLayoutHtml } from "../../links/canonicalise-writes.js";
import { checkAndAcquireEntityLock, entityWriteBlockedError } from "../../locks.js";
import { emitSnapshot } from "../../snapshots/index.js";
import { jsonbParam } from "../../sql-helpers.js";
import { effectiveLayoutModulesSql } from "./layout-overlay.js";

const layoutBlockShape = z.object({
  name: z.string().min(1).max(80),
  displayName: z.string().min(1).max(200),
  position: z.number().int().min(0).max(1000),
  /**
   * Chrome modules placed in this block (slugs, placement order).
   * Live-edit run B2: the AI hunted for a "which modules sit on the
   * layout" read (toolSearch: "get layout modules blocks list
   * placements on layout") and none existed — list_layouts only named
   * the blocks. Carried here so ONE read answers "is my footer already
   * on the layout?".
   */
  moduleSlugs: z.array(z.string()).default([]),
});

const layoutRow = z.object({
  id: z.string(),
  slug: z.string(),
  displayName: z.string(),
  html: z.string(),
  css: z.string(),
  blocks: z.array(layoutBlockShape),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

const slugSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters/digits/hyphens, leading non-hyphen");

interface RawLayoutRow {
  id: string;
  slug: string;
  display_name: string;
  html: string;
  css: string;
  created_at: string | Date;
  updated_at: string | Date;
  deleted_at: string | Date | null;
}

function iso(v: string | Date | null): string | null {
  if (v === null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

async function loadBlocks(
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  layoutId: string,
  /** The caller's branch: its pending chrome placements show (issue #620). */
  branchId: string | undefined,
): Promise<z.infer<typeof layoutBlockShape>[]> {
  const rows = (await tx.execute(sql`
    SELECT name, display_name, position FROM layout_blocks
    WHERE layout_id = ${layoutId}::uuid
    ORDER BY position ASC
  `)) as unknown as { name: string; display_name: string; position: number | string }[];
  // Placed chrome modules per block — one query for the whole layout.
  const placed = (await tx.execute(sql`
    SELECT lm.block_name, m.slug
    FROM (${effectiveLayoutModulesSql(branchId)}) lm JOIN modules m ON m.id = lm.module_id
    WHERE lm.layout_id = ${layoutId}::uuid AND m.deleted_at IS NULL
    ORDER BY lm.block_name ASC, lm.position ASC
  `)) as unknown as { block_name: string; slug: string }[];
  const slugsByBlock = new Map<string, string[]>();
  for (const p of placed) {
    const arr = slugsByBlock.get(p.block_name) ?? [];
    arr.push(p.slug);
    slugsByBlock.set(p.block_name, arr);
  }
  return rows.map((r) => ({
    name: r.name,
    displayName: r.display_name,
    position: typeof r.position === "string" ? Number.parseInt(r.position, 10) : r.position,
    moduleSlugs: slugsByBlock.get(r.name) ?? [],
  }));
}

export const listLayoutsOp = defineOperation({
  name: "layouts.list",
  readOnly: true,
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ includeDeleted: z.boolean().default(false) }).strict(),
  output: z.object({ layouts: z.array(layoutRow) }),
  handler: async (ctx, input, tx) => {
    // v0.9.0 — branch-aware: chat sees its own branched creates + main.
    const branchFilter = branchVisibilityFilter(ctx);
    const filter = input.includeDeleted
      ? sql`WHERE 1=1 ${branchFilter}`
      : sql`WHERE deleted_at IS NULL ${branchFilter}`;
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, slug, display_name, html, css,
             created_at, updated_at, deleted_at
      FROM layouts ${filter}
      ORDER BY slug ASC
    `)) as unknown as RawLayoutRow[];
    const layouts = await Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        slug: r.slug,
        displayName: r.display_name,
        html: r.html,
        css: r.css,
        blocks: await loadBlocks(tx, r.id, ctx.chatBranchId),
        createdAt: iso(r.created_at) ?? "",
        updatedAt: iso(r.updated_at) ?? "",
        deletedAt: iso(r.deleted_at),
      })),
    );
    return ok({ layouts });
  },
});

export const getLayoutOp = defineOperation({
  name: "layouts.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({ layoutId: z.string().uuid().optional(), slug: slugSchema.optional() })
    .strict()
    .refine((v) => v.layoutId !== undefined || v.slug !== undefined, {
      message: "either layoutId or slug is required",
    }),
  output: z.object({ layout: layoutRow.nullable() }),
  handler: async (ctx, input, tx) => {
    // v0.9.0 — branch-aware read.
    const branchFilter = branchVisibilityFilter(ctx);
    const where = input.layoutId
      ? sql`id = ${input.layoutId}::uuid`
      : sql`slug = ${input.slug ?? ""}`;
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, slug, display_name, html, css,
             created_at, updated_at, deleted_at
      FROM layouts WHERE ${where} ${branchFilter} LIMIT 1
    `)) as unknown as RawLayoutRow[];
    const r = rows[0];
    if (!r) return ok({ layout: null });
    return ok({
      layout: {
        id: r.id,
        slug: r.slug,
        displayName: r.display_name,
        html: r.html,
        css: r.css,
        blocks: await loadBlocks(tx, r.id, ctx.chatBranchId),
        createdAt: iso(r.created_at) ?? "",
        updatedAt: iso(r.updated_at) ?? "",
        deletedAt: iso(r.deleted_at),
      },
    });
  },
});

export const createLayoutOp = defineOperation({
  name: "layouts.create",
  readScope: "request",
  // Why human-only: §11.A — site-wide chrome; the AI creates layouts through create_layout (an
  // Owner-approved proposal).
  // Owner-only. AI calls reject at the validator and surface a
  // permission message to the user.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      slug: slugSchema,
      displayName: z.string().min(1).max(200),
      html: z.string().min(1).max(50_000),
      css: z.string().max(50_000).default(""),
      blocks: z.array(layoutBlockShape).min(1).max(20),
    })
    .strict()
    .refine((v) => v.html.includes('<caelo-slot name="content">'), {
      message: 'layout html must include <caelo-slot name="content">…</caelo-slot>',
      path: ["html"],
    })
    .refine((v) => v.blocks.some((b) => b.name === "content"), {
      message: "blocks must include a `content` entry",
      path: ["blocks"],
    }),
  output: z.object({ layoutId: z.string() }),
  handler: async (ctx, input, tx) => {
    // v0.9.0 — same-branch uniqueness only (per migration 0089 each
    // branch + main own their own slug namespace).
    const dupNamespace = ctx.chatBranchId ?? "00000000-0000-0000-0000-000000000000";
    const dup = (await tx.execute(sql`
      SELECT 1 FROM layouts
      WHERE slug = ${input.slug}
        AND deleted_at IS NULL
        AND COALESCE(chat_branch_id, '00000000-0000-0000-0000-000000000000'::uuid) = ${dupNamespace}::uuid
      LIMIT 1
    `)) as unknown as { exists: number }[];
    if (dup.length > 0) {
      return err({
        kind: "HandlerError",
        operation: "layouts.create",
        message: `layout slug "${input.slug}" already in use`,
      });
    }
    // Epic #724 — internal links in the layout frame are stored as
    // references, exactly like module HTML; a link to no page refuses.
    const linkCanon = await canonicaliseLayoutHtml(tx, ctx, input.html, undefined);
    if (!linkCanon.ok) {
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "layouts.create",
        input,
        succeeded: false,
        resultSummary: `link-canonicalisation: ${linkCanon.issues.length} issue(s)`,
      });
      return err({
        kind: "HandlerError",
        operation: "layouts.create",
        message: linkCanon.message,
        // A link to a page that does not exist: the guard working, not a
        // Caelo defect — not auto-filed as a bug (#1097).
        refusal: true,
      });
    }
    // v0.9.0 — branched-create: tagged with chat_branch_id when in chat
    // context; chat.merge_to_main clears the tag to graduate to main.
    const rows = (await tx.execute(sql`
      INSERT INTO layouts (slug, display_name, html, css, chat_branch_id)
      VALUES (
        ${input.slug},
        ${input.displayName},
        ${linkCanon.value},
        ${input.css},
        ${ctx.chatBranchId ?? null}::uuid
      )
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const layoutId = rows[0]?.id;
    if (!layoutId) {
      return err({
        kind: "HandlerError",
        operation: "layouts.create",
        message: "no id returned",
        internal: true,
      });
    }
    for (const b of input.blocks) {
      await tx.execute(sql`
        INSERT INTO layout_blocks (layout_id, name, display_name, position)
        VALUES (${layoutId}::uuid, ${b.name}, ${b.displayName}, ${b.position})
      `);
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "layouts.create",
      input,
      succeeded: true,
      entityId: layoutId,
      resultSummary: `slug=${input.slug}`,
    });
    await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "layout_modules.set",
      description: `layouts.create slug=${input.slug}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: ctx.chatBranchId ?? null,
      entities: [],
    });
    return ok({ layoutId });
  },
});

export const updateLayoutOp = defineOperation({
  name: "layouts.update",
  readScope: "request",
  // Why human-only: Owner-only — layouts are site-wide chrome; AI re-points templates via setTemplateLayout.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      layoutId: z.string().uuid(),
      displayName: z.string().min(1).max(200).optional(),
      html: z.string().min(1).max(50_000).optional(),
      css: z.string().max(50_000).optional(),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    // v0.5.0 — per-entity lock.
    const lock = await checkAndAcquireEntityLock(tx, {
      kind: "layout",
      entityId: input.layoutId,
      chatBranchId: ctx.chatBranchId,
      holderKey: ctx.chatTaskId,
    });
    if (!lock.permitted) {
      return err(
        await entityWriteBlockedError(tx, "layouts.update", "layout", input.layoutId, lock),
      );
    }
    const sets: ReturnType<typeof sql>[] = [];
    if (input.displayName !== undefined) sets.push(sql`display_name = ${input.displayName}`);
    if (input.html !== undefined) {
      if (!input.html.includes('<caelo-slot name="content">')) {
        return err({
          kind: "HandlerError",
          operation: "layouts.update",
          message: 'layout html must include <caelo-slot name="content">…</caelo-slot>',
        });
      }
      // Epic #724 — see layouts.create. Links already in the stored HTML
      // are grandfathered (an edit need not fix an unrelated old link).
      const prev = (await tx.execute(sql`
        SELECT html FROM layouts WHERE id = ${input.layoutId}::uuid AND deleted_at IS NULL
      `)) as unknown as { html: string }[];
      const prevHtml = prev[0]?.html;
      if (prevHtml === undefined) {
        return err({
          kind: "HandlerError",
          operation: "layouts.update",
          message: `layout ${input.layoutId} not found. Next step: list layouts and use an existing id.`,
          refusal: true,
        });
      }
      const linkCanon = await canonicaliseLayoutHtml(tx, ctx, input.html, prevHtml);
      if (!linkCanon.ok) {
        await recordAudit(tx, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: "layouts.update",
          input,
          succeeded: false,
          entityId: input.layoutId,
          resultSummary: `link-canonicalisation: ${linkCanon.issues.length} issue(s)`,
        });
        return err({
          kind: "HandlerError",
          operation: "layouts.update",
          message: linkCanon.message,
          // A link to a page that does not exist: the guard working, not a
          // Caelo defect — not auto-filed as a bug (#1097).
          refusal: true,
        });
      }
      sets.push(sql`html = ${linkCanon.value}`);
    }
    if (input.css !== undefined) sets.push(sql`css = ${input.css}`);
    if (sets.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "layouts.update",
        message: "no fields to update",
      });
    }
    sets.push(sql`updated_at = now()`);
    await tx.execute(sql`
      UPDATE layouts SET ${sql.join(sets, sql`, `)}
      WHERE id = ${input.layoutId}::uuid
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "layouts.update",
      input,
      succeeded: true,
      entityId: input.layoutId,
    });
    await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "layout_modules.set",
      description: `layouts.update id=${input.layoutId}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: ctx.chatBranchId ?? null,
      entities: [],
    });
    return ok({});
  },
});

export const deleteLayoutOp = defineOperation({
  name: "layouts.delete",
  readScope: "request",
  // Why human-only: Owner-only — layouts are site-wide chrome.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ layoutId: z.string().uuid() }).strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    // Per the no-fallbacks invariant: refuse to delete a layout that's
    // still referenced by any non-deleted template. The Owner must
    // re-point those templates explicitly via set_template_layout
    // first.
    const refs = (await tx.execute(sql`
      SELECT slug FROM templates
      WHERE layout_id = ${input.layoutId}::uuid AND deleted_at IS NULL LIMIT 5
    `)) as unknown as { slug: string }[];
    if (refs.length > 0) {
      return err({
        kind: "HandlerError",
        operation: "layouts.delete",
        message: `layout still in use by ${refs.length}+ templates: ${refs.map((r) => r.slug).join(", ")}. Re-point those templates first via set_template_layout.`,
      });
    }
    await tx.execute(sql`UPDATE layouts SET deleted_at = now() WHERE id = ${input.layoutId}::uuid`);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "layouts.delete",
      input,
      succeeded: true,
      entityId: input.layoutId,
    });
    await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "layout_modules.set",
      description: `layouts.delete id=${input.layoutId}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: ctx.chatBranchId ?? null,
      entities: [],
    });
    return ok({});
  },
});

export const getLayoutBlockModulesOp = defineOperation({
  name: "layout_modules.get",
  readScope: "request",
  // Read-only — AI uses this to splice when adding to a layout block.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      layoutId: z.string().uuid(),
      blockName: z.string().min(1).max(80),
    })
    .strict(),
  output: z.object({ moduleIds: z.array(z.string()) }),
  handler: async (ctx, input, tx) => {
    // Issue #620 — the caller's branch sees its own pending chrome changes
    // (add_module_to_layout reads, splices and writes back through here).
    const rows = (await tx.execute(sql`
      SELECT lm.module_id::text AS module_id
      FROM (${effectiveLayoutModulesSql(ctx.chatBranchId)}) lm
      WHERE lm.layout_id = ${input.layoutId}::uuid AND lm.block_name = ${input.blockName}
      ORDER BY lm.position ASC
    `)) as unknown as { module_id: string }[];
    return ok({ moduleIds: rows.map((r) => r.module_id) });
  },
});

export const setLayoutModulesOp = defineOperation({
  name: "layout_modules.set",
  readScope: "request",
  // Filling the chrome blocks is a content op — AI may call this so it
  // can add a footer / menu module to the site-wide layout.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      layoutId: z.string().uuid(),
      blockName: z.string().min(1).max(80),
      moduleIds: z.array(z.string().uuid()),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    // Block must exist on the layout. Layout must not be soft-deleted.
    const layoutRows = (await tx.execute(sql`
      SELECT id FROM layouts WHERE id = ${input.layoutId}::uuid AND deleted_at IS NULL LIMIT 1
    `)) as unknown as { id: string }[];
    if (layoutRows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "layout_modules.set",
        message: "layout not found",
        refusal: true,
      });
    }
    const blockRows = (await tx.execute(sql`
      SELECT name FROM layout_blocks
      WHERE layout_id = ${input.layoutId}::uuid AND name = ${input.blockName}
      LIMIT 1
    `)) as unknown as { name: string }[];
    if (blockRows.length === 0) {
      const allowed = (await tx.execute(sql`
        SELECT name FROM layout_blocks WHERE layout_id = ${input.layoutId}::uuid
      `)) as unknown as { name: string }[];
      return err({
        kind: "HandlerError",
        operation: "layout_modules.set",
        message: `block "${input.blockName}" not on layout. Available blocks: ${allowed.map((r) => r.name).join(", ")}`,
      });
    }
    // Issue #620 — the block list is branch state inside a chat: the layout
    // lock keeps an isolated branch and the draft from holding diverging
    // lists (takeover), and inside the draft a write over another chat's
    // newer list is a version conflict ("re-read, then redo").
    if (ctx.chatBranchId) {
      const lock = await checkAndAcquireEntityLock(tx, {
        kind: "layout",
        entityId: input.layoutId,
        chatBranchId: ctx.chatBranchId,
        holderKey: ctx.chatTaskId,
      });
      if (!lock.permitted) {
        return err(
          await entityWriteBlockedError(tx, "layout_modules.set", "layout", input.layoutId, lock),
        );
      }
    }
    if (input.moduleIds.length > 0) {
      // v0.9.0 — cross-chat write-block. Each moduleId must be on
      // main or branched to the caller's chat; references to
      // another chat's branched modules get rejected here.
      for (const moduleId of input.moduleIds) {
        const check = await requireUsableEntity(tx, ctx, "module", moduleId, "layout_modules.set");
        if (!check.ok) return err(check.error);
      }
      const live = (await tx.execute(sql`
        SELECT id::text AS id FROM modules
        WHERE id = ANY(${uuidArray(input.moduleIds)}) AND deleted_at IS NULL
      `)) as unknown as { id: string }[];
      const liveSet = new Set(live.map((r) => r.id));
      const missing = input.moduleIds.filter((id) => !liveSet.has(id));
      if (missing.length > 0) {
        return err({
          kind: "HandlerError",
          operation: "layout_modules.set",
          message: `unknown or deleted module ids: ${missing.join(", ")}`,
        });
      }
    }
    // Issue #620 — inside a chat the new block list is DRAFT state: a
    // pending layout_module_snapshots row on the chat's branch (written
    // below), overlaid in that branch's views and replayed into the live
    // table by a Stage. Outside a chat (the Owner's layout screens) it is
    // a live write, as before.
    if (!ctx.chatBranchId) {
      await tx.execute(sql`
        DELETE FROM layout_modules
        WHERE layout_id = ${input.layoutId}::uuid AND block_name = ${input.blockName}
      `);
      for (const [position, moduleId] of input.moduleIds.entries()) {
        await tx.execute(sql`
          INSERT INTO layout_modules (layout_id, block_name, position, module_id)
          VALUES (${input.layoutId}::uuid, ${input.blockName}, ${position}, ${moduleId}::uuid)
        `);
      }
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "layout_modules.set",
      input,
      succeeded: true,
      entityId: input.layoutId,
      resultSummary: `${input.blockName} modules=${input.moduleIds.length}`,
    });
    // Layout module changes affect chrome on every page using the
    // layout: one header, with the block's new list as its entity row (the
    // draft state itself on a branch; history for a live write).
    const { siteSnapshotId } = await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "layout_modules.set",
      description: `layout_modules.set block=${input.blockName}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: ctx.chatBranchId ?? null,
      entities: [],
    });
    await tx.execute(sql`
      INSERT INTO layout_module_snapshots (site_snapshot_id, layout_id, block_name, state)
      VALUES (${siteSnapshotId}::uuid, ${input.layoutId}::uuid, ${input.blockName},
              ${jsonbParam({ schemaVersion: 1, moduleIds: input.moduleIds })})
    `);
    return ok({});
  },
});

/**
 * P6.6b deferred — atomic replace of `layout_blocks` for one layout.
 * Mirror of `template_blocks.set`. Two additional invariants the
 * template version doesn't need:
 *   - `content` block is mandatory (the renderer requires the slot;
 *     the layouts.create op already enforces this at create time).
 *   - Reject if any layout_modules row references a block name
 *     that's NOT in the new set; FK cascade would orphan, so we
 *     surface the conflict and ask the operator to detach modules
 *     first via remove_module_from (target='layout').
 *
 * Owner-only (`["human","system"]`). Block CRUD is the topology of
 * the layout; ops on `layout_modules` are the chrome-content surface
 * AI uses.
 */
const layoutBlocksSetSchema = z
  .object({
    layoutId: z.string().uuid(),
    blocks: z.array(layoutBlockShape).min(1).max(20),
  })
  .strict()
  .refine((v) => v.blocks.some((b) => b.name === "content"), {
    message: "blocks must include a `content` entry",
    path: ["blocks"],
  });

export const setLayoutBlocksOp = defineOperation({
  name: "layout_blocks.set",
  readScope: "request",
  // Why human-only: Owner-only — block schema is structural; AI fills blocks via setLayoutModules.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: layoutBlocksSetSchema,
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const layoutRows = (await tx.execute(sql`
      SELECT slug FROM layouts WHERE id = ${input.layoutId}::uuid AND deleted_at IS NULL LIMIT 1
    `)) as unknown as { slug: string }[];
    if (layoutRows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "layout_blocks.set",
        message: "layout not found",
        refusal: true,
      });
    }

    const seen = new Set<string>();
    for (const b of input.blocks) {
      if (seen.has(b.name)) {
        return err({
          kind: "HandlerError",
          operation: "layout_blocks.set",
          message: `duplicate block name: ${b.name}`,
        });
      }
      seen.add(b.name);
    }

    const newBlockNames = [...seen];
    const orphanRows = (await tx.execute(sql`
      SELECT DISTINCT block_name FROM layout_modules
      WHERE layout_id = ${input.layoutId}::uuid
        AND block_name <> ALL(${textArray(newBlockNames)})
    `)) as unknown as { block_name: string }[];
    if (orphanRows.length > 0) {
      return err({
        kind: "HandlerError",
        operation: "layout_blocks.set",
        message: `cannot drop block(s) still referenced by layout_modules: ${orphanRows.map((r) => r.block_name).join(", ")}. Detach the modules first via remove_module_from (target='layout').`,
      });
    }

    await tx.execute(sql`DELETE FROM layout_blocks WHERE layout_id = ${input.layoutId}::uuid`);
    for (const b of input.blocks) {
      await tx.execute(sql`
        INSERT INTO layout_blocks (layout_id, name, display_name, position)
        VALUES (${input.layoutId}::uuid, ${b.name}, ${b.displayName}, ${b.position})
      `);
    }
    await tx.execute(sql`
      UPDATE layouts SET updated_at = now() WHERE id = ${input.layoutId}::uuid
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "layout_blocks.set",
      input,
      succeeded: true,
      entityId: input.layoutId,
      resultSummary: `blocks=${input.blocks.length}`,
    });
    await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "layout_modules.set",
      description: `layout_blocks.set slug=${layoutRows[0]?.slug} blocks=${input.blocks.length}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: ctx.chatBranchId ?? null,
      entities: [],
    });
    return ok({});
  },
});
