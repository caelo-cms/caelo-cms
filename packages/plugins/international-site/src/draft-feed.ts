// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — international-site's derived state, kept current from
 * the draft feed: which language versions are out of date, which
 * translations of shared content are, and the statuses of the list
 * translations. It used to be a change consumer of its own that read the
 * content of every change from core (#397, #1267, #1269); the draft feed
 * now hands that content over, read once for every plugin of a batch, and
 * this handler reads no core content at all (the host refuses `ctx.cms`).
 * What it reads is its own rows, in bulk: the chrome variants, a target's
 * list translations, the languages of the pages an instance is on.
 *
 * The subscriptions (index.ts) follow main only: a chat's change counts
 * when its Stage lands it, which is when a translation goes out of date.
 *
 * - **Page staleness.** A source page comes when it changed or a content
 *   instance it shows changed (`reason` `changed`, `shows`), with its
 *   content, its group's variant rows, and the other pages of its group
 *   (`group`): each up-to-date version whose `source_hash` no longer
 *   matches the source's fingerprint is flagged, except a version that only
 *   lacks the source's first meta description (it has its own) or was made
 *   before page properties joined the fingerprint and has them translated
 *   (page-translation.ts). A change is compared exactly; a full pass
 *   compares as a rebuild does (a backfilled fingerprint is a basis).
 * - **Chrome staleness.** Any changed module or instance re-checks the
 *   site's layout chrome (a run input: every placement, so a removed module
 *   that shifts the others is seen) and the instances of the call.
 * - **List translations.** The lists of the call and its instances (those
 *   that changed, whose module's fields changed, or that are on a page
 *   whose placements or language changed) are reconciled, and the texts
 *   other plugins offer (a run input) on every call (list-reconcile.ts).
 *   Orphaned rows whose removal a production build made live are collected
 *   once per such build: their targets come through `needs`.
 *
 * A change of the site's languages or a removed language version reaches
 * every target: the answer asks for a full pass of the draft, which walks
 * every page, instance and list on main (a list or page type change starts
 * one by itself). The pass's last call re-checks the layout chrome and the
 * plugin texts.
 */

import type {
  ContentFeedAnswer,
  ContentFeedDraftArgs,
  ContentFeedDraftItem,
  ContentFeedDraftList,
  ContentFeedDraftPage,
  ContentFeedListEntry,
  ContentFeedRow,
  ContentFeedSharedContent,
  ListResolveSource,
  ListTypeDef,
  PageTypeDef,
  PluginAdminQuery,
} from "@caelo-cms/plugin-sdk";
import {
  type ChromeTarget,
  instanceChromeTarget,
  layoutChromeTargets,
  markChromeStale,
} from "./chrome-ops.js";
import type { LocaleRow, PageVariantRow } from "./index.js";
import {
  collectLiveOrphans,
  type ListDeps,
  liveOrphanTargets,
  type ReconcileSources,
  reconcileListTranslations,
} from "./list-reconcile.js";
import type { SourceList } from "./list-translation.js";
import type { InstanceInfo, ModuleInfo } from "./list-translation-ops.js";
import {
  adoptedAfterSourceMetaFill,
  type PageSource,
  pageSourceFingerprint,
  pageSourceOfDraft,
  propertiesStillCopies,
} from "./page-translation.js";

/**
 * #1267 — prefix of a `source_hash` the backfill adopted (the source's
 * content when the backfill ran) rather than one a translation recorded.
 * The backfill cannot know whether a change committed just before it read
 * the source was already delivered, so a variant carrying one is flagged by
 * any change to its source; a full pass compares the fingerprint, so an
 * unchanged source stays up to date.
 */
export const BACKFILLED_HASH = "backfill:";

/** The fingerprint a stored `source_hash` holds, without the backfill prefix. */
export function storedFingerprint(hash: string | null): string | null {
  if (hash === null) return null;
  return hash.startsWith(BACKFILLED_HASH) ? hash.slice(BACKFILLED_HASH.length) : hash;
}

