// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #724 (rollout D) — the link-resolve composition point: where an
 * internal page link goes on the page being rendered.
 *
 * Internal links are stored as page references (`caelo:page/<id>`) and
 * resolved per rendering page by the shared `SiteLinkIndex`. A plugin
 * that splits the site into page variants — international-site: one per
 * language — tells core which variant every page belongs to and which
 * pages are versions of each other. The index then maps a reference on
 * a German page to the German version of the target, in module HTML,
 * rich text, link fields, link lists, nav-menu sets and chrome alike,
 * without the plugin rewriting a single value.
 *
 * The answer is a page partition, not a per-link mapping, on purpose:
 * the template engine resolves synchronously while it renders, so the
 * whole relation has to be in hand before the first page renders, and
 * it is O(pages) where a (rendering page × target) matrix would be
 * O(pages²) for a build.
 *
 * Without an active contributor nothing changes and no plugin is called.
 * The editor preview (and live-edit, which renders through it) and the
 * static generator both resolve through here — one batched call per
 * contributing plugin — and feed the same `createSiteLinkIndex`, so the
 * surfaces cannot disagree.
 *
 * Loud (CLAUDE.md §2): a failing plugin op, an ill-formed answer, an
 * answer for a page that was not asked about, and two plugins answering
 * for the same page all throw.
 *
 * #1269 — a plugin that declares what its answer is computed from
 * (`linkResolveReads`: its own tables, and the columns that matter) has
 * the answer kept per render scope, with the change-journal mark it was
 * read at, like the site view. A render asks the plugin only about pages
 * it has not answered for yet, and asks again from scratch after a
 * journaled change to those tables: a live row whose declared columns
 * changed, a pending row on the render's branch, or a Stage / undo /
 * takeover of a pending change. Without it every preview asked about
 * every page of the site, and international-site read its whole variant
 * table for each. With `pageColumns` declared too, a changed row re-asks
 * only the pages it names (`link-resolve-delta.ts`), not every page.
 */

import { linkResolvePageVariant } from "@caelo-cms/plugin-sdk";
import type { JournalFilter, JournalMark } from "@caelo-cms/query-api";
import type { LinkPageVariant } from "@caelo-cms/shared";
import { z } from "zod";
import { checkPluginJournalMark } from "./change-consumers.js";
import {
  hostInfra,
  isPluginDisabled,
  type LoadedPlugin,
  loadedPlugins,
  ownPass,
  type RenderScope,
  runPluginOperation,
} from "./dispatch.js";
import { readLinkResolveDelta } from "./link-resolve-delta.js";
import { reportPluginRenderFailure } from "./render-failures.js";
import { runRenderCall } from "./render-own-rows.js";
import { assertAnswerSize, chunkPageIds, type RenderPointCall } from "./render-points.js";

/**
 * #1729 — pages one link-resolve call is asked about. The answer grows with
 * its pages (at most about 330 bytes each: a page id, a 64-character
 * variant and a 200-character group), so a call of 10 000 pages stays
 * under its 4 MB cap; a 50 000-page site asks in five calls, and an editor
 * preview, which keeps the answers (#1269), asks only about what changed.
 */
export const LINK_RESOLVE_PAGES_PER_CALL = 10_000;

/** #1729 — the largest answer one link-resolve call returns, serialized. */
export const LINK_RESOLVE_ANSWER_MAX_BYTES = 4 * 1024 * 1024;

const LINK_RESOLVE_CALL: RenderPointCall = {
  point: "link-resolve",
  maxAnswerBytes: LINK_RESOLVE_ANSWER_MAX_BYTES,
};

const answerSchema = z.object({ pages: z.record(z.string(), z.unknown()) }).strict();

/** pageId → its variant and variant group. A missing page maps nothing. */
export type ResolvedLinkVariants = ReadonlyMap<string, LinkPageVariant>;

/** True when an active plugin answers the link-resolve point — callers
 *  skip the call entirely otherwise. */
export function hasLinkResolveContributors(): boolean {
  return contributors().length > 0;
}

