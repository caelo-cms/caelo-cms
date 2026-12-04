// SPDX-License-Identifier: MPL-2.0

/**
 * #1269 — the list translations' statuses, reconciled for what a batch of
 * changes names instead of for the whole site; #1843 — from what the draft
 * feed hands over, without a read of core content.
 *
 * A stored translation belongs to exactly one TARGET, which its address
 * names:
 *
 *   list/<listId>/…          → `list:<listId>`         (a shared list)
 *   instance/<ciId>/…        → `instance:<ciId>`       (an instance's local lists)
 *   source/<name>/…          → `source:<name>`         (a plugin's texts, #1323)
 *
 * and its status depends only on that target's source. So reconciling the
 * targets a batch changed, with their stored rows, gives exactly what a
 * reconcile of the whole site gives for them; the other targets' rows are
 * untouched by the batch and stay as they were. Value rows carry their
 * target in a column (`target`) so a target's rows are read without
 * knowing which addresses it once had — a removed entry's row is found and
 * orphaned.
 *
 * Which targets a draft-feed call names (./draft-feed.ts): its lists, and
 * its content instances — those that changed, those whose module's fields
 * changed, and those on a page whose placements or language changed (the
 * feed brings each, with its module and the pages it shows on). Plugin
 * texts are part of every reconcile (another plugin's storage sends this
 * plugin no changes; they are few, and a run input). A change of the
 * site's languages, a removed page variant and a list type change reach
 * every target: those ask for a full pass of the draft feed, which
 * reconciles every list and instance chunk by chunk.
 *
 * Page properties of language versions are the pages' own fields since
 * #1819 (./field-writes.ts); the rows `page_prop_translations` still holds
 * from before are left alone here — no reconcile orphans or collects them
 * before ./page-prop-move.ts has moved them into their pages.
 *
 * An instance shown in no other language keeps its rows (collectSources):
 * a removed placement names no instance, so only a removed instance, field
 * or entry orphans a row — each of which names its target.
 *
 * Garbage collection of orphaned rows waits for a production build that
 * started after the removal; it runs once per such build
 * ({@link liveOrphanTargets}, {@link collectLiveOrphans}): the orphaned
 * rows are read by status, their targets come through the feed's `needs`
 * and are reconciled first (an entry restored since keeps its rows).
 */

