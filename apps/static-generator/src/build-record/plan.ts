// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — which pages a Stage builds.
 *
 * The planner joins what changed since the last Stage with the build record
 * (`docs/dev/build-record.md`):
 *
 * 1. The keys the Stage's change consumer collected from the change journal
 *    (`stage_changed_keys`): a page's own rows, modules, content instances,
 *    lists, types, media, templates, layouts, plugin tables, the rows of
 *    plugins' declared sources by their keys (epic #1893).
 * 2. Every page's face compared with the one the record holds (`faces.ts`):
 *    a changed face names `entry:<page>`, its old and new language group and
 *    its old and new address.
 * 3. The facts the build takes over the whole site at once: which modules
 *    the withheld-module gate holds back, on how many pages each module sits.
 *
 * A page is built when it is new to the build, its face changed, its record
 * holds a changed key, one of its page sets holds a changed page before or
 * after the change, or it shows the run's start time. Every other page keeps
 * the files of the last build. Everything is built again — and the plan says
 * why — when there is no record, the site key changed (an input that reaches
 * every page), the change record was lost, a plugin changed data its render
 * points read, or a change names no key the record can follow.
 *
 * #1883 — a Stage that continues a stopped build plans every page by the
 * build that last built it (a {@link PlanPoint}): a key noted after that
 * build's mark, a fact that differs from the facts it saw, a face that
 * differs from the face it saw. A page of the last Stage that ended counts
 * as built by it. One rule, page by page: there is no list of what a
 * stopped build planned, and no mark or facts of a whole chain of builds.
 *
 * Pure but for the reader it is handed (`RecordReader`): the generator reads
 * the record from the database, the tests from memory.
 */

import {
  CATCH_ALL,
  CORE_OP_READS,
  type PageSetPredicate,
  type PageSetView,
  pageSetMatches,
  type ReadKey,
  readKey,
  type StoredSetFace,
  viewOfStoredFace,
} from "@caelo-cms/shared";

/** The record's state for the target (stage_build_state). */
export interface PlanBase {
  readonly runId: string;
  readonly siteKey: string;
  readonly siteKeyParts: Readonly<Record<string, string>>;
  /**
   * Per plugin id whose per-page render points answered in the build: its
   * slug, the own tables they read, and the core operations they called.
   */
  readonly pluginReads: Readonly<
    Record<
      string,
      {
        readonly slug: string;
        readonly tables: readonly string[];
        readonly coreOps: readonly string[];
      }
    >
  >;
  /**
   * Facts the build takes over the whole site, by the read key they reach:
   * a module's withheld-module verdict and placement count, a shared
   * content instance's placement count (what observers are told).
   */
  readonly keyFacts: Readonly<Record<ReadKey, string>>;
  /**
   * #1879 — the hash of each sitemap part the build shipped, by file: a
   * Stage keeps a part whose bytes it would write again.
   */
  readonly siteFiles: Readonly<Record<string, string>>;
}

/** One page of the record, as the planner needs it for every page. */
export interface RecordedPage {
  readonly faceDigest: string;
  readonly linkDigest: string;
  readonly built: boolean;
  /** #1883 — the run that wrote the row (whose build has the page's files). */
  readonly runId?: string;
  /**
   * #1883 — the {@link PlanPoint} of the build that last built the page
   * (an index into the plan's points; 0 when the plan has one).
   */
  readonly point?: number;
}

/** A page's face as the record keeps it: what the planner compares and page sets read. */
export interface SeenFace {
  readonly digest: string;
  readonly linkDigest: string;
  readonly setFace: StoredSetFace;
}

/**
 * #1883 — one build the pages a plan may keep were last built by: the last
 * Stage that ended, or a run of the stopped build this Stage continues.
 * Each page is planned against the build that last built it
 * (docs/dev/build-record.md, "Continuing a stopped build").
 */
