// SPDX-License-Identifier: MPL-2.0

/**
 * Module Layer ops (CMS_REQUIREMENTS §3.1, §3.2). Modules are the only place
 * raw HTML lives; pages reference them by id. AI is intentionally out of
 * scope here — `actorScope: ["human", "system"]` until P5 widens it.
 */

import {
  defineOperation,
  type QueryError,
  type TransactionRunner,
  uuidArray,
} from "@caelo-cms/query-api";
import {
  deriveModuleType,
  describeFieldPathProblems,
  type ExecutionContext,
  err,
  fieldPathProblems,
  type ModuleCreateInput,
  type ModuleField,
  type ModuleKind,
  moduleCreateSchema,
  moduleFieldSchema,
  moduleUpdateSchema,
  ok,
  type Result,
  stripCdataGuards,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { branchVisibilityFilter } from "../../branch.js";
import { canonicaliseModuleCode } from "../../links/canonicalise-writes.js";
import { withHumanisedLinks } from "../../links/humanise.js";
import { recordPendingImportLinks } from "../../links/import-targets.js";
import { normaliseListFieldDefaults } from "../../lists/field-values.js";
import { checkAndAcquireEntityLock, entityWriteBlockedError } from "../../locks.js";
import {
  emitSnapshot,
  loadBranchedModuleStates,
  loadModuleState,
  loadModuleStateWithBranchOverlay,
  type ModuleOriginColumns,
  moduleOriginOf,
} from "../../snapshots/index.js";
import type { ModuleOrigin, ModuleState } from "../../snapshots/state.js";
import { buildPatchSet, jsonbParam } from "../../sql-helpers.js";
import {
  extractModuleStructure,
  extractorRefusalMessage,
  validateTemplatizedModule,
} from "./extract-module-structure.js";
import { claimedListSourceNames } from "./list-source-names.js";
import { applyMediaUsageDelta } from "./media-usage.js";
import { moduleJsSyntaxError } from "./module-js-syntax.js";
import {
  describePlacements,
  findModulePlacements,
  isPlaced,
  MAX_USAGE_MODULES,
  type ModulePlacements,
  usageOfModules,
} from "./module-placements.js";
import { followedTemplateOrigin } from "./module-template-follow.js";
import { undeclaredSectionRefusal } from "./undeclared-sections.js";
import { moduleWriteValueProblems } from "./value-structure.js";

const moduleRowSchema = z.object({
  id: z.string(),
  slug: z.string(),
  displayName: z.string(),
  /** v0.12.0 — operator/AI rationale; what this module is for. */
  description: z.string(),
  /** v0.12.0 — coarse role tag for the AI's `list_modules` catalog. */
  kind: z.enum(["chrome", "hero", "content", "cta", "utility"]),
  /** v0.12.3 (issue #106) — stable semantic class; what a parent's
   *  `allowedModuleTypes` whitelist matches against (not the unique slug). */
  type: z.string(),
  html: z.string(),
  css: z.string(),
  js: z.string(),
  /** v0.4.0 — declared field schema for placement content. */
  fields: z.array(moduleFieldSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

function rowToModule(r: {
  id: string;
  slug: string;
  display_name: string;
  description?: string | null;
  kind?: string | null;
  type?: string | null;
  html: string;
  css: string;
  js: string;
  fields: unknown;
  created_at: string | Date;
  updated_at: string | Date;
  deleted_at: string | Date | null;
}): z.infer<typeof moduleRowSchema> {
  const iso = (v: string | Date) => (v instanceof Date ? v.toISOString() : String(v));
  const fields = Array.isArray(r.fields) ? (r.fields as ModuleField[]) : [];
  // v0.12.0 — description / kind default for legacy rows that pre-date
  // migration 0095. The migration backfills both columns NOT NULL so
  // this only matters for in-flight branched rows whose snapshot was
  // taken before the column existed.
  const kindRaw = (r.kind ?? "content") as "chrome" | "hero" | "content" | "cta" | "utility";
  return {
    id: r.id,
    slug: r.slug,
    displayName: r.display_name,
    description: r.description ?? "",
    kind: kindRaw,
    // v0.12.3 — `type` is NOT NULL post-0103; fall back to slug only for
    // an in-flight branched row whose snapshot predates the column.
    type: r.type ?? r.slug,
    html: r.html,
    css: r.css,
    js: r.js,
    fields,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    deletedAt: r.deleted_at === null ? null : iso(r.deleted_at),
  };
}

type ModuleDbRow = Parameters<typeof rowToModule>[0];

/**
 * Overlay the caller's chat-branch edits onto live `modules` rows, so a
 * chat reads the module as its own preview renders it.
 *
 * Branched `modules.update` leaves the live row at main and records the
 * new state only as a branched snapshot. Without this overlay a chat's
 * reads returned main: read_content showed the pre-edit body, edit_content
 * rebuilt its edit (and its `expectedSha` guard) on main's body and wrote
 * that back into the branch — silently reverting the chat's earlier edits.
 *
 * Only the columns a module snapshot carries are overlaid; timestamps stay
 * live. `description` / `kind` are overlaid since #1746 (a snapshot from
 * before it has neither, and the live value is what the branch has).
 * A branched DELETE (`deletedAt` set) marks the row deleted for this chat,
 * so the chat stops seeing a module it deleted before publish; a branched
 * edit never un-deletes a live-deleted row. Callers without a branch get
 * the rows unchanged.
 */
async function overlayBranchEdits(
  ctx: { chatBranchId?: string | null },
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  rows: ModuleDbRow[],
  moduleIds?: readonly string[],
): Promise<ModuleDbRow[]> {
  if (!ctx.chatBranchId || rows.length === 0) return rows;
  const branched = await loadBranchedModuleStates(tx, ctx.chatBranchId, moduleIds);
  if (branched.size === 0) return rows;
  return rows.map((r) => {
    const s = branched.get(r.id);
    if (!s) return r;
    return {
      ...r,
      slug: s.slug,
      display_name: s.displayName,
      description: s.description ?? r.description,
      kind: s.kind ?? r.kind,
      type: s.type,
      html: s.html,
      css: s.css,
      js: s.js,
      fields: s.fields,
      deleted_at: s.deletedAt ?? r.deleted_at,
    };
  });
}

/**
 * v0.12.0 — module usage signal for the AI's `list_modules`
 * decision-support block. Per CLAUDE.md §1A every domain object the
 * AI might reach for ships with usage context, not just identity —
 * so the AI sees "this header is on every product page" rather than
 * three coincidences.
 *
 * #1424 — the same view as the delete guard (`module-placements.ts`): a
 * placement this chat made and has not staged counts, one it removed does
 * not, and layouts and parent modules count too. A call costs the modules
 * it names, however many pages place them: `placementCount` stops at
 * `MODULE_USAGE_COUNT_CAP` and `placementCountCapped` says so. One row per
 * requested id; no page, layout or parent is what "unplaced" means.
 *
 * Epic #1893 — plugins read it too: a plugin's Stage audit names where a
 * module holding its retired markup shows (plugin-sdk
 * `outdatedModuleFindings`) without reading page by page.
 */
export const listModulesUsageOp = defineOperation({
  name: "modules.list_usage",
  pluginAccess: "read",
  readScope: "request",
  actorScope: ["human", "ai", "plugin", "system"],
  database: "cms_admin",
  input: z.object({ moduleIds: z.array(z.string().uuid()).min(1).max(MAX_USAGE_MODULES) }).strict(),
  output: z.object({
    usage: z.array(
      z.object({
        moduleId: z.string(),
        placementCount: z.number().int().nonnegative(),
        placementCountCapped: z.boolean(),
        samplePaths: z.array(z.string()),
        layouts: z.array(z.string()),
        nestedIn: z.array(z.string()),
      }),
    ),
  }),
  handler: async (ctx, input, tx) => {
    const usage = await usageOfModules(tx, ctx, [...new Set(input.moduleIds)]);
    return ok({
      usage: usage.map((u) => ({
        ...u,
        samplePaths: [...u.samplePaths],
        layouts: [...u.layouts],
        nestedIn: [...u.nestedIn],
      })),
    });
  },
});

export const listModulesOp = withHumanisedLinks(
  defineOperation({
    name: "modules.list",
    readOnly: true,
    pluginAccess: "read",
    readScope: "request",
    // CLAUDE.md §11: read surfaces are open to AI. The AI uses this
    // to plan cross-module changes (e.g. "find every module with a
    // hero in its slug").
    //
    // #453 — plugin actors read too. A plugin that reasons ABOUT modules
    // rather than about its own rows (consent-manager scanning each one
    // for third-party hosts) has no other way to see them, and this is a
    // read: the write path stays closed to plugins.
    actorScope: ["human", "ai", "plugin", "system"],
    database: "cms_admin",
    input: z.object({
      includeDeleted: z.boolean().default(false),
      /**
       * #1214 — only these modules. A plugin keeping a per-module verdict
       * current re-reads just the modules a write touched instead of the
       * whole site.
       */
      moduleIds: z.array(z.string().uuid()).min(1).max(1000).optional(),
    }),
    output: z.object({ modules: z.array(moduleRowSchema) }),
    handler: async (ctx, input, tx) => {
      // v0.9.0 — branch-aware: chats see main + their own branched
      // creates; system actors / cross-chat reads see main only.
      const branchFilter = branchVisibilityFilter(ctx);
      const idFilter = input.moduleIds ? sql`AND id = ANY(${uuidArray(input.moduleIds)})` : sql``;
      const rows = (await tx.execute(
        input.includeDeleted
          ? sql`
            SELECT id::text AS id, slug, display_name, description, kind, type, html, css, js, fields,
                   created_at, updated_at, deleted_at
            FROM modules WHERE 1=1 ${branchFilter} ${idFilter} ORDER BY created_at ASC
          `
          : sql`
            SELECT id::text AS id, slug, display_name, description, kind, type, html, css, js, fields,
                   created_at, updated_at, deleted_at
            FROM modules WHERE deleted_at IS NULL ${branchFilter} ${idFilter} ORDER BY created_at ASC
          `,
      )) as unknown as ModuleDbRow[];
      const effective = await overlayBranchEdits(ctx, tx, rows, input.moduleIds);
      // A module this chat deleted (branched) is hidden like a live-deleted one.
      const visible = input.includeDeleted
        ? effective
        : effective.filter((r) => r.deleted_at === null);
      return ok({ modules: visible.map(rowToModule) });
    },
  }),
);

export const getModuleOp = withHumanisedLinks(
  defineOperation({
    name: "modules.get",
    readScope: "request",
    // CLAUDE.md §11: read surfaces are open to AI.
    actorScope: ["human", "ai", "system"],
    database: "cms_admin",
    input: z.object({ moduleId: z.string().uuid() }),
    output: z.object({ module: moduleRowSchema }),
    handler: async (ctx, input, tx) => {
      // v0.9.0 — branch-aware read so a chat can fetch its own
      // branched-create modules immediately after creating them; the
      // overlay then layers the chat's own branched edits on top.
      const branchFilter = branchVisibilityFilter(ctx);
      const rows = (await tx.execute(sql`
      SELECT id::text AS id, slug, display_name, description, kind, type, html, css, js, fields,
             created_at, updated_at, deleted_at
      FROM modules WHERE id = ${input.moduleId}::uuid ${branchFilter} LIMIT 1
    `)) as unknown as ModuleDbRow[];
      const [row] = await overlayBranchEdits(ctx, tx, rows, [input.moduleId]);
      if (!row) {
        return err({
          kind: "HandlerError",
          operation: "modules.get",
          message: `no module ${input.moduleId} in this view — list_modules shows the modules (ids).`,
          refusal: true,
        });
      }
      return ok({ module: rowToModule(row) });
    },
  }),
);

export const createModuleOp = defineOperation({
  name: "modules.create",
  readScope: "request",
  // P6.7.3 — AI can create modules via the `add_module_to_page` tool
  // (and templates-fan-out variants in later phases). Same audit +
  // snapshot path as a human create, just with actor_kind=ai.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: moduleCreateSchema,
  output: z.object({
    moduleId: z.string(),
    /**
     * v0.12.2 — fields the extractor inferred from the input HTML. When
     * the AI passed un-templatised HTML (`<h1>Welcome</h1>`), the
     * extractor inserts placeholders + mints field names; the result
     * here lets the AI see what it got so a follow-up rename is one
     * call, not a guess.
     */
    extractedFields: z.array(moduleFieldSchema).optional(),
  }),
  handler: (ctx, input, tx) => createModule(ctx, input, tx, null),
});

/**
 * `modules.create`'s body. `origin` is the plugin module template the
 * module is a copy of (epic #1893), written with the row so the create
 * snapshot carries it; null for a module the site writes itself. Only
 * `modules.insert_from_plugin_template` passes one: an origin is never op
 * input, so no caller can claim one.
 */
export async function createModule(
  ctx: ExecutionContext,
  input: ModuleCreateInput,
  tx: TransactionRunner,
  origin: ModuleOrigin | null,
): Promise<Result<{ moduleId: string; extractedFields?: ModuleField[] | undefined }, QueryError>> {
  const jsError = moduleJsSyntaxError(input.js);
  if (jsError) {
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.create",
      input,
      succeeded: false,
      resultSummary: "js-syntax-error",
    });
    return err({ kind: "HandlerError", operation: "modules.create", message: jsError });
  }
  // v0.12.2 — auto-templatise hardcoded content ONLY when the caller
  // didn't supply explicit fields. Callers that pass `fields` are
  // declaring intent: their HTML may already be pre-templatised
  // (existing {{name}} references aligned with the field list), OR
  // they're authoring fixture HTML where literal content is part of
  // the test (rewriter / media-usage tests need the raw <img src=…>).
  // The extractor runs as a runtime invariant only in the AI-author
  // path where fields are absent — that's where the operator's
  // ergonomic ask actually applies.
  const shouldExtract = !input.fields || input.fields.length === 0;
  const extracted = shouldExtract ? extractModuleStructure(input.html, input.fields) : null;
  const candidateHtml = extracted?.templatizedHtml ?? input.html;
  const candidateFields = (
    input.fields && input.fields.length > 0
      ? input.fields
      : extracted
        ? ([...extracted.fields] as ModuleField[])
        : []
  ) as ModuleField[];
  // Validator only fires on the extractor's output — its job is to
  // catch typo'd / orphan placeholders the extractor itself can't
  // produce. When the caller passes explicit fields with their own
  // HTML, trust them: declared-but-not-yet-referenced fields are a
  // legitimate intermediate state (the AI may add the placeholder in
  // a follow-up update; tests use literal HTML for assertion).
  if (extracted) {
    const validation = validateTemplatizedModule(
      candidateHtml,
      candidateFields,
      claimedListSourceNames(),
    );
    if (!validation.ok) {
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "modules.create",
        input,
        succeeded: false,
        resultSummary: `validation-failed: ${validation.message}`,
      });
      return err({
        kind: "HandlerError",
        operation: "modules.create",
        message: extractorRefusalMessage(validation.message),
      });
    }
  }
  // #1433 — a path its field cannot answer is refused here, where it is
  // authored: it would render as literal `{{…}}` and stop the Stage.
  const createPathProblems = fieldPathProblems(candidateHtml, candidateFields);
  // #1822 (C) — a section over no field, inside a tag.
  const createUndeclared = undeclaredSectionRefusal(candidateHtml, candidateFields);
  if (createUndeclared !== null) {
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.create",
      input,
      succeeded: false,
      resultSummary: "undeclared-section-in-markup",
    });
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: createUndeclared,
      refusal: true,
    });
  }
  if (createPathProblems.length > 0) {
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.create",
      input,
      succeeded: false,
      resultSummary: `field-paths: ${createPathProblems.length} problem(s)`,
    });
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: describeFieldPathProblems(createPathProblems),
      refusal: true,
    });
  }
  // Unwrap any XHTML-style CDATA guards the model emitted around inline
  // <style>/<script> — they survive the byte-preserving compose path and
  // leak a stray `]]>` into chrome/layout slots. Runs unconditionally
  // (the extractor is skipped on the canonical explicit-fields path).
  const extractedMutable = extracted ? ([...extracted.fields] as ModuleField[]) : [];
  // Epic #724 — internal links in the HTML and in field defaults are
  // stored as references; a link to no page refuses the write.
  const linkCanon = await canonicaliseModuleCode(
    tx,
    ctx,
    { html: stripCdataGuards(candidateHtml), fields: candidateFields },
    undefined,
  );
  if (!linkCanon.ok) {
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.create",
      input,
      succeeded: false,
      resultSummary: `link-canonicalisation: ${linkCanon.issues.length} issue(s)`,
    });
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: linkCanon.message,
      // A link to a page that does not exist: the guard working, not a
      // Caelo defect — not auto-filed as a bug (#1097).
      refusal: true,
    });
  }
  const persistedHtml = linkCanon.value.html as string;
  // Epic #1107 — `list` field defaults: entries validated, ids assigned.
  const listDefaults = await normaliseListFieldDefaults(
    tx,
    ctx,
    ctx.chatBranchId ?? null,
    linkCanon.value.fields as ModuleField[],
  );
  if (!listDefaults.ok) {
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: listDefaults.message,
      // The defaults the write sent are refused, with the fix (#1600).
      refusal: true,
    });
  }
  const persistedFields = listDefaults.value;
  // #1748 — a default, a bound shared list's entry or a site text the
  // HTML would place where it breaks the markup around it.
  const breaking = await moduleWriteValueProblems(tx, ctx.chatBranchId ?? null, {
    slug: input.slug,
    html: persistedHtml,
    fields: persistedFields,
  });
  if (breaking !== null) {
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.create",
      input,
      succeeded: false,
      resultSummary: "value-breaks-markup",
    });
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: breaking,
      refusal: true,
    });
  }
  // v0.9.0 — branch-scoped uniqueness. Same-branch slug clash
  // surfaces as the unique-index violation at INSERT below; check
  // here narrows it to a clean error. We only check the caller's
  // namespace (main if no branch; the caller's branch otherwise) —
  // the per-branch UNIQUE INDEX from migration 0089 isolates
  // cross-branch slugs.
  const dupNamespace = ctx.chatBranchId ?? "00000000-0000-0000-0000-000000000000";
  const dup = (await tx.execute(sql`
      SELECT 1 FROM modules
      WHERE slug = ${input.slug}
        AND deleted_at IS NULL
        AND COALESCE(chat_branch_id, '00000000-0000-0000-0000-000000000000'::uuid) = ${dupNamespace}::uuid
      LIMIT 1
    `)) as unknown as { exists: number }[];
  if (dup.length > 0) {
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.create",
      input,
      succeeded: false,
      resultSummary: "slug-already-exists",
    });
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: "slug already in use",
    });
  }
  // v0.9.0 — branched-create. When ctx.chatBranchId is set, the row
  // is invisible to other chats until chat.merge_to_main clears the
  // tag. Same-chat reads see it via branchVisibilityFilter.
  // v0.12.0 — description + kind persisted alongside core columns.
  // Schema defaults ("" + "content") let the 82+ legacy callers keep
  // working; AI tool descriptions push the AI to pass them
  // explicitly so the `list_modules` block can render decision-support
  // context (CLAUDE.md §1A).
  // v0.12.3 (issue #106) — derive the stable `type` from displayName
  // when the caller didn't author one explicitly. Every minting path
  // (add_module_to_page/template/layout, build_page) flows
  // through here, so this single chokepoint guarantees every module
  // gets a type without each tool repeating the derivation.
  const moduleType = input.type ?? deriveModuleType(input.displayName);
  const rows = (await tx.execute(sql`
      INSERT INTO modules (slug, display_name, description, kind, type, html, css, js, fields, chat_branch_id,
                           source_plugin_id, source_template, source_version, source_digest)
      VALUES (
        ${input.slug},
        ${input.displayName},
        ${input.description},
        ${input.kind},
        ${moduleType},
        ${persistedHtml},
        ${input.css},
        ${input.js},
        ${jsonbParam(persistedFields)},
        ${ctx.chatBranchId ?? null}::uuid,
        ${origin?.pluginId ?? null}::uuid,
        ${origin?.template ?? null}::text,
        ${origin?.version ?? null}::text,
        ${origin?.digest ?? null}::text
      )
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
  const moduleId = rows[0]?.id;
  if (!moduleId) {
    return err({
      kind: "HandlerError",
      operation: "modules.create",
      message: "no id returned",
      internal: true,
    });
  }
  // P7 usage-tracker: a fresh module's HTML may already reference
  // existing media (AI tool, paste-from-template, etc.).
  await applyMediaUsageDelta(tx, "", persistedHtml);
  await recordAudit(tx, {
    actorId: ctx.actorId,
    requestId: ctx.requestId,
    operation: "modules.create",
    input,
    succeeded: true,
    entityId: moduleId,
    resultSummary: `slug=${input.slug} extractedFields=${extracted?.fields.length ?? 0}`,
  });
  const state = await loadModuleState(tx, moduleId);
  if (state) {
    await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "modules.create",
      description: `modules.create slug=${input.slug}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: ctx.chatBranchId ?? null,
      entities: [{ kind: "module", entityId: moduleId, state }],
    });
  }
  // v0.12.2 — surface the inferred field shape so the AI's next turn
  // sees the auto-minted names. Only when the AI didn't supply fields
  // explicitly (explicit fields = AI knows what it wants; extracted
  // would be redundant + confusing).
  const extractedForCaller = input.fields && input.fields.length > 0 ? undefined : extractedMutable;
  // Epic #724 — links to pages the chat's import run will still build.
  await recordPendingImportLinks(tx, linkCanon.pending, { kind: "module", id: moduleId });
  return ok({ moduleId, extractedFields: extractedForCaller });
}

