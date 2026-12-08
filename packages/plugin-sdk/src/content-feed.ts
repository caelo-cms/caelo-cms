// SPDX-License-Identifier: MPL-2.0

/**
 * The content feed (#1843, docs/content-feed.md "Content feed"):
 * Caelo reads once and hands every plugin what it subscribed to.
 *
 * A plugin declares one handler operation and its subscriptions. Core
 * walks the items of each chunk once, with a few bulk reads that cover
 * every subscription of every plugin, and calls each plugin with its part.
 * The handler answers with own rows to write, collection entries and its
 * audit findings for the pages it was given, which core stores in bulk, and
 * may name in `needs` what it lacks: core fetches that for the whole chunk
 * and calls once more. A feed handler reads no core content itself
 * (`ctx.cms` refuses it with the next step).
 *
 * Needs the `page_output` grant. In a feed call the plugin may write only
 * its collections and its private storage, never a public table.
 */

import { z } from "zod";
import { pluginAuditFinding } from "./audit-finding.js";
// A type-only import: index.ts re-exports this file, and the audit facts live there.
import type { PluginAuditPageFacts } from "./index.js";
import type { PageOutputFacts, PageOutputModule, PlacementChange } from "./page-output.js";

/**
 * What items are read from. `stage`: the staged build, as Publish live
 * ships it. `draft`: the content as editors and the AI change it, on the
 * branch of each change (the shared draft, a chat's experiment branch, or
 * main), from the entity change journal.
 */
export const CONTENT_FEEDS = ["stage", "draft"] as const;
export type ContentFeedName = (typeof CONTENT_FEEDS)[number];

/**
 * What one item is. The stage feed has pages; the draft feed has modules,
 * shared content (content instances), lists and pages, and the plugin's
 * own rows (`ownRows`: rows of the tables the subscription names, when
 * they are written).
 */
export const CONTENT_FEED_ITEMS = [
  "pages",
  "modules",
  "sharedContent",
  "lists",
  "ownRows",
] as const;
export type ContentFeedItems = (typeof CONTENT_FEED_ITEMS)[number];

/**
 * The lines of the site a draft subscription follows, as the change
 * journal names them. `main`: what is live in the editor (a chat's change
 * arrives when its Stage lands it). `branches`: what chats change before
 * that, each call on its branch. `all`: both.
 */
export const DRAFT_FEED_LINES = ["main", "branches", "all"] as const;
export type DraftFeedLines = (typeof DRAFT_FEED_LINES)[number];

/**
 * What a draft item carries beyond its own row, each for one kind of item.
 * `content` (pages): the page's placements with their content, module
 * fields and nested content, and its own SEO texts, as stored (links are
 * `caelo:page/<id>` references). `shownOn` (sharedContent): the pages the
 * instance renders on, directly or through a parent. `module`
 * (sharedContent): the instance's module, with its field declarations.
 * `layoutPlacements` (modules): where the module sits in the site's
 * layouts. Caelo reads each once for all items of a batch.
 *
 * An item comes again when what it carries changes (see
 * {@link DraftItemReason}): a page with `content` when a content instance
 * it shows changes, an instance with `module` when its module's fields
 * change, an instance with `shownOn` when a page it is on changes its
 * placements or the plugin's own rows keyed to it.
 */
export const DRAFT_FEED_DETAILS = ["content", "shownOn", "module", "layoutPlacements"] as const;
export type DraftFeedDetail = (typeof DRAFT_FEED_DETAILS)[number];

/** The draft details each kind of item may carry. */
export const DRAFT_DETAIL_OF: Readonly<
  Partial<Record<ContentFeedItems, readonly DraftFeedDetail[]>>
> = {
  pages: ["content"],
  sharedContent: ["shownOn", "module"],
  modules: ["layoutPlacements"],
};

/**
 * Why a draft item is in a call.
 * - `changed`: the item itself changed.
 * - `shows` (pages with `content`): a content instance the page shows changed.
 * - `module` (sharedContent with `module`): its module's fields, name or
 *   slug changed, or the module was removed or restored.
 * - `placed` (sharedContent with `shownOn`): a page it is on changed its
 *   placements, or the plugin's own rows keyed to that page changed (the
 *   key column of a pages subscription's `ownRows`).
 * - `group` (pages with an `ownRows` `group`): it came with a page of its
 *   group; it did not change itself.
 * - `pass`: a full pass walks it.
 * - `needed`: a previous answer named it in `needs`.
 *
 * An item that came for several reasons carries the first of this order.
 */
export const DRAFT_ITEM_REASONS = [
  "changed",
  "shows",
  "module",
  "placed",
  "group",
  "pass",
  "needed",
] as const;
export type DraftItemReason = (typeof DRAFT_ITEM_REASONS)[number];

/** Items one draft-feed call carries at most (per kind together). */
export const FEED_DRAFT_CALL_ITEMS = 500;

/**
 * What a page item carries. `output`: its {@link PageOutputFacts}.
 * `settings`: the plugin's own settings for the page, its modules and its
 * content instances (`entityConfig`). `audit`: the facts the Stage audit
 * reads from the page's HTML ({@link PluginAuditPageFacts}: head signals,
 * headings, images, JSON-LD, social meta, alternates, links, texts).
 */
export const PAGE_FEED_DETAILS = ["output", "settings", "audit"] as const;
export type PageFeedDetail = (typeof PAGE_FEED_DETAILS)[number];

/** Pages per feed call. */
export const FEED_CALL_PAGES = 200;
/** The bytes one call's pages may take: an installed plugin's call crosses the sandbox's 1 MB line. */
export const FEED_CALL_BYTES = 768 * 1024;
/**
 * Pages gone (`removed`) one call hands over at most. A handler deletes
 * what it keeps of each one, an entry per page in each of its tables, and
 * an answer's delete list takes 10,000: more pages gone than that come in
 * calls of their own before the final call (Codex on #1845).
 */