export interface PlanPoint {
  /** Its run's place in the build this Stage continues; -1: the last Stage that ended. */
  readonly ordinal: number;
  /**
   * The changed-key mark that build planned from: a key last noted after it
   * reaches its pages. Null: every key the record still holds does (the last
   * Stage that ended: the keys it planned were cleared when it ended).
   */
  readonly mark: string | null;
  /** The facts that build saw ({@link PlanBase.keyFacts}). */
  readonly keyFacts: Readonly<Record<ReadKey, string>>;
  /**
   * Every page whose face now differs from the face that build saw, with
   * the face it saw (null: the page was not there).
   */
  readonly changedFaces: ReadonlyMap<string, SeenFace | null>;
}

/** Reads of the record beyond the per-page digests, each scoped to what the plan needs. */
export interface RecordReader {
  /** The stored set faces of `pageIds` (pages whose face changed). */
  setFaces(pageIds: readonly string[]): Promise<ReadonlyMap<string, StoredSetFace>>;
  /** The built pages whose record holds one of `keys`. */
  readersOf(keys: readonly ReadKey[]): Promise<ReadonlySet<string>>;
  /** The built pages that showed the run's start time. */
  clockPages(): Promise<ReadonlySet<string>>;
  /** Every built page with page sets, and its sets. */
  pageSetReaders(): Promise<ReadonlyMap<string, readonly PageSetPredicate[]>>;
}

/** What the build knows now, before it renders anything. */
export interface PlanNow {
  readonly siteKey: string;
  readonly siteKeyParts: Readonly<Record<string, string>>;
  /** Every live main-line page: its face and link digests and the part page sets read. */
  readonly faces: ReadonlyMap<
    string,
    { readonly digest: string; readonly linkDigest: string; readonly setFace: StoredSetFace }
  >;
  /** The pages this build ships (published). */
  readonly built: readonly string[];
  /** As {@link PlanBase.keyFacts}, now. */
  readonly keyFacts: Readonly<Record<ReadKey, string>>;
  /** Lists, list types and page types by id, with their slugs as they are now. */
  readonly lists: ReadonlyMap<string, { readonly slug: string; readonly typeSlug: string }>;
  readonly listTypeSlugs: ReadonlyMap<string, string>;
  readonly pageTypeSlugs: ReadonlyMap<string, string>;
  /** Media assets by id, with their slugs as they are now. */
  readonly mediaSlugs: ReadonlyMap<string, string>;
  /**
   * Whether page `pageId`, as it is now, sorts before the last page a cut
   * list showed (`window`): a page that does may move into it.
   */
  readonly sortsBefore: (
    window: Exclude<NonNullable<PageSetPredicate["window"]>, "paged">,
    pageId: string,
  ) => boolean;
}

/** A key the change consumer noted, with the number it was last noted under. */
export interface ChangedKey<K extends string = ReadKey> {
  readonly key: K;
  /** `stage_changed_keys.last_seq`: a build whose mark is below it did not see the change. */
  readonly last: string;
  /**
   * Epic #1893 — a change no journal row records, made as a run of this
   * build began (an import it stamped): the {@link PlanPoint.ordinal} of
   * that run. The builds that began from it on saw it; `last` is unused.
   */
  readonly byRun?: number;
}

/** What the change consumer collected since the record. */
export interface PlanChanges {
  /** The record's journal reading was lost (behind the horizon): nothing can be planned. */
  readonly rebuildPending: boolean;
  readonly keys: readonly ChangedKey[];
  /** Causes of changes the record cannot follow (`full:<cause>` keys). */
  readonly fullBuild: readonly ChangedKey<string>[];
}

/** Why everything is built: one sentence a person and the AI read. */
export type FullBuildCause = string;

/** The plan of one Stage. */
export type StagePlan =
  | { readonly kind: "full"; readonly cause: FullBuildCause }
  | {
      readonly kind: "incremental";
      /** Pages to build (a subset of `PlanNow.built`). */
      readonly render: ReadonlySet<string>;
      /** Built pages of the record no longer shipped: their files go. */
      readonly remove: ReadonlySet<string>;
      /** Pages whose face changed (new and removed pages included). */
      readonly changedFaces: ReadonlySet<string>;
      /** Why the built pages are built, counted per reason (the Stage reports it). */
      readonly reasons: Readonly<Record<PlanReason, number>>;
    };