/** A plugin's answers in one render scope (null: no opinion), valid as of `mark`. */
interface CachedAnswers {
  readonly mark: JournalMark;
  readonly answers: Map<string, LinkPageVariant | null>;
}

/** Per loaded plugin (a reload is a new one), per branch ("" = main). */
const cachedAnswers = new WeakMap<LoadedPlugin, Map<string, CachedAnswers>>();
/**
 * #1269 — the asks in flight per plugin and render scope. When several
 * renders find no kept answers for the same pages at once (a cold admin,
 * a flood of previews), each one asked the plugin about the whole site
 * itself: on the scale gate 25 previews asked international-site about
 * all 50,000 pages, each read of its variant table a few seconds on the
 * saturated database. Now the first one asks; the others wait for it and
 * then load through the kept answers.
 */
const asksInFlight = new Map<string, Promise<unknown>>();
/** Render scopes kept per plugin, least recently used dropped first. */
const MAX_CACHED_SCOPES = 16;

/**
 * The journal rows that change a plugin's answer in `branchId`'s scope:
 * its declared tables' live rows (an update only when it changed a
 * declared column), its pending rows on that branch, and the Stage /
 * undo / takeover of a pending change (header updates).
 */
export function linkResolveJournalFilter(
  plugin: LoadedPlugin,
  reads: NonNullable<LoadedPlugin["definition"]["linkResolveReads"]>,
  branchId: string | null,
): JournalFilter {
  return {
    kinds: ["plugin_storage", "plugin_row", "snapshot"],
    branchId,
    pluginIds: [plugin.pluginId],
    pluginTables: [...reads.tables],
    kindOps: { snapshot: ["update", "delete", "truncate"] },
    unscopedOps: ["update", "delete", "truncate"],
    branchOnlyKinds: ["plugin_row"],
    // The host's own columns change what a row means however the plugin
    // declared it: a storage delete is an UPDATE of caelo_deleted_at, and a
    // row's branch moves with caelo_chat_branch_id.
    // A page column always counts: a row that moves to another page changes
    // two pages' answers, whatever `columns` lists.
    ...(reads.columns
      ? {
          columns: {
            plugin_storage: [
              ...new Set([
                ...reads.columns,
                ...Object.values(reads.pageColumns ?? {}),
                ...HOST_VISIBILITY_COLUMNS,
              ]),
            ],
          },
        }
      : {}),
  };
}

/** Host-managed storage columns that make a row appear or disappear. */
const HOST_VISIBILITY_COLUMNS = ["caelo_deleted_at", "caelo_chat_branch_id"] as const;

/** Test seam: forget every kept answer. */
export function clearLinkResolveCache(): void {
  for (const lp of loadedPlugins.all()) cachedAnswers.delete(lp);
  asksInFlight.clear();
}