export const FEED_REMOVED_PER_CALL = 5000;
/** Other pages one answer's `needs` may name. */
export const FEED_NEEDS_PAGES_MAX = 200;
/** Values per own table one answer's `needs` may name. */
export const FEED_NEEDS_KEYS_MAX = 1000;
/** What a run's inputs (`args.run`) may take, serialized: they travel with every call. */
export const FEED_RUN_INPUT_BYTES = 256 * 1024;
/** The most one run-input table may declare for itself (`runInputs.ownTables[].maxBytes`). */
export const FEED_RUN_TABLE_BYTES_MAX = 32 * 1024 * 1024;
/**
 * Findings one page may carry in one plugin's answers. Past it the call
 * fails: group repeats into one finding (one per rule and page), as the
 * report would show them.
 */
export const FEED_FINDINGS_PER_PAGE = 50;
/** Findings one answer may carry. */
export const FEED_FINDINGS_PER_ANSWER = 10_000;

const ident = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/);

/**
 * A site-level run input: `true` for the calls of both feeds, or the one
 * feed whose calls carry it (a read the other feed's handler never uses is
 * not made for it).
 */
const runInputFlag = z.union([z.literal(true), z.enum(CONTENT_FEEDS)]);

/** Whether a run input declared as `flag` is read for a call of `feed`. */
export function runInputFor(
  flag: true | ContentFeedName | undefined,
  feed: ContentFeedName,
): boolean {
  return flag === true || flag === feed;
}

