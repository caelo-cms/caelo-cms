// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — representative inputs for the rows-read test, per
 * `readScope: "request"` operation. An op enters the measured set by
 * adding its entry here, next to its integration test's fixtures; the
 * test holds it to O(request) from then on (rows-read.integration.test.ts).
 *
 * `ctx: "chat"` runs the call on the fixture's open chat (the shared
 * draft, with its pending history); `"system"` on main.
 */

import type { FixtureRefs } from "./fixture.js";

/** One measured call. */
export interface RowsReadInput {
  /**
   * Names the call when one op is measured in more than one shape (the
   * allowlists key on it); defaults to `op`.
   */
  readonly label?: string;
  readonly op: string;
  /**
   * Shipped plugins whose background paths (change consumer, cron, render
   * hook) make exactly this call — the plugin core-call guard (#1390)
   * holds them to this measurement.
   */
  readonly plugins?: readonly string[];
  readonly ctx: "system" | "chat";
  /**
   * The call's input. `tag` differs on every call, so a write changes
   * something each time (a write that changes nothing is a different code
   * path).
   */
  readonly input: (refs: FixtureRefs, tag: string) => unknown;
}

/** The key an input is measured and allowlisted under. */
export function inputKey(entry: RowsReadInput): string {
  return entry.label ?? entry.op;
}