function contributors() {
  return loadedPlugins
    .all()
    .filter((lp) => !isPluginDisabled(lp.slug))
    .filter((lp) => typeof lp.definition.linkResolveOperation === "string")
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Ask every contributing plugin for the page-variant partition.
 *
 * @param pageIds every page the render can link to (the link index's
 *   pages: the whole site in the render's scope, drafts included).
 */
export async function resolveLinkVariants(
  pageIds: ReadonlyArray<string>,
  scope: RenderScope,
  opts: {
    /**
     * #1269 — serve a plugin's kept answers (it declares `linkResolveReads`)
     * when nothing they derive from changed. Checks the change journal on
     * its own connection, so pass it only with no transaction held — the
     * editor preview, which asks about the whole site on every render.
     */
    readonly keep?: boolean;
  } = {},
): Promise<ResolvedLinkVariants> {
  const out = new Map<string, LinkPageVariant>();
  if (pageIds.length === 0) return out;
  const plugins = contributors();
  if (plugins.length === 0) return out;
  const answeredBy = new Map<string, string>();

  for (const lp of plugins) {
    const answers = await answersOf(lp, pageIds, scope, opts.keep === true, false);
    if (answers === null) continue; // reported as a render failure (#1087)
    // Each page once: a repeated id is one page, not a second contributor.
    for (const pageId of new Set(pageIds)) {
      const answer = answers.get(pageId);
      if (!answer) continue;
      const other = answeredBy.get(pageId);
      if (other !== undefined) {
        // Two partitions of one page cannot both decide where its links
        // go; whichever won would silently override the other.
        throw new Error(
          `link-resolve: page ${pageId} is placed in a variant by both "${other}" and "${lp.slug}". A page can have at most one link resolver.`,
        );
      }
      answeredBy.set(pageId, lp.slug);
      out.set(pageId, answer);
    }
  }
  return out;
}

/**
 * One plugin's answers for `pageIds` (null: it failed and the render goes
 * on without it, reported). `waited` once it waited for another render's
 * ask of the same plugin and scope.
 */
async function answersOf(
  lp: LoadedPlugin,
  pageIds: ReadonlyArray<string>,
  scope: RenderScope,
  keep: boolean,
  waited: boolean,
): Promise<Map<string, LinkPageVariant | null> | null> {
  const operationName = lp.definition.linkResolveOperation as string;
  const reads = keep ? lp.definition.linkResolveReads : undefined;
  const scopeKey = scope.chatBranchId ?? "";
  let kept: CachedAnswers | null = null;
  let toAsk: readonly string[] = pageIds;
  if (reads) {
    const scopes = cachedAnswers.get(lp) ?? new Map<string, CachedAnswers>();
    cachedAnswers.set(lp, scopes);
    const hit = scopes.get(scopeKey);
    const infra = hostInfra();
    // Taken before the plugin reads, so a change committing meanwhile
    // is unseen by the mark and invalidates once.
    const filter = linkResolveJournalFilter(lp, reads, scope.chatBranchId ?? null);
    const { fresh, mark } = await checkPluginJournalMark(
      infra.adapter,
      infra.registry,
      hit?.mark ?? null,
      filter,
    );
    let answers = new Map<string, LinkPageVariant | null>();
    if (hit && fresh) answers = hit.answers;
    else if (hit && reads.pageColumns) {
      // Carry the kept answers forward: drop only the pages a changed row
      // names; those are asked again below with the pages never asked.
      const delta = await readLinkResolveDelta(infra.adapter, infra.registry, {
        pluginId: lp.pluginId,
        schema: `plugin_${lp.slug.replace(/-/g, "_")}`,
        pageColumns: reads.pageColumns,
        from: hit.mark,
        to: mark,
        filter,
      });
      if ("pages" in delta) {
        answers = new Map(hit.answers);
        for (const id of delta.pages) answers.delete(id);
      } else {
        // One line per whole re-ask, with why: the scale gate counts them.
        console.info(`[link-resolve] ${lp.slug} asked about every page again: ${delta.whole}`);
      }
    }
    kept = { mark, answers };
    toAsk = pageIds.filter((id) => !kept?.answers.has(id));
  }
  // A refill that is kept must be read after its mark: the pass's memo
  // (an editor preview's `renderId`, a build's `buildPassId`) may hold the
  // plugin's rows from an earlier hook of this pass, read before the mark
  // — so a kept read gets a pass of its own, of the same kind.
  const askScope = kept ? ownPass(scope) : scope;
  const flightKey = `${lp.pluginId}:${scopeKey}`;
  const running = kept && toAsk.length > 0 ? asksInFlight.get(flightKey) : undefined;
  if (running && !waited) {
    // Another render is asking this plugin in the same scope: wait for it,
    // then load through the kept answers like any render (its own journal
    // check, and only what is still unanswered).
    await running.catch(() => undefined);
    return answersOf(lp, pageIds, scope, keep, true);
  }
  const ask =
    toAsk.length > 0 ? askPlugin(lp, operationName, toAsk, askScope) : Promise.resolve({});
  if (kept && !kept.mark.dirty && toAsk.length > 0 && !running) asksInFlight.set(flightKey, ask);
  let fromPlugin: Record<string, unknown> | null;
  try {
    fromPlugin = await ask;
  } finally {
    // The answers are kept below before a waiter resumes: both run after
    // this await, the keeping first (a waiter's continuation is queued behind it).
    if (asksInFlight.get(flightKey) === ask) asksInFlight.delete(flightKey);
  }
  if (fromPlugin === null) return null;
  const askedNow = new Set(toAsk);
  const answers = new Map<string, LinkPageVariant | null>(kept?.answers ?? []);
  for (const id of toAsk) answers.set(id, null);
  for (const [pageId, raw] of Object.entries(fromPlugin)) {
    if (!askedNow.has(pageId)) {
      throw new Error(
        `link-resolve: plugin "${lp.slug}" answered for page ${pageId}, which is not part of this render`,
      );
    }
    const parsed = linkResolvePageVariant.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `link-resolve: plugin "${lp.slug}" returned an invalid answer for page ${pageId}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    answers.set(pageId, { variant: parsed.data.variant, group: parsed.data.group });
  }
  if (kept && !kept.mark.dirty) {
    const scopes = cachedAnswers.get(lp) as Map<string, CachedAnswers>;
    scopes.delete(scopeKey);
    scopes.set(scopeKey, { mark: kept.mark, answers });
    while (scopes.size > MAX_CACHED_SCOPES) {
      const oldest = scopes.keys().next().value;
      if (oldest === undefined) break;
      scopes.delete(oldest);
    }
  }
  return answers;
}

/**
 * The plugin's link-resolve answers for `pageIds`, one call per chunk of
 * pages (render-points.ts): its raw answers by page, or null when a call
 * failed and the render goes on without it (reported, #1087). Any other
 * failure throws, and so does an answer for a page its call was not asked
 * about.
 */
async function askPlugin(
  lp: LoadedPlugin,
  operationName: string,
  pageIds: readonly string[],
  scope: RenderScope,
): Promise<Record<string, unknown> | null> {
  const label = `link-resolve: ${lp.slug}.${operationName}`;
  const pages: Record<string, unknown> = {};
  for (const chunk of chunkPageIds(pageIds, { maxIds: LINK_RESOLVE_PAGES_PER_CALL })) {
    // #1880 — under the point's declared reads, when it declares them. Its
    // answer is part of every page's face, which a Stage compares for every
    // page: nothing of it is recorded page by page.
    const r = await runRenderCall(
      lp,
      "linkResolve",
      chunk,
      scope,
      (call) =>
        runPluginOperation({
          invocation: call.invocation,
          pluginSlug: lp.slug,
          operationName,
          args: { pageIds: chunk, ...call.args },
          maxAnswerBytes: LINK_RESOLVE_ANSWER_MAX_BYTES,
        }),
      { callArgs: { pageIds: chunk } },
    );
    if (!r.ok) {
      const reason = `${label} failed: ${r.error.kind}: ${r.error.message}`;
      // #1087 — a preview renders without this plugin's partition (links
      // then resolve as on a single-variant site) and flags it.
      if (reportPluginRenderFailure(scope, { slug: lp.slug, point: "link-resolve", reason })) {
        return null;
      }
      throw new Error(reason);
    }
    // A shipped plugin answers in-process: held to the cap a sandboxed
    // answer meets while its parts arrive.
    assertAnswerSize(LINK_RESOLVE_CALL, label, r.value);
    const parsed = answerSchema.safeParse(r.value);
    if (!parsed.success) {
      throw new Error(
        `${label}: expected { pages: Record<pageId, { variant, group }> }: ${parsed.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ")}`,
      );
    }
    const asked = new Set(chunk);
    for (const [pageId, answer] of Object.entries(parsed.data.pages)) {
      if (!asked.has(pageId)) {
        throw new Error(
          `link-resolve: plugin "${lp.slug}" answered for page ${pageId}, which is not part of this render`,
        );
      }
      pages[pageId] = answer;
    }
  }
  return pages;
}