const subscription = z
  .object({
    /** The subscription a call is for (`ContentFeedArgs.subscription`). */
    name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    feed: z.enum(CONTENT_FEEDS),
    items: z.enum(CONTENT_FEED_ITEMS),
    /**
     * What each item carries: {@link PAGE_FEED_DETAILS} for staged pages,
     * {@link DRAFT_FEED_DETAILS} for draft items.
     */
    details: z
      .array(z.enum([...PAGE_FEED_DETAILS, ...DRAFT_FEED_DETAILS]))
      .max(PAGE_FEED_DETAILS.length)
      .optional(),
    /** The draft feed only, and required there: see {@link DRAFT_FEED_LINES}. */
    lines: z.enum(DRAFT_FEED_LINES).optional(),
    /**
     * `items: "ownRows"` only: the plugin's tables whose written rows
     * arrive as items ({@link ContentFeedDraftItems.ownRowChanges}), on the
     * line they were written.
     */
    tables: z.array(ident).min(1).max(8).optional(),
    /**
     * The plugin's own rows that come with each item: every row of the
     * table of `tables` whose `key` column holds the item's id. The key
     * must lead an index of the table (`tables.<name>.indexes`).
     *
     * `group` (on one table): the column whose value ties rows into a
     * group (the language versions of a page, the parts of a series). An
     * item then also carries the rows that share that value with one of
     * its own. On the stage feed the pages of one group also come
     * together: when one is given to the plugin, the others the build
     * ships are given in the same call, so a finding about the group is
     * replaced for all of them at once. A draft page brings its group's
     * rows and the group's other pages, in the same call (`reason:
     * "group"`); a call never splits a group. The column must lead a
     * declared index too.
     *
     * `keepWhenGone` (draft items): the end of a full pass removes the
     * rows keyed to an item that no longer exists. A table whose rows
     * outlive their item on purpose (a deleted page can be restored, and
     * its rows with it) says so, and removes its rows itself.
     *
     * `linked` (staged pages with `output`): the rows keyed to the pages
     * the call's pages link to come with the call
     * ({@link ContentFeedArgs.linkedRows}), one read per chunk.
     */
    ownRows: z
      .array(
        z
          .object({
            table: ident,
            key: ident,
            group: ident.optional(),
            linked: z.literal(true).optional(),
            keepWhenGone: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
    /**
     * The draft feed only: own columns that name items of this kind, as
     * they are or behind a `prefix` (`target` = `list:<id>`). At the end of
     * a full pass Caelo reads each column's distinct values once and hands
     * every item they name that no longer exists to the handler with no
     * content, as the item's deletion would have come in normal delivery.
     * So a pass ends where normal delivery ends, also for an item deleted
     * while the plugin did not follow the journal (it was not active, or
     * its cursor fell behind). Rows of `ownRows` tables declared
     * `keepWhenGone` are handled the same way; other own rows of a gone
     * item are removed by Caelo. The column must lead a declared index.
     */
    goneFrom: z
      .array(
        z
          .object({
            table: ident,
            column: ident,
            prefix: z
              .string()
              .regex(/^[a-z][a-z0-9_]{0,30}:$/)
              .optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
    /**
     * Placement steps: the plugin treats a module by how many pages it is
     * on (a footer on every page counts differently from a block on
     * three). The thresholds are int fields of the plugin's configuration,
     * by path; a module whose placement count crosses one (or, with
     * `halfFrom`, comes to be on more than half of all pages while on at
     * least `halfFrom`) makes every page it is on come again.
     */
    placementSteps: z
      .object({
        thresholds: z.array(z.string().min(1).max(200)).min(1).max(4),
        halfFrom: z.number().int().min(2).max(100_000).optional(),
      })
      .strict()
      .optional(),
    /**
     * Staged pages with `output` or `audit`: how a page whose only change
     * is its layout's chrome (a menu entry, the footer) reaches the plugin
     * ({@link CONTENT_FEED_CHROME}). Absent: `"pages"`.
     */
    chrome: z.enum(["pages", "items"]).optional(),
  })
  .strict();

/**
 * How a stage subscription takes a change of a page's layout chrome. A
 * page's facts come in parts: its own (the body's texts and links, and
 * everything of the page as a whole) and its chrome's, one part per layout
 * placement (header, breadcrumbs, footer, …) and per stretch of the
 * layout's own markup, each stored and handed over once by the hash of its
 * facts however many pages show it ({@link ContentFeedChromePart}).
 *
 * - `pages` (the default): a page whose chrome changed comes again whole,
 *   its own facts with its chrome's parts. For a handler that judges each
 *   page as a whole: one H1 on the page, the heading order, a few findings
 *   per rule and page counted over the header, the body and the footer.
 * - `items`: a page whose only change is its chrome comes as a reference
 *   change ({@link ContentFeedArgs.chromeChanges}), without its own facts,
 *   and each part once per call. For a handler that keeps the chrome apart
 *   from each page (a search index that counts a menu's links once).
 */
export const CONTENT_FEED_CHROME = ["pages", "items"] as const;
export type ContentFeedChromeMode = (typeof CONTENT_FEED_CHROME)[number];

/**
 * Manifest form of `contentFeed` (docs/content-feed.md). One handler
 * (`operation`) serves every subscription; a call says which feed and
 * subscription it is for. The handler reads no core content: it gets what
 * it subscribed to, answers rows, search entries or findings, and names
 * anything else in `needs`. Before activation every handler is measured on
 * generated sites of 50 and 5,000 pages; a cost per page that grows with
 * the site refuses activation.
 *
 * @example
 *   // The staged pages of each Stage, with their facts and own rows:
 *   // index each page's title, keyed by its id.
 *   contentFeed: {
 *     operation: "feed",
 *     subscriptions: [{ name: "pages", feed: "stage", items: "pages", details: ["output"],
 *                       ownRows: [{ table: "page_index", key: "page_id" }] }],
 *   },
 *   operations: {
 *     feed: async (_ctx, args: ContentFeedArgs) => ({
 *       rows: { page_index: { upsert: args.pages.map((p) => ({
 *         key: { page_id: p.pageId }, values: { title: p.output?.title ?? "" } })) } },
 *       // Page checks: stored per page, read by the Stage audit.
 *       findings: args.pages.filter((p) => !p.output?.metaDescription).map((p) => ({
 *         rule: "no-description", severity: "warning", pageId: p.pageId,
 *         message: "No description: the page has no meta description — write one." })),
 *     }),
 *   },
 *
 * @example
 *   // Draft changes of modules and shared content, on every branch: judge
 *   // what changed and keep a verdict row per module (lands on the branch).
 *   contentFeed: {
 *     operation: "feed",
 *     subscriptions: [
 *       { name: "modules", feed: "draft", items: "modules", lines: "all",
 *         ownRows: [{ table: "verdicts", key: "module_id" }] },
 *       { name: "content", feed: "draft", items: "sharedContent", lines: "all", details: ["module"] },
 *     ],
 *   },
 *   operations: {
 *     feed: async (_ctx, args: ContentFeedDraftArgs) => ({
 *       rows: { verdicts: {
 *         upsert: args.modules.filter((m) => m.content).map((m) => ({
 *           key: { module_id: m.id }, values: { embeds: /<iframe/.test(m.content?.html ?? "") } })),
 *         delete: args.modules.filter((m) => !m.content).map((m) => ({ module_id: m.id })),
 *       } },
 *     }),
 *   },
 *
 * @example
 *   // Draft pages with their placements, and lists with their entries; a
 *   // table every call needs is a run input, read once per run. A list
 *   // deleted while the plugin was off comes to a full pass's end as gone.
 *   subscriptions: [
 *     { name: "pages", feed: "draft", items: "pages", lines: "main", details: ["content"] },
 *     { name: "lists", feed: "draft", items: "lists", lines: "main",
 *       goneFrom: [{ table: "list_notes", column: "list_id" }] },
 *   ],
 *   runInputs: { ownTables: ["settings"] },
 *
 * @example
 *   // The plugin's own written rows as items (a tool wrote them in a chat):
 *   subscriptions: [{ name: "own", feed: "draft", items: "ownRows", tables: ["notes"], lines: "all" }],
 */
export const contentFeedManifest = z
  .object({
    /** The handler operation; it must be in `operations`. */
    operation: z.string().min(1).max(120),
    subscriptions: z.array(subscription).min(1).max(8),
    /**
     * Read once per run and handed to every call of it (`args.run`).
     * `lists`: configuration paths whose values are list ids. `ownTables`:
     * tables of `tables` read whole. At most {@link FEED_RUN_INPUT_BYTES}.
     */
    runInputs: z
      .object({
        lists: z.array(z.string().min(1).max(200)).max(16).optional(),
        /**
         * List roles (`vocabulary`, …): every list of the role, with its
         * entries. For site data the plugin judges each page by (which
         * terms have a topic page). Needs the cms_admin grant for
         * `lists.list`.
         */
        listRoles: z
          .array(z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/))
          .max(4)
          .optional(),
        /**
         * Every list type of the site, as `list_types.list` gives them. Needs
         * the cms_admin grant for it. A change of a list type starts the
         * draft feed's full pass of a plugin whose draft calls carry them.
         */
        listTypes: runInputFlag.optional(),
        /** Every page type of the site, as `page_types.list` gives them (as `listTypes`). */
        pageTypes: runInputFlag.optional(),
        /**
         * tables of `tables` read whole, once per run. A table named by
         * itself shares {@link FEED_RUN_INPUT_BYTES} with the run's other
         * inputs. A table that grows with what editors enter (a glossary)
         * declares its own allowance instead (`{ table, maxBytes }`, up to
         * {@link FEED_RUN_TABLE_BYTES_MAX}): it is then outside the shared
         * limit, and the Owner sees the allowance with the release. A
         * runtime-installed plugin's call crosses the sandbox's line, so its
         * allowances together stay under what one call carries; a larger
         * table it reads in its handler (`ctx.adminQuery.readAll`, which
         * pages on the wire). `feed` reads a table for the calls of one
         * feed only (a glossary the Stage audit judges pages by is no input
         * of a draft change).
         */
        ownTables: z
          .array(
            z.union([
              ident,
              z
                .object({
                  table: ident,
                  maxBytes: z.number().int().min(1024).max(FEED_RUN_TABLE_BYTES_MAX).optional(),
                  feed: z.enum(CONTENT_FEEDS).optional(),
                })
                .strict(),
            ]),
          )
          .max(8)
          .optional(),
        /**
         * Every placement of the site's layouts, with its module's field
         * declarations and the values it renders (the module's defaults):
         * site chrome, a few rows whatever the number of pages. Needs the
         * cms_admin grant for `pages.list_shared_content`.
         */
        layoutPlacements: runInputFlag.optional(),
        /**
         * The texts other plugins offer this plugin to translate (a field
         * marked with this plugin's attribute, #1323), as
         * `lists.plugin_source_texts` gives them. Needs the cms_admin grant
         * for it and for `pages.list`.
         */
        pluginTexts: runInputFlag.optional(),
        /**
         * When the newest production build that succeeded started (its
         * `deploy.list_runs` row): what has reached the live site. Needs the
         * cms_admin grant for `deploy.list_runs`.
         */
        liveBuild: runInputFlag.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const names = new Set<string>();
    const pairs = new Set<string>();
    for (const [i, s] of m.subscriptions.entries()) {
      if (names.has(s.name))
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "name"],
          message: `a subscription named "${s.name}" is declared twice`,
        });
      names.add(s.name);
      const pair = `${s.feed}/${s.items}`;
      if (pairs.has(pair))
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i],
          message: `two subscriptions read ${s.items} from the ${s.feed} feed — declare one and list every detail it needs`,
        });
      pairs.add(pair);
      if (new Set(s.details ?? []).size !== (s.details ?? []).length)
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "details"],
          message: "a detail is listed twice",
        });
      if (s.feed === "stage" && s.items !== "pages")
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "items"],
          message: `the stage feed has pages only — read ${s.items} from the draft feed (feed: "draft")`,
        });
      const grouped = (s.ownRows ?? []).filter((o) => o.group !== undefined);
      const linked = (s.ownRows ?? []).filter((o) => o.linked);
      if (linked.length > 0 && s.feed !== "stage")
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "ownRows"],
          message:
            'ownRows `linked` describes staged pages (feed: "stage"): it reads the pages a built page links to',
        });
      if (s.feed === "draft" && s.lines === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "lines"],
          message:
            'a draft subscription names the lines it follows: lines: "main" (what is live in the editor), "branches" (what chats change before their Stage) or "all"',
        });
      if (s.feed === "stage" && s.lines !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "lines"],
          message: "the stage feed has one line, the staged build: drop lines",
        });
      if ((s.items === "ownRows") !== (s.tables !== undefined))
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "tables"],
          message:
            'a subscription to the plugin\'s own rows (items: "ownRows") names their tables, and only it does',
        });
      if (s.items === "ownRows" && (s.ownRows !== undefined || s.details !== undefined))
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i],
          message:
            "a subscription to own rows carries the written rows themselves: drop ownRows and details",
        });
      for (const detail of s.details ?? []) {
        const carried = DRAFT_DETAIL_OF[s.items] ?? [];
        const allowed =
          s.feed === "stage"
            ? (PAGE_FEED_DETAILS as readonly string[]).includes(detail)
            : (carried as readonly string[]).includes(detail);
        if (!allowed)
          ctx.addIssue({
            code: "custom",
            path: ["subscriptions", i, "details"],
            message:
              s.feed === "stage"
                ? `"${detail}" is a detail of draft items — a staged page carries ${PAGE_FEED_DETAILS.join(", ")}`
                : `draft ${s.items} do not carry "${detail}"${carried.length > 0 ? ` — they carry ${carried.map((d) => `"${d}"`).join(", ")}` : ""}`,
          });
      }
      if (grouped.length > 1)
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "ownRows"],
          message:
            "two ownRows tables declare a `group` — one table says which pages belong together",
        });
      if (linked.length > 0 && !(s.details ?? []).includes("output"))
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "ownRows"],
          message:
            'ownRows `linked` reads the pages a page links to from its output facts — add "output" to details',
        });
      if (
        s.chrome !== undefined &&
        (s.feed !== "stage" || !(s.details ?? []).some((d) => d === "output" || d === "audit"))
      )
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i, "chrome"],
          message:
            'chrome says how a staged page\'s layout parts arrive with its "output" or "audit" facts: drop it, or subscribe to those details of staged pages',
        });
      if (s.feed === "draft" && s.placementSteps !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["subscriptions", i],
          message: "placementSteps describe staged pages: drop them from a draft subscription",
        });
    }
  });