/** Variants one write flags at most (the storage's `updateMany` ceiling). */
const WRITE_BATCH = 1000;

/** What a draft call is judged with: the plugin's storage and the run's inputs. */
interface DraftRun {
  readonly q: PluginAdminQuery;
  readonly list: ListDeps;
  readonly pageTypes: ReadonlyMap<string, PageTypeDef>;
  readonly liveAt: string | null;
  readonly pluginSources: readonly ListResolveSource[];
}

/** The run's inputs as the handler works with them. */
function runOf(q: PluginAdminQuery, args: ContentFeedDraftArgs): DraftRun {
  const locales = new Map(
    ((args.run.ownTables.locales ?? []) as unknown as LocaleRow[]).map((l) => [l.code, l]),
  );
  const listTypes = new Map(
    ((args.run.listTypes ?? []) as unknown as { slug: string; definition: ListTypeDef }[]).map(
      (t) => [t.slug, t.definition],
    ),
  );
  const pageTypes = new Map(
    ((args.run.pageTypes ?? []) as unknown as PageTypeDef[]).map((t) => [t.slug, t]),
  );
  return {
    q,
    list: { q, locales, listTypes },
    pageTypes,
    liveAt: args.run.liveBuild?.startedAt ?? null,
    pluginSources: (args.run.pluginTexts?.sources ?? []) as unknown as ListResolveSource[],
  };
}

/**
 * The draft feed's call: keeps the plugin's derived state current (see the
 * header). Reads its own rows; reads no core content.
 *
 * @returns the answer: a full pass asked for, or the targets of orphaned
 *   rows to collect (`needs`); nothing otherwise (it writes its rows itself).
 */
export async function judgeDraftChanges(
  q: PluginAdminQuery,
  args: ContentFeedDraftArgs,
): Promise<ContentFeedAnswer | undefined> {
  const run = runOf(q, args);
  const inPass = args.pass !== null;
  // The languages, or a version gone: every target's source changed.
  if (
    !inPass &&
    args.ownRowChanges.some(
      (c) => c.table === "locales" || (c.table === "page_variants" && c.row === null),
    )
  )
    return { requestFullPass: true };
  if (args.more) {
    // The second half of a collection: the targets the first half named.
    if (run.liveAt !== null)
      await collectLiveOrphans(
        run.list,
        run.liveAt,
        {
          lists: new Set(args.more.lists.map((l) => l.id)),
          instances: new Set(args.more.sharedContent.map((i) => i.id)),
        },
        sourcesOf(args.more.lists, args.more.sharedContent, run.pluginSources),
      );
    return undefined;
  }
  if (args.final) {
    // A pass's end: what no chunk carries.
    await markChromeStale(q, layoutChromeTargets(args.run.layoutPlacements ?? []));
    await reconcileListTranslations(
      run.list,
      run.liveAt,
      { lists: new Set(), instances: new Set() },
      sourcesOf([], [], run.pluginSources),
    );
    await supersedeSourceHashBackfill(q);
    return undefined;
  }
  await markPagesStale(run, args.pages, inPass);
  await markChromeStale(q, chromeTargetsOf(args));
  // A pass walks every list and instance; the texts of other plugins come
  // at its end.
  await reconcileListTranslations(
    run.list,
    run.liveAt,
    {
      lists: new Set(args.lists.map((l) => l.id)),
      instances: new Set(args.sharedContent.map((i) => i.id)),
    },
    sourcesOf(args.lists, args.sharedContent, inPass ? [] : run.pluginSources),
  );
  if (inPass) return undefined;
  const orphans = await liveOrphanTargets(run.list, run.liveAt);
  if (orphans === null) return undefined;
  if (orphans.lists.length + orphans.instances.length === 0) {
    // Only plugin texts: their sources are a run input, nothing to ask.
    await collectLiveOrphans(
      run.list,
      run.liveAt as string,
      { lists: new Set(), instances: new Set() },
      sourcesOf([], [], run.pluginSources),
    );
    return undefined;
  }
  return { needs: { lists: orphans.lists, sharedContent: orphans.instances } };
}