/**
 * Why a page is in an incremental plan. `observers`: a kept page a
 * page-output observer needs again (generate.ts).
 */
export type PlanReason = "new" | "face" | "keys" | "pageSets" | "clock" | "observers";

/** The site key parts a person recognises, for the full-build cause. */
const SITE_KEY_PART_NAMES: Readonly<Record<string, string>> = {
  epoch: "Caelo changed how pages are rendered (a new render epoch)",
  release: "Caelo was updated (a new release builds every page once)",
  code: "the code that renders pages changed",
  target: "the staging target's address or URL style changed",
  settings:
    "a site setting every page shows changed (base URL, language, name, title template, Organization, feed, the public domains)",
  theme: "the theme or its fonts changed",
  plugins:
    "a plugin was activated, updated or newly approved, or its files, data lists or build data changed",
  media: "the media settings changed",
  pipeline: "the checks a Stage runs behind every page, or the form of its record, changed",
};

/**
 * The plan for a build (see the file header).
 *
 * @param force - a person's or the AI's "Build everything again", with its reason.
 * @param points - #1883 — the builds the record's pages were last built by
 *   ({@link RecordedPage.point}); without them, one: the base, with every
 *   face compared with the face its row holds.
 */
export async function planStage(args: {
  readonly force: string | null;
  readonly base: PlanBase | null;
  readonly recorded: ReadonlyMap<string, RecordedPage>;
  readonly now: PlanNow;
  readonly changes: PlanChanges;
  readonly reader: RecordReader;
  readonly points?: readonly PlanPoint[];
}): Promise<StagePlan> {
  const { base, now, changes, reader, recorded } = args;
  if (args.force !== null) return { kind: "full", cause: args.force };
  if (base === null) {
    return { kind: "full", cause: "there is no record of an earlier build to keep pages from" };
  }
  if (base.siteKey !== now.siteKey) {
    const parts = Object.keys({ ...base.siteKeyParts, ...now.siteKeyParts })
      .filter((p) => base.siteKeyParts[p] !== now.siteKeyParts[p])
      .sort();
    const named = parts.map((p) => SITE_KEY_PART_NAMES[p] ?? p);
    return { kind: "full", cause: named.length > 0 ? named.join("; ") : "the site key changed" };
  }
  if (changes.rebuildPending) {
    return {
      kind: "full",
      cause:
        "the record of what changed since the last Stage was lost (it was not read before the change journal was trimmed)",
    };
  }
  const points = args.points ?? [await pointOfRecord(base, recorded, now, reader)];
  // The builds that still own a page this plan may keep: only what they
  // did not see can reach a kept page.
  const owners = new Set<number>();
  for (const rec of recorded.values()) if (rec.built) owners.add(rec.point ?? 0);
  const unseen = (change: ChangedKey<string>, point: PlanPoint): boolean =>
    change.byRun !== undefined
      ? point.ordinal < change.byRun
      : point.mark === null || BigInt(change.last) > BigInt(point.mark);
  const unseenByAny = (change: ChangedKey<string>): boolean =>
    [...owners].some((i) => unseen(change, points[i] as PlanPoint));
  const fullCauses = changes.fullBuild.filter(unseenByAny).map((f) => f.key);
  if (fullCauses.length > 0)
    return { kind: "full", cause: [...new Set(fullCauses)].sort().join("; ") };
  const publicReads = publicTableReads(base);
  if (publicReads !== null) return { kind: "full", cause: publicReads };

  // What reaches the pages of each build: the keys noted after its mark,
  // the facts that moved since it, the faces that differ from what it saw.
  const keysOf = new Map<number, Set<ReadKey>>();
  for (const i of [...owners].sort((a, b) => a - b)) {
    const point = points[i] as PlanPoint;
    const keys = new Set<ReadKey>();
    for (const change of changes.keys) {
      if (!unseen(change, point)) continue;
      const key = change.key;
      const pluginHit = pluginTableHit(key, base);
      if (pluginHit !== null) return { kind: "full", cause: pluginHit };
      // A plugin table no render point read reaches the pages that recorded
      // it: those whose declared sources depend on the plugin's configuration.
      keys.add(key);
      expandKey(key, now, keys);
    }
    // A change of a kind reaches every reader of the whole kind.
    for (const key of [...keys]) {
      const all = CATCH_ALL_OF[splitKey(key)[0]];
      if (all !== undefined) keys.add(all);
    }
    // The facts the build takes over the whole site: a module whose verdict
    // or placement count moved reaches the pages that show it.
    for (const key of new Set([...Object.keys(point.keyFacts), ...Object.keys(now.keyFacts)])) {
      if (point.keyFacts[key] !== now.keyFacts[key]) keys.add(key);
    }
    // Faces that differ from the face the build saw.
    if (point.changedFaces.size > 0) keys.add(CATCH_ALL.pages);
    for (const [pageId, seen] of point.changedFaces) {
      const current = now.faces.get(pageId);
      keys.add(readKey.entry(pageId));
      // A link reads only the address, status, language and group.
      if (seen?.linkDigest !== current?.linkDigest) {
        keys.add(readKey.target(pageId));
        keys.add(CATCH_ALL.targets);
      }
      for (const face of [seen?.setFace, current?.setFace]) {
        if (face === undefined) continue;
        if (face.g !== null) keys.add(readKey.group(face.g));
        keys.add(readKey.path(face.path));
      }
    }
    keysOf.set(i, keys);
  }

  // A plugin whose page output asked core for data shows what that data
  // is on every page it answered for: a change to it builds every page, and
  // an operation of unknown reach counts as reading everything. A render
  // point that declares its reads (#1880) notes none of this: its pages
  // record what they read, key by key.
  const allKeys = new Set([...keysOf.values()].flatMap((k) => [...k]));
  if (allKeys.size > 0) {
    const hits = Object.values(base.pluginReads)
      .flatMap((r) =>
        r.coreOps
          .filter((op) => {
            const reads = CORE_OP_READS[op];
            return reads === undefined || reads.some((k) => allKeys.has(k));
          })
          .map((op) => ({ slug: r.slug, op })),
      )
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : a.op < b.op ? -1 : 1));
    if (hits.length > 0) {
      const bySlug = new Map<string, string[]>();
      for (const h of hits) bySlug.set(h.slug, [...(bySlug.get(h.slug) ?? []), h.op]);
      return {
        kind: "full",
        cause: [...bySlug]
          .map(
            ([slug, ops]) =>
              `the ${slug} plugin's page output reads site data that changed (through ${ops.join(", ")}), and a render point of it does not declare what it reads (renderOwnRows), so a Stage cannot tell which pages that data reaches`,
          )
          .join("; "),
      };
    }
  }

  const builtNow = new Set(now.built);
  const render = new Set<string>();
  const reasons: Record<PlanReason, number> = {
    new: 0,
    face: 0,
    keys: 0,
    pageSets: 0,
    clock: 0,
    observers: 0,
  };
  const add = (pageId: string, reason: PlanReason): void => {
    if (!builtNow.has(pageId) || render.has(pageId)) return;
    render.add(pageId);
    reasons[reason] += 1;
  };
  const pointOf = (pageId: string): number => recorded.get(pageId)?.point ?? 0;
  // A page's own face: its files show it as its row says.
  const changedFaces = new Set<string>();
  for (const [pageId, face] of now.faces) {
    if (recorded.get(pageId)?.faceDigest !== face.digest) changedFaces.add(pageId);
  }
  for (const pageId of recorded.keys()) if (!now.faces.has(pageId)) changedFaces.add(pageId);
  for (const pageId of now.built) if (!recorded.get(pageId)?.built) add(pageId, "new");
  for (const pageId of changedFaces) add(pageId, "face");
  // One read per distinct set of keys (the builds of a continued Stage
  // mostly share theirs).
  const byKeys = new Map<string, { keys: ReadKey[]; points: Set<number> }>();
  for (const [i, keys] of keysOf) {
    if (keys.size === 0) continue;
    const sorted = [...keys].sort();
    const id = sorted.join("\n");
    const group = byKeys.get(id) ?? { keys: sorted, points: new Set<number>() };
    group.points.add(i);
    byKeys.set(id, group);
  }
  for (const { keys, points: of } of byKeys.values()) {
    for (const pageId of await reader.readersOf(keys))
      if (of.has(pointOf(pageId))) add(pageId, "keys");
  }
  if ([...keysOf.keys()].some((i) => (points[i] as PlanPoint).changedFaces.size > 0)) {
    const facesOf = new Map<
      number,
      { id: string; before: PageSetView | null; after: PageSetView | null }[]
    >();
    for (const i of keysOf.keys()) {
      facesOf.set(
        i,
        [...(points[i] as PlanPoint).changedFaces].map(([id, seen]) => {
          const after = now.faces.get(id)?.setFace;
          return {
            id,
            before: seen ? viewOfStoredFace(seen.setFace) : null,
            after: after ? viewOfStoredFace(after) : null,
          };
        }),
      );
    }
    /**
     * Whether a changed page reaches a reader through one of its page sets:
     * it entered or left the set, or it stayed in a set the reader shows
     * only part of and may have moved into what it shows. A page that stayed
     * in a set the reader shows whole is one of its entries (`entry:` keys).
     */
    const reaches = (
      set: PageSetPredicate,
      f: { id: string; before: PageSetView | null; after: PageSetView | null },
    ): boolean => {
      const before = f.before !== null && pageSetMatches(set, f.id, f.before);
      const after = f.after !== null && pageSetMatches(set, f.id, f.after);
      if (before !== after) return true;
      if (!after || set.window === undefined) return false;
      return set.window === "paged" || now.sortsBefore(set.window, f.id);
    };
    for (const [reader_, sets] of await reader.pageSetReaders()) {
      if (render.has(reader_)) continue;
      const faces = facesOf.get(pointOf(reader_)) ?? [];
      if (sets.some((set) => faces.some((f) => reaches(set, f)))) add(reader_, "pageSets");
    }
  }
  for (const pageId of await reader.clockPages()) add(pageId, "clock");

  const remove = new Set<string>();
  for (const [pageId, rec] of recorded) if (rec.built && !builtNow.has(pageId)) remove.add(pageId);
  return { kind: "incremental", render, remove, changedFaces, reasons };
}