export type ContentFeedManifest = z.infer<typeof contentFeedManifest>;

/**
 * A run-input table's name, its own byte allowance (null: it shares the
 * run's limit) and the feed whose calls carry it (null: both).
 */
export function runInputTables(feed: Pick<ContentFeedManifest, "runInputs"> | undefined): {
  readonly table: string;
  readonly maxBytes: number | null;
  readonly feed: ContentFeedName | null;
}[] {
  return (feed?.runInputs?.ownTables ?? []).map((t) =>
    typeof t === "string"
      ? { table: t, maxBytes: null, feed: null }
      : { table: t.table, maxBytes: t.maxBytes ?? null, feed: t.feed ?? null },
  );
}
export type ContentFeedSubscription = ContentFeedManifest["subscriptions"][number];

/** A row of the plugin's own storage, as `ctx.adminQuery.list` returns it. */
export type ContentFeedRow = Readonly<Record<string, unknown>>;

/**
 * The plugin's own settings that reach a page (`details: ["settings"]`),
 * each kind only when the plugin keeps settings of it (`entityConfig`).
 */
export interface ContentFeedSettings {
  /** The page's own settings; null when the plugin keeps no page settings. */
  readonly page: Readonly<Record<string, unknown>> | null;
  /** Per module on the page. */
  readonly modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Per content instance on the page. */
  readonly contentInstances: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/**
 * A page's layout chrome: the hashes of its parts, in document order
 * before and after its body. Each part's facts are in the call's
 * {@link ContentFeedArgs.chrome}.
 */
export interface ContentFeedChromeRefs {
  readonly before: readonly string[];
  readonly after: readonly string[];
}

/**
 * One part of a page's layout chrome: what one layout placement (a header,
 * the breadcrumbs, a footer) or one stretch of the layout's own markup
 * shows on the pages that carry it, keyed by the hash of its facts. The
 * same part on a thousand pages is one part. Its lists are the ones the
 * page's own facts hold for its body; a text has no section `anchor`.
 */
export interface ContentFeedChromePart {
  readonly hash: string;
  /** With `details: ["output"]`. */
  readonly output?: {
    readonly texts: PageOutputFacts["texts"];
    readonly links: PageOutputFacts["links"];
  };
  /** With `details: ["audit"]`. */
  readonly audit?: Pick<PluginAuditPageFacts, "texts" | "links" | "headings" | "images">;
}

/**
 * A page whose only change is its chrome, to a subscription with
 * `chrome: "items"`: its parts now, what its chrome's parts are read with
 * (its language, its layout's modules with their placement counts), and its
 * settings when subscribed. Its own facts did not change.
 */
export interface ContentFeedChromeChange {
  readonly pageId: string;
  /** The page's language (`output.lang`). */
  readonly lang: string;
  readonly chrome: ContentFeedChromeRefs;
  /** The page's modules in its layout chrome (`zone: "layout"`), as its output facts list them. */
  readonly modules: readonly PageOutputModule[];
  readonly settings?: ContentFeedSettings;
}

/** One page of a feed call. */
export interface ContentFeedPage {
  readonly pageId: string;
  /**
   * With `details: ["output"]`: the page's own output facts. `texts` and
   * `links` are its body's (the template and the page's placements); the
   * layout's are in its {@link chrome} parts. {@link wholePageFacts} puts
   * them together.
   */
  readonly output?: PageOutputFacts;
  /** With `details: ["settings"]`. */
  readonly settings?: ContentFeedSettings;
  /**
   * With `details: ["audit"]`: the page's own audit facts. `texts`,
   * `links`, `headings` and `images` are its body's; the head and every
   * other fact are the page's as a whole.
   */
  readonly audit?: PluginAuditPageFacts;
  /** With `output` or `audit`: the page's layout parts. */
  readonly chrome?: ContentFeedChromeRefs;
  /**
   * Per `ownRows` table, the plugin's rows whose key column holds this
   * page's id; for a table with a `group`, also the rows of its group.
   */
  readonly ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>;
}

/** One entry of a list a run input names, with its children. */
export interface ContentFeedListEntry {
  /** The entry's id (the id a page's `terms` name); null for an entry saved without one. */
  readonly id: string | null;
  readonly node: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly children: readonly ContentFeedListEntry[];
}

/** A list a run input names. */
export interface ContentFeedList {
  readonly id: string;
  readonly items: readonly ContentFeedListEntry[];
}

/** A list of a role a run input names, with its slug and name. */
export interface ContentFeedRoleList extends ContentFeedList {
  readonly slug: string;
  readonly name: string;
}

/** What a run reads once and hands to every call (`runInputs`). */
export interface ContentFeedRunInputs {
  /** Per configuration path: the list its value names, or null when it names none. */
  readonly lists: Readonly<Record<string, ContentFeedList | null>>;
  /** Per list role named in `runInputs.listRoles`: every list of it. */
  readonly listsByRole: Readonly<Record<string, readonly ContentFeedRoleList[]>>;
  /** Per table: every row of it. */
  readonly ownTables: Readonly<Record<string, readonly ContentFeedRow[]>>;
  /** With `runInputs.listTypes`: every list type, as `list_types.list` gives them. */
  readonly listTypes?: readonly Readonly<Record<string, unknown>>[];
  /** With `runInputs.pageTypes`: every page type, as `page_types.list` gives them. */
  readonly pageTypes?: readonly Readonly<Record<string, unknown>>[];
  /** With `runInputs.layoutPlacements`: every placement of the site's layouts. */
  readonly layoutPlacements?: readonly ContentFeedLayoutChrome[];
  /** With `runInputs.pluginTexts`: the texts other plugins offer this plugin to translate. */
  readonly pluginTexts?: ContentFeedPluginTexts;
  /** With `runInputs.liveBuild`: the newest production build that succeeded; null before the first. */
  readonly liveBuild?: { readonly startedAt: string } | null;
}

/** One placement of a site layout, as a run input carries it (`runInputs.layoutPlacements`). */
export interface ContentFeedLayoutChrome extends ContentFeedLayoutPlacement {
  readonly moduleId: string;
  readonly moduleSlug: string;
  readonly moduleName: string;
  readonly fields: readonly ContentFeedPlacementField[];
  /** The values it renders: its module's field defaults. */
  readonly values: Readonly<Record<string, unknown>>;
}

/** The texts other plugins offer for translation (`runInputs.pluginTexts`). */
export interface ContentFeedPluginTexts {
  readonly sources: readonly {
    readonly name: string;
    readonly label: string;
    readonly fields: readonly Readonly<Record<string, unknown>>[];
    readonly entries: readonly {
      readonly id: string;
      readonly values: Readonly<Record<string, unknown>>;
    }[];
  }[];
  /**
   * Plugins whose texts could not be read: theirs are missing from
   * `sources`, which does not say they are gone.
   */
  readonly failed: readonly string[];
}

/**
 * Why a full pass runs. `stage`: only what a Stage changed while the plugin
 * caught up (its pass ended during that Stage's build).
 */
export type ContentFeedPassReason = "new" | "version" | "settings" | "request" | "stage";

/** A full pass's progress, on its calls. */
export interface ContentFeedPassProgress {
  /** The same on every call of one pass, new for the next. */
  readonly id: string;
  readonly reason: ContentFeedPassReason;
  /** Pages delivered so far, and the pages of the store when the pass began. */
  readonly done: number;
  readonly total: number;
}

/**
 * What a previous answer's `needs` asked for. A large answer comes in
 * several calls, each with part of it: the own rows first, then the pages.
 */
export interface ContentFeedMore {
  /** The pages named, with the details of the subscription. */
  readonly pages: readonly ContentFeedPage[];
  /** Per table, the rows whose named column holds one of the named values. */
  readonly ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>;
}

/** What a stage-feed handler is called with. */
export interface ContentFeedArgs {
  readonly feed: "stage";
  /** The subscription's name. */
  readonly subscription: string;
  /**
   * The Stage whose build delivers this call (its deploy run): collection
   * writes belong to its index. Null in a full pass: they go to the next
   * Stage's index, as a batch's do.
   */
  readonly runId: string | null;
  /** Set on the calls of a full pass. */
  readonly pass: ContentFeedPassProgress | null;
  /**
   * Changed or new pages (empty on the final call). With an `ownRows`
   * `group`, also the other pages of each one's group that the build
   * ships: a group is never split between calls.
   */
  readonly pages: readonly ContentFeedPage[];
  /**
   * Per `ownRows` table declared `linked`: the plugin's rows keyed to the
   * pages this call's pages link to (`output.links[].targetPageId`).
   * Empty without such a table.
   */
  readonly linkedRows: Readonly<Record<string, readonly ContentFeedRow[]>>;
  /**
   * Pages the plugin saw before that are gone, on the last calls of a
   * Stage or a full pass: at most {@link FEED_REMOVED_PER_CALL} a call.
   * More come first, in calls of their own (no pages, `final` false); the
   * final call carries the rest. Remove what you keep of them on any call.
   */
  readonly removed: readonly string[];
  /** Placement counts that changed (final call only). */
  readonly placementChanges: readonly PlacementChange[];
  /** True on the last call of a Stage or of a full pass. */
  readonly final: boolean;
  /** Published pages in this build, for "more than half of all pages" rules. */
  readonly publishedPageCount: number;
  readonly run: ContentFeedRunInputs;
  /** The answer to the previous call's `needs`; null otherwise. */
  readonly more: ContentFeedMore | null;
  /**
   * With `output` or `audit`: the facts of every chrome part this call's
   * pages, its `more` pages and its {@link chromeChanges} name, by hash.
   */
  readonly chrome: Readonly<Record<string, ContentFeedChromePart>>;
  /**
   * With `chrome: "items"`: pages whose only change is their layout chrome
   * (a menu entry, the footer), with their parts now; their own facts did
   * not change and do not come. Empty for `chrome: "pages"`, where such a
   * page comes again whole in `pages`.
   */
  readonly chromeChanges: readonly ContentFeedChromeChange[];
}

/**
 * A page's facts as a whole: its own with its chrome's parts put back in
 * document order (the parts before the body, the body's, the parts after).
 * The facts a whole-page read gives, but that a chrome text has no section
 * anchor, and that `output.outputHash` is the own facts' digest joined
 * with the parts' hashes in document order (`<part>.<own>.<part>`).
 *
 * @throws when the call lacks a part the page names (a host fault).
 * @example
 *   for (const page of args.pages) {
 *     const { output, audit } = wholePageFacts(page, args.chrome);
 *     const h1s = audit?.headings.filter((h) => h.level === 1) ?? [];
 *   }
 */
export function wholePageFacts(
  page: Pick<ContentFeedPage, "pageId" | "output" | "audit" | "chrome">,
  chrome: Readonly<Record<string, ContentFeedChromePart>>,
): { readonly output?: PageOutputFacts; readonly audit?: PluginAuditPageFacts } {
  const refs = page.chrome ?? { before: [], after: [] };
  // A page without chrome parts is whole as it is.
  if (refs.before.length === 0 && refs.after.length === 0)
    return {
      ...(page.output ? { output: page.output } : {}),
      ...(page.audit ? { audit: page.audit } : {}),
    };
  const partOf = (hash: string): ContentFeedChromePart => {
    const part = chrome[hash];
    if (!part)
      throw new Error(
        `content feed: page ${page.pageId} names chrome part ${hash}, which the call does not carry — a host fault, report it with bug_report`,
      );
    return part;
  };
  const before = refs.before.map(partOf);
  const after = refs.after.map(partOf);
  const around = <T>(own: readonly T[], of: (p: ContentFeedChromePart) => readonly T[]): T[] => [
    ...before.flatMap(of),
    ...own,
    ...after.flatMap(of),
  ];
  const output = page.output && {
    ...page.output,
    texts: around(page.output.texts, (p) => p.output?.texts ?? []),
    links: around(page.output.links, (p) => p.output?.links ?? []),
    // The own facts' digest covers the body alone: the whole page's is it
    // with its parts' hashes in document order (each part is keyed by the
    // hash of its facts), so equal digests still mean equal facts.
    outputHash: [...refs.before, page.output.outputHash, ...refs.after].join("."),
  };
  const audit = page.audit && {
    ...page.audit,
    texts: around(page.audit.texts, (p) => p.audit?.texts ?? []),
    links: around(page.audit.links, (p) => p.audit?.links ?? []),
    headings: around(page.audit.headings, (p) => p.audit?.headings ?? []),
    images: around(page.audit.images, (p) => p.audit?.images ?? []),
  };
  return { ...(output ? { output } : {}), ...(audit ? { audit } : {}) };
}

/**
 * The call with every page's facts whole ({@link wholePageFacts}), the
 * pages of its `more` too: for a handler with `chrome: "pages"` that judges
 * each page as a whole and reads `pages[].output` / `.audit` as before.
 *
 * @example
 *   feed: async (ctx, raw) => {
 *     const args = withWholePages(raw as ContentFeedArgs);
 *     return { findings: args.pages.flatMap((p) => checkPage(p.audit, p.output)) };
 *   },
 */
export function withWholePages(args: ContentFeedArgs): ContentFeedArgs {
  const whole = (p: ContentFeedPage): ContentFeedPage => ({
    ...p,
    ...wholePageFacts(p, args.chrome),
  });
  return {
    ...args,
    pages: args.pages.map(whole),
    more: args.more && { ...args.more, pages: args.more.pages.map(whole) },
  };
}

/** A module as the draft shows it (`items: "modules"`). */
export interface ContentFeedModule {
  readonly id: string;
  readonly slug: string;
  readonly displayName?: string;
  /** `chrome`, `hero`, `content`, `cta` or `utility`. */
  readonly kind: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  /** Its field declarations, with their defaults. */
  readonly fields?: unknown;
  /**
   * With `details: ["layoutPlacements"]`: where the module sits in the
   * site's layouts, `index` counting the modules of its area that render.
   */
  readonly layoutPlacements?: readonly ContentFeedLayoutPlacement[];
}

/** One placement of a module in a layout. */
export interface ContentFeedLayoutPlacement {
  readonly layoutId: string;
  readonly layoutSlug: string;
  readonly blockName: string;
  readonly index: number;
}

/** A module field as a placement carries it. */
export interface ContentFeedPlacementField {
  readonly name: string;
  readonly kind: string;
  readonly default?: unknown;
  readonly listType?: string;
  readonly bind?: string;
}

/** One placement of a draft page (`details: ["content"]`), as `page_module_content.list_for_pages` reads it. */
export interface ContentFeedDraftPlacement {
  readonly blockName: string;
  readonly position: number;
  readonly moduleSlug: string;
  readonly contentInstanceId: string;
  readonly fields: readonly ContentFeedPlacementField[];
  /** The effective values, links as `caelo:page/<id>` references. */
  readonly values: Readonly<Record<string, unknown>>;
  readonly nested: readonly {
    readonly path: string;
    readonly contentInstanceId: string;
    readonly moduleSlug: string;
    readonly fields: readonly ContentFeedPlacementField[];
    readonly values: Readonly<Record<string, unknown>>;
  }[];
}

/** A page's own SEO texts; "" for each it has none of. */
export interface ContentFeedSeoTexts {
  readonly metaDescription: string;
  readonly seoTitle: string;
  readonly ogTitle: string;
  readonly ogDescription: string;
}

/** A content instance as the draft shows it (`items: "sharedContent"`). */
export interface ContentFeedSharedContent {
  readonly id: string;
  readonly moduleId: string;
  readonly slug?: string;
  readonly displayName?: string;
  /** Its field values, links as `caelo:page/<id>` references. */
  readonly values: unknown;
  /** With `details: ["shownOn"]`: the pages it renders on, directly or through a parent. */
  readonly shownOn?: readonly string[];
  /** With `details: ["module"]`: its module; null when the module is gone. */
  readonly module?: ContentFeedInstanceModule | null;
}

/** The module of a content instance (`details: ["module"]`). */
export interface ContentFeedInstanceModule {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  /** Its field declarations, with their defaults. */
  readonly fields: readonly ContentFeedPlacementField[];
}

/** A list as the draft shows it (`items: "lists"`). */
export interface ContentFeedDraftList {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  /** The list type's slug and role. */
  readonly type: string;
  readonly role: string;
  readonly items: readonly ContentFeedListEntry[];
}

/**
 * A page as the draft shows it (`items: "pages"`): its row as `pages.list`
 * gives it, and with `details: ["content"]` its placements and SEO texts.
 */
export type ContentFeedDraftPage = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly placements?: readonly ContentFeedDraftPlacement[];
  readonly seo?: ContentFeedSeoTexts;
};