export const updateModuleOp = defineOperation({
  name: "modules.update",
  readScope: "request",
  // AI in scope: `update_modules_many` and `edit_content` reach this op.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: moduleUpdateSchema,
  output: z.object({
    /**
     * v0.12.2 — same shape as modules.create — when the AI passed
     * un-templatised HTML, the extractor minted fields and we hand them
     * back so the AI's next turn can use the inferred names verbatim.
     */
    extractedFields: z.array(moduleFieldSchema).optional(),
  }),
  handler: async (ctx, input, tx) => {
    const jsError = input.js !== undefined ? moduleJsSyntaxError(input.js) : null;
    if (jsError) {
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "modules.update",
        input,
        succeeded: false,
        entityId: input.moduleId,
        resultSummary: "js-syntax-error",
      });
      return err({ kind: "HandlerError", operation: "modules.update", message: jsError });
    }
    // v0.5.0 — per-entity lock. When the caller is in a chat,
    // acquire the lock for this module; reject if another chat holds
    // it. System writes (no chatBranchId) bypass.
    const lock = await checkAndAcquireEntityLock(tx, {
      kind: "module",
      entityId: input.moduleId,
      chatBranchId: ctx.chatBranchId,
      holderKey: ctx.chatTaskId,
    });
    if (!lock.permitted) {
      return err(
        await entityWriteBlockedError(tx, "modules.update", "module", input.moduleId, lock),
      );
    }
    // Fetch the FULL prev row — we need it for both the usage-diff and
    // (v0.5.1) the branched-write path where we construct the new state
    // in-memory without touching the live `modules` row.
    const prevRows = (await tx.execute(sql`
      SELECT slug, display_name, description, kind, type, html, css, js, fields, deleted_at,
             source_plugin_id::text AS source_plugin_id, source_template, source_version, source_digest
      FROM modules WHERE id = ${input.moduleId}::uuid AND deleted_at IS NULL LIMIT 1
    `)) as unknown as (ModuleOriginColumns & {
      slug: string;
      display_name: string;
      description: string;
      kind: ModuleKind;
      type: string | null;
      html: string;
      css: string;
      js: string;
      fields: unknown;
      deleted_at: Date | string | null;
    })[];
    const prev = prevRows[0];
    if (!prev) {
      return err({
        kind: "HandlerError",
        operation: "modules.update",
        message: `no module ${input.moduleId} in this view — list_modules shows the modules (ids); add_module creates a new one.`,
        refusal: true,
      });
    }

    const branchId = ctx.chatBranchId ?? null;

    // For branched writes the base is the module as THIS branch sees it —
    // the latest branched snapshot when the chat already edited it, else
    // the live row. A partial update (fields-only, css-only, …) keeps every
    // other column at its branch value, and the extractor decision below
    // looks at the branch's field schema, not main's.
    //
    // v0.10.0 — without the overlay, chained branched edits silently
    // dropped each other's fields: edit 1 set html='B' (snapshot only,
    // live still 'A'); edit 2 read live and emitted snapshot 2 with
    // html='A' — edit 1 lost at Stage when merge applied snapshot 2.
    const branchBase = branchId
      ? await loadModuleStateWithBranchOverlay(tx, input.moduleId, branchId)
      : null;
    if (branchId && !branchBase) {
      return err({
        kind: "HandlerError",
        operation: "modules.update",
        message: "module not found while building branched state",
      });
    }
    // Epic #1893 — a copy takes or dismisses its update offer: its origin
    // follows the running plugin's current template, read by the server.
    let followed: ModuleOrigin | null = null;
    if (input.followsTemplateVersion) {
      const seen = branchBase?.origin !== undefined ? branchBase.origin : moduleOriginOf(prev);
      const follow = await followedTemplateOrigin(tx, input.moduleId, seen);
      if (!follow.ok) {
        return err({
          kind: "HandlerError",
          operation: "modules.update",
          message: follow.message,
          refusal: true,
        });
      }
      followed = follow.origin;
    }

    // v0.12.2 — auto-extract content from new HTML ONLY when the caller
    // didn't supply explicit fields AND the module didn't already
    // declare fields. If either is present, the caller is in control of
    // the field schema and we persist the HTML verbatim. Mirrors the
    // modules.create conservative-extraction rule above so the rewriter
    // / media-usage / chained-edit fixtures don't get their literal
    // hrefs / srcs templatised out from under them.
    const rawPrevFields = branchBase ? branchBase.fields : prev.fields;
    const prevFields = Array.isArray(rawPrevFields) ? (rawPrevFields as ModuleField[]) : [];
    const explicitFieldsPresent = input.fields !== undefined && input.fields.length > 0;
    const liveFieldsPresent = prevFields.length > 0;
    const shouldExtract = input.html !== undefined && !explicitFieldsPresent && !liveFieldsPresent;
    let extractedHtml = input.html;
    let extractedFields: ModuleField[] | undefined;
    let extractedSurfacedToCaller: ModuleField[] | undefined;
    if (input.html !== undefined && shouldExtract) {
      const extracted = extractModuleStructure(input.html, prevFields);
      const validation = validateTemplatizedModule(
        extracted.templatizedHtml,
        extracted.fields,
        claimedListSourceNames(),
      );
      if (!validation.ok) {
        await recordAudit(tx, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: "modules.update",
          input,
          succeeded: false,
          resultSummary: `validation-failed: ${validation.message}`,
        });
        return err({
          kind: "HandlerError",
          operation: "modules.update",
          message: extractorRefusalMessage(validation.message),
        });
      }
      extractedHtml = extracted.templatizedHtml;
      const extractedMutable = [...extracted.fields] as ModuleField[];
      extractedFields = input.fields ?? extractedMutable;
      extractedSurfacedToCaller =
        input.fields && input.fields.length > 0 ? undefined : extractedMutable;
    }
    // #1433 — see modules.create. Only a write that changes the HTML or the
    // fields answers for them: renaming a module is not the moment to refuse.
    if (input.html !== undefined || input.fields !== undefined) {
      const nextHtml = extractedHtml ?? (branchBase ? branchBase.html : prev.html);
      const nextFields = extractedFields ?? input.fields ?? prevFields;
      const pathProblems = fieldPathProblems(nextHtml, nextFields);
      // #1822 (C) — a section over no field, inside a tag.
      const undeclared = undeclaredSectionRefusal(nextHtml, nextFields);
      if (undeclared !== null) {
        await recordAudit(tx, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: "modules.update",
          input,
          succeeded: false,
          entityId: input.moduleId,
          resultSummary: "undeclared-section-in-markup",
        });
        return err({
          kind: "HandlerError",
          operation: "modules.update",
          message: undeclared,
          refusal: true,
        });
      }
      if (pathProblems.length > 0) {
        await recordAudit(tx, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: "modules.update",
          input,
          succeeded: false,
          entityId: input.moduleId,
          resultSummary: `field-paths: ${pathProblems.length} problem(s)`,
        });
        return err({
          kind: "HandlerError",
          operation: "modules.update",
          message: describeFieldPathProblems(pathProblems),
          refusal: true,
        });
      }
    }
    // Unwrap XHTML-style CDATA guards (see modules.create) — guarded on
    // `undefined` because an update may leave html untouched.
    // Epic #724 — canonicalise internal links (see modules.create); links
    // already in the module as this scope sees it are grandfathered.
    const linkCanon = await canonicaliseModuleCode(
      tx,
      ctx,
      {
        html: extractedHtml === undefined ? undefined : stripCdataGuards(extractedHtml),
        fields: extractedFields ?? input.fields,
      },
      { html: branchBase ? branchBase.html : prev.html, fields: prevFields },
    );
    if (!linkCanon.ok) {
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "modules.update",
        input,
        succeeded: false,
        entityId: input.moduleId,
        resultSummary: `link-canonicalisation: ${linkCanon.issues.length} issue(s)`,
      });
      return err({
        kind: "HandlerError",
        operation: "modules.update",
        message: linkCanon.message,
        // A link to a page that does not exist: the guard working, not a
        // Caelo defect — not auto-filed as a bug (#1097).
        refusal: true,
      });
    }
    const persistedHtml = linkCanon.value.html;
    let persistedFields = linkCanon.value.fields;
    if (persistedFields !== undefined) {
      // Epic #1107 — `list` field defaults: entries validated, ids assigned.
      const listDefaults = await normaliseListFieldDefaults(
        tx,
        ctx,
        branchId,
        persistedFields,
        prevFields,
      );
      if (!listDefaults.ok) {
        return err({
          kind: "HandlerError",
          operation: "modules.update",
          message: listDefaults.message,
          // The defaults the write sent are refused, with the fix (#1600).
          refusal: true,
        });
      }
      persistedFields = listDefaults.value;
    }
    // #1748 — see modules.create; only a write of the HTML or the fields
    // answers for what they place.
    if (persistedHtml !== undefined || persistedFields !== undefined) {
      const prevHtml = branchBase ? branchBase.html : prev.html;
      const breaking = await moduleWriteValueProblems(tx, branchId, {
        slug: branchBase ? branchBase.slug : prev.slug,
        html: persistedHtml ?? prevHtml,
        fields: persistedFields ?? prevFields,
        previous: { html: prevHtml, fields: prevFields },
      });
      if (breaking !== null) {
        await recordAudit(tx, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: "modules.update",
          input,
          succeeded: false,
          entityId: input.moduleId,
          resultSummary: "value-breaks-markup",
        });
        return err({
          kind: "HandlerError",
          operation: "modules.update",
          message: breaking,
          refusal: true,
        });
      }
    }

    // v0.5.1 — branched writes skip the live UPDATE. Module code stays
    // visible to other chats at its pre-edit state until publish merges
    // the branch into main. The snapshot carries the new state so the
    // caller's own chat preview sees the edit via the branch overlay
    // in pages.render_preview.
    if (!branchId) {
      // buildPatchSet ignores undefined keys and always appends updated_at = now().
      // v0.4.0 — `fields` is jsonb; cast via SQL fragment.
      const sets = buildPatchSet({
        display_name: input.displayName,
        description: input.description,
        kind: input.kind,
        type: input.type,
        html: persistedHtml,
        css: input.css,
        js: input.js,
        fields: persistedFields !== undefined ? sql`${jsonbParam(persistedFields)}` : undefined,
        source_version: followed?.version,
        source_digest: followed?.digest,
      });
      await tx.execute(sql`
        UPDATE modules SET ${sets} WHERE id = ${input.moduleId}::uuid
      `);
      // P7 usage-tracker: only diff when html changed AND we wrote live.
      // For branched writes, usage delta is applied at merge time.
      if (persistedHtml !== undefined) {
        await applyMediaUsageDelta(tx, prev.html, persistedHtml);
      }
    }

    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.update",
      input,
      succeeded: true,
      entityId: input.moduleId,
      resultSummary: `fields=${[
        input.displayName !== undefined && "displayName",
        input.description !== undefined && "description",
        input.kind !== undefined && "kind",
        input.html !== undefined && "html",
        input.css !== undefined && "css",
        input.js !== undefined && "js",
        followed !== null && `followsTemplateVersion=${followed.version}`,
      ]
        .filter(Boolean)
        .join(",")}${branchId ? " (branch)" : ""}`,
    });

    // For branched writes, construct the new state from the branch base
    // (above) + input; for live writes, re-load to capture defaults
    // applied by the DB. #1746 — description and kind are branch state
    // too: a branched write used to drop them, so the chat kept reading
    // (and the Stage kept merging) the old catalog text. A base snapshot
    // from before #1746 lacks them; the live row is what the branch has.
    let state: ModuleState | null;
    if (branchBase) {
      const base = branchBase;
      state = {
        ...base,
        ...(followed !== null ? { origin: followed } : {}),
        displayName: input.displayName ?? base.displayName,
        description: input.description ?? base.description ?? prev.description,
        kind: input.kind ?? base.kind ?? prev.kind,
        type: input.type ?? base.type,
        html: persistedHtml ?? base.html,
        css: input.css ?? base.css,
        js: input.js ?? base.js,
        fields: persistedFields ?? base.fields,
        deletedAt: null,
      };
    } else {
      state = await loadModuleState(tx, input.moduleId);
    }

    if (state) {
      await emitSnapshot(tx, {
        actorId: ctx.actorId,
        opKind: "modules.update",
        description: `modules.update slug=${state.slug}`,
        chatTaskId: ctx.chatTaskId ?? null,
        chatBranchId: branchId,
        entities: [{ kind: "module", entityId: input.moduleId, state }],
      });
    }
    // Epic #724 — links to pages the chat's import run will still build.
    await recordPendingImportLinks(tx, linkCanon.pending, { kind: "module", id: input.moduleId });
    return ok({ extractedFields: extractedSurfacedToCaller });
  },
});