/**
 * The one point of a Stage that continues no stopped build: the base, with
 * the faces its rows hold (every row's face is the one the base saw).
 */
async function pointOfRecord(
  base: PlanBase,
  recorded: ReadonlyMap<string, RecordedPage>,
  now: PlanNow,
  reader: RecordReader,
): Promise<PlanPoint> {
  const changed: string[] = [];
  for (const [pageId, face] of now.faces) {
    if (recorded.get(pageId)?.faceDigest !== face.digest) changed.push(pageId);
  }
  for (const pageId of recorded.keys()) if (!now.faces.has(pageId)) changed.push(pageId);
  const setFaces = await reader.setFaces(changed.filter((id) => recorded.has(id)));
  const changedFaces = new Map<string, SeenFace | null>();
  for (const pageId of changed) {
    const rec = recorded.get(pageId);
    const setFace = setFaces.get(pageId);
    changedFaces.set(
      pageId,
      rec && setFace ? { digest: rec.faceDigest, linkDigest: rec.linkDigest, setFace } : null,
    );
  }
  return { ordinal: -1, mark: null, keyFacts: base.keyFacts, changedFaces };
}

/**
 * The keys a changed list or type also names: the slug it has now (a page
 * that looked one up and missed), the type its lists have (a scan of every
 * list of a type). The slug it had is not needed: a reader that found it
 * under that slug recorded it by id.
 */
