// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — which pages a Stage builds.
 *
 * The planner joins what changed since the last Stage with the build record
 * (`docs/dev/build-record.md`):
 *
 * 1. The keys the Stage's change consumer collected from the change journal
 *    (`stage_changed_keys`): a page's own rows, modules, content instances,
 *    lists, types, media, templates, layouts, plugin tables.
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
 * Pure but for the reader it is handed (`RecordReader`): the generator reads
 * the record from the database, the tests from memory.
 */

import {
  CATCH_ALL,
  CORE_OP_READS,
  type PageSetPredicate,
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
   * Review of #1927 — plugins whose region bakes data (`bakedData`): their
   * region follows its signature, which the Stage compares page by page
   * (bake-keys.ts), so a change to their data reaches no page by its
   * `placeholder:` key.
   */
  readonly bakingPlugins: ReadonlySet<string>;
  /**
   * Whether page `pageId`, as it is now, sorts before the last page a cut
   * list showed (`window`): a page that does may move into it.
   */
  readonly sortsBefore: (
    window: Exclude<NonNullable<PageSetPredicate["window"]>, "paged">,
    pageId: string,
  ) => boolean;
}

/** What the change consumer collected since the record. */
export interface PlanChanges {
  /** The record's journal reading was lost (behind the horizon): nothing can be planned. */
  readonly rebuildPending: boolean;
  readonly keys: readonly ReadKey[];
  /** Causes of changes the record cannot follow (`full:<cause>` keys). */
  readonly fullBuild: readonly string[];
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
 * Why a page is in an incremental plan. `bakes`: a kept page whose baked
 * region's signature moved; `observers`: a kept page a page-output observer
 * needs again (both generate.ts); `continued`: a page a stopped build
 * planned and did not build (build-plan.ts, #1883).
 */
export type PlanReason =
  | "new"
  | "face"
  | "keys"
  | "pageSets"
  | "clock"
  | "bakes"
  | "observers"
  | "continued";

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
};

/**
 * The plan for a build (see the file header).
 *
 * @param force - a person's or the AI's "Build everything again", with its reason.
 */
export async function planStage(args: {
  readonly force: string | null;
  readonly base: PlanBase | null;
  readonly recorded: ReadonlyMap<string, RecordedPage>;
  readonly now: PlanNow;
  readonly changes: PlanChanges;
  readonly reader: RecordReader;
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
  if (changes.fullBuild.length > 0)
    return { kind: "full", cause: [...new Set(changes.fullBuild)].sort().join("; ") };
  const unseen = publicTableReads(base);
  if (unseen !== null) return { kind: "full", cause: unseen };

  const keys = new Set<ReadKey>();
  for (const key of changes.keys) {
    const pluginHit = pluginTableHit(key, base);
    if (pluginHit !== null) return { kind: "full", cause: pluginHit };
    if (key.startsWith("pluginTable:")) continue;
    if (key.startsWith("placeholder:") && now.bakingPlugins.has(key.slice("placeholder:".length)))
      continue;
    keys.add(key);
    expandKey(key, now, keys);
  }
  // A change of a kind reaches every reader of the whole kind.
  for (const key of [...keys]) {
    const kind = splitKey(key)[0];
    const all = CATCH_ALL_OF[kind];
    if (all !== undefined) keys.add(all);
  }
  // The facts the build takes over the whole site: a module whose verdict
  // or placement count moved reaches the pages that show it.
  for (const key of new Set([...Object.keys(base.keyFacts), ...Object.keys(now.keyFacts)])) {
    if (base.keyFacts[key] !== now.keyFacts[key]) keys.add(key);
  }

  // Faces: every live page now and every page the record holds.
  const changedFaces = new Set<string>();
  for (const [pageId, face] of now.faces) {
    if (recorded.get(pageId)?.faceDigest !== face.digest) changedFaces.add(pageId);
  }
  for (const pageId of recorded.keys()) if (!now.faces.has(pageId)) changedFaces.add(pageId);
  const oldFaces = await reader.setFaces([...changedFaces].filter((id) => recorded.has(id)));
  if (changedFaces.size > 0) keys.add(CATCH_ALL.pages);
  for (const pageId of changedFaces) {
    keys.add(readKey.entry(pageId));
    // A link reads only the address, status, language and group.
    if (recorded.get(pageId)?.linkDigest !== now.faces.get(pageId)?.linkDigest) {
      keys.add(readKey.target(pageId));
      keys.add(CATCH_ALL.targets);
    }
    for (const face of [oldFaces.get(pageId), now.faces.get(pageId)?.setFace]) {
      if (face === undefined) continue;
      if (face.g !== null) keys.add(readKey.group(face.g));
      keys.add(readKey.path(face.path));
    }
  }

  // A plugin whose page output asked core for data shows what that data
  // is on every page it answered for: a change to it builds every page, and
  // an operation of unknown reach counts as reading everything (#1880).
  if (keys.size > 0 || changedFaces.size > 0) {
    const hits = Object.values(base.pluginReads)
      .flatMap((r) =>
        r.coreOps
          .filter((op) => {
            const reads = CORE_OP_READS[op];
            return reads === undefined || reads.some((k) => keys.has(k));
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
              `the ${slug} plugin's page output reads site data that changed (through ${ops.join(", ")}), and it does not yet say which pages that data reaches (#1880)`,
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
    bakes: 0,
    observers: 0,
    continued: 0,
  };
  const add = (pageId: string, reason: PlanReason): void => {
    if (!builtNow.has(pageId) || render.has(pageId)) return;
    render.add(pageId);
    reasons[reason] += 1;
  };
  for (const pageId of now.built) if (!recorded.get(pageId)?.built) add(pageId, "new");
  for (const pageId of changedFaces) add(pageId, "face");
  if (keys.size > 0) for (const pageId of await reader.readersOf([...keys])) add(pageId, "keys");
  if (changedFaces.size > 0) {
    const faces = [...changedFaces].map((id) => {
      const before = oldFaces.get(id);
      const after = now.faces.get(id)?.setFace;
      return {
        id,
        before: before ? viewOfStoredFace(before) : null,
        after: after ? viewOfStoredFace(after) : null,
      };
    });
    /**
     * Whether a changed page reaches a reader through one of its page sets:
     * it entered or left the set, or it stayed in a set the reader shows
     * only part of and may have moved into what it shows. A page that stayed
     * in a set the reader shows whole is one of its entries (`entry:` keys).
     */
    const reaches = (set: PageSetPredicate, f: (typeof faces)[number]): boolean => {
      const before = f.before !== null && pageSetMatches(set, f.id, f.before);
      const after = f.after !== null && pageSetMatches(set, f.id, f.after);
      if (before !== after) return true;
      if (!after || set.window === undefined) return false;
      return set.window === "paged" || now.sortsBefore(set.window, f.id);
    };
    for (const [reader_, sets] of await reader.pageSetReaders()) {
      if (render.has(reader_)) continue;
      if (sets.some((set) => faces.some((f) => reaches(set, f)))) add(reader_, "pageSets");
    }
  }
  for (const pageId of await reader.clockPages()) add(pageId, "clock");

  const remove = new Set<string>();
  for (const [pageId, rec] of recorded) if (rec.built && !builtNow.has(pageId)) remove.add(pageId);
  return { kind: "incremental", render, remove, changedFaces, reasons };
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
 * handle at all, `capabilities.ts`; a baked region's visitor data is
 * compared by its bake key, generate.ts.)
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
  return `${hits.join("; ")}, which visitors write and the change journal does not see, so a Stage cannot tell which pages it changed (#1880)`;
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
  return `the ${reads.slug} plugin changed data its page output reads (${table}), and it does not yet say which pages that data reaches (#1880)`;
}
