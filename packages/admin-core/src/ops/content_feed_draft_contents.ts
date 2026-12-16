// SPDX-License-Identifier: MPL-2.0

/**
 * #1998 — `content_feed.draft_contents`: the draft feed's item contents in
 * one transaction (docs/content-feed.md "The draft feed").
 *
 * The draft feed reads what its subscribers are given through the named
 * reads a plugin's own `ctx.cms` call would make (`modules.list`,
 * `content_instances.list`, `lists.list`, `pages.list`, and for the details
 * `page_module_content.list_for_pages`, `content_instances.rendered_on_many`,
 * `content_feed.draft_layout_placements`): the host checks a subscriber may
 * make each of them (plugin-host `draftReadRefusal`). It ran each as an
 * operation of its own, so a chunk of a full pass paid a transaction per
 * read (BEGIN, the identity, the post-commit check, COMMIT) on top of the
 * walk's own read of the next ids: four transactions for a chunk of
 * international-site's shared content. On a fifth of a core a pass is
 * bound by those round trips, not by the work.
 *
 * This operation runs the same reads, through the same operations
 * ({@link callWithin}: their checks and handlers, the caller's identity and
 * branch), in one read-only transaction, and shapes their rows as the
 * plugin receives them. With `walk` it first takes the next ids of a kind
 * on main (`content_feed.draft_ids`, a pass's chunk); with `ids` it reads
 * the items a journal batch names. One rule for both, so a pass and a
 * batch hand a plugin the same item.
 */

