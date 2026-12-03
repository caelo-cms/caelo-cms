// SPDX-License-Identifier: MPL-2.0

/**
 * #1268 — what Live Edit loads after first paint.
 *
 * Opening the editor once awaited about twenty reads in a row. One of them,
 * the other-chats banner's read, ran into the 60 s statement timeout on a
 * large shared draft (searchVIU, 2026-10-30/31), so the operator saw
 * nothing for a minute. First paint now waits only for the page, the
 * chat and its transcript (`edit/+page.server.ts`); everything here
 * streams in, and a part that fails says so where it would show
 * (`Streamed`, CLAUDE.md §2).
 *
 * #1853 — the reads run as one composed operation in one transaction
 * (`editor.read_parts`), not as some fifteen transactions in three lanes:
 *   - toolbar: the change count, deploy state, "View live" and the page's
 *     SEO;
 *   - picker: recently edited pages, the site's first pages, the root
 *     page, the modules (the search box searches the rest on the server,
 *     #1269 — the editor never reads every page);
 *   - drafts: the operator's own conversations with draft changes, for the
 *     Draft changes panel.
 * Every read there is bounded (#1856, #1860), so the parts arrive together
 * and a load holds one pooled connection for them. A part whose read
 * failed says so where it shows; a failed statement fails them all.
 */

import { type EditorPartsRead, stagingServedByGateway } from "@caelo-cms/admin-core";
import { execute, type QueryError } from "@caelo-cms/query-api";
import type { ExecutionContext, Result } from "@caelo-cms/shared";
import type { ChatModule } from "#lib/components/chat/types.js";
import type { DraftChat } from "#lib/components/edit/draft-chats.js";
import { type Streamed, settle } from "#lib/streamed.js";
import { type EditPage, toEditPage } from "./edit-active-page.js";
import { type LiveLinks, liveLinksFrom } from "./live-links.js";
import { opErrorMessage } from "./op-error.js";
import { ownDraftChatsFrom } from "./own-drafts.js";
import { type PageSeoInfo, pageSeoInfoFrom } from "./page-seo-info.js";
import { getQueryContext } from "./query.js";
import { SLOW_STEP_MS } from "./server-timing.js";
import { openStagingHref } from "./staging-link.js";

/** Where staging and live stand, for the Staging and Publish live controls. */
export interface DeployState {
  /** v0.8.0 — the last succeeded staging build, for the Promote dialog header. */
  readonly lastStaged: { runId: string; finishedAt: string; previewUrl: string | null } | null;
  /** v0.10.12 — the last succeeded production deploy. */
  readonly lastPublishedLive: {
    runId: string;
    finishedAt: string;
    fromRunId: string | null;
  } | null;
  /** Whether live carries the last staged build; null when either is missing. */
  readonly productionMatchesStaging: boolean | null;
  /** #1207 — the newest staging build when it failed: Publish live then closes. */
  readonly lastStageFailure: { runId: string; error: string } | null;
}

/** The streamed parts of the Live Edit load. */
export interface EditorStream {
  /**
   * #1269 — one page of `pages.list` (the oldest pages, as it orders), and
   * whether the site has more: what the search box lists before typing.
   */
  readonly firstPages: Promise<Streamed<{ pages: EditPage[]; more: boolean }>>;
  /** #1207 — the pages changed last, newest first: what the search offers before typing. */
  readonly recentPages: Promise<Streamed<EditPage[]>>;
  /** #1269 — the page composed at "/" in the chat's view (null: none): the editor opens it once it exists. */
  readonly rootPage: Promise<Streamed<{ pageId: string | null }>>;
  readonly modules: Promise<Streamed<ChatModule[]>>;
  /** P6.6 — the modules this chat changed, for the Diff panel. */
  readonly branchEditedModuleIds: Promise<Streamed<string[]>>;
  /** v0.2.76 — distinct entities this chat changed: the Diff count and Stage. */
  readonly branchChangeCount: Promise<Streamed<number>>;
  /** The operator's own conversations with draft changes, most recently active first. */
  readonly draftChats: Promise<Streamed<DraftChat[]>>;
  readonly deployState: Promise<Streamed<DeployState>>;
  /** "View live" in the Publish live menu. */
  readonly live: Promise<Streamed<LiveLinks>>;
  /** #1156 — the shown page's SEO in this chat's view; null without a page. */
  readonly pageSeo: Promise<Streamed<PageSeoInfo | { readonly error: string } | null>>;
}

