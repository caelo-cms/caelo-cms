// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #724 (rollout F) — reference integrity at the Stage boundary and
 * as a read op.
 *
 * Replaces the literal-path scan (`scanBranchInternalLinks`, #846): links
 * are references now, so the question is no longer "does this path match a
 * slug" but "does the referenced page exist, is it published, and does it
 * have a version in the rendering page's language" — answered by the same
 * resolver the render uses (links/reference-integrity.ts).
 *
 *   - {@link stageReferenceGate}: run by the Stage merge right after its
 *     replay, inside the merge transaction. A Stage never fails on the
 *     site's content (#1604): every problem comes back as a warning, a
 *     missing target first. The staging build shows such a link as the
 *     editor preview does and records it, and Publish live refuses it (the
 *     run's render report, the audit's `references` check).
 *   - {@link buildReferenceGate}: the same check where every build starts
 *     (`deploy.start_trigger`). A merge can only see what it merges: a
 *     page published in the panel changes the live row and leaves a chat
 *     nothing to merge, and a rebuild merges nothing at all (#1240). A
 *     production build refuses a missing target here; a Stage reports it,
 *     and records the same read under the Publish policy for its quality
 *     audit ({@link RecordedReferenceCheck}, #1594): the audit reports what
 *     the build rendered and reads the site no second time.
 *   - `links.check_references`: the read op behind the AI's `check_links`
 *     tool (chat and Power-MCP).
 *   - `links.publish_notice`: what a publish click tells the operator.
 *
 * Each check reads its scope once (`referencesOf`) and scans that read
 * per environment.
 */

import { defineOperation, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { err, type LinkTargetLookup, normaliseLinkPath, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type ActiveImportTargets, loadActiveImportTargets } from "../../links/import-targets.js";
import {
  buildLinkNotice,
  type LinkNotice,
  linkNoticeSchema,
  type NoticePage,
} from "../../links/link-notice.js";
import type { LinkTargets } from "../../links/link-targets.js";
import { scanMainReferences } from "../../links/reference-chunks.js";
import { REFERENCE_PROBLEMS } from "../../links/reference-fix.js";
import {
  type ReferenceCheckEnv,
  type ReferenceFinding,
  type ReferenceIssue,
  referenceIssuesUnder,
} from "../../links/reference-integrity.js";
import {
  loadBranchReferenceScope,
  loadMainReferenceScope,
  scanScopeChunked,
} from "../../links/reference-page-scan.js";
import {
  findingsFromRecords,
  pendingBranchKeys,
  rebuildReferenceKeyRows,
  updateReferenceRecords,
} from "../../links/reference-records.js";
import { jsonbParam } from "../../sql-helpers.js";
import { undrainedStageKeys } from "../../stage/build-record.js";
import { loadPublishPageUrlStyle } from "./public-urls.js";

/** Thrown when the site has no default deploy target (no URL style). */
export class ReferenceCheckUnavailable extends Error {}

/**
 * One scope's findings and its link targets, read once. Every policy the
 * caller weighs them by (a gate's environment, the audit's Publish policy,
 * the op's page paths) runs over them, so a check that answers two
 * questions does not read the site twice (#1594). A link resolves to the
 * same status under both gates (`createSiteLinkIndex`: only the editor
 * preview treats a draft target as resolved), so the findings are the same
 * for a Stage and for Publish live (`referenceIssuesUnder`, #1873).
 */
interface ScopeReferences {
  readonly findings: ReferenceFinding[];
  readonly lookup: LinkTargetLookup & { readonly targets: LinkTargets };
}

/**
 * Read and scan every stored link of one scope and every page and file it
 * can point at.
 *
 * The main line is scanned a chunk of pages at a time (#1882,
 * `scanMainReferences`): the check before every build must fit the
 * smallest admin at any site size. A chat branch is the draft as that
 * chat's preview shows it (#1926): the Stage's per-page records, with the
 * pages the branch's pending changes reach checked again in its view, or
 * the whole branch a chunk of pages at a time when no record serves it.
 *
 * @param opts.branchId the scope (null = main line).
 * @param opts.pluginScopeBranchId the scope plugins answer in, when it
 *   differs (the Stage merge: main read in-transaction, plugins asked as
 *   the merged branch — see loadReferenceSources).
 * @param env the index's environment; it changes no finding.
 */
async function referencesOf(
  tx: TransactionRunner,
  opts: { readonly branchId: string | null; readonly pluginScopeBranchId?: string | null },
  env: ReferenceCheckEnv,
): Promise<ScopeReferences> {
  const pageUrlStyle = await loadPublishPageUrlStyle(tx);
  if (pageUrlStyle === null) {
    throw new ReferenceCheckUnavailable(
      "no default deploy target — the link check needs the page URL style of the target Publish serves. " +
        "Next step: run the cms_admin migrations (they seed the production target) or mark a deploy target as default under Ops → Deploy.",
    );
  }
  const pluginScope =
    opts.pluginScopeBranchId === undefined ? opts.branchId : opts.pluginScopeBranchId;
  const importTargets = await activeImportTargets(tx, pluginScope);
  if (opts.branchId === null) {
    return scanMainReferences(tx, {
      env,
      pageUrlStyle,
      importTargets,
      pluginScopeBranchId: pluginScope,
    });
  }
  // #1926 — a chat branch: the Stage's per-page records with the pages its
  // pending changes (and the main line's since the last Stage) reach checked
  // again in its view; the whole branch, a chunk of pages at a time, when
  // the records cannot serve it.
  const scope = await loadBranchReferenceScope(tx, opts.branchId, {
    env,
    pageUrlStyle,
    importTargets,
  });
  const target = await stagingTargetId(tx);
  let findings: ReferenceFinding[] | null = null;
  // Review of #1926 — the draft head before the main line's undrained
  // changes: a change that leaves the head for the main line in between is
  // in one of the two.
  const pending = target === null ? null : await pendingBranchKeys(tx, opts.branchId);
  const undrained =
    target === null || pending === null ? null : await undrainedStageKeys(tx, target);
  if (target !== null && pending !== null && undrained !== null) {
    findings = await findingsFromRecords(tx, target, scope, [...pending, ...undrained]);
  }
  return { findings: findings ?? (await scanScopeChunked(tx, scope)), lookup: scope.lookup };
}

/** The staging target a Stage builds (`stage_changes`: the target named `staging`). */
async function stagingTargetId(tx: TransactionRunner): Promise<string | null> {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'
  `)) as unknown as { id: string }[];
  return rows[0]?.id ?? null;
}

/**
 * Check every stored link of one scope.
 *
 * @param opts.branchId the scope (null = main line).
 * @param opts.pluginScopeBranchId the scope plugins answer in, when it
 *   differs (the Stage merge: main read in-transaction, plugins asked as
 *   the merged branch — see loadReferenceSources).
 */
export async function checkReferences(
  tx: TransactionRunner,
  opts: {
    readonly branchId: string | null;
    readonly env: ReferenceCheckEnv;
    readonly pluginScopeBranchId?: string | null;
  },
): Promise<ReferenceIssue[]> {
  return referenceIssuesUnder((await referencesOf(tx, opts, opts.env)).findings, opts.env);
}

/**
 * Rollout E — pages an active site import has planned but not built yet.
 * While the run is active, a link to one stays literal on purpose
 * (`import_run_links`) and must not block a Stage; it is reported as
 * `pending-import-link`. Once the run finalises its links
 * (`imports.resolve_links`, or its cleanup) it is no longer active and
 * anything still unresolved follows the normal rules.
 *
 * @param branchId the scope's branch; null = the main line, which sees
 *   every active run's planned pages (the quality check reads main).
 */
async function activeImportTargets(
  tx: TransactionRunner,
  branchId: string | null,
): Promise<ActiveImportTargets | null> {
  const branches = branchId
    ? [branchId]
    : (
        (await tx.execute(sql`
          SELECT DISTINCT cs.chat_branch_id::text AS branch_id
            FROM import_runs r
            JOIN chat_sessions cs ON cs.id = r.chat_session_id
           WHERE r.status NOT IN ('completed', 'failed') AND cs.chat_branch_id IS NOT NULL
        `)) as unknown as { branch_id: string }[]
      ).map((r) => r.branch_id);
  const found: ActiveImportTargets[] = [];
  for (const b of branches) {
    const t = await loadActiveImportTargets(tx, b);
    if (t) found.push(t);
  }
  if (found.length <= 1) return found[0] ?? null;
  // Main line: every active run's planned pages at once.
  const runsByPath = new Map<string, string[]>();
  const rebuiltByPath = new Map<string, string>();
  for (const t of found) {
    for (const [path, runs] of t.runsByPath) {
      runsByPath.set(path, [...(runsByPath.get(path) ?? []), ...runs]);
    }
    for (const [path, pageId] of t.rebuiltByPath) rebuiltByPath.set(path, pageId);
  }
  return {
    runsByPath,
    rebuiltByPath,
    sourceHosts: [...new Set(found.flatMap((t) => t.sourceHosts))],
  };
}

/** Most blocking issues one production-build refusal lists (check_links has them all). */
const REFUSAL_MESSAGE_ISSUES = 8;
/** Most warnings a merge result carries. */
const STAGE_WARNINGS = 50;

/** What the Stage merge learns from the check. */
export type StageReferenceGate =
  | { readonly ok: true; readonly warnings: string[] }
  | { readonly ok: false; readonly message: string };

/**
 * The scope plugins answer the Stage gate in: the post-merge state.
 *
 * Plugin calls join the merge's transaction (#1254), so main already
 * shows the merge's own writes. When the merge took no plugin rows, the
 * plugins' storage is main — ask on main; asking as the branch would show
 * a selected-header Stage's unselected changes. When it took plugin rows,
 * it took every pending plugin row of the branch (the merge's
 * completeness check refuses anything less), so the branch view is the
 * post-merge plugin storage too — ask as the branch. Mirrors
 * `refreshLivePathsAfterMerge`, which composes post-merge paths the same way.
 */
export function stagePluginScope(
  mergedBranchId: string,
  opts: { readonly pluginRowsMerged: boolean },
): string | null {
  return opts.pluginRowsMerged ? mergedBranchId : null;
}

/**
 * The Stage gate: main line after the merge's replay, Stage policy. It
 * refuses only when the check cannot run (no deploy target); every content
 * problem is a warning (#1604).
 * Call inside the merge transaction, after the replay.
 *
 * @param opts.pluginRowsMerged whether the merge replayed plugin rows
 *   (see {@link stagePluginScope}).
 */
export async function stageReferenceGate(
  tx: TransactionRunner,
  mergedBranchId: string,
  opts: { readonly pluginRowsMerged: boolean },
): Promise<StageReferenceGate> {
  let issues: ReferenceIssue[];
  try {
    issues = await checkReferences(tx, {
      branchId: null,
      env: "staging",
      pluginScopeBranchId: stagePluginScope(mergedBranchId, opts),
    });
  } catch (e) {
    if (e instanceof ReferenceCheckUnavailable) return { ok: false, message: e.message };
    throw e;
  }
  return { ok: true, warnings: stageWarnings(issues) };
}

/** The refusal of a production build whose stored references point at nothing. */
function refusalMessage(blocking: readonly ReferenceIssue[]): string {
  const listed = blocking
    .slice(0, REFUSAL_MESSAGE_ISSUES)
    .map((i, n) => `(${n + 1}) ${i.message}`)
    .join(" ");
  const more =
    blocking.length > REFUSAL_MESSAGE_ISSUES
      ? ` …and ${blocking.length - REFUSAL_MESSAGE_ISSUES} more (check_links lists every one).`
      : "";
  return `Build refused — ${blocking.length} stored reference(s) point at a page, file, list, vocabulary entry or module that does not exist, so the build would ship broken links or content: ${listed}${more} Fix each one with the tool it names, Stage again, then Publish live.`;
}

/** A link with no same-language target on a published page (#1240). */
function shipsAcrossLanguages(i: ReferenceIssue): boolean {
  return i.problem === "variant-missing" && i.shipped;
}

/**
 * Warnings besides the language links, which the link notice reports. A
 * Stage's blocking problems (a missing target) come first: Publish live
 * refuses them (#1604).
 */
function stageWarnings(issues: readonly ReferenceIssue[]): string[] {
  return issues
    .filter((i) => !shipsAcrossLanguages(i))
    .sort((a, b) => Number(b.severity === "block") - Number(a.severity === "block"))
    .slice(0, STAGE_WARNINGS)
    .map((i) => i.message);
}

/** The titles and paths a notice names, for the pages `issues` mention. */
async function noticePages(
  tx: TransactionRunner,
  issues: readonly ReferenceIssue[],
): Promise<Map<string, NoticePage>> {
  const ids = [
    ...new Set(
      issues.flatMap((i) => (i.targetPageId ? [i.targetPageId, ...i.pageIds] : [...i.pageIds])),
    ),
  ];
  if (ids.length === 0) return new Map();
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, title, current_path AS path FROM pages
    WHERE id = ANY(${uuidArray(ids)}) AND deleted_at IS NULL
  `)) as unknown as { id: string; title: string; path: string }[];
  return new Map(rows.map((r) => [r.id, { title: r.title, path: r.path }]));
}

/** What a build learns from the check before it starts. */
export type BuildReferenceGate =
  | {
      readonly ok: true;
      readonly warnings: string[];
      /** Staging: the language links this build renders; Publish live refuses them. */
      readonly notice: LinkNotice | null;
      /**
       * Staging: the same read under the Publish policy, which the Stage's
       * quality audit reports (`deploy_runs.reference_check`). Null for a
       * production build: it has no audit.
       */
      readonly audit: RecordedReferenceCheck | null;
    }
  | { readonly ok: false; readonly message: string };

/**
 * The check where a build starts, over the main line it renders. Every
 * Stage and rebuild passes here, whatever it merged.
 *
 * Production refuses only what the generator cannot render (a deleted
 * target, a link with no same-language page), so nothing the check can
 * name reaches a production build's render gate. A draft target renders,
 * and whether one may ship is the quality gate's decision: an Owner can
 * accept it. A Stage refuses nothing of the site's content (#1604): its
 * problems are warnings, the build renders them as the editor preview
 * does and records them, and Publish live refuses that build.
 *
 * A staging build also scans the same read under the Publish policy for its
 * quality audit (#1594): the audit reports the links of the state the build
 * rendered, and reads the site no second time.
 *
 * Call inside a transaction, on the main line.
 */
export async function buildReferenceGate(
  tx: TransactionRunner,
  env: ReferenceCheckEnv,
): Promise<BuildReferenceGate> {
  let loaded: ScopeReferences;
  try {
    loaded = await referencesOf(tx, { branchId: null }, env);
  } catch (e) {
    if (e instanceof ReferenceCheckUnavailable) return { ok: false, message: e.message };
    throw e;
  }
  // One scan for both policies: the Stage's and, for its audit, Publish live's.
  const { findings } = loaded;
  const issues = referenceIssuesUnder(findings, env);
  const blocking = issues.filter(
    (i) => i.severity === "block" && i.problem !== "unpublished-target",
  );
  if (blocking.length > 0 && env === "production") {
    const language = blocking.filter(shipsAcrossLanguages);
    const notice = buildLinkNotice(language, await noticePages(tx, language));
    return {
      ok: false,
      message:
        notice !== null && language.length === blocking.length
          ? notice.operatorText
          : refusalMessage(blocking),
    };
  }
  const language = issues.filter(shipsAcrossLanguages);
  return {
    ok: true,
    warnings: stageWarnings(issues),
    notice: buildLinkNotice(language, await noticePages(tx, language)),
    audit:
      env === "staging"
        ? recordForAudit(referenceIssuesUnder(findings, "production"), pathsOf(loaded))
        : null,
  };
}

const placeSchema = z.looseObject({ kind: z.string() });

const problemSchema = z.enum(REFERENCE_PROBLEMS);

const issueSchema = z.object({
  problem: problemSchema,
  severity: z.enum(["block", "warning"]),
  target: z.string(),
  /** The page the link resolves to (null: a media file, a deleted page, no match). */
  targetPageId: z.string().nullable(),
  /** That page's path in the checked scope. */
  targetPath: z.string().nullable(),
  variant: z.string().nullable(),
  where: z.string(),
  place: placeSchema,
  pageIds: z.array(z.string()),
  pagePaths: z.array(z.string()),
  shipped: z.boolean(),
  area: z.string(),
  message: z.string(),
  fix: z.object({ tool: z.string(), hint: z.string() }),
});

type IssueView = z.infer<typeof issueSchema>;

/** Page id → path in the loaded scope. */
function pathsOf(loaded: ScopeReferences): ReadonlyMap<string, string> {
  return new Map(loaded.lookup.targets.pages.map((p) => [p.id, p.path]));
}

/** An issue as the op returns it and the audit record keeps it: with the scope's paths. */
function issueView(i: ReferenceIssue, paths: ReadonlyMap<string, string>): IssueView {
  return {
    ...i,
    place: { ...i.place },
    pageIds: [...i.pageIds],
    pagePaths: i.pageIds.map((id) => paths.get(id) ?? id),
    targetPath: i.targetPageId === null ? null : (paths.get(i.targetPageId) ?? null),
  };
}

/** Most issues the audit record keeps per list: what one `links.check_references` call returns. */
export const RECORDED_REFERENCE_ISSUES = 500;

/**
 * The problems of a link the staged build renders to a page a visitor of
 * live may not get: a draft target, or no page in the linking page's
 * language (#1240, staging renders the target in its own language).
 */
const DRAFT_LINK_PROBLEMS: ReadonlySet<ReferenceIssue["problem"]> = new Set([
  "unpublished-target",
  "variant-missing",
]);

/**
 * A staging build's link check under the Publish policy, recorded with the
 * run for its quality audit (#1594, `deploy_runs.reference_check`).
 */
export const recordedReferenceCheckSchema = z
  .object({
    /** Every issue, blocks first, cut at {@link RECORDED_REFERENCE_ISSUES}. */
    issues: z.array(issueSchema).max(RECORDED_REFERENCE_ISSUES),
    /** True when the check found more issues than `issues` keeps. */
    truncated: z.boolean(),
    /**
     * The draft and language links among them, cut the same way: the staged
     * build's `links` check skips what these already report.
     */
    draftLinks: z.array(issueSchema).max(RECORDED_REFERENCE_ISSUES),
  })
  .strict();

/** A parsed {@link recordedReferenceCheckSchema}. */
export type RecordedReferenceCheck = z.infer<typeof recordedReferenceCheckSchema>;

function recordForAudit(
  issues: readonly ReferenceIssue[],
  paths: ReadonlyMap<string, string>,
): RecordedReferenceCheck {
  return {
    issues: issues.slice(0, RECORDED_REFERENCE_ISSUES).map((i) => issueView(i, paths)),
    truncated: issues.length > RECORDED_REFERENCE_ISSUES,
    draftLinks: issues
      .filter((i) => DRAFT_LINK_PROBLEMS.has(i.problem))
      .slice(0, RECORDED_REFERENCE_ISSUES)
      .map((i) => issueView(i, paths)),
  };
}

export const checkReferencesInput = z
  .object({
    /**
     * Which gate to check for: `stage` (a draft target is a warning) or
     * `publish` (Publish live / promote: a draft target blocks).
     */
    for: z.enum(["stage", "publish"]).default("publish"),
    /** Only issues on this page (plus site-wide places: plugin data). */
    pageId: z.string().uuid().optional(),
    /** Same as pageId, by the page's path (`/about`). */
    pagePath: z.string().min(1).max(2000).optional(),
    /** False = blocking issues only. */
    includeWarnings: z.boolean().default(true),
    /** Only these problems (all when absent). */
    problems: z.array(problemSchema).min(1).optional(),
    limit: z.number().int().min(1).max(RECORDED_REFERENCE_ISSUES).default(100),
  })
  .strict();

export const checkReferencesOp = defineOperation({
  name: "links.check_references",
  // Why site-wide: a link check reads every link of the site by purpose.
  readScope: "site",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: checkReferencesInput,
  output: z.object({
    env: z.enum(["staging", "production"]),
    /** `draft` = the caller's chat branch as its preview shows it; `main` = what is staged. */
    scope: z.enum(["main", "draft"]),
    blocking: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
    issues: z.array(issueSchema),
    /** True when more issues matched than `limit` returned (blocks come first). */
    truncated: z.boolean(),
  }),
  handler: async (ctx, input, tx) => {
    const branchId = ctx.chatBranchId ?? null;
    const env: ReferenceCheckEnv = input.for === "stage" ? "staging" : "production";
    let loaded: ScopeReferences;
    try {
      loaded = await referencesOf(tx, { branchId }, env);
    } catch (e) {
      if (e instanceof ReferenceCheckUnavailable) {
        return err({
          kind: "HandlerError",
          operation: "links.check_references",
          message: e.message,
        });
      }
      throw e;
    }
    const issues = referenceIssuesUnder(loaded.findings, env);
    const { lookup } = loaded;
    const paths = pathsOf(loaded);
    let pageFilter: string | null = input.pageId ?? null;
    if (input.pagePath !== undefined) {
      const id = lookup.pageIdForPath(
        normaliseLinkPath(input.pagePath.startsWith("/") ? input.pagePath : `/${input.pagePath}`),
      );
      if (id === null) {
        return err({
          kind: "HandlerError",
          operation: "links.check_references",
          message: `no page has the path "${input.pagePath}". Next step: list_pages shows every page's path; or call check_links without a page filter.`,
        });
      }
      pageFilter = id;
    }
    const matching = issues.filter(
      (i) =>
        (input.includeWarnings || i.severity === "block") &&
        (input.problems === undefined || input.problems.includes(i.problem)) &&
        (pageFilter === null ||
          i.pageIds.includes(pageFilter) ||
          // Site-wide places (plugin data) render on every page.
          (i.pageIds.length === 0 && i.shipped)),
    );
    return ok({
      env,
      scope: branchId ? ("draft" as const) : ("main" as const),
      blocking: matching.filter((i) => i.severity === "block").length,
      warnings: matching.filter((i) => i.severity === "warning").length,
      issues: matching.slice(0, input.limit).map((i) => issueView(i, paths)),
      truncated: matching.length > input.limit,
    });
  },
});

/**
 * #1926 — a Stage's link check, after its drain: the target's per-page
 * records brought up to date for the pages a change reached (every page,
 * in chunks, when the records cannot be planned from;
 * `links/reference-records.ts`). Records the run's check under the Publish
 * policy for its audit and Publish live (`deploy_runs.reference_check`), and
 * answers the Stage's warnings and language-link notice. It refuses only
 * when the check cannot run (no default deploy target).
 */
export const stageReferencesOp = defineOperation({
  name: "links.stage_references",
  // Why site-wide: the Stage's link check; it reads every page only when its
  // records cannot be planned from (the first Stage, a change it does not
  // follow page by page), otherwise the pages a change reached.
  readScope: "site",
  // Why system-only: a step of deploy.trigger's Stage, which runs it after its drain.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      targetId: z.string().uuid(),
      runId: z.string().uuid(),
      /** The Stage's drain mark: the changed keys up to it. */
      keysThrough: z.string().regex(/^\d+$/).nullable(),
      /** Why the Stage builds every page (it checks every page too); null: it plans. */
      force: z.string().min(1).max(2000).nullable(),
    })
    .strict(),
  output: z.object({
    warnings: z.array(z.string()),
    notice: linkNoticeSchema.nullable(),
    everyPage: z.string().nullable(),
    checked: z.number().int().nonnegative(),
  }),
  handler: async (_ctx, input, tx) => {
    const pageUrlStyle = await loadPublishPageUrlStyle(tx);
    if (pageUrlStyle === null) {
      return err({
        kind: "HandlerError",
        operation: "links.stage_references",
        message:
          "no default deploy target — the link check needs the page URL style of the target Publish serves. " +
          "Next step: run the cms_admin migrations (they seed the production target) or mark a deploy target as default under Ops → Deploy.",
      });
    }
    const scope = await loadMainReferenceScope(tx, {
      env: "staging",
      pageUrlStyle,
      importTargets: await activeImportTargets(tx, null),
      pluginScopeBranchId: null,
    });
    const update = await updateReferenceRecords(tx, {
      targetId: input.targetId,
      runId: input.runId,
      keysThrough: input.keysThrough,
      force: input.force,
      scope,
    });
    const issues = referenceIssuesUnder(update.findings, "staging");
    const language = issues.filter(shipsAcrossLanguages);
    const paths = new Map(scope.targets.pages.map((p) => [p.id, p.path]));
    await tx.execute(sql`
      UPDATE deploy_runs
      SET reference_check = ${jsonbParam(
        recordForAudit(referenceIssuesUnder(update.findings, "production"), paths),
      )}
      WHERE id = ${input.runId}::uuid
    `);
    return ok({
      warnings: stageWarnings(issues),
      notice: buildLinkNotice(language, await noticePages(tx, language)),
      everyPage: update.everyPage,
      checked: update.checked,
    });
  },
});