import type {
  ContentFeedDraftList,
  ContentFeedDraftPage,
  ContentFeedInstanceModule,
  ContentFeedLayoutPlacement,
  ContentFeedListEntry,
  ContentFeedModule,
  ContentFeedSharedContent,
} from "@caelo-cms/plugin-sdk";
import {
  type AnyOperationDefinition,
  callWithin,
  defineOperation,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { type ExecutionContext, err, ok } from "@caelo-cms/shared";
import { z } from "zod";
import { listContentInstancesOp } from "./content/content-instances.js";
import { listModulesOp } from "./content/modules.js";
import { listPagesModuleContentOp, PAGES_CONTENT_MAX } from "./content/page-content-bulk.js";
import { listPagesOp } from "./content/pages.js";
import { contentInstancesRenderedOnManyOp } from "./content/placement-fork-paths.js";
import { contentFeedDraftIdsOp, contentFeedDraftLayoutPlacementsOp } from "./content_feed_draft.js";
import { uuid } from "./content_feed_shared.js";
import { listListsOp } from "./lists/lists.js";

/** Ids one read of a kind takes (the reads' own limit). */
const READ_CHUNK = 1000;
/** Ids of one kind one call takes: the host splits a larger batch into calls. */
export const DRAFT_CONTENTS_MAX_IDS = 1000;

const draftKind = z.enum(["modules", "sharedContent", "lists", "pages"]);
const draftDetail = z.enum(["content", "shownOn", "layoutPlacements", "module"]);
const ids = z.array(uuid).max(DRAFT_CONTENTS_MAX_IDS);

/** The items' contents as the plugin receives them; an id missing from its list is gone. */
const contentsOutput = z.object({
  /** With `walk`: the ids the walk took, in order (fewer than its limit: the kind's end). */
  ids: z.array(z.string()),
  modules: z.array(z.custom<ContentFeedModule>()),
  sharedContent: z.array(z.custom<ContentFeedSharedContent>()),
  lists: z.array(z.custom<ContentFeedDraftList>()),
  pages: z.array(z.custom<ContentFeedDraftPage>()),
});

type Contents = z.infer<typeof contentsOutput>;

/** Runs one of the reads inside this transaction; its error as this operation's. */
async function read<I, O>(
  tx: TransactionRunner,
  op: AnyOperationDefinition<I, O>,
  ctx: ExecutionContext,
  input: unknown,
): Promise<O> {
  const r = await callWithin(tx, op, ctx, input);
  if (!r.ok) throw new ReadFailed(op.name, r.error);
  return r.value;
}

/** A read inside the composed one failed: answered as this operation's error. */
class ReadFailed extends Error {
  override readonly name = "ReadFailed";
  constructor(
    readonly operation: string,
    readonly error: unknown,
  ) {
    super(
      `${operation}: ${
        error && typeof error === "object" && "message" in error
          ? String((error as { message: unknown }).message)
          : JSON.stringify(error)
      }`,
    );
  }
}

const chunksOf = (all: readonly string[], size: number) => {
  const out: string[][] = [];
  for (let i = 0; i < all.length; i += size) out.push(all.slice(i, i + size));
  return out;
};

interface ListItem {
  readonly id?: string;
  readonly node: string;
  readonly values?: Readonly<Record<string, unknown>>;
  readonly children?: readonly ListItem[];
}

function listEntries(items: readonly ListItem[]): ContentFeedListEntry[] {
  return items.map((i) => ({
    id: i.id ?? null,
    node: i.node,
    values: i.values ?? {},
    children: listEntries(i.children ?? []),
  }));
}

/** Reads and shapes the wanted items with the wanted details (see the header). */
async function readContents(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  wanted: Readonly<Record<z.infer<typeof draftKind>, readonly string[]>>,
  details: ReadonlySet<z.infer<typeof draftDetail>>,
): Promise<Omit<Contents, "ids">> {
  const modules: ContentFeedModule[] = [];
  for (const moduleIds of chunksOf(wanted.modules, READ_CHUNK)) {
    const r = await read(tx, listModulesOp, ctx, { moduleIds });
    for (const m of r.modules as unknown as (ContentFeedModule & Record<string, unknown>)[])
      modules.push({
        id: m.id,
        slug: m.slug,
        ...(typeof m.displayName === "string" ? { displayName: m.displayName } : {}),
        kind: m.kind,
        html: m.html,
        css: m.css,
        js: m.js,
        fields: m.fields,
      });
  }
  let sharedContent: ContentFeedSharedContent[] = [];
  for (const instanceIds of chunksOf(wanted.sharedContent, READ_CHUNK)) {
    const r = await read(tx, listContentInstancesOp, ctx, { ids: instanceIds });
    for (const i of r.instances as unknown as {
      id: string;
      moduleId: string;
      slug: string | null;
      displayName: string | null;
      values: unknown;
    }[])
      sharedContent.push({
        id: i.id,
        moduleId: i.moduleId,
        ...(i.slug ? { slug: i.slug } : {}),
        ...(i.displayName ? { displayName: i.displayName } : {}),
        values: i.values,
      });
  }
  if (details.has("module") && sharedContent.length > 0) {
    // The instances' modules, one read for every 1,000 of them.
    const moduleIds = [...new Set(sharedContent.map((c) => c.moduleId))];
    const byId = new Map<string, ContentFeedInstanceModule>();
    for (const part of chunksOf(moduleIds, READ_CHUNK)) {
      const r = await read(tx, listModulesOp, ctx, { moduleIds: part });
      for (const m of r.modules as unknown as {
        id: string;
        slug: string;
        displayName?: string;
        fields?: unknown;
      }[])
        byId.set(m.id, {
          id: m.id,
          slug: m.slug,
          displayName: m.displayName ?? m.slug,
          fields: Array.isArray(m.fields) ? (m.fields as ContentFeedInstanceModule["fields"]) : [],
        });
    }
    sharedContent = sharedContent.map((c) => ({ ...c, module: byId.get(c.moduleId) ?? null }));
  }
  // Only the lists named, 1,000 a read (Codex on #1845: every list of the
  // site with its entries, per chunk of a pass, was quadratic).
  const lists: ContentFeedDraftList[] = [];
  const wantedLists = new Set(wanted.lists);
  for (const listIds of chunksOf(wanted.lists, READ_CHUNK)) {
    const r = await read(tx, listListsOp, ctx, { includeItems: true, ids: listIds });
    for (const l of r.lists as unknown as {
      id: string;
      slug: string;
      name: string;
      type: string;
      role: string;
      items?: ListItem[];
    }[])
      if (wantedLists.has(l.id))
        lists.push({
          id: l.id,
          slug: l.slug,
          name: l.name,
          type: l.type,
          role: l.role,
          items: listEntries(l.items ?? []),
        });
  }
  let pages: ContentFeedDraftPage[] = [];
  for (const pageIds of chunksOf(wanted.pages, READ_CHUNK)) {
    const r = await read(tx, listPagesOp, ctx, { pageIds });
    pages.push(...(r.pages as unknown as ContentFeedDraftPage[]));
  }
  // The details, each once for the items read: as stored (links are page references).
  if (details.has("content") && pages.length > 0) {
    const byPage = new Map<
      string,
      { seo: ContentFeedDraftPage["seo"]; placements: ContentFeedDraftPage["placements"] }
    >();
    for (const pageIds of chunksOf(
      pages.map((p) => p.id),
      PAGES_CONTENT_MAX,
    )) {
      const r = await read(tx, listPagesModuleContentOp, ctx, { pageIds });
      for (const c of r.pages as unknown as {
        pageId: string;
        seo: ContentFeedDraftPage["seo"];
        placements: ContentFeedDraftPage["placements"];
      }[])
        byPage.set(c.pageId, { seo: c.seo, placements: c.placements });
    }
    pages = pages.map((p) => {
      const c = byPage.get(p.id);
      return c ? { ...p, placements: c.placements, seo: c.seo } : p;
    });
  }
  if (details.has("shownOn") && sharedContent.length > 0) {
    const shownOn = new Map<string, string[]>();
    for (const part of chunksOf(
      sharedContent.map((c) => c.id),
      READ_CHUNK,
    )) {
      const r = await read(tx, contentInstancesRenderedOnManyOp, ctx, { ids: part });
      for (const inst of r.instances) shownOn.set(inst.id, inst.pageIds);
    }
    sharedContent = sharedContent.map((c) => {
      const on = shownOn.get(c.id);
      return on === undefined ? c : { ...c, shownOn: on };
    });
  }
  if (details.has("layoutPlacements") && modules.length > 0) {
    const r = await read(tx, contentFeedDraftLayoutPlacementsOp, ctx, {
      moduleIds: modules.map((m) => m.id),
    });
    const byModule = new Map<string, ContentFeedLayoutPlacement[]>();
    for (const { moduleId, ...placement } of r.placements)
      byModule.set(moduleId, [...(byModule.get(moduleId) ?? []), placement]);
    for (let i = 0; i < modules.length; i++) {
      const m = modules[i] as ContentFeedModule;
      modules[i] = { ...m, layoutPlacements: byModule.get(m.id) ?? [] };
    }
  }
  return { modules, sharedContent, lists, pages };
}

/**
 * `content_feed.draft_contents` — a pass chunk's walk (`walk`) or a batch's
 * items (`ids`) with their contents and the details asked for, in one
 * read-only transaction (see the header). An id missing from the answer is
 * gone on the caller's branch.
 */
export const contentFeedDraftContentsOp = defineOperation({
  name: "content_feed.draft_contents",
  readOnly: true,
  readScope: "request",
  // Why system-only: the draft feed reads for its subscribers as the system
  // (the host checks each subscriber may make every read it composes).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /** A pass's chunk: the next ids of `kind` on main after `after`, then their contents. */
      walk: z
        .object({
          kind: draftKind,
          after: uuid.nullable(),
          limit: z.number().int().min(1).max(DRAFT_CONTENTS_MAX_IDS),
        })
        .strict()
        .optional(),
      /** A batch's items, per kind (as the caller's branch shows them). */
      ids: z
        .object({ modules: ids, sharedContent: ids, lists: ids, pages: ids })
        .partial()
        .strict()
        .optional(),
      /** The details any subscriber of the items asked for. */
      details: z.array(draftDetail).max(4).default([]),
    })
    .strict()
    .refine((v) => (v.walk === undefined) !== (v.ids === undefined), {
      message: "give either walk (a pass's chunk) or ids (a batch's items)",
    }),
  output: contentsOutput,
  handler: async (ctx, input, tx) => {
    try {
      let walked: string[] = [];
      const wanted = {
        modules: input.ids?.modules ?? [],
        sharedContent: input.ids?.sharedContent ?? [],
        lists: input.ids?.lists ?? [],
        pages: input.ids?.pages ?? [],
      };
      if (input.walk) {
        // Main's rows of the kind in id order (the pass walks main only).
        walked = (await read(tx, contentFeedDraftIdsOp, ctx, input.walk)).ids;
        wanted[input.walk.kind] = walked;
      }
      const contents = await readContents(tx, ctx, wanted, new Set(input.details));
      return ok({ ids: walked, ...contents });
    } catch (e) {
      if (!(e instanceof ReadFailed)) throw e;
      return err({
        kind: "HandlerError",
        operation: "content_feed.draft_contents",
        message: e.message,
      });
    }
  },
});