/**
 * Soft-delete one module. Shared by `modules.delete` and
 * `modules.delete_many` so the two can never drift.
 *
 * Branch-aware like `pages.delete` (v0.5.3): inside a chat the live row is
 * left alone and a branched snapshot with `deletedAt` carries the delete
 * to publish (merge propagates `state.deletedAt`), so an AI delete never
 * reaches the live site before the operator publishes. A module CREATED on
 * this branch is soft-deleted live too — its row is invisible outside the
 * chat, and freeing it releases the per-branch slug.
 *
 * In-use guard (AI actors only, the redirects-cap precedent of §11.A): a
 * module still placed on a page or layout — as the chat sees the site —
 * is refused with the placements named, so the AI removes it with
 * `remove_module_from` first instead of stranding empty slots. Humans keep
 * the panel's direct delete; they are the decision the guard stands in for.
 */
async function softDeleteModule(
  ctx: ExecutionContext,
  moduleId: string,
  tx: TransactionRunner,
  operation: "modules.delete" | "modules.delete_many",
  /** Pre-resolved placements (bulk path: one batched lookup for all ids). */
  placementsById?: ReadonlyMap<string, ModulePlacements>,
): Promise<
  | { outcome: "deleted" | "already-deleted" | "not-found" }
  | { outcome: "refused"; error: QueryError }
