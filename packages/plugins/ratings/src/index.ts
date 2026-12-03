// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-ratings — Tier-1 plugin: 1-5 star ratings of pages
 * (manifest format 2, epic #1893; docs in ../README.md).
 *
 * - A visitor's vote goes through the declared `submit` (proof-of-work, rate
 *   limit) into the outside twin of the `ratings` collect table. A
 *   compromised gateway can add votes, but read, change or delete none,
 *   and cannot touch an average: those live only in the admin.
 * - The admin collects the votes within the hour. Every five minutes the
 *   worker `_refresh` collects what is waiting, counts each consented
 *   visitor's newest live vote per page and every anonymous one, adds the
 *   imported totals, and writes `rating_aggregates` (only the pages whose
 *   numbers changed). Votes sent on the staging site are test data: shown
 *   in the panel, never counted.
 * - The rating is page data (`rating_summary`). The AI copies the module
 *   template `page-rating` onto the pages that should be rated; the build
 *   renders each page's rating into it and the plugin-data tick refreshes
 *   it after a recount. The runtime only posts votes (`runtime.ts`).
 * - The Stage audit names every placed module that still holds the
 *   `<caelo-rating>` element of ratings 1.x, which shows nothing now
 *   (`page-rating-outdated`, `outdated-markup.ts`).
 *
 * Consent: ratings is the plugin the gateway's visitor id (an entry of its
 * `__session` cookie) exists for. It declares the `visitor_id` purpose
 * (`functional`: a second vote replaces the first; it measures nothing)
 * and requires the consent-manager plugin, which asks the visitor. A
 * plugin that declares a purpose has its scripts parked until the visitor
 * grants its categories (core, `plugin-host/src/client-assets.ts`), so the
 * stars appear once functional cookies are allowed; the rating itself is
 * in the HTML for everyone.
 */

import {
  definePlugin,
  type PluginAdminQuery,
  type PluginContextTier1,
  type PluginWriteHintsArgs,
  VISITOR_ID_COOKIE,
  z,
} from "@caelo-cms/plugin-sdk";
import { PAGE_RATING, RATING_SUMMARY_SOURCE, RATINGS_TABLES } from "./data.js";
import { outdatedRatingModules } from "./outdated-markup.js";
import { RUNTIME_CSS, VOTE_RUNTIME_JS } from "./runtime.js";
import { RATINGS_SKILLS } from "./skills.js";
import { writeHints } from "./write-hints.js";

/** A visitor's vote (#1332): validated by the host before `submit` runs. */
const submitInput = z
  .object({
    pageId: z.string().uuid(),
    score: z.number().int().min(1).max(5),
  })
  .strict();

/** `panel_aggregates`: one page's rating, or the most-rated pages. */
const listAggregatesInput = z.object({ pageId: z.string().uuid().optional() }).strict();

/** `list_votes`: the panel's Live/Test filter, or both. */
const listVotesInput = z.object({ environment: z.enum(["live", "staging"]).optional() }).strict();

/** Most rows one `list` returns (the SDK's cap), and one bulk write. */
const PAGE_ROWS = 1000;

/**
 * Most vote pages one recount reads (pages of {@link PAGE_ROWS}). Past it
 * the run rewrites no average and fails loudly (it only prunes); pruning
 * superseded votes keeps a site well below it.
 */
const REFRESH_VOTE_PAGES = 100;

interface VoteRow {
  id: string;
  page_id: string;
  visitor_id: string | null;
  score: number;
  created_at: string;
}

interface AggregateRow {
  id: string;
  page_id: string;
  count: number;
  sum: number;
  average: number;
  average_whole: number | null;
  average_tenth: number | null;
  half_stars: number | null;
}

/** One imported total (`rating_totals`), checked by `check_rating_totals`. */
interface ImportedTotal {
  pageId: string;
  votes: number;
  starSum: number;
}

