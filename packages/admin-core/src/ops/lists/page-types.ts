// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1107 — `page_types.*` ops (docs/lists.md §5, §12). A page type
 * says what a page IS (News, Product, Doc): its properties, the
 * vocabularies whose terms apply and the templates it may use. Page
 * queries filter on it and the AI reads "this module sits on three News
 * pages" from it (CLAUDE.md §1A).
 *
 * Changing a type that pages use re-checks every one of those pages in the
 * caller's view, like list types do for lists: a new property's default is
 * written into them; dropping a template they use is refused (move them
 * first); dropping a property or vocabulary they hold values for is
 * refused unless `dropValues`. Writes need `content.structure`.
 */

import { activeListExt } from "@caelo-cms/plugin-host";
import {
  defineOperation,
  type ErrorDetail,
  handlerErrorFromDetails,
  uuidArray,
} from "@caelo-cms/query-api";
import {
  checkPageTypeDef,
  type ExecutionContext,
  ok,
  type PageTypeDef,
  pageTypeDefSchema,
  pageTypeDistinctFromSchema,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { headOverlaySql } from "../../draft.js";
import { countPagesByType } from "../../lists/counts.js";
import { checkDefinitionExt } from "../../lists/ext.js";
import { fitPageToType, loadVocabularyIndex } from "../../lists/page-fit.js";
import { loadPageRefIndex } from "../../lists/page-refs.js";
import { parseTermRef } from "../../lists/page-terms.js";
import {
  duplicatePageTypeMessage,
  guardPageTypeSlug,
  nearPageTypeHint,
  type PageTypeForGuard,
} from "../../lists/page-type-similar.js";
import { loadPagesInView } from "../../lists/pages-view.js";
import {
  loadListEntities,
  loadListEntityBySlug,
  loadListEntityForUpsert,
  persistListEntity,
} from "../../lists/store.js";
import { checkAndAcquireEntityLock, entityWriteBlockedError } from "../../locks.js";
import { emitSnapshot } from "../../snapshots/index.js";
import type { PageTypeState } from "../../snapshots/state.js";
import { listPagesOp, pageRefLookupOf, updatePageOp } from "../content/pages.js";
import { structureWriteRefusal } from "./_permission.js";
import {
  branchOf,
  conflictError,
  failBatch,
  handlerError,
  listIssuesToDetails,
  listTypesBySlug,
  type Tx,
} from "./_shared.js";

const pageTypeRowSchema = pageTypeDefSchema.extend({
  id: z.string(),
  version: z.number().int().positive(),
  updatedAt: z.string(),
  /** Pages of this type the caller sees — only with `counts: true`. */
  pageCount: z.number().int().nonnegative().optional(),
  /** Vocabulary list slugs, in `vocabularies` order. */
  vocabularySlugs: z.array(z.string()),
});

async function rows(
  tx: Tx,
  branchId: string | null,
  filter: (def: PageTypeDef) => boolean,
  counts: boolean,
): Promise<z.infer<typeof pageTypeRowSchema>[]> {
  const types = (await loadListEntities(tx, "pageType", branchId)).filter((t) =>
    filter(t.state.definition),
  );
  const pageCounts = counts ? await countPagesByType(tx, branchId) : null;
  // The vocabularies' slugs only, not every list of the site (#1269).
  const vocabularyIds = [
    ...new Set(types.flatMap((t) => t.state.definition.vocabularies.map((v) => v.list))),
  ];
  const listSlugs = new Map(
    (await loadListEntities(tx, "list", branchId, { ids: vocabularyIds })).map((l) => [
      l.id,
      l.state.slug,
    ]),
  );
  return types.map((t) => ({
    ...t.state.definition,
    id: t.id,
    version: t.state.version,
    updatedAt: t.updatedAt,
    ...(pageCounts ? { pageCount: pageCounts.get(t.id) ?? 0 } : {}),
    vocabularySlugs: t.state.definition.vocabularies.map((v) => listSlugs.get(v.list) ?? v.list),
  }));
}

/**
 * Up to `n` pages of page type `typeId` in the caller's view, by path,
 * as `pages.list` shows them there (title and composed path with the
 * branch's pending edits). The candidates are a few stored pages of the
 * type (its index) and, on a branch, the pending pages whose newest state
 * has the type — a page a chat retyped into it — so the sample never
 * reads every page of the type. Each is kept only if the branch view
 * still gives it the type.
 */
async function samplePagesOfType(
  ctx: ExecutionContext,
  tx: Tx,
  branchId: string | null,
  typeId: string,
  n: number,
): Promise<{ pageId: string; path: string; title: string }[]> {
  const visible = branchId
    ? sql`(chat_branch_id IS NULL OR chat_branch_id = ${branchId}::uuid)`
    : sql`chat_branch_id IS NULL`;
  const stored = (await tx.execute(sql`
    SELECT id::text AS id FROM pages
     WHERE page_type_id = ${typeId}::uuid AND deleted_at IS NULL AND ${visible}
     ORDER BY current_path LIMIT ${n * 4}
  `)) as unknown as { id: string }[];
  const retyped = branchId
    ? ((await tx.execute(sql`
        SELECT h.entity_id AS id FROM (${headOverlaySql({
          kind: "page",
          table: "page_snapshots",
          branchId,
          columns: sql`es.state->>'pageTypeId' AS type_id`,
        })}) h
         WHERE h.type_id = ${typeId}
         LIMIT ${n * 4}
      `)) as unknown as { id: string }[])
    : [];
  const ids = [...new Set([...stored, ...retyped].map((r) => r.id))];
  if (ids.length === 0) return [];
  const listed = await listPagesOp.handler(ctx, { includeDeleted: false, pageIds: ids }, tx);
  if (!listed.ok) return [];
  return (
    listed.value.pages as { id: string; pageTypeId: string; currentPath: string; title: string }[]
  )
    .filter((p) => p.pageTypeId === typeId)
    .sort((x, y) => x.currentPath.localeCompare(y.currentPath))
    .slice(0, n)
    .map((p) => ({ pageId: p.id, path: p.currentPath, title: p.title }));
}

// ─── page_types.list ─────────────────────────────────────────────────

export const listPageTypesOp = defineOperation({
  name: "page_types.list",
  readOnly: true,
  pluginAccess: "read",
  readScope: "request",
  // Why plugin: the `lists` read grant (docs/lists.md §9) — a translation
  // plugin reads property definitions (and their `ext`) through named ops.
  actorScope: ["human", "ai", "plugin", "system"],
  database: "cms_admin",
  input: z
    .object({
      query: z.string().min(1).max(128).optional(),
      /**
       * Count each type's pages (`pageCount`). Exact, counted by Postgres
       * over the type's pages (lists/counts.ts): ask only where the number
       * is shown — the admin pages, the AI's list tool.
       */
      counts: z.boolean().default(false),
    })
    .strict(),
  output: z.object({ pageTypes: z.array(pageTypeRowSchema) }),
  handler: async (ctx, input, tx) => {
    const q = input.query?.toLowerCase();
    return ok({
      pageTypes: await rows(
        tx,
        branchOf(ctx),
        (def) =>
          q === undefined || `${def.slug} ${def.name} ${def.purpose}`.toLowerCase().includes(q),
        input.counts,
      ),
    });
  },
});

// ─── page_types.get ──────────────────────────────────────────────────

export const getPageTypeOp = defineOperation({
  name: "page_types.get",
  pluginAccess: "read",
  readScope: "request",
  // Why plugin: the `lists` read grant (see page_types.list).
  actorScope: ["human", "ai", "plugin", "system"],
  database: "cms_admin",
  input: z.object({ slug: z.string().min(1).max(64) }).strict(),
  output: z.object({
    pageType: pageTypeRowSchema,
    samplePages: z.array(z.object({ pageId: z.string(), path: z.string(), title: z.string() })),
  }),
  handler: async (ctx, input, tx) => {
    const branchId = branchOf(ctx);
    const [row] = await rows(tx, branchId, (def) => def.slug === input.slug, true);
    if (!row) {
      const known = (await loadListEntities(tx, "pageType", branchId)).map((t) => t.state.slug);
      return {
        ok: false,
        error: handlerError(
          "page_types.get",
          `no page type "${input.slug}" — the site has ${known.join(", ") || "none"}. Use one of those, or create it with page_types.upsert_many.`,
        ),
      };
    }
    return ok({
      pageType: row,
      samplePages: await samplePagesOfType(ctx, tx, branchId, row.id, 5),
    });
  },
});

// ─── page_types.upsert_many ──────────────────────────────────────────

const upsertItemSchema = pageTypeDefSchema.extend({
  expectedVersion: z.number().int().positive().optional(),
  /**
   * #1276 — existing slugs this NEW type is deliberately distinct from.
   * Not stored: it only lets the duplicate guard pass.
   */
  distinctFrom: pageTypeDistinctFromSchema.optional(),
});

/**
 * Create or replace page types, one transaction. A replaced definition is
 * checked against every page of the type (see the file header). A NEW type
 * whose slug is the same kind of content as one the caller sees (or as
 * another new type of the batch) is refused unless named in
 * `distinctFrom`; a merely close slug returns a hint (#1276,
 * lists/page-type-similar.ts).
 */
export const upsertPageTypesManyOp = defineOperation({
  name: "page_types.upsert_many",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      pageTypes: z.array(upsertItemSchema).min(1).max(50),
      /** Allow deleting property values / terms the new definition has no place for. */
      dropValues: z.boolean().default(false),
    })
    .strict(),
  output: z.object({
    pageTypes: z.array(
      z.object({
        id: z.string(),
        slug: z.string(),
        version: z.number().int().positive(),
        created: z.boolean(),
        pagesRewritten: z.number().int().nonnegative(),
      }),
    ),
    /** #1276 — near-duplicate notes on new types (never a refusal). */
    hints: z.array(z.string()).optional(),
  }),
  handler: async (ctx, input, tx) => {
    const op = "page_types.upsert_many";
    const refusal = await structureWriteRefusal(tx, ctx, op);
    if (refusal) return { ok: false, error: handlerError(op, refusal, true) };
    const branchId = branchOf(ctx);
    const out: {
      id: string;
      slug: string;
      version: number;
      created: boolean;
      pagesRewritten: number;
    }[] = [];
    let wrote = false;
    const hints: string[] = [];
    // The duplicate guard compares against the types the caller sees and
    // the batch's own entries (`blog` + `blogs` in one call is a duplicate).
    const pageCounts = await countPagesByType(tx, branchId);
    const inView = await loadListEntities(tx, "pageType", branchId);
    const existingSlugs = new Set(inView.map((t) => t.state.slug));
    // #1754 — a `page` property may ask for a type created in this call.
    const knownPageTypes = new Set([...existingSlugs, ...input.pageTypes.map((t) => t.slug)]);
    const guardPool: PageTypeForGuard[] = [
      ...inView.map((t) => ({
        slug: t.state.slug,
        purpose: t.state.definition.purpose,
        pageCount: pageCounts.get(t.id) ?? 0,
      })),
      ...input.pageTypes.map((t) => ({ slug: t.slug, purpose: t.purpose, pageCount: 0 })),
    ];
    // #1277 — every definition problem of every page type, the #1276
    // duplicate guard included, before the first write.
    const definitionProblems: ErrorDetail[] = [];
    for (const [i, item] of input.pageTypes.entries()) {
      const { expectedVersion: _v, distinctFrom, ...def } = item;
      if (input.pageTypes.findIndex((t) => t.slug === def.slug) !== i) {
        definitionProblems.push({
          path: ["pageTypes", i, "slug"],
          message: "slug appears twice in this call — send each page type once",
        });
      }
      if (!existingSlugs.has(def.slug)) {
        const dup = guardPageTypeSlug(def.slug, guardPool, distinctFrom).duplicates[0];
        if (dup) {
          definitionProblems.push({
            path: ["pageTypes", i, "slug"],
            message: duplicatePageTypeMessage(def.slug, dup),
          });
        }
      }
      definitionProblems.push(
        ...listIssuesToDetails(["pageTypes", i], checkPageTypeDef(def)),
        ...(await checkReferences(tx, branchId, def, knownPageTypes)).map((message) => ({
          path: ["pageTypes", i],
          message,
        })),
      );
    }
    if (definitionProblems.length > 0) {
      return {
        ok: false,
        error: handlerErrorFromDetails(op, definitionProblems, {
          lead: "No page type was written.",
        }),
      };
    }
    for (const [i, item] of input.pageTypes.entries()) {
      const { expectedVersion, distinctFrom, ...def } = item;
      const at = `pageTypes[${i}] ("${def.slug}")`;
      const found = await loadListEntityForUpsert(tx, "pageType", branchId, def.slug);
      const existing = found && found.state.deletedAt === null ? found : null;
      if (existing === null) {
        const near = guardPageTypeSlug(def.slug, guardPool, distinctFrom).near;
        if (near.length > 0) hints.push(nearPageTypeHint(def.slug, near));
      }
      const extIssues = checkDefinitionExt(def, existing?.state.definition ?? null, activeListExt);
      if (extIssues.length > 0) {
        return failBatch(
          wrote,
          handlerError(op, `${at}: ${extIssues.join(" ")} Nothing was written.`, true),
        );
      }
      if (expectedVersion !== undefined && (existing?.state.version ?? 0) !== expectedVersion) {
        return failBatch(
          wrote,
          conflictError(
            op,
            `Conflict: ${at} is at version ${existing?.state.version ?? "none (it does not exist)"}, not ${expectedVersion} — it changed since you read it. Read it again (page_types.get) and redo your change on top of it.`,
          ),
        );
      }
      const id = found?.id ?? crypto.randomUUID();
      if (found) {
        const lock = await checkAndAcquireEntityLock(tx, {
          kind: "pageType",
          entityId: id,
          chatBranchId: branchId,
          holderKey: ctx.chatTaskId,
        });
        if (!lock.permitted) {
          return failBatch(wrote, await entityWriteBlockedError(tx, op, "pageType", id, lock));
        }
      }
      // #1752 — the type's SEO is set by page_types.set_seo_many; a
      // replacement that does not name it keeps the one the caller sees
      // now, read after the lock: a takeover may just have brought another
      // chat's pending SEO of this type in.
      const kept =
        def.seo === undefined && existing !== null
          ? await loadListEntityForUpsert(tx, "pageType", branchId, def.slug)
          : null;
      const keptSeo =
        kept !== null && kept.state.deletedAt === null ? kept.state.definition.seo : undefined;

      // Re-check the type's pages against the new definition.
      const pages = existing ? await loadPagesInView(tx, branchId, { pageTypeIds: [id] }) : [];
      const vocabularies = await loadVocabularyIndex(tx, branchId, [def]);
      // #1754 — a new or narrowed `page` property is checked against the
      // pages each page of the type names.
      const pageRefs = await loadPageRefIndex(
        pageRefLookupOf(tx, ctx),
        def,
        pages.map((p) => p.properties),
      );
      const blocked: string[] = [];
      const rewrites: { pageId: string; properties: Record<string, unknown>; terms: string[] }[] =
        [];
      for (const p of pages) {
        const label = `page ${p.currentPath} (${p.id})`;
        const removed: string[] = [];
        const properties: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(p.properties)) {
          if (def.properties.some((f) => f.name === k)) properties[k] = v;
          else removed.push(`property "${k}"`);
        }
        const keptLists = new Set(def.vocabularies.map((v) => v.list));
        const terms = p.terms.filter((t) => keptLists.has(parseTermRef(t)?.listId ?? ""));
        if (terms.length !== p.terms.length)
          removed.push(`${p.terms.length - terms.length} term(s)`);
        if (removed.length > 0 && !input.dropValues) {
          blocked.push(`${label} holds ${removed.join(", ")} the new definition drops`);
          continue;
        }
        const fit = fitPageToType(
          def,
          {
            templateId: p.templateId,
            properties: input.dropValues ? properties : p.properties,
            terms: input.dropValues ? terms : [...p.terms],
          },
          vocabularies,
          pageRefs,
          p.id,
        );
        if (fit.issues.length > 0) {
          blocked.push(`${label}: ${fit.issues.slice(0, 2).join(" ")}`);
          continue;
        }
        if (
          JSON.stringify(fit.properties) !== JSON.stringify(p.properties) ||
          JSON.stringify(fit.terms) !== JSON.stringify(p.terms)
        ) {
          rewrites.push({ pageId: p.id, properties: fit.properties, terms: fit.terms });
        }
      }
      if (blocked.length > 0) {
        return failBatch(
          wrote,
          handlerError(
            op,
            `${at}: ${blocked.length} page(s) of this type would not fit the new definition — ${blocked.slice(0, 6).join("; ")}${blocked.length > 6 ? `; and ${blocked.length - 6} more` : ""}. ` +
              "Move them to an allowed template or another page type first (pages.update_many), give new required properties a default, or set dropValues: true to delete the dropped values.",
            true,
          ),
        );
      }

      const seo = def.seo ?? keptSeo;
      const state: PageTypeState = {
        schemaVersion: 1,
        slug: def.slug,
        definition: seo === undefined ? def : { ...def, seo },
        version: (found?.state.version ?? 0) + 1,
        deletedAt: null,
      };
      const entity = await persistListEntity(
        tx,
        ctx.actorId,
        branchId,
        { kind: "pageType", entityId: id, state },
        found === null,
      );
      await emitSnapshot(tx, {
        actorId: ctx.actorId,
        opKind: "page_types.upsert_many",
        description: `page_types.upsert_many ${def.slug}${existing ? "" : " (new)"}`,
        chatTaskId: ctx.chatTaskId ?? null,
        chatBranchId: branchId,
        entities: [entity],
      });
      wrote = true;
      // Pages written AFTER the type: pages.update checks them against it.
      for (const rw of rewrites) {
        const page = pages.find((p) => p.id === rw.pageId);
        const patch: Record<string, unknown> = { ...rw.properties };
        for (const k of Object.keys(page?.properties ?? {})) if (!(k in patch)) patch[k] = null;
        const r = await updatePageOp.handler(
          ctx,
          { pageId: rw.pageId, properties: patch, terms: rw.terms },
          tx,
        );
        if (!r.ok) {
          return failBatch(
            wrote,
            handlerError(
              op,
              `${at}: updating page ${rw.pageId} failed: ${"message" in r.error ? r.error.message : r.error.kind}`,
            ),
          );
        }
      }
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: op,
        input: item,
        succeeded: true,
        entityId: id,
        resultSummary: `${def.slug} v${state.version} pages=${rewrites.length}${branchId ? " (branch)" : ""}`,
      });
      out.push({
        id,
        slug: def.slug,
        version: state.version,
        created: existing === null,
        pagesRewritten: rewrites.length,
      });
    }
    return ok({ pageTypes: out, ...(hints.length > 0 ? { hints } : {}) });
  },
});