> {
  const lock = await checkAndAcquireEntityLock(tx, {
    kind: "module",
    entityId: moduleId,
    chatBranchId: ctx.chatBranchId,
    holderKey: ctx.chatTaskId,
  });
  if (!lock.permitted) {
    return {
      outcome: "refused",
      error: await entityWriteBlockedError(tx, operation, "module", moduleId, lock),
    };
  }
  const branchId = ctx.chatBranchId ?? null;
  const rows = (await tx.execute(sql`
    SELECT deleted_at, html, chat_branch_id::text AS chat_branch_id
    FROM modules WHERE id = ${moduleId}::uuid ${branchVisibilityFilter(ctx)}
  `)) as unknown as { deleted_at: Date | null; html: string; chat_branch_id: string | null }[];
  const target = rows[0];
  if (!target) return { outcome: "not-found" };
  const current = branchId ? await loadModuleStateWithBranchOverlay(tx, moduleId, branchId) : null;
  if (target.deleted_at !== null || (current !== null && current.deletedAt !== null)) {
    return { outcome: "already-deleted" };
  }

  if (ctx.actorKind === "ai") {
    const placements = (placementsById ?? (await findModulePlacements(tx, ctx, [moduleId]))).get(
      moduleId,
    );
    if (placements && isPlaced(placements)) {
      const slug = current?.slug ?? (await loadModuleState(tx, moduleId))?.slug ?? moduleId;
      return {
        outcome: "refused",
        error: {
          kind: "HandlerError",
          operation,
          // #1091 — the guard working as designed, not a defect.
          refusal: true,
          message:
            `module "${slug}" is still placed on ${describePlacements(placements)} — deleting it would leave empty slots. ` +
            "Remove it from each page/layout with remove_module_from first (a nested use: drop it from the parent's module field with set_content_instance_values_many), or keep it; then delete.",
        },
      };
    }
  }

  let state: ModuleState | null;
  if (branchId) {
    // Branched: the live row stays at main until publish, EXCEPT a row this
    // branch created (invisible elsewhere) — that one is freed now.
    if (target.chat_branch_id !== null && target.chat_branch_id === branchId) {
      await tx.execute(sql`UPDATE modules SET deleted_at = now() WHERE id = ${moduleId}::uuid`);
      // The live row stops being counted the moment it is soft-deleted
      // (media-usage.ts invariant); the merge then sees a deleted row.
      await applyMediaUsageDelta(tx, target.html, "");
    }
    state = current ? { ...current, deletedAt: new Date().toISOString() } : null;
  } else {
    await tx.execute(sql`UPDATE modules SET deleted_at = now() WHERE id = ${moduleId}::uuid`);
    // P7 usage-tracker: deletion drops every reference the module held.
    // Branched deletes apply the delta at merge, like branched updates.
    await applyMediaUsageDelta(tx, target.html, "");
    state = await loadModuleState(tx, moduleId);
  }
  if (state) {
    await emitSnapshot(tx, {
      actorId: ctx.actorId,
      opKind: "modules.delete",
      description: `${operation} slug=${state.slug}${branchId ? " (branched)" : ""}`,
      chatTaskId: ctx.chatTaskId ?? null,
      chatBranchId: branchId,
      entities: [{ kind: "module", entityId: moduleId, state }],
    });
  }
  return { outcome: "deleted" };
}