function expandKey(key: ReadKey, now: PlanNow, into: Set<ReadKey>): void {
  const [kind, id] = splitKey(key);
  if (kind === "list") {
    const list = now.lists.get(id);
    if (list) {
      into.add(readKey.listSlug(list.slug));
      into.add(readKey.listsOfType(list.typeSlug));
    }
  } else if (kind === "listType") {
    const slug = now.listTypeSlugs.get(id);
    if (slug !== undefined) into.add(readKey.listTypeSlug(slug));
  } else if (kind === "pageType") {
    const slug = now.pageTypeSlugs.get(id);
    if (slug !== undefined) into.add(readKey.pageTypeSlug(slug));
  } else if (kind === "media") {
    const slug = now.mediaSlugs.get(id);
    if (slug !== undefined) into.add(readKey.mediaSlug(slug));
  }
}

/** The catch-all key a change of each key kind also names. */
const CATCH_ALL_OF: Readonly<Record<string, string>> = {
  page: CATCH_ALL.placements,
  instance: CATCH_ALL.instances,
  module: CATCH_ALL.modules,
  template: CATCH_ALL.templates,
  layout: CATCH_ALL.layouts,
  list: CATCH_ALL.lists,
  listType: CATCH_ALL.listTypes,
  pageType: CATCH_ALL.pageTypes,
  media: CATCH_ALL.media,
};

