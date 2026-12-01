// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the rows-read test's allowlist, shared with the plugin
 * core-call guard (#1390), which must know which measured call shapes do
 * not meet the bar yet.
 */

/**
 * Ops that do not stay O(request) yet, and the issue that fixes each
 * (`FIXME(#n)`). Shrinks to empty; never grows without a tracked issue.
 */
export const ALLOWLIST: Readonly<Record<string, string>> = {
  // Unbounded list ops (#1269: required paging) and site-wide counts.
  "pages.list": "FIXME(#1269) unbounded, one bind parameter per page",
  "content_instances.list": "FIXME(#1269) unbounded",
  "lists.list": "FIXME(#1269) unbounded: one row and its usage per list",
};

/**
 * Call shapes that count on purpose (decision 2026-11-04, #1269): an exact
 * number the caller shows, counted by Postgres. They must still issue the
 * same statements and return the same rows on the larger site — one row
 * per type or chat, never the counted rows — only the buffers Postgres
 * reads to count may grow. Each names who asks for the number.
 */
export const EXACT_COUNTS: Readonly<Record<string, string>> = {
  "page_types.list {counts}":
    "pages per type; asked by the page-type admin pages and list_page_types",
  "list_types.list {counts}":
    "shared lists per type; asked by the list-type admin page and list_list_types",
};

/**
 * Call shapes that read more when only the closed history grows (the
 * history phases of the rows-read test, #1852), each with the issue that
 * fixes it. Shrinks to empty; never grows without a tracked issue.
 */
export const HISTORY_ALLOWLIST: Readonly<Record<string, string>> = {
  // The unbounded list reads the pending state of every instance the chat
  // changed (10,000 in the fixture) in one statement. Planned for that
  // many ids, Postgres reads the snapshot table whole while the closed
  // history is small (2,440 buffers) and probes it once per instance when
  // it is large (42,814): the buffers follow the history up to that cap.
  // Before #1843 added a measured call ahead of it, this call was measured
  // under a cached generic plan (probes in both phases: 32,792 → 42,815)
  // and passed; with custom plans forced it reads 2,491 → 40,754.
  "content_instances.list":
    "FIXME(#1269) unbounded: its overlay read is a table read while the history is small and one probe per instance after",
};