export const deleteModuleOp = defineOperation({
  name: "modules.delete",
  readScope: "request",
  // CLAUDE.md §11: AI cleans up stale modules in routine maintenance.
  // Soft-delete only (branched inside a chat); revert via the
  // snapshots.revert_module path. AI actors cannot delete a placed module.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ moduleId: z.string().uuid() }),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const r = await softDeleteModule(ctx, input.moduleId, tx, "modules.delete");
    if (r.outcome === "refused") return err(r.error);
    if (r.outcome === "not-found") {
      return err({
        kind: "HandlerError",
        operation: "modules.delete",
        message: `no module ${input.moduleId} in this view — list_modules shows the modules (ids).`,
        refusal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.delete",
      input,
      succeeded: true,
      entityId: input.moduleId,
      resultSummary:
        r.outcome === "already-deleted"
          ? "already-deleted"
          : ctx.chatBranchId
            ? "branched soft-delete"
            : "soft-deleted",
    });
    return ok({});
  },
});

// ---------------------------------------------------------------------
// modules.delete_many — bulk variant per CLAUDE.md §11. Runs the same
// soft-delete as the singular op per id in a single tx; ids the guard or
// a foreign lock refuses are reported in `refused` and the rest of the
// batch still applies (matches pages.delete_many / media.delete_many).
// ---------------------------------------------------------------------