/**
 * #1926, review — CLAUDE.md §2 (derived state is rebuildable): the staging
 * target's reference records written anew from the main line, every page in
 * chunks, as a Stage does when it cannot plan from them. The records it
 * leaves equal the ones the Stages maintained (`reference-records`
 * integration test). It records no run's check: a Stage does that.
 */
export const rebuildReferenceRecordsOp = defineOperation({
  name: "links.rebuild_reference_records",
  // Why site-wide: a rebuild of derived state from its source reads every page by purpose.
  readScope: "site",
  // Why system-only: maintenance of the Stage's derived state; nobody decides it.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ targetId: z.string().uuid() }).strict(),
  output: z.object({ checked: z.number().int().nonnegative() }),
  handler: async (_ctx, input, tx) => {
    const pageUrlStyle = await loadPublishPageUrlStyle(tx);
    if (pageUrlStyle === null) {
      return err({
        kind: "HandlerError",
        operation: "links.rebuild_reference_records",
        message:
          "no default deploy target — the link check needs the page URL style of the target Publish serves. " +
          "Next step: run the cms_admin migrations (they seed the production target) or mark a deploy target as default under Ops → Deploy.",
      });
    }
    const scope = await loadMainReferenceScope(tx, {
      env: "staging",
      pageUrlStyle,
      importTargets: await activeImportTargets(tx, null),
      pluginScopeBranchId: null,
    });
    // #1964 — the keys as rows from their arrays, then the records anew.
    await rebuildReferenceKeyRows(tx, input.targetId);
    // The changed keys stay for the next Stage, which reads them as before.
    const marked = (await tx.execute(sql`
      SELECT keys_through::text AS through FROM stage_reference_state
      WHERE target_id = ${input.targetId}::uuid
    `)) as unknown as { through: string | null }[];
    const update = await updateReferenceRecords(tx, {
      targetId: input.targetId,
      runId: null,
      keysThrough: marked[0]?.through ?? "0",
      force: "a rebuild of the link check's records",
      scope,
    });
    return ok({ checked: update.checked });
  },
});

export const publishNoticeOp = defineOperation({
  name: "links.publish_notice",
  // Why site-wide: a link check reads every link of the site by purpose. It
  // is its own read, not part of pages.set_status(_many): those stay
  // O(request), and a status write must not fail on a link check.
  readScope: "site",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ pageIds: z.array(z.string().uuid()).min(1).max(5_000) }).strict(),
  output: z.object({ notice: linkNoticeSchema.nullable() }),
  handler: async (ctx, input, tx) => {
    let issues: ReferenceIssue[];
    try {
      issues = await checkReferences(tx, {
        branchId: ctx.chatBranchId ?? null,
        env: "production",
      });
    } catch (e) {
      if (e instanceof ReferenceCheckUnavailable) {
        return err({
          kind: "HandlerError",
          operation: "links.publish_notice",
          message: e.message,
        });
      }
      throw e;
    }
    const published = new Set(input.pageIds);
    const blocking = issues.filter(
      (i) => i.severity === "block" && i.pageIds.some((id) => published.has(id)),
    );
    return ok({ notice: buildLinkNotice(blocking, await noticePages(tx, blocking)) });
  },
});
