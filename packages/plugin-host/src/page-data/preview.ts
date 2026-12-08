// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — declared page data in the editor preview and in
 * `preview_list_source`. The preview shows the main line with the chat's
 * pending rows of a draft table laid over it (`read.ts`); a page link
 * points at the page's current path, as the preview's other links do.
 *
 * The read runs as the named operation {@link PAGE_DATA_PREVIEW_OP}
 * (system actor), like every other database access of the plugin host.
 */

import {
  defineOperation,
  execute,
  joinHeldTransaction,
  type OperationRegistry,
  uuidArray,
} from "@caelo-cms/query-api";
import {
  ok,
  PAGE_URL_STYLES,
  type PageUrlStyle,
  type PluginSourceEntry,
  pageHrefForStyle,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { hostInfra, hostSystemActorId, type RenderScope } from "../dispatch.js";
import type { DeclaredSourceUse } from "./declarations.js";
import { PAGE_DATA_RENDER_OP, renderRegionsOp } from "./live-regions.js";
import { readDeclaredSources } from "./read.js";
import { activePageDataSources, pageDataUses } from "./registry.js";

/** The preview's read of declared sources. */
export const PAGE_DATA_PREVIEW_OP = "page_data.read_preview";

/** Pages one preview read covers (a preview renders one page). */
const PREVIEW_PAGES_MAX = 50;

const sourceScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const previewInput = z
  .object({
    pageIds: z.array(z.string().uuid()).min(1).max(PREVIEW_PAGES_MAX),
    branchId: z.string().uuid().nullable(),
    pageUrlStyle: z.enum(PAGE_URL_STYLES),
    /** Per running declared source: its configuration answers (registry.ts). */
    answers: z.record(
      z.string(),
      z
        .object({
          enabled: z.boolean(),
          configRow: z.record(z.string(), sourceScalar).nullable(),
        })
        .strict(),
    ),
  })
  .strict();

type PreviewAnswer = {
  readonly entries: Record<string, Record<string, PluginSourceEntry[]>>;
};

/** Register {@link PAGE_DATA_PREVIEW_OP} and {@link PAGE_DATA_RENDER_OP} (idempotent). */
export function registerPageDataOps(registry: OperationRegistry): void {
  if (!registry.has(PAGE_DATA_RENDER_OP)) registry.register(renderRegionsOp);
  if (registry.has(PAGE_DATA_PREVIEW_OP)) return;
  registry.register(
    defineOperation({
      name: PAGE_DATA_PREVIEW_OP,
      // #1853 — reads only (the declared sources, page paths, the branch's deletes).
      readOnly: true,
      readScope: "request",
      // Why human-only: the plugin host's own read for a preview render
      // (system actor); people and the AI see page data through the preview.
      actorScope: ["system"],
      database: "cms_admin",
      input: previewInput,
      output: z.object({
        entries: z.record(z.string(), z.record(z.string(), z.array(z.unknown()))),
      }),
      handler: async (_ctx, input, tx) => {
        const uses: DeclaredSourceUse[] = activePageDataSources().flatMap((b) => {
          const a = input.answers[b.source.name];
          return a === undefined ? [] : [{ ...b, enabled: a.enabled, configRow: a.configRow }];
        });
        const read = await readDeclaredSources(tx, {
          pageIds: input.pageIds,
          uses,
          view: { kind: "preview", branchId: input.branchId },
          pageUrls: async (ids) => {
            const rows = (await tx.execute(sql`
              SELECT DISTINCT ON (id) id::text AS id, current_path
              FROM pages
              WHERE id = ANY(${uuidArray(ids)}) AND deleted_at IS NULL
                AND (chat_branch_id IS NULL
                     ${input.branchId === null ? sql`` : sql`OR chat_branch_id = ${input.branchId}::uuid`})
              ORDER BY id, chat_branch_id NULLS LAST
            `)) as unknown as { id: string; current_path: string }[];
            // A page the chat deleted is gone in its preview, as in its
            // page list, although the main line still has it.
            const gone =
              input.branchId === null
                ? new Set<string>()
                : await branchDeletedPages(
                    tx,
                    input.branchId,
                    rows.map((r) => r.id),
                  );
            return new Map(
              rows
                .filter((r) => !gone.has(r.id))
                .map((r) => [r.id, pageHrefForStyle(r.current_path, input.pageUrlStyle)]),
            );
          },
        });
        return ok({ entries: Object.fromEntries(read.entries) });
      },
    }),
  );
}

/**
 * The pages of `ids` a chat deleted on `branchId`: a branched delete
 * leaves the main row alone and records the delete as the page's newest
 * pending snapshot on the branch (`state.deletedAt`), found through the
 * draft head as admin-core's `headOverlaySql` finds it.
 */
async function branchDeletedPages(
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  branchId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = (await tx.execute(sql`
    SELECT d.entity_id::text AS id
      FROM (SELECT DISTINCT ON (h.entity_id, h.entity_sub) h.*
              FROM draft_pending_entities h
             WHERE h.chat_branch_id = ${branchId}::uuid AND h.entity_kind = 'page'
               AND h.entity_id = ANY(${uuidArray(ids)})
             ORDER BY h.entity_id, h.entity_sub,
                      h.header_created_at DESC, h.row_created_at DESC, h.snapshot_row_id DESC) d
      JOIN page_snapshots es ON es.id = d.snapshot_row_id
     WHERE es.state->>'deletedAt' IS NOT NULL
  `)) as unknown as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/**
 * The declared sources of `pageIds` as the editor preview shows them
 * under `scope` (the chat's branch), keyed like `resolveListSources`.
 * Empty when no running plugin declares one.
 */
export async function resolvePreviewPageData(
  pageIds: readonly string[],
  scope: RenderScope,
  pageUrlStyle: PageUrlStyle,
): Promise<Map<string, Record<string, PluginSourceEntry[]>>> {
  if (pageIds.length === 0 || activePageDataSources().length === 0) return new Map();
  const uses = await pageDataUses(scope);
  const answers = Object.fromEntries(
    uses.map((u) => [u.source.name, { enabled: u.enabled, configRow: u.configRow }]),
  );
  const infra = hostInfra();
  registerPageDataOps(infra.registry);
  const out = new Map<string, Record<string, PluginSourceEntry[]>>();
  for (let at = 0; at < pageIds.length; at += PREVIEW_PAGES_MAX) {
    const r = await joinHeldTransaction(() =>
      execute(
        infra.registry,
        infra.adapter,
        { actorId: hostSystemActorId(), actorKind: "system", requestId: "page-data-preview" },
        PAGE_DATA_PREVIEW_OP,
        {
          pageIds: pageIds.slice(at, at + PREVIEW_PAGES_MAX),
          branchId: scope.chatBranchId,
          pageUrlStyle,
          answers,
        },
      ),
    );
    if (!r.ok) {
      throw new Error(
        `page data: the preview read failed: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
      );
    }
    for (const [pageId, bySource] of Object.entries((r.value as PreviewAnswer).entries)) {
      out.set(pageId, bySource);
    }
  }
  return out;
}