/** A written row of one of the plugin's own tables (`items: "ownRows"`). */
export interface ContentFeedOwnRowChange {
  readonly table: string;
  readonly id: string;
  /** The row as the call's branch shows it now; null when it is gone there. */
  readonly row: ContentFeedRow | null;
}

/** One draft item of a call. */
export interface ContentFeedDraftItem<T> {
  readonly id: string;
  /** Why it is in the call ({@link DraftItemReason}). */
  readonly reason: DraftItemReason;
  /** The item as its branch shows it now; null when it is gone there (deleted). */
  readonly content: T | null;
  /**
   * Per `ownRows` table of the plugin's subscription to this kind of item,
   * its rows whose key column holds this item's id, as the branch shows
   * them. Empty when the plugin subscribes to no own rows of the kind.
   */
  readonly ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>;
}

/** The draft items of a call, by kind (only the kinds the plugin subscribes to are filled). */
export interface ContentFeedDraftItems {
  readonly modules: readonly ContentFeedDraftItem<ContentFeedModule>[];
  readonly sharedContent: readonly ContentFeedDraftItem<ContentFeedSharedContent>[];
  readonly lists: readonly ContentFeedDraftItem<ContentFeedDraftList>[];
  readonly pages: readonly ContentFeedDraftItem<ContentFeedDraftPage>[];
  /**
   * The plugin's own rows that were written (`items: "ownRows"`). A full
   * pass does not walk them: its last call rebuilds what they decide.
   */
  readonly ownRowChanges: readonly ContentFeedOwnRowChange[];
}