export const deleteModulesManyOp = defineOperation({
  name: "modules.delete_many",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      moduleIds: z.array(z.string().uuid()).min(1).max(200),
    })
    .strict(),
  output: z.object({
    deleted: z.number().int(),
    alreadyDeleted: z.number().int(),
    notFound: z.number().int(),
    /**
     * Ids not deleted because they are still placed (AI) or locked by
     * another chat. `refusal` marks the in-use guard (the caller unplaces
     * the module first, #1091); a lock conflict carries false.
     */
    refused: z.array(z.object({ moduleId: z.string(), reason: z.string(), refusal: z.boolean() })),
  }),
  handler: async (ctx, input, tx) => {
    let deleted = 0;
    let alreadyDeleted = 0;
    let notFound = 0;
    const refused: { moduleId: string; reason: string; refusal: boolean }[] = [];
    const ids = [...new Set(input.moduleIds)];
    // One batched placement lookup for the whole list (AI guard only).
    const placements =
      ctx.actorKind === "ai" ? await findModulePlacements(tx, ctx, ids) : undefined;
    for (const id of ids) {
      const r = await softDeleteModule(ctx, id, tx, "modules.delete_many", placements);
      if (r.outcome === "refused") {
        const message = (r.error as { message?: string }).message ?? r.error.kind;
        const refusal = r.error.kind === "HandlerError" && r.error.refusal === true;
        refused.push({ moduleId: id, reason: message, refusal });
      } else if (r.outcome === "deleted") deleted += 1;
      else if (r.outcome === "already-deleted") alreadyDeleted += 1;
      else notFound += 1;
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.delete_many",
      input,
      succeeded: true,
      resultSummary: `deleted=${deleted},alreadyDeleted=${alreadyDeleted},notFound=${notFound},refused=${refused.length}`,
    });
    return ok({ deleted, alreadyDeleted, notFound, refused });
  },
});