/**
 * The chrome targets a call re-checks: the site's layout chrome whenever a
 * module or an instance changed (its own content or its module's fields),
 * and every instance of the call that is shared content.
 */
function chromeTargetsOf(args: ContentFeedDraftArgs): ChromeTarget[] {
  const touched =
    args.modules.length > 0 ||
    args.sharedContent.some((i) => i.reason === "changed" || i.reason === "module");
  const targets = touched ? layoutChromeTargets(args.run.layoutPlacements ?? []) : [];
  for (const item of args.sharedContent) {
    const target = instanceChromeTarget(item.content ? { ...item.content, id: item.id } : null);
    if (target) targets.push(target);
  }
  return targets;
}

/** A list entry as the reconcile reads it. */
function entryOf(e: ContentFeedListEntry): SourceList["items"][number] {
  return {
    id: e.id ?? "",
    node: e.node,
    values: e.values,
    ...(e.children.length > 0 ? { children: e.children.map(entryOf) } : {}),
  };
}

/** The reconcile's sources from the lists and instances of a call (gone ones absent). */
function sourcesOf(
  lists: readonly ContentFeedDraftItem<ContentFeedDraftList>[],
  instances: readonly ContentFeedDraftItem<ContentFeedSharedContent>[],
  pluginSources: readonly ListResolveSource[],
): ReconcileSources {
  const modules = new Map<string, ModuleInfo>();
  const infos: InstanceInfo[] = [];
  const pagesOfInstance = new Map<string, readonly string[]>();
  for (const item of instances) {
    const c = item.content;
    if (!c?.module) continue;
    modules.set(c.module.id, {
      id: c.module.id,
      displayName: c.module.displayName,
      fields: [...c.module.fields],
    });
    infos.push({
      id: item.id,
      moduleId: c.moduleId,
      moduleDisplayName: c.module.displayName,
      slug: c.slug ?? null,
      displayName: c.displayName ?? null,
      values: (c.values ?? {}) as Record<string, unknown>,
    });
    pagesOfInstance.set(item.id, c.shownOn ?? []);
  }
  return {
    lists: lists.flatMap((l) =>
      l.content
        ? [
            {
              id: l.id,
              slug: l.content.slug,
              name: l.content.name,
              type: l.content.type,
              items: l.content.items.map(entryOf),
            },
          ]
        : [],
    ),
    instances: infos,
    modules: [...modules.values()],
    pagesOfInstance,
    pluginSources,
  };
}

/** How a stored fingerprint is compared with the source's now. */
type Matches = (stored: string | null, hash: string) => boolean;

/** A change: exactly (a backfilled hash is no basis for a delivered change, BACKFILLED_HASH). */
const exactly: Matches = (stored, hash) => stored === hash;
/** A full pass: as a rebuild compares (the fingerprint a backfill adopted counts). */
const asRebuilt: Matches = (stored, hash) => storedFingerprint(stored) === hash;

/**
 * Flags the up-to-date versions of the call's source pages whose source no
 * longer matches the fingerprint they were made from (see the header).
 * A page that only came with its group is no change of its source, except
 * in a full pass, which judges every source page.
 */