/**
 * What a handler is called with for the draft feed: the items a batch of
 * changes touched (one call per batch and branch, every subscribed kind
 * together), or a chunk of a full pass over the draft on main.
 *
 * The answer's `rows` land on `branchId`, where the change is (a chat's
 * branch publishes them with it). A draft answer carries no findings (the
 * Stage audit reads the stage feed's) and no collection entries (an index
 * is a Stage's). `requestFullPass` on a batch's call asks for every draft
 * item again (a change whose reach the plugin cannot name item by item);
 * a full pass ignores it.
 */
export interface ContentFeedDraftArgs extends ContentFeedDraftItems {
  readonly feed: "draft";
  /** The branch the changes are on (null: main). */
  readonly branchId: string | null;
  /** Set on the calls of a full pass over the draft (always on main). */
  readonly pass: ContentFeedPassProgress | null;
  /**
   * True on the last call of a full pass (no items). Rows keyed to an item
   * that no longer exists were removed by Caelo before it.
   */
  readonly final: boolean;
  readonly run: ContentFeedRunInputs;
  /** The answer to the previous call's `needs`: the items named, and own rows by value. */
  readonly more:
    | (ContentFeedDraftItems & {
        readonly ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>;
      })
    | null;
}

/** A call of either feed: switch on `args.feed`. */
export type ContentFeedCall = ContentFeedArgs | ContentFeedDraftArgs;