// ─── v0.2.33 bulk variant: modules.update_many ───────────────────────

/**
 * Bulk metadata edits across many modules in one tx (per CLAUDE.md §11).
 * Each item carries the same shape as modules.update (moduleId + optional
 * displayName/html/css/js). Per-item failures are reported in the
 * result; the rest of the batch still applies.
 *
 * #1038 — a failed item carries the singular op's message verbatim (a
 * draft conflict names the other chat, a validation error names the
 * field), so the AI can act on it without re-running the item alone.
 * "Not found" is decided up front from the module rows as the caller
 * sees them, not by matching words in an error message (any failure
 * whose message mentioned "deleted" used to be counted as not found).
 */
export const updateModulesManyOp = defineOperation({
  name: "modules.update_many",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ updates: z.array(moduleUpdateSchema).min(1).max(200) }).strict(),
  output: z.object({
    updated: z.number().int(),
    notFound: z.number().int(),
    /** The ids behind `notFound`, so a caller can name them per item. */
    notFoundIds: z.array(z.string()),
    failed: z.array(z.object({ moduleId: z.string(), message: z.string() })),
    /**
     * Fields the extractor minted for an item whose html came without
     * `fields[]` — the same hand-back `modules.update` gives, per module, so
     * the AI's next turn uses the inferred names verbatim.
     */
    extracted: z.array(z.object({ moduleId: z.string(), fields: z.array(moduleFieldSchema) })),
  }),
  handler: async (ctx, input, tx) => {
    let updated = 0;
    const notFoundIds: string[] = [];
    const failed: { moduleId: string; message: string }[] = [];
    const extracted: { moduleId: string; fields: ModuleField[] }[] = [];
    const ids = [...new Set(input.updates.map((u) => u.moduleId))];
    const liveRows = (await tx.execute(sql`
      SELECT id::text AS id FROM modules
      WHERE id = ANY(${uuidArray(ids)}) AND deleted_at IS NULL
    `)) as unknown as { id: string }[];
    const existing = new Set(liveRows.map((r) => r.id));
    if (ctx.chatBranchId) {
      for (const [id, state] of await loadBranchedModuleStates(tx, ctx.chatBranchId, ids)) {
        if (state.deletedAt !== null) existing.delete(id);
      }
    }
    for (const upd of input.updates) {
      if (!existing.has(upd.moduleId)) {
        notFoundIds.push(upd.moduleId);
        continue;
      }
      const r = await updateModuleOp.handler(ctx, upd, tx);
      if (!r.ok) {
        const message = "message" in r.error ? r.error.message : r.error.kind;
        failed.push({ moduleId: upd.moduleId, message });
        continue;
      }
      updated += 1;
      const fields = r.value.extractedFields;
      if (fields && fields.length > 0) extracted.push({ moduleId: upd.moduleId, fields });
    }
    const notFound = notFoundIds.length;
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "modules.update_many",
      input,
      succeeded: true,
      resultSummary: `updated=${updated},notFound=${notFound},failed=${failed.length}`,
    });
    return ok({ updated, notFound, notFoundIds, failed, extracted });
  },
});