async function markPagesStale(
  run: DraftRun,
  pages: readonly ContentFeedDraftItem<ContentFeedDraftPage>[],
  inPass: boolean,
): Promise<void> {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const stale: string[] = [];
  for (const item of pages) {
    // A deleted source (a soft delete keeps the linkage) is no basis: its
    // versions stay as they are.
    if (!item.content) continue;
    if (!inPass && item.reason === "group") continue;
    const rows = (item.ownRows.page_variants ?? []) as unknown as PageVariantRow[];
    const own = rows.find((r) => r.page_id === item.id);
    if (own?.translation_status !== "source") continue;
    const versions = rows.filter(
      (r) => r.group_id === own.group_id && r.translation_status === "up_to_date",
    );
    if (versions.length === 0) continue;
    const content = pageSourceOfDraft(item.content, run.list.listTypes, run.pageTypes);
    const now = { hash: await pageSourceFingerprint(content), content };
    for (const version of versions) {
      const verdict = await judgeVersion(
        version,
        now,
        inPass ? asRebuilt : exactly,
        byId.get(version.page_id),
      );
      if (verdict === "stale") stale.push(version.id);
      else if (verdict !== "same") await run.q.update("page_variants", version.id, verdict);
    }
  }
  for (let i = 0; i < stale.length; i += WRITE_BATCH)
    await run.q.updateMany("page_variants", stale.slice(i, i + WRITE_BATCH), {
      translation_status: "needs_update",
    });
}

/**
 * Whether the up-to-date version stays up to date against its source now:
 * an unchanged source (`same`); one that only gained a meta description the
 * version has its own of, or properties the version translated before they
 * joined the fingerprint (the new fingerprint to store); or `stale`.
 *
 * @param page the version's page with its content and its rows of
 *   `page_prop_translations` (it came with its group); absent when gone.
 */
async function judgeVersion(
  version: PageVariantRow,
  now: { readonly hash: string; readonly content: PageSource },
  matches: Matches,
  page: ContentFeedDraftItem<ContentFeedDraftPage> | undefined,
): Promise<"same" | "stale" | { source_hash: string }> {
  if (matches(version.source_hash, now.hash)) return "same";
  const adopted = await adoptedAfterSourceMetaFill({
    storedHash: version.source_hash,
    source: now.content,
    variantMetaDescription: page?.content?.seo?.metaDescription ?? "",
  });
  if (adopted !== null) return { source_hash: adopted };
  // #1819 — page properties joined the page's fingerprint. A version made
  // before carries a fingerprint without them; it stays up to date unless a
  // property still shows the source's copy.
  if (Object.keys(now.content.properties ?? {}).length === 0) return "stale";
  const withoutProperties = await pageSourceFingerprint({ ...now.content, properties: {} });
  if (!matches(version.source_hash, withoutProperties)) return "stale";
  const copies = propertiesStillCopies(
    {
      properties: (page?.content?.properties ?? {}) as Readonly<Record<string, unknown>>,
      stored: (page?.ownRows.page_prop_translations ?? []) as unknown as readonly {
        field: string;
        value: string | null;
        source_hash: string | null;
      }[],
    },
    now.content,
  );
  return copies ? "stale" : { source_hash: now.hash };
}

/** `settings` key recording that the source-hash backfill ran (index.ts). */
export const SOURCE_HASH_BACKFILL_KEY = "source_hash_backfill";

/** `settings` key holding where an unfinished backfill stopped. */
export const SOURCE_HASH_BACKFILL_PROGRESS_KEY = "source_hash_backfill_progress";

/** A settings row. */
interface SettingRow extends ContentFeedRow {
  readonly id: string;
}

/**
 * A finished full pass leaves the backfill nothing to do: it compared every
 * up-to-date version with its source (one without a fingerprint is
 * flagged) and re-derived the chrome and list statuses. Record the backfill
 * as done, so the worker does not repeat that work after it.
 */
export async function supersedeSourceHashBackfill(q: PluginAdminQuery): Promise<void> {
  const progress = (await q.list("settings", {
    key: SOURCE_HASH_BACKFILL_PROGRESS_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  if (progress[0]) await q.delete("settings", progress[0].id);
  const done = (await q.list("settings", {
    key: SOURCE_HASH_BACKFILL_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  if (!done[0]) {
    await q.insert("settings", {
      key: SOURCE_HASH_BACKFILL_KEY,
      value: { supersededBy: "pass" },
    });
  }
}