const keyValue = z.union([z.string().max(2000), z.number(), z.boolean()]);
const collectionName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

/**
 * What a feed handler answers. Core stores it in bulk; an answer of
 * `undefined` or `null` stores nothing.
 *
 * - `rows`: per own table, rows to write by key (`upsert`, the key's one
 *   row) and keys whose rows to delete.
 * - `collections`: per collection, documents to upsert and delete,
 *   replacements by field, and the search profile.
 * - `findings`: the plugin's Stage-audit findings for the pages of this
 *   call (and, on the `more` call, the pages of the call that asked). Core
 *   stores them per page: they replace what the page had, and a page
 *   delivered without a finding has none. A page that does not come again
 *   keeps its findings; a page the Stage no longer builds loses them. Each
 *   names the page it is about (`pageId`, one of the call's pages); at most
 *   {@link FEED_FINDINGS_PER_PAGE} per page. The Stage audit files them
 *   under `plugin.<slug>/<rule>` without calling the plugin.
 * - `needs`: what the handler lacks. Core fetches it for the whole chunk
 *   and calls once more with `more`; once per chunk.
 * - `requestFullPass` (any call of a Stage): every page again, in the
 *   background, because what the plugin judges every page by changed in a
 *   way core cannot see (a run input such as the vocabularies, or
 *   something the plugin saw on one of the call's pages). Caelo asks once,
 *   at the Stage's end, and the Stage's audit waits for the pass. On a
 *   draft batch's call: every draft item again, after the batch. Ignored
 *   in a full pass, which delivers every item anyway.
 */