import type { ListResolveSource, ListTypeDef, PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import type { LocaleRow, PageVariantRow } from "./index.js";
import {
  collectSources,
  type ListSourceSnapshot,
  type ReconcileRow,
  reconcile,
  type SourceList,
  targetOfAddress,
} from "./list-translation.js";
import {
  type InstanceInfo,
  localListSources,
  type ModuleInfo,
  type TermTranslationRow,
  type ValueTranslationRow,
} from "./list-translation-ops.js";
import { chunked, listAll, listWhereAnyOf } from "./store-reads.js";

/** The targets one reconcile covers. */
export interface ReconcileScope {
  readonly lists: ReadonlySet<string>;
  readonly instances: ReadonlySet<string>;
}

/** Settings key: the production build whose removals were last collected. */
export const ORPHANS_COLLECTED_KEY = "list_orphans_collected_for";

/** What a reconcile needs of the plugin: its storage, the languages and the list types. */
export interface ListDeps {
  readonly q: PluginAdminQuery;
  /** The site's languages (code → row). */
  readonly locales: ReadonlyMap<string, LocaleRow>;
  /** The site's list types by slug. */
  readonly listTypes: ReadonlyMap<string, ListTypeDef>;
}

/**
 * The source of a reconcile's targets, as the draft feed hands it over:
 * the scope's lists and instances that exist (one that is gone is simply
 * absent, and its rows are orphaned), their modules, the pages each
 * instance shows on, and the texts other plugins offer.
 */
export interface ReconcileSources {
  readonly lists: readonly SourceList[];
  readonly instances: readonly InstanceInfo[];
  readonly modules: readonly ModuleInfo[];
  readonly pagesOfInstance: ReadonlyMap<string, readonly string[]>;
  readonly pluginSources: readonly ListResolveSource[];
}

/** What a reconcile compares: the source of its targets and their stored rows. */
interface ReconcileInput {
  readonly snapshot: ListSourceSnapshot;
  readonly values: readonly ValueTranslationRow[];
  readonly terms: readonly TermTranslationRow[];
}

/**
 * Give value rows written without a target (before #1269, or by the
 * previous release during a roll) their target. One read that is empty
 * once they are filled; one write per target.
 */
async function fillValueTargets(deps: ListDeps): Promise<void> {
  const rows = (await listAll(deps.q, "list_value_translations", {
    target: null,
  })) as unknown as ValueTranslationRow[];
  const byTarget = new Map<string, string[]>();
  for (const r of rows) {
    const t = targetOfAddress(r.address);
    byTarget.set(t, [...(byTarget.get(t) ?? []), r.id]);
  }
  for (const [target, ids] of byTarget) {
    for (const part of chunked(ids)) {
      await deps.q.updateMany("list_value_translations", part, { target });
    }
  }
}

/** The source of `scope`'s targets and their stored rows. */
async function loadReconcileInput(
  deps: ListDeps,
  scope: ReconcileScope,
  sources: ReconcileSources,
): Promise<ReconcileInput> {
  const { q } = deps;
  const def = [...deps.locales.values()].find((l) => l.is_default) ?? null;
  const defaultCode = def?.code ?? null;
  const nonDefault = [...deps.locales.values()].filter((l) => !l.is_default).map((l) => l.code);
  const listTypes = deps.listTypes;
  const lists = sources.lists.filter((l) => listTypes.has(l.type) && scope.lists.has(l.id));
  const instances = sources.instances.filter((ci) => scope.instances.has(ci.id));

  // Local lists: the languages of the pages each instance is on.
  const instancePages = [
    ...new Set(instances.flatMap((ci) => sources.pagesOfInstance.get(ci.id) ?? [])),
  ];
  const localeByPage = new Map(
    (
      (await listWhereAnyOf(
        q,
        "page_variants",
        "page_id",
        instancePages,
      )) as unknown as PageVariantRow[]
    )
      .filter((v) => deps.locales.has(v.locale_code))
      .map((v) => [v.page_id, v.locale_code]),
  );
  const sourceInstances = localListSources({
    instances,
    modules: sources.modules,
    pagesOfInstance: sources.pagesOfInstance,
    localeOfPage: (pageId) => localeByPage.get(pageId) ?? defaultCode,
    defaultCode,
    nonDefault,
  });

  const snapshot = collectSources({
    listTypes,
    lists,
    instances: sourceInstances,
    pluginSources: sources.pluginSources,
  });

  // The stored rows of exactly these targets.
  await fillValueTargets(deps);
  const valueTargets = [
    ...[...scope.lists].map((id) => `list:${id}`),
    ...[...scope.instances].map((id) => `instance:${id}`),
    ...sources.pluginSources.map((s) => `source:${s.name}`),
  ];
  const [values, terms] = (await Promise.all([
    listWhereAnyOf(q, "list_value_translations", "target", valueTargets),
    listWhereAnyOf(q, "term_translations", "list_id", [...scope.lists]),
  ])) as unknown as [ValueTranslationRow[], TermTranslationRow[]];
  return { snapshot, values, terms };
}

/** A stored timestamp as an ISO string (the store may hand back a Date). */
function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** What one reconcile of a scope did; `touched` = every row it updated or deleted. */
export interface ReconcileOutcome {
  readonly updated: number;
  readonly inserted: number;
  readonly collected: number;
  readonly touched: ReadonlySet<string>;
}

/**
 * Persist the statuses the source implies for the targets of `scope`
 * (added → `missing` rows, changed → `needs_update`, gone → `orphaned`,
 * back → restored). A row orphaned before a production build that already
 * succeeded is deleted at once (its removal is live).
 *
 * @param lastLiveAt start of the newest succeeded production build, or null.
 * @returns how many rows changed.
 */
export async function reconcileListTranslations(
  deps: ListDeps,
  lastLiveAt: string | null,
  scope: ReconcileScope,
  sources: ReconcileSources,
): Promise<ReconcileOutcome> {
  const input = await loadReconcileInput(deps, scope, sources);
  const locales = [...deps.locales.values()].filter((l) => !l.is_default).map((l) => l.code);
  const rows: (ReconcileRow & { table: string })[] = [
    ...input.values.map((r) => ({
      table: "list_value_translations",
      id: r.id,
      locale: r.locale_code,
      address: r.address,
      hasValue: r.value !== null,
      hash: r.source_hash,
      status: r.status,
      orphanedAt: iso(r.orphaned_at),
    })),
    ...input.terms.map((r) => ({
      table: "term_translations",
      id: r.id,
      locale: r.locale_code,
      address: `list/${r.list_id}/item/${r.item_id}/name`,
      hasValue: r.name !== null && r.slug !== null,
      hash: r.source_hash,
      status: r.status,
      orphanedAt: iso(r.orphaned_at),
    })),
  ];
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const plan = reconcile(input.snapshot, locales, rows, new Date().toISOString());
  const liveAt = lastLiveAt === null ? null : Date.parse(lastLiveAt);
  let collected = 0;
  let updatedCount = 0;
  for (const u of plan.updates) {
    const row = rowById.get(u.id) as ReconcileRow & { table: string };
    // Removed AND live: the removal reached production after it happened.
    const orphanedAt = u.orphanedAt ?? row.orphanedAt;
    if (u.status === "orphaned" && isLive(liveAt, orphanedAt)) {
      await deps.q.delete(row.table, u.id);
      collected += 1;
      continue;
    }
    await deps.q.update(row.table, u.id, { status: u.status, orphaned_at: u.orphanedAt });
    updatedCount += 1;
  }
  // #1659 — a placeholder only where the key has no main row: never over a
  // translation written meanwhile. A chat's unstaged translation of the key
  // lands on this placeholder at its Stage instead of beside it. (Rows that
  // came to share a key before are left to the next write of the key, which
  // folds them under the key's lock with what it writes; until then every
  // read takes the same one, translation-rows.ts.)
  const missing = { source_hash: null, status: "missing", orphaned_at: null } as const;
  const placeholder = { ifExists: "keep" } as const;
  for (const ins of plan.inserts) {
    const u = ins.unit;
    if (u.store === "value") {
      await deps.q.upsert(
        "list_value_translations",
        { locale_code: ins.locale, address: u.address },
        { target: targetOfAddress(u.address), value: null, ...missing },
        placeholder,
      );
    } else if (u.store === "term" && u.term) {
      await deps.q.upsert(
        "term_translations",
        { locale_code: ins.locale, list_id: u.term.listId, item_id: u.term.itemId },
        { name: null, slug: null, ...missing },
        placeholder,
      );
    }
  }
  return {
    updated: updatedCount,
    inserted: plan.inserts.length,
    collected,
    touched: new Set(plan.updates.map((u) => u.id)),
  };
}

function isLive(liveAt: number | null, orphanedAt: string | null): boolean {
  return liveAt !== null && orphanedAt !== null && Date.parse(orphanedAt) < liveAt;
}

const TRANSLATION_TABLES = ["list_value_translations", "term_translations"];

/** Targets one collection reconciles at most: their sources come in one `needs` round. */
export const ORPHAN_TARGETS_PER_CALL = 200;

/** An orphaned row whose removal a production build has made live. */
interface LiveOrphan {
  readonly table: string;
  readonly row: Record<string, unknown> & { id: string };
  /** Its target's kind and id (`list`, `instance`, `source`). */
  readonly kind: string;
  readonly id: string;
}

/** The orphaned rows a production build has made live, read by status. */
async function liveOrphans(deps: ListDeps, liveAt: number): Promise<LiveOrphan[]> {
  const out: LiveOrphan[] = [];
  for (const table of TRANSLATION_TABLES) {
    for (const row of (await listAll(deps.q, table, { status: "orphaned" })) as unknown as (Record<
      string,
      unknown
    > & { id: string })[]) {
      if (!isLive(liveAt, iso(row.orphaned_at))) continue;
      if (table === "term_translations")
        out.push({ table, row, kind: "list", id: String(row.list_id) });
      else {
        const [kind, id] = targetOfAddress(String(row.address)).split(":") as [string, string];
        out.push({ table, row, kind, id });
      }
    }
  }
  return out;
}

/** The collection mark: the production build whose removals were last collected. */
async function orphansMark(
  deps: ListDeps,
): Promise<{ id: string; value: { liveAt?: string } | null } | undefined> {
  return (
    (await deps.q.list("settings", { key: ORPHANS_COLLECTED_KEY, limit: 1 })) as unknown as {
      id: string;
      value: { liveAt?: string } | null;
    }[]
  )[0];
}

async function setOrphansMark(deps: ListDeps, lastLiveAt: string): Promise<void> {
  const mark = await orphansMark(deps);
  const value = { liveAt: lastLiveAt };
  if (mark) await deps.q.update("settings", mark.id, { value });
  else await deps.q.insert("settings", { key: ORPHANS_COLLECTED_KEY, value });
}

/**
 * The first half of collecting orphaned rows: once per production build
 * that succeeded after the last collection, the lists and instances whose
 * orphaned rows that build made live (at most
 * {@link ORPHAN_TARGETS_PER_CALL}), to be named in the answer's `needs`.
 * Null when there is nothing to collect; a build with no such rows is
 * marked as collected here.
 */
export async function liveOrphanTargets(
  deps: ListDeps,
  lastLiveAt: string | null,
): Promise<{ lists: string[]; instances: string[]; sources: boolean } | null> {
  if (lastLiveAt === null) return null;
  if ((await orphansMark(deps))?.value?.liveAt === lastLiveAt) return null;
  const orphans = await liveOrphans(deps, Date.parse(lastLiveAt));
  if (orphans.length === 0) {
    await setOrphansMark(deps, lastLiveAt);
    return null;
  }
  const lists = new Set<string>();
  const instances = new Set<string>();
  let sources = false;
  for (const o of orphans) {
    if (o.kind === "source") sources = true;
    else if (lists.size + instances.size >= ORPHAN_TARGETS_PER_CALL) continue;
    else if (o.kind === "list") lists.add(o.id);
    else if (o.kind === "instance") instances.add(o.id);
  }
  return { lists: [...lists], instances: [...instances], sources };
}

/**
 * The second half: with the sources of the targets the first half named
 * (absent = gone), reconcile them first (an entry restored since keeps its
 * rows), then delete their orphaned rows the build made live. The build is
 * marked as collected once no such row is left; a larger collection goes
 * on with the next call.
 */
export async function collectLiveOrphans(
  deps: ListDeps,
  lastLiveAt: string,
  scope: ReconcileScope,
  sources: ReconcileSources,
): Promise<ReconcileOutcome> {
  const outcome = await reconcileListTranslations(deps, lastLiveAt, scope, sources);
  const handled = (o: LiveOrphan) =>
    o.kind === "source" ||
    (o.kind === "list" && scope.lists.has(o.id)) ||
    (o.kind === "instance" && scope.instances.has(o.id));
  let collected = outcome.collected;
  let left = 0;
  for (const o of await liveOrphans(deps, Date.parse(lastLiveAt))) {
    if (!handled(o)) {
      left += 1;
      continue;
    }
    // Restored, or already collected by the reconcile: nothing left to do.
    if (outcome.touched.has(o.row.id)) continue;
    await deps.q.delete(o.table, o.row.id);
    collected += 1;
  }
  if (left === 0) await setOrphansMark(deps, lastLiveAt);
  return { ...outcome, collected };
}