/** Templates and vocabulary lists a definition names must exist in the caller's view. */
async function checkReferences(
  tx: Tx,
  branchId: string | null,
  def: PageTypeDef,
  knownPageTypes: ReadonlySet<string>,
): Promise<string[]> {
  const issues: string[] = [];
  for (const f of def.properties) {
    if (f.type === "page" && f.pageType !== undefined && !knownPageTypes.has(f.pageType)) {
      issues.push(
        `properties: "${f.name}" takes pages of page type "${f.pageType}", which does not exist — create that type in the same call (e.g. an "author" type for author pages) or leave pageType out.`,
      );
    }
  }
  const visible = branchId
    ? sql`(chat_branch_id IS NULL OR chat_branch_id = ${branchId}::uuid)`
    : sql`chat_branch_id IS NULL`;
  const tpl = (await tx.execute(sql`
    SELECT id::text AS id FROM templates
    WHERE deleted_at IS NULL AND ${visible} AND id = ANY(${uuidArray(def.templates)})
  `)) as unknown as { id: string }[];
  const have = new Set(tpl.map((t) => t.id));
  for (const t of def.templates) {
    if (!have.has(t)) {
      issues.push(
        `templates: ${t} is not a template of this site (or was deleted) — list_templates shows the templates.`,
      );
    }
  }
  if (def.vocabularies.length > 0) {
    const types = await listTypesBySlug(tx, branchId);
    const roleOf = new Map([...types.values()].map((t) => [t.id, t.def.role]));
    const lists = await loadListEntities(tx, "list", branchId, {
      ids: def.vocabularies.map((v) => v.list),
    });
    for (const v of def.vocabularies) {
      const l = lists.find((x) => x.id === v.list);
      if (!l) {
        issues.push(
          `vocabularies: list ${v.list} does not exist — create the vocabulary (lists.upsert_many with type categories or tags) and use its id.`,
        );
      } else if (roleOf.get(l.state.listTypeId) !== "vocabulary") {
        issues.push(
          `vocabularies: list "${l.state.slug}" is not a vocabulary (its type's role is not "vocabulary") — use a categories / tags list.`,
        );
      }
    }
  }
  return issues;
}