export const contentFeedAnswer = z
  .object({
    rows: z
      .record(
        ident,
        z
          .object({
            upsert: z
              .array(
                z
                  .object({
                    key: z.record(ident, keyValue),
                    values: z.record(ident, z.unknown()),
                  })
                  .strict(),
              )
              .max(10_000)
              .optional(),
            delete: z.array(z.record(ident, keyValue)).max(10_000).optional(),
          })
          .strict(),
      )
      .optional(),
    collections: z
      .record(
        collectionName,
        z
          .object({
            upsert: z.array(z.record(z.string(), z.unknown())).max(10_000).optional(),
            delete: z.array(z.string().min(1).max(500)).max(10_000).optional(),
            replace: z
              .array(
                z
                  .object({
                    field: z.string().max(40),
                    values: z.array(z.string().max(500)).max(10_000),
                    docs: z.array(z.record(z.string(), z.unknown())).max(10_000),
                  })
                  .strict(),
              )
              .max(16)
              .optional(),
            profile: z.record(z.string(), z.unknown()).optional(),
          })
          .strict(),
      )
      .optional(),
    findings: z
      .array(pluginAuditFinding.required({ pageId: true }))
      .max(FEED_FINDINGS_PER_ANSWER)
      .optional(),
    requestFullPass: z.literal(true).optional(),
    needs: z
      .object({
        pages: z.array(z.string().uuid()).optional(),
        /** The draft feed only: other items of these kinds, as the call's branch shows them. */
        modules: z.array(z.string().uuid()).optional(),
        sharedContent: z.array(z.string().uuid()).optional(),
        lists: z.array(z.string().uuid()).optional(),
        ownRows: z
          .record(ident, z.object({ column: ident, values: z.array(keyValue) }).strict())
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ContentFeedAnswer = z.input<typeof contentFeedAnswer>;

/** `ctx.feed`: the plugin's own place in the content feed. */
export interface PluginFeed {
  /**
   * Ask for a full pass: every page of the staged page store again, in the
   * background, in chunks, with progress (`content_feed.status`). For a
   * plugin whose derived state needs rebuilding for a reason core cannot
   * see. A new version or new settings start one without asking.
   */
  requestFullPass(): Promise<void>;
}

/** Bytes a render call's whole tables and distinct values may take: they travel with every chunk. */
export const RENDER_OWN_ROWS_BYTES = 256 * 1024;

const renderRowsSpec = z
  .object({
    /**
     * The plugin's rows keyed to each item of the chunk (a module of a
     * deferrals call, a page of a list-sources call): every row of the
     * table whose `key` column holds one of the chunk's ids. `key` must
     * lead a declared index.
     */
    byItem: z
      .array(z.object({ table: ident, key: ident }).strict())
      .max(4)
      .optional(),
    /** Small tables read whole (settings, categories), host-paged. */
    tables: z.array(ident).max(8).optional(),
    /**
     * The distinct values of a column among the rows that match `where`
     * (the categories in use): one read, whatever the number of values.
     */
    distinct: z
      .array(
        z
          .object({
            table: ident,
            column: ident,
            where: z.record(ident, keyValue).optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
  })
  .strict();

/**
 * #1843 — the plugin's own rows that come with each render chunk, per
 * render point. Caelo reads them once per chunk, on the render's branch,
 * and hands them to the call (`args.ownRows`, `args.distinct`), so a render
 * hook reads none of its tables row by row.
 */
export const renderOwnRowsManifest = z
  .object({
    /** The deferrals call (`deferralsOperation`): items are the chunk's modules. */
    deferrals: renderRowsSpec.optional(),
    /** The list-sources call (`listSourcesOperation`): items are the chunk's pages. */
    listSources: renderRowsSpec.optional(),
  })
  .strict();

export type RenderOwnRowsManifest = z.infer<typeof renderOwnRowsManifest>;
export type RenderOwnRowsSpec = z.infer<typeof renderRowsSpec>;

/** The key of one declared distinct read in {@link RenderOwnRows.distinct}: `<table>.<column>`. */
export function renderDistinctKey(d: { readonly table: string; readonly column: string }): string {
  return `${d.table}.${d.column}`;
}

/**
 * What a render call carries of the plugin's own rows, when its point
 * declares `renderOwnRows`: per table, the rows keyed to the chunk's items
 * and the whole tables; per `<table>.<column>`, the distinct values.
 */
export interface RenderOwnRows {
  readonly ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>;
  readonly distinct: Readonly<Record<string, readonly (string | number | boolean | null)[]>>;
}