export const ROWS_READ_INPUTS: readonly RowsReadInput[] = [
  // Single-entity reads: the editor and the AI read these on every turn.
  { op: "pages.get", ctx: "chat", input: (r) => ({ pageId: r.pageId }) },
  { op: "pages.get_with_modules", ctx: "chat", input: (r) => ({ pageId: r.pageId }) },
  // #1729 — the plugin host's lookup of the pages head alternates name, on
  // every preview and build: by id (system-only, so measured on main).
  { op: "pages.public_url_pages", ctx: "system", input: (r) => ({ pageIds: [r.pageId] }) },
  {
    op: "pages_seo.get",
    ctx: "chat",
    plugins: ["international-site"],
    input: (r) => ({ pageId: r.pageId }),
  },
  { op: "modules.get", ctx: "chat", input: (r) => ({ moduleId: r.moduleId }) },
  { op: "content_instances.get", ctx: "chat", input: (r) => ({ id: r.instanceId }) },
  // #1453 — international-site asks where the content it is about to write renders.
  {
    op: "content_instances.rendered_on_many",
    ctx: "system",
    plugins: ["international-site"],
    input: (r) => ({ ids: [r.instanceId] }),
  },
  // #1287 — international-site's translator reads every page through it;
  // its nested-content parents come from the reference index.
  {
    op: "page_module_content.list_for_page",
    ctx: "chat",
    plugins: ["international-site"],
    input: (r) => ({ pageId: r.pageId }),
  },
  // #1843 — the same read for many pages at once, with their SEO texts:
  // international-site's staleness reads the changed pages through it, one
  // call per 200 (the plugin's and the system's read, so measured on main).
  {
    op: "page_module_content.list_for_pages",
    ctx: "system",
    plugins: ["international-site"],
    input: (r) => ({ pageIds: [r.pageId] }),
  },
  { op: "lists.get", ctx: "chat", input: (r) => ({ id: r.listId }) },
  // #1882 — international-site's list resolve and reconcile ask about the
  // list instances a render batch shows: their placements, never every
  // module of the site. A plugin or system read (no chat actor may call it).
  {
    label: "pages.list_shared_content {listInstanceIds}",
    op: "pages.list_shared_content",
    ctx: "system",
    plugins: ["international-site"],
    input: (r) => ({ listInstanceIds: [r.instanceId] }),
  },
  {
    label: "pages.list_shared_content {listPageIds}",
    op: "pages.list_shared_content",
    ctx: "system",
    plugins: ["international-site"],
    input: (r) => ({ listPageIds: [r.pageId] }),
  },
  // #1323 — international-site reads the texts other plugins offer it.
  {
    op: "lists.plugin_source_texts",
    ctx: "system",
    plugins: ["international-site"],
    input: (r) => ({ pluginSlug: "international-site", pageId: r.pageId }),
  },
  { op: "media.get", ctx: "system", input: (r) => ({ assetId: r.mediaId }) },
  {
    op: "site_defaults.get",
    ctx: "system",
    plugins: ["international-site"],
    input: () => ({}),
  },
  // The Live Mode first paint and the changes pill.
  {
    op: "chat.list_pending_changes",
    ctx: "system",
    input: (r) => ({ chatSessionId: r.chatSessionId }),
  },
  {
    op: "chat.branch_change_count",
    ctx: "system",
    input: (r) => ({ chatSessionId: r.chatSessionId }),
  },
  {
    op: "chat.branch_edited_modules",
    ctx: "system",
    input: (r) => ({ chatSessionId: r.chatSessionId }),
  },
  // One page of the overview (the Changes page asks for its pages the same way).
  { op: "chat.list_open_changes", ctx: "system", input: () => ({ limit: 20 }) },
  // What every admin page asks for besides its own content: the bell, the
  // approvals inbox, the chat list, the last builds, a chat's audit state.
  // Each timed out on searchVIU's saturated database (2026-12-01); none
  // may read the history.
  { op: "notifications.aggregate", ctx: "system", input: () => ({}) },
  { op: "pending_proposals.list", ctx: "system", input: () => ({}) },
  // The chats of the page being edited (the list without a page is capped, not flat).
  { op: "chat.list_sessions", ctx: "system", input: (r) => ({ pageId: r.pageId }) },
  { op: "chat.list_active_pages", ctx: "system", input: () => ({}) },
  { op: "deploy.list_runs", ctx: "system", input: () => ({ limit: 50 }) },
  {
    op: "quality_audits.chat_status",
    ctx: "system",
    input: (r) => ({ chatSessionId: r.chatSessionId }),
  },
  // Unbounded list ops (#1269 makes them keyset-paginated).
  { op: "pages.list", ctx: "chat", input: () => ({}) },
  // #1269 — one page of the site, and the pages a plugin names
  // (international-site reads a page's variants and links by id).
  { op: "pages.list", label: "pages.list {limit}", ctx: "chat", input: () => ({ limit: 50 }) },
  {
    op: "pages.list",
    label: "pages.list {pageIds}",
    ctx: "chat",
    plugins: ["international-site"],
    input: (r) => ({ pageIds: [r.pageId] }),
  },
  // #1269 — the editor's page search: the fixture's one "Zebrafinch"
  // page, typed as far as an editor would. It reads its matches, not the
  // site.
  {
    op: "pages.search",
    label: "pages.search {query}",
    ctx: "chat",
    input: () => ({ query: "zebrafinch lan", limit: 50 }),
  },
  // #1676 — the page search before anything is typed: the pages edited
  // last, from the newest snapshots (the fixture's staged history on main).
  { op: "pages.list_recently_edited", ctx: "system", input: () => ({ limit: 8 }) },
  { op: "modules.list", ctx: "chat", input: () => ({}) },
  // #1424 — the module sits on every page and on every pending layout of
  // the fixture: the read stays at the cap on either size.
  { op: "modules.list_usage", ctx: "chat", input: (r) => ({ moduleIds: [r.moduleId] }) },
  { op: "snapshots.module_impact", ctx: "chat", input: (r) => ({ moduleId: r.moduleId }) },
  { op: "content_instances.list", ctx: "chat", input: () => ({}) },
  // #1853 — what `list_content_instances` asks: one page, named rows
  // first, usage counted up to the cap. It read every instance of the site
  // before and failed at 3,620 pages; a page reads what it returns.
  {
    op: "content_instances.list",
    label: "content_instances.list {tool page}",
    ctx: "chat",
    input: () => ({ order: "shared-first", limit: 50, usage: true, usagePageCap: 100 }),
  },
  // The shapes read in the background after every write: the content
  // feed's draft feed reads the changed instances and modules once per
  // batch for every subscriber (#1843; before, the consent-manager's change
  // consumer read them itself — 2026-11-03 these read the draft's whole
  // pending history and passed the statement timeout on production).
  {
    label: "content_instances.list {ids}",
    op: "content_instances.list",
    ctx: "chat",
    input: (r) => ({ ids: [r.instanceId] }),
  },
  {
    label: "modules.list {moduleIds}",
    op: "modules.list",
    ctx: "chat",
    plugins: ["consent-manager"],
    input: (r) => ({ moduleIds: [r.write.moduleId] }),
  },
  {
    label: "content_instances.list {moduleIds}",
    op: "content_instances.list",
    ctx: "chat",
    input: (r) => ({ moduleIds: [r.write.moduleId] }),
  },
  { op: "lists.list", ctx: "chat", input: () => ({}) },
  // international-site's render hooks and translation ops read the definitions only.
  { op: "list_types.list", ctx: "chat", plugins: ["international-site"], input: () => ({}) },
  { op: "page_types.list", ctx: "chat", plugins: ["international-site"], input: () => ({}) },
  // The counted shapes (EXACT_COUNTS): the admin pages and the AI's list tools.
  {
    op: "list_types.list",
    label: "list_types.list {counts}",
    ctx: "chat",
    input: () => ({ counts: true }),
  },
  {
    op: "page_types.list",
    label: "page_types.list {counts}",
    ctx: "chat",
    input: () => ({ counts: true }),
  },
  { op: "redirects.list", ctx: "system", input: () => ({}) },
  // Writes an agent makes one page at a time (translation-shaped work).
  {
    op: "modules.update",
    ctx: "chat",
    input: (r, tag) => ({ moduleId: r.write.moduleId, displayName: `Write target (${tag})` }),
  },
  {
    op: "content_instances.set_values",
    ctx: "chat",
    input: (r, tag) => ({ id: r.write.instanceId, values: { heading: `Heading (${tag})` } }),
  },
  // #1269 — international-site refreshes a page's path after every variant
  // write: the page's subtree and ancestors, not the page tree.
  {
    op: "pages.refresh_current_path",
    ctx: "system",
    plugins: ["international-site"],
    input: (r) => ({ pageId: r.pageId }),
  },
  {
    op: "pages.update",
    ctx: "chat",
    input: (r, tag) => ({ pageId: r.write.pageId, title: `Write target (${tag})` }),
  },
  // #1269 — a rename and a copy plan their URLs on the part of the tree
  // they touch (the subtree, the ancestors, the pages that could hold the
  // new path), not the tree: create_variant duplicates once per language.
  {
    label: "pages.update {slug}",
    op: "pages.update",
    ctx: "chat",
    input: (r, tag) => ({ pageId: r.write.pageId, slug: `write-target-${tag}` }),
  },
  {
    op: "pages.duplicate",
    ctx: "chat",
    input: (r, tag) => ({ sourcePageId: r.write.pageId, newSlug: `copy-${tag}` }),
  },
  // #1062 / #1269 — the repeated-value hint after every AI content write:
  // the instances holding the written value, not the module's instances
  // (the fixture's page module has one per page).
  {
    op: "content_instances.list_module_peers",
    ctx: "chat",
    input: (r) => ({ moduleIds: [r.moduleId], matches: [{ field: "heading", value: "Page 1" }] }),
  },
  // #1995 — each chunk of a draft-feed subscriber's full pass (the plugin
  // host's, for consent-manager and international-site): the next instance
  // ids off the primary key. Ordered
  // by the text the select names `id`, every chunk read and sorted every
  // instance after the cursor, and the pass over a 50,000-page site's 1.85
  // million instances never ended.
  {
    op: "content_feed.draft_ids",
    ctx: "system",
    input: () => ({ kind: "sharedContent", after: null, limit: 100 }),
  },
  {
    label: "content_feed.draft_ids {mid-pass}",
    op: "content_feed.draft_ids",
    ctx: "system",
    input: (r) => ({ kind: "sharedContent", after: r.instanceId, limit: 100 }),
  },
  // #1998 — a chunk of a draft-feed subscriber's full pass (the plugin
  // host's, for consent-manager and international-site): the next instance
  // ids off the primary key and their contents with every detail, in one
  // transaction; and a journal batch's items by id. Each chunk of a pass
  // over a 50,000-page site's 1.85 million instances runs it. Ten items:
  // a hundred random instances share heap pages on the small fixture and
  // sit on a page each on the large one (176 → 484 buffers, bounded by the
  // limit), which would hide the shape this measures; ten read the same
  // pages at both sizes, and a read that scans the table still shows.
  {
    label: "content_feed.draft_contents {walk}",
    op: "content_feed.draft_contents",
    ctx: "system",
    input: () => ({
      walk: { kind: "sharedContent", after: null, limit: 10 },
      details: ["shownOn", "module"],
    }),
  },
  {
    label: "content_feed.draft_contents {walk mid-pass}",
    op: "content_feed.draft_contents",
    ctx: "system",
    input: (r) => ({
      walk: { kind: "sharedContent", after: r.instanceId, limit: 10 },
      details: ["shownOn", "module"],
    }),
  },
  {
    label: "content_feed.draft_contents {ids}",
    op: "content_feed.draft_contents",
    ctx: "system",
    input: (r) => ({
      ids: { modules: [r.moduleId], sharedContent: [r.instanceId], pages: [r.pageId] },
      details: ["content", "shownOn", "module", "layoutPlacements"],
    }),
  },
];

/**
 * Calls measured in the history phases only (rows-read.integration.test.ts,
 * "closed history"): operations of a Stage whose purpose is the whole site
 * (`readScope: "site"`), so they may grow with the site, but never with
 * what earlier Stages merged. They run after {@link ROWS_READ_INPUTS} in
 * each phase.
 */
export const HISTORY_ONLY_INPUTS: readonly RowsReadInput[] = [
  // Step 1 of every Stage, for the isolated branch that holds a change
  // consumer's pending plugin rows (searchVIU had 2,362 on one): which
  // pending headers the Stage takes and what they change. Reads what is
  // pending on the branch, not what earlier Stages merged.
  {
    op: "quality_audits.classify_stage",
    ctx: "system",
    input: (r) => ({ chatSessionId: r.isolatedChatSessionId }),
  },
  // The same step for a chat on the shared draft: the closed selection
  // over the draft's pending headers (`pendingHeaders`, draft.ts).
  {
    label: "quality_audits.classify_stage {draft chat}",
    op: "quality_audits.classify_stage",
    ctx: "system",
    input: (r) => ({ chatSessionId: r.chatSessionId }),
  },
];
