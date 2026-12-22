// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content of many pages in one read.
 *
 * `page_module_content.list_for_page` answers one page: its placements
 * with their effective values, the module fields with their defaults and
 * the nested content. A reader of many pages (a translation plugin
 * deciding which versions are out of date after a change of shared
 * content, the draft feed) called it once per page, with one more call per
 * page for the SEO texts: two reads per page on every batch and on every
 * rebuild.
 *
 * `page_module_content.list_for_pages` answers up to
 * {@link PAGES_CONTENT_MAX} pages with a fixed number of statements: the
 * pages' layouts, their modules, their content instances, one statement
 * per level of nesting, and the pages' own SEO texts. The placements are
 * read by {@link loadLivePlacements}, which the one-page read uses too, so
 * both answer the same placements for a page.
 *
 * What it leaves out is `exclusive` on nested content: whether a nested
 * instance renders on one page alone is a question a write bound to that
 * page asks (`list_for_page`), and it is answered per page.
 */

import { defineOperation, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { observeDraftReads } from "../../locks.js";
import { loadPageSeoViews } from "../../seo/page-seo.js";
import {
  loadBranchedModuleStates,
  loadContentInstanceBranchStates,
  loadPageLayoutStatesWithBranchOverlay,
} from "../../snapshots/index.js";
import { loadNestedTree, type PlacementField, placementFieldsOf } from "./page-content-tree.js";

/** Pages one `page_module_content.list_for_pages` call reads at most. */
export const PAGES_CONTENT_MAX = 200;

/** A module field as the placement reads return it (see page-content-tree.ts). */
export const placementFieldSchema = z.object({
  name: z.string(),
  kind: z.string(),
  default: z.unknown().optional(),
  listType: z.string().optional(),
  bind: z.string().optional(),
});

/** One placement of a page that renders: its module is there and not deleted. */
export interface LivePlacement {
  readonly blockName: string;
  readonly position: number;
  readonly contentInstanceId: string;
  readonly moduleSlug: string;
  readonly fields: PlacementField[];
  readonly values: Record<string, unknown>;
  /** `<block>|<position>`: the placement's key within its page. */
  readonly key: string;
}

/**
 * The placements of each page as `branchId` shows them (the branch's
 * layout, each module's and each instance's branch state), ordered by
 * (blockName, position): one statement each for the layouts, the modules
 * and the instances, whatever the number of pages.
 *
 * #1045 — the caller's view, not live `page_modules` / `content_instances`:
 * those handed a chat main's placements and pre-edit values, so a
 * translation (or any reader) built on them overwrote the draft with
 * stale content.
 *
 * @param pageIds lower-case page ids.
 * @param opName the operation reading, for its error texts.
 */
export async function loadLivePlacements(
  tx: TransactionRunner,
  branchId: string | null,
  pageIds: readonly string[],
  opName: string,
): Promise<Map<string, LivePlacement[]>> {
  const out = new Map<string, LivePlacement[]>(pageIds.map((id) => [id, []]));
  const layouts = await loadPageLayoutStatesWithBranchOverlay(tx, pageIds, branchId);
  const placed = pageIds.flatMap((pageId) =>
    (layouts.get(pageId)?.blocks ?? [])
      .flatMap((b) => {
        if (!b.placements) {
          throw new Error(
            `${opName}: layout of page ${pageId} block ${b.blockName} has no placements — the snapshot predates v0.12; undo that chat's layout change and redo it`,
          );
        }
        return b.placements.map((p, position) => ({
          pageId,
          blockName: b.blockName,
          position,
          ...p,
        }));
      })
      .sort((a, b) => a.blockName.localeCompare(b.blockName) || a.position - b.position),
  );
  if (placed.length === 0) return out;

  const moduleIds = [...new Set(placed.map((p) => p.moduleId))];
  const instanceIds = [...new Set(placed.map((p) => p.contentInstanceId))];
  const moduleRows = (await tx.execute(sql`
    SELECT id::text AS id, slug, fields, deleted_at FROM modules
    WHERE id = ANY(${uuidArray(moduleIds)})
  `)) as unknown as {
    id: string;
    slug: string;
    fields: unknown;
    deleted_at: string | Date | null;
  }[];
  const modules = new Map(
    moduleRows.map((m) => [
      m.id,
      { slug: m.slug, fields: placementFieldsOf(m.fields), deleted: m.deleted_at !== null },
    ]),
  );
  const instanceRows = (await tx.execute(sql`
    SELECT id::text AS id, "values" FROM content_instances
    WHERE id = ANY(${uuidArray(instanceIds)})
  `)) as unknown as { id: string; values: unknown }[];
  const values = new Map<string, Record<string, unknown>>(
    instanceRows.map((r) => [r.id, (r.values ?? {}) as Record<string, unknown>]),
  );
  if (branchId) {
    for (const [id, state] of await loadBranchedModuleStates(tx, branchId, moduleIds)) {
      modules.set(id, {
        slug: state.slug,
        fields: placementFieldsOf(state.fields),
        deleted: state.deletedAt !== null,
      });
    }
    for (const [id, state] of await loadContentInstanceBranchStates(tx, instanceIds, branchId)) {
      values.set(id, state.values);
    }
  }
  for (const p of placed) {
    const m = modules.get(p.moduleId);
    if (!m || m.deleted) continue;
    const v = values.get(p.contentInstanceId);
    if (v === undefined) {
      throw new Error(
        `${opName}: placement ${p.blockName}#${p.position} of page ${p.pageId} binds content_instance ${p.contentInstanceId}, which does not exist`,
      );
    }
    out.get(p.pageId)?.push({
      blockName: p.blockName,
      position: p.position,
      contentInstanceId: p.contentInstanceId,
      moduleSlug: m.slug,
      fields: m.fields,
      values: v,
      key: `${p.blockName}|${p.position}`,
    });
  }
  return out;
}

/**
 * Every placement of each page with its effective content values, its
 * module's fields and its nested content, and the page's own SEO texts —
 * `list_for_page` and `pages_seo.get` for many pages at once (see the file
 * comment). A page id that names no page answers no placements and no SEO
 * texts; the caller takes its pages from `pages.list`.
 */
export const listPagesModuleContentOp = defineOperation({
  name: "page_module_content.list_for_pages",
  pluginAccess: "read",
  readScope: "request",
  // Why system-only: the bulk form of the placement read behind
  // a translation plugin's fingerprints and the draft feed. The AI reads
  // placement content through content_instances (get_content_instance /
  // read_content) and a page's SEO through get_page_seo.
  actorScope: ["plugin", "system"],
  database: "cms_admin",
  input: z.object({ pageIds: z.array(z.string().uuid()).min(1).max(PAGES_CONTENT_MAX) }).strict(),
  output: z.object({
    pages: z.array(
      z.object({
        pageId: z.string(),
        /** The page's own SEO texts; "" for each it has none of. */
        seo: z.object({
          metaDescription: z.string(),
          seoTitle: z.string(),
          ogTitle: z.string(),
          ogDescription: z.string(),
        }),
        placements: z.array(
          z.object({
            blockName: z.string(),
            position: z.number().int().nonnegative(),
            moduleSlug: z.string(),
            values: z.record(z.string(), z.unknown()),
            contentInstanceId: z.string(),
            fields: z.array(placementFieldSchema),
            nested: z.array(
              z.object({
                path: z.string(),
                contentInstanceId: z.string(),
                moduleSlug: z.string(),
                fields: z.array(placementFieldSchema),
                values: z.record(z.string(), z.unknown()),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
  handler: async (ctx, input, tx) => {
    const branchId = ctx.chatBranchId ?? null;
    const pageIds = [...new Set(input.pageIds.map((id) => id.toLowerCase()))];
    // #1260 — a read a translation flow writes from counts as the caller
    // having seen the pages' draft state. `now()` is this transaction's
    // start, before any of the reads below.
    await observeDraftReads(tx, ctx, "page", pageIds);
    const placements = await loadLivePlacements(
      tx,
      branchId,
      pageIds,
      "page_module_content.list_for_pages",
    );
    // Root keys are unique across the pages: `<page>|<block>|<position>`.
    const nested = await loadNestedTree(
      tx,
      branchId,
      pageIds.flatMap((pageId) =>
        (placements.get(pageId) ?? []).map((p) => ({
          key: `${pageId}|${p.key}`,
          contentInstanceId: p.contentInstanceId,
          values: p.values,
        })),
      ),
    );
    await observeDraftReads(tx, ctx, "contentInstance", [
      ...[...placements.values()].flat().map((p) => p.contentInstanceId),
      ...[...nested.values()].flat().map((n) => n.contentInstanceId),
    ]);
    const seo = await loadPageSeoViews(tx, pageIds, branchId);
    return ok({
      pages: pageIds.map((pageId) => {
        const s = seo.get(pageId)?.state;
        return {
          pageId,
          seo: {
            metaDescription: s?.metaDescription ?? "",
            seoTitle: s?.seoTitle ?? "",
            ogTitle: s?.ogTitle ?? "",
            ogDescription: s?.ogDescription ?? "",
          },
          placements: (placements.get(pageId) ?? []).map((p) => ({
            blockName: p.blockName,
            position: p.position,
            moduleSlug: p.moduleSlug,
            values: p.values,
            contentInstanceId: p.contentInstanceId,
            fields: p.fields,
            nested: nested.get(`${pageId}|${p.key}`) ?? [],
          })),
        };
      }),
    });
  },
});