function splitKey(key: ReadKey): [string, string] {
  const at = key.indexOf(":");
  return at < 0 ? [key, ""] : [key.slice(0, at), key.slice(at + 1)];
}

/**
 * Review of #1927 — the full-build cause when the last build's per-page
 * render points read a plugin's public tables (`public:<table>`, noted by
 * the storage broker), else null. Visitors write those tables in
 * `cms_public` and the change journal does not see them, so no key tells
 * the planner the answer changed. (A render point gets no private-files
 * handle at all, `capabilities.ts`; visitor rows a declared source shows
 * are collected into the admin and journaled there, epic #1893.)
 */
function publicTableReads(base: PlanBase): string | null {
  const hits = Object.values(base.pluginReads)
    .flatMap((r) =>
      r.tables
        .filter((t) => t.startsWith("public:"))
        .map(
          (t) =>
            `the ${r.slug} plugin's page output reads its public table ${t.slice("public:".length)}`,
        ),
    )
    .sort();
  if (hits.length === 0) return null;
  return `${hits.join("; ")}, which visitors write and the change journal does not see, so a Stage cannot tell which pages it changed`;
}

/** Tables a plugin's settings live in: every render point reads them (`ctx.config`). */
const PLUGIN_CONFIG_TABLES: ReadonlySet<string> = new Set(["caelo_config", "caelo_entity_config"]);

/**
 * The full-build cause when a plugin table the last build's per-page render
 * points read changed, else null. A table no render point read (an
 * observer's own index, a log) reaches no page.
 */
function pluginTableHit(key: ReadKey, base: PlanBase): string | null {
  if (!key.startsWith("pluginTable:")) return null;
  const rest = key.slice("pluginTable:".length);
  const slash = rest.indexOf("/");
  const pluginId = rest.slice(0, slash);
  const table = rest.slice(slash + 1);
  const reads = base.pluginReads[pluginId];
  if (reads === undefined) return null;
  if (
    !reads.tables.includes("*") &&
    !reads.tables.includes(table) &&
    !PLUGIN_CONFIG_TABLES.has(table)
  ) {
    return null;
  }
  return `the ${reads.slug} plugin changed data its page output reads (${table}), and a render point of it does not declare what it reads (renderOwnRows), so a Stage cannot tell which pages that data reaches`;
}