export interface EditorStreamInput {
  /** The operator's context (chat ops resolve the chat's own binding). */
  readonly ctx: ExecutionContext;
  /** The operator's context in the chat's branch view. */
  readonly branchCtx: ExecutionContext;
  readonly chatSessionId: string;
  /** The page first paint opened, in the branch view; null on an empty site. */
  readonly activePage: EditPage | null;
  /** The pages main has among the first-paint lookup, to find main's version. */
  readonly mainCandidates: readonly EditPage[];
}

/**
 * Starts the streamed read of the Live Edit load and returns a promise per
 * part. #1853 — the parts' reads run as one composed operation in one
 * transaction (`editor.read_parts`); each part is derived from its raw
 * answers and fails on its own when its read failed. They arrive together.
 */
export function streamEditorParts(input: EditorStreamInput): EditorStream {
  const { ctx, branchCtx, chatSessionId, activePage } = input;
  const known = activePage ? input.mainCandidates.find((p) => p.id === activePage.id) : undefined;
  const parts = readParts(ctx, {
    chatSessionId,
    chatBranchId: branchCtx.chatBranchId ?? "",
    pageId: activePage?.id ?? null,
    readMainPage: activePage !== null && known === undefined,
  });
  // The share images ask plugins, which answer only outside a held
  // transaction (`pages_seo.share_images` is a read operation): read on
  // their own, alongside the composed read.
  const { adapter, registry } = getQueryContext();
  const shareImages = activePage
    ? execute(registry, adapter, branchCtx, "pages_seo.share_images", {
        pageIds: [activePage.id],
      })
    : null;
  // Awaited by the SEO part after `editor.read_parts`: a throw before then
  // reaches it there, not as an unhandled rejection.
  shareImages?.catch(() => undefined);
  const run = <T>(what: string, derive: (p: EditorPartsRead) => T | Promise<T>) =>
    settle(what, async () => derive(await parts), logSlowStep);

  // Main's version of the shown page: its title tells the SEO info whether
  // the draft changed it, its path where it is live. Absent = created in
  // the draft.
  const mainPageOf = (p: EditorPartsRead): EditPage | null => {
    if (!activePage) return null;
    if (known) return known;
    const v = partValue<{ pages: EditPage[] }>(p.mainPage, "pages.list");
    return v.pages[0] ? toEditPage(v.pages[0]) : null;
  };

  const branchChangeCount = run(
    "The change count",
    (p) => partValue<{ count: number }>(p.changeCount, "chat.branch_change_count").count,
  );
  const deployState = run("The deploy state", (p) =>
    deployStateFromRuns(
      partValue<{ runs: DeployRunRow[] }>(p.deployRuns, "deploy.list_runs").runs,
      stagingServedByGateway(process.env.CAELO_PROVIDER),
    ),
  );
  const live = run("The live links", async (p) => {
    const deploy = await deployState;
    if (!deploy.ok) throw new Error("the deploy state is missing");
    return liveLinksFrom(
      p.siteSeo,
      p.deployTargets,
      mainPageOf(p),
      deploy.value.productionMatchesStaging,
    );
  });
  const pageSeo = run("The page's SEO", async (p) =>
    activePage && p.pageSeo && shareImages
      ? pageSeoInfoFrom(p.pageSeo, await shareImages, activePage, mainPageOf(p)?.title ?? null)
      : null,
  );
  const recentPages = run("Recently edited pages", (p) =>
    partValue<EditPage[]>(p.recentPages, "pages.list").map(toEditPage),
  );
  const firstPages = run("The page list", (p) => {
    const v = partValue<{ pages: EditPage[]; nextCursor: string | null }>(
      p.firstPages,
      "pages.list",
    );
    return { pages: v.pages.map(toEditPage), more: v.nextCursor !== null };
  });
  const rootPage = run("The home page", (p) => {
    const v = partValue<{ defaults: { rootPageId: string | null } | null }>(
      p.siteDefaults,
      "site_defaults.get",
    );
    // No site defaults yet (an install before its first layout): nothing composes at "/".
    return { pageId: v.defaults === null ? null : v.defaults.rootPageId };
  });
  const modules = run(
    "The modules",
    (p) => partValue<{ modules: ChatModule[] }>(p.modules, "modules.list").modules,
  );
  const branchEditedModuleIds = run(
    "The changed modules",
    (p) =>
      partValue<{ moduleIds: string[] }>(p.editedModules, "chat.branch_edited_modules").moduleIds,
  );
  // The operator's own chats only: the panel stages them, and another
  // editor's work is theirs to stage (decision 2026-11-17). A chat that only
  // holds locks has nothing to stage.
  const draftChats = run("Your draft changes", (p) =>
    ownDraftChatsFrom(partValue<DraftChat[]>(p.openChanges, "chat.list_open_changes")),
  );

  return {
    firstPages,
    recentPages,
    rootPage,
    modules,
    branchEditedModuleIds,
    branchChangeCount,
    draftChats,
    deployState,
    live,
    pageSeo,
  };
}