/** The plugin's storage handle; every admin-side operation reads and writes through it. */
function store(ctx: PluginContextTier1): PluginAdminQuery {
  if (!ctx.adminQuery) throw new Error("ratings: the host gave no storage handle (adminQuery)");
  return ctx.adminQuery;
}

/** Every imported total the live release shows (`ctx.imports`, paged by row id). */
async function importedTotals(ctx: PluginContextTier1): Promise<ImportedTotal[]> {
  if (!ctx.imports)
    throw new Error("ratings: the host gave no ctx.imports for the declared import kind");
  const out: ImportedTotal[] = [];
  let afterRowId: string | undefined;
  for (;;) {
    const rows = await ctx.imports.rows("rating_totals", {
      limit: PAGE_ROWS,
      ...(afterRowId ? { afterRowId } : {}),
    });
    for (const r of rows) {
      if (r.pageId === null) continue;
      out.push({
        pageId: r.pageId,
        votes: Number(r.values.votes),
        starSum: Number(r.values.starSum),
      });
    }
    if (rows.length < PAGE_ROWS) return out;
    afterRowId = rows[rows.length - 1]?.rowId;
  }
}

/** The stored numbers of one page's rating. */
function aggregateOf(count: number, sum: number) {
  const tenths = Math.round((sum / count) * 10);
  return {
    count,
    sum,
    average: Math.round((sum / count) * 100),
    average_whole: Math.floor(tenths / 10),
    average_tenth: tenths % 10,
    half_stars: Math.round((sum / count) * 2),
  };
}

type Aggregate = ReturnType<typeof aggregateOf>;

function sameAggregate(a: AggregateRow, b: Aggregate): boolean {
  return (
    a.count === b.count &&
    a.sum === b.sum &&
    a.average === b.average &&
    a.average_whole === b.average_whole &&
    a.average_tenth === b.average_tenth &&
    a.half_stars === b.half_stars
  );
}

/** Split `items` into chunks of at most {@link PAGE_ROWS}. */
function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += PAGE_ROWS) out.push(items.slice(i, i + PAGE_ROWS));
  return out;
}