// ─── page_types.delete_many ──────────────────────────────────────────

export const deletePageTypesManyOp = defineOperation({
  name: "page_types.delete_many",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ slugs: z.array(z.string().min(1).max(64)).min(1).max(50) }).strict(),
  output: z.object({ deleted: z.array(z.string()) }),
  handler: async (ctx, input, tx) => {
    const op = "page_types.delete_many";
    const refusal = await structureWriteRefusal(tx, ctx, op);
    if (refusal) return { ok: false, error: handlerError(op, refusal, true) };
    const branchId = branchOf(ctx);
    const deleted: string[] = [];
    let wrote = false;
    const deleting = new Set(input.slugs);
    // #1754 — the `page` properties that ask for a page type by slug.
    const askedFor = (await loadListEntities(tx, "pageType", branchId)).flatMap((other) =>
      deleting.has(other.state.slug)
        ? []
        : other.state.definition.properties.flatMap((f) =>
            f.type === "page" && f.pageType !== undefined
              ? [{ slug: f.pageType, by: `${other.state.slug}.${f.name}` }]
              : [],
          ),
    );
    for (const slug of [...deleting]) {
      const t = await loadListEntityBySlug(tx, "pageType", branchId, slug);
      if (!t) {
        return failBatch(
          wrote,
          handlerError(op, `no page type "${slug}" — page_types.list shows the ones that exist.`),
        );
      }
      const askers = askedFor.filter((a) => a.slug === slug).map((a) => a.by);
      if (askers.length > 0) {
        return failBatch(
          wrote,
          handlerError(
            op,
            `page type "${slug}" is what the page propert${askers.length === 1 ? "y" : "ies"} ${askers.join(", ")} take${askers.length === 1 ? "s" : ""} — drop pageType from ${askers.length === 1 ? "it" : "them"} (page_types.upsert_many) first, then retry.`,
            true,
          ),
        );
      }
      const pages = await loadPagesInView(tx, branchId, { pageTypeIds: [t.id] });
      if (pages.length > 0) {
        return failBatch(
          wrote,
          handlerError(
            op,
            `page type "${slug}" is used by ${pages.length} page(s): ${pages
              .slice(0, 8)
              .map((p) => p.currentPath)
              .join(
                ", ",
              )}${pages.length > 8 ? ", …" : ""}. Move them to another page type (pages.update_many with pageType) or delete them, then retry.`,
            true,
          ),
        );
      }
      const lock = await checkAndAcquireEntityLock(tx, {
        kind: "pageType",
        entityId: t.id,
        chatBranchId: branchId,
        holderKey: ctx.chatTaskId,
      });
      if (!lock.permitted) {
        return failBatch(wrote, await entityWriteBlockedError(tx, op, "pageType", t.id, lock));
      }
      const state: PageTypeState = {
        ...t.state,
        version: t.state.version + 1,
        deletedAt: new Date().toISOString(),
      };
      const entity = await persistListEntity(
        tx,
        ctx.actorId,
        branchId,
        { kind: "pageType", entityId: t.id, state },
        false,
      );
      await emitSnapshot(tx, {
        actorId: ctx.actorId,
        opKind: "page_types.delete_many",
        description: `page_types.delete_many ${slug}`,
        chatTaskId: ctx.chatTaskId ?? null,
        chatBranchId: branchId,
        entities: [entity],
      });
      wrote = true;
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: op,
        input: { slug },
        succeeded: true,
        entityId: t.id,
        resultSummary: `deleted ${slug}${branchId ? " (branch)" : ""}`,
      });
      deleted.push(slug);
    }
    return ok({ deleted });
  },
});