/** The streamed reads in one transaction; a refused read fails every part with its reason. */
async function readParts(
  ctx: ExecutionContext,
  input: {
    chatSessionId: string;
    chatBranchId: string;
    pageId: string | null;
    readMainPage: boolean;
  },
): Promise<EditorPartsRead> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, ctx, "editor.read_parts", input);
  if (!r.ok) {
    console.error("[edit] editor.read_parts failed", { error: r.error });
    throw new Error(opErrorMessage(r.error, "editor.read_parts failed"));
  }
  return r.value as EditorPartsRead;
}

/** One part's raw answer; a failed read throws with the op's operator-readable reason, and is logged. */
function partValue<T>(r: Result<unknown, QueryError> | null, op: string): T {
  if (r === null) throw new Error(`${op} was not read`);
  if (!r.ok) {
    console.error(`[edit] ${op} failed`, { error: r.error });
    throw new Error(opErrorMessage(r.error, `${op} failed`));
  }
  return r.value as T;
}

/** Streamed steps run after the response headers left: log the slow ones. */
function logSlowStep(step: string, ms: number, ok: boolean): void {
  if (ms >= SLOW_STEP_MS)
    console.warn("[edit] slow streamed step", { step, ms: Math.round(ms), ok });
}

interface DeployRunRow {
  id: string;
  targetName: string;
  status: string;
  finishedAt: string | null;
  buildId: string | null;
  errorMessage: string | null;
  publishSummary?: { previewUrl?: string };
}

/**
 * Where staging and live stand, from site build runs newest first.
 *
 * @param stagingDomain - #650: the install serves staging at staging.<domain>,
 *   so "Open staging" links there and never to the provider's preview origin.
 */
export function deployStateFromRuns(
  runs: readonly DeployRunRow[],
  stagingDomain: boolean,
): DeployState {
  // A failed staging build newer than every succeeded one means staging
  // lacks what that Stage was to carry.
  const newestStaging = runs.find((row) => row.targetName === "staging");
  const lastStageFailure =
    newestStaging?.status === "failed"
      ? {
          runId: newestStaging.id,
          error: newestStaging.errorMessage ?? "The staging build failed without a message.",
        }
      : null;
  const staged = runs.find(
    (row) => row.targetName === "staging" && row.status === "succeeded" && row.finishedAt,
  );
  const lastStaged = staged?.finishedAt
    ? {
        runId: staged.id,
        finishedAt: staged.finishedAt,
        previewUrl: stagingDomain
          ? openStagingHref("/")
          : (staged.publishSummary?.previewUrl ?? null),
      }
    : null;
  // deploy.promote stamps the source staging run id into the production
  // run's build_id; a direct production build has a fresh one. Matching
  // ids = live carries the last staged build.
  const published = runs.find(
    (row) => row.targetName === "production" && row.status === "succeeded" && row.finishedAt,
  );
  const lastPublishedLive = published?.finishedAt
    ? {
        runId: published.id,
        finishedAt: published.finishedAt,
        fromRunId: published.buildId ?? null,
      }
    : null;
  const productionMatchesStaging =
    lastStaged && published?.buildId ? published.buildId === lastStaged.runId : null;
  return { lastStaged, lastPublishedLive, productionMatchesStaging, lastStageFailure };
}