const checkTotalsInput = z
  .object({
    importId: z.string().uuid(),
    rows: z.array(
      z
        .object({
          rowId: z.string().uuid(),
          sourceKey: z.string(),
          parentRowId: z.null(),
          pageId: z.string().uuid().nullable(),
          values: z
            .object({ page: z.string().nullable(), votes: z.number(), starSum: z.number() })
            .strict(),
          update: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export default definePlugin<PluginContextTier1>({
  slug: "ratings",
  version: "2.0.0",
  tier: 1,
  manifestFormat: 2,
  schema: {},
  tables: RATINGS_TABLES,
  listSources: [RATING_SUMMARY_SOURCE],
  moduleTemplates: [PAGE_RATING],
  /**
   * `background_workers`: the recount. `client_assets`: the vote runtime
   * on every page. `companion_skills`: the setup skill. `list_sources`: the
   * rating as page data. `cms_admin`: the Stage audit reads the modules
   * and where they show, and nothing else (`capabilityConstraints`).
   * Declared so the Owner sees them at approval.
   */
  requestedCapabilities: [
    "background_workers",
    "chat_runner_tools",
    "client_assets",
    "cms_admin",
    "companion_skills",
    "list_sources",
  ],
  capabilityConstraints: {
    cms_admin: { operations: ["modules.list", "modules.list_usage"] },
  },
  // The visitor id below exists only with the visitor's consent, and only
  // a consent provider can ask for it.
  requiresPlugins: ["consent-manager"],
  consentPurposes: [
    {
      key: "visitor_id",
      category: "functional",
      purpose:
        "Recognises the visitor's browser so a second rating of the same page replaces their first instead of counting twice.",
      cookies: [
        {
          name: VISITOR_ID_COOKIE,
          lifetime: "30 days",
          purpose:
            "Holds an anonymous id that remembers which ratings this browser gave, so the visitor can change their rating. The id is stored only after the visitor allows functional cookies and removed when they withdraw.",
        },
      ],
    },
  ],
  /** Visitor-facing surface (default deny — everything else is refused a visitor-context dispatch). */
  publicOperations: [
    {
      name: "submit",
      kind: "write",
      input: submitInput,
      rateLimit: { max: 20, windowSeconds: 60 },
      reads: [],
      // Adds a vote; the recount finds the visitor's earlier one.
      writes: ["ratings"],
      // One vote row per submit. A consented visitor's id lets the
      // recount keep only their newest vote per page; without consent
      // (#677) the vote is anonymous and counts on its own, bounded by the
      // per-address rate limit, the captcha and the daily cap.
      run: {
        action: "insert",
        table: "ratings",
        values: {
          page_id: { from: "input", field: "pageId" },
          visitor_id: { from: "visitor", key: "id" },
          score: { from: "input", field: "score" },
        },
        answer: { recorded: true, id: { from: "inserted-id" } },
      },
    },
  ],
  imports: [
    {
      kind: "rating_totals",
      label: "Rating totals",
      description:
        "The star ratings a page collected on another site, as totals: how many votes and the sum of their stars (1 to 5 each). They count on top of the votes the page gets here; one row per page.",
      sources:
        "WordPress: WP-PostRatings keeps post meta ratings_users (votes) and ratings_score (sum of stars); other rating plugins keep similar per-post totals. On a scale other than 1-5, convert the sum first.",
      release: "stage",
      fields: {
        page: { type: "pageRef" },
        votes: { type: "int", min: 1, max: 10_000_000 },
        starSum: {
          type: "int",
          min: 1,
          max: 50_000_000,
          description: "The sum of all votes' stars.",
        },
      },
      apply: "check_rating_totals",
    },
  ],
  operations: {
    /**
     * Data imports — every vote is 1 to 5 stars, so a total's star sum lies
     * between its vote count and five times it. Stores nothing: core keeps
     * the rows and `_refresh` reads them through `ctx.imports` once the
     * import is live.
     */
    check_rating_totals: async (_ctx, args) => {
      const input = checkTotalsInput.parse(args);
      const refused = input.rows
        .filter((r) => r.values.starSum < r.values.votes || r.values.starSum > r.values.votes * 5)
        .map((r) => ({
          rowId: r.rowId,
          detail: `starSum ${r.values.starSum} is not between votes (${r.values.votes}) and 5 x votes (${r.values.votes * 5}): convert the scale to 1-5 stars`,
        }));
      return { refused };
    },

    /** The ratings for the admin panel and the AI tool, most-rated first. */
    panel_aggregates: async (ctx, args) => {
      const input = listAggregatesInput.parse(args ?? {});
      const rows = await store(ctx).list<"rating_aggregates", AggregateRow>("rating_aggregates", {
        ...(input.pageId ? { page_id: input.pageId } : {}),
        orderBy: "count",
        orderDir: "desc",
        limit: 200,
      });
      return {
        aggregates: rows.map((r) => ({
          page_id: r.page_id,
          count: r.count,
          sum: r.sum,
          average: r.average,
        })),
      };
    },

    /** The newest votes for the panel, live and test ones unless filtered. */
    list_votes: async (ctx, args) => {
      const input = listVotesInput.parse(args ?? {});
      const rows = await store(ctx).list<"ratings", VoteRow & { environment: string }>("ratings", {
        ...(input.environment ? { environment: input.environment } : {}),
        orderBy: "created_at",
        orderDir: "desc",
        limit: 200,
      });
      return {
        votes: rows.map((r) => ({
          id: r.id,
          page_id: r.page_id,
          score: r.score,
          remembered: typeof r.visitor_id === "string" && r.visitor_id.length > 0 ? "yes" : "no",
          environment: r.environment,
          created_at: r.created_at,
        })),
      };
    },

    /**
     * The Stage audit's whole-site call (`siteAuditOperation`): the
     * modules that still hold the ratings 1.x element. Reads only.
     */
    audit: async (ctx) => ({ findings: await outdatedRatingModules(ctx) }),

    /** Core's write-hints hook (`write-hints.ts`): reads the AI's own module markup, writes nothing. */
    write_hints: async (_ctx, args) => ({
      hints: writeHints((args as PluginWriteHintsArgs).writes ?? []),
    }),

    /**
     * The recount: the worker every five minutes (#1140), the panel's
     * "Refresh now" and the AI tool. Collects the waiting votes, counts a
     * consented visitor's newest live vote per page and every anonymous
     * live vote, adds the imported totals the live release shows, and
     * writes the pages whose numbers changed. Superseded votes, and votes a
     * visitor could never have cast (a score outside 1-5: collected rows
     * are untrusted), are deleted once the averages are written.
     * Idempotent.
     */
    _refresh: async (ctx, _args) => {
      const q = store(ctx);
      await q.collectNow("ratings");
      const votes: VoteRow[] = [];
      let afterId: string | undefined;
      let truncated = false;
      for (let page = 0; ; page++) {
        if (page >= REFRESH_VOTE_PAGES) {
          truncated = true;
          break;
        }
        const batch = await q.list<"ratings", VoteRow>("ratings", {
          environment: "live",
          orderBy: "id",
          orderDir: "asc",
          limit: PAGE_ROWS,
          ...(afterId ? { afterId } : {}),
        });
        votes.push(...batch);
        if (batch.length < PAGE_ROWS) break;
        afterId = batch[batch.length - 1]?.id;
      }
      // Newest vote per (page, visitor); ties on created_at go to the larger id.
      const newest = new Map<string, VoteRow>();
      const dropped: string[] = [];
      const counted: VoteRow[] = [];
      for (const v of votes) {
        if (!Number.isInteger(v.score) || v.score < 1 || v.score > 5) {
          dropped.push(v.id);
          continue;
        }
        if (typeof v.visitor_id !== "string" || v.visitor_id.length === 0) {
          counted.push(v);
          continue;
        }
        const key = `${v.page_id}\0${v.visitor_id}`;
        const prev = newest.get(key);
        if (!prev) {
          newest.set(key, v);
          continue;
        }
        const at = new Date(v.created_at).getTime();
        const prevAt = new Date(prev.created_at).getTime();
        const later = at > prevAt || (at === prevAt && v.id > prev.id);
        dropped.push(later ? prev.id : v.id);
        if (later) newest.set(key, v);
      }
      if (truncated) {
        // An incomplete read must not rewrite averages: pages past it would
        // lose theirs and the rest would be wrong. The superseded votes it
        // found are still pruned, so the next run reads fewer; then refuse
        // loudly, on the worker's task row and to the panel's caller.
        for (const ids of chunks(dropped)) await q.deleteMany("ratings", ids);
        throw new Error(
          `_refresh: more than ${REFRESH_VOTE_PAGES * PAGE_ROWS} live votes to read in one run; the averages were left as they were (${dropped.length} superseded votes pruned, the next run reads fewer)`,
        );
      }
      counted.push(...newest.values());
      const buckets = new Map<string, { count: number; sum: number }>();
      const add = (pageId: string, count: number, sum: number) => {
        const b = buckets.get(pageId) ?? { count: 0, sum: 0 };
        b.count += count;
        b.sum += sum;
        buckets.set(pageId, b);
      };
      for (const v of counted) add(v.page_id, 1, v.score);
      // Data imports: the totals another site collected, as the live release
      // shows them, count on top of the votes cast here.
      for (const t of await importedTotals(ctx)) add(t.pageId, t.votes, t.starSum);

      const existing = await q.readAll<"rating_aggregates", AggregateRow>("rating_aggregates");
      const byPage = new Map(existing.map((e) => [e.page_id, e]));
      const now = new Date().toISOString();
      const changed: { key: { page_id: string }; values: Record<string, unknown> }[] = [];
      for (const [pageId, b] of buckets) {
        const next = aggregateOf(b.count, b.sum);
        const have = byPage.get(pageId);
        // An unchanged row is not written: a write marks the page for the
        // next plugin-data build, which would re-render it for nothing.
        if (have && sameAggregate(have, next)) continue;
        changed.push({ key: { page_id: pageId }, values: { ...next, updated_at: now } });
      }
      for (const part of chunks(changed)) await q.upsertMany("rating_aggregates", part);
      const gone = existing.filter((e) => !buckets.has(e.page_id)).map((e) => e.id);
      for (const ids of chunks(gone)) await q.deleteMany("rating_aggregates", ids);
      // Only once the new averages are written: a run that fails before
      // keeps every vote for the next one.
      for (const ids of chunks(dropped)) await q.deleteMany("ratings", ids);
      return {
        rated: buckets.size,
        refreshed: changed.length,
        removed: gone.length,
        pruned: dropped.length,
      };
    },
  },
  workers: [
    {
      name: "refresh_aggregates",
      cron: "*/5 * * * *",
      operationName: "_refresh",
    },
  ],
  /** Page ratings in the admin (rendered from this declaration). */
  adminPanels: [
    {
      slug: "ratings",
      title: "Ratings",
      description: "How visitors rate your pages.",
      icon: "star",
      permission: "settings.write",
      sections: [
        {
          kind: "table",
          id: "aggregates",
          title: "Page ratings",
          description:
            "Most-rated pages first, from the live site's votes and imported totals. Ratings are recounted every five minutes; refresh to recount now.",
          operation: "panel_aggregates",
          rowsKey: "aggregates",
          emptyMessage: "No ratings yet.",
          columns: [
            { key: "page_id", label: "Page", format: "page" },
            { key: "count", label: "Votes", format: "number" },
            { key: "average", label: "Average", format: "number", divisor: 100, decimals: 2 },
          ],
          actions: [
            {
              id: "refresh",
              label: "Refresh now",
              operation: "_refresh",
              variant: "secondary",
              successMessage: "Recounted the ratings: {refreshed} pages changed.",
            },
          ],
        },
        {
          kind: "table",
          id: "votes",
          title: "Newest votes",
          description:
            "The latest votes as they arrived. Votes from the staging site are marked as test data and never count.",
          operation: "list_votes",
          rowsKey: "votes",
          rowKey: "id",
          environments: { arg: "environment" },
          emptyMessage: "No votes yet.",
          columns: [
            { key: "page_id", label: "Page", format: "page" },
            { key: "score", label: "Stars", format: "number" },
            { key: "remembered", label: "Visitor remembered", format: "badge" },
            { key: "created_at", label: "Received", format: "datetime" },
          ],
        },
      ],
    },
  ],
  tools: [
    {
      name: "list_rating_aggregates",
      description:
        "Read the star ratings of pages: vote count, star sum and average (average is ×100, so 437 = 4.37 stars), most-rated first; pageId for one page. " +
        "Counts live votes plus imported totals, recounted every 5 minutes; call refresh_rating_aggregates first when the operator needs the very latest votes.",
      operationName: "panel_aggregates",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: { pageId: { type: "string", format: "uuid" } },
      },
    },
    {
      name: "refresh_rating_aggregates",
      description:
        "Recount the page ratings from the votes now, instead of waiting for the 5-minute recount. Safe to repeat; it only rebuilds derived numbers. If the site has more votes than one recount can read, it changes no average and says so.",
      operationName: "_refresh",
      requiredPermission: "settings.write",
      inputJsonSchema: { type: "object", additionalProperties: false, properties: {} },
    },
  ],
  /** The vote buttons' behaviour; loads on every page and stops at once where no rating control exists. */
  clientFiles: { "runtime.js": VOTE_RUNTIME_JS, "runtime.css": RUNTIME_CSS },
  siteAuditOperation: "audit",
  writeHintsOperation: "write_hints",
  // The hints read module markup only.
  writeHintsKinds: ["module"],
  skills: RATINGS_SKILLS,
});
