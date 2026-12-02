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
  // Found when the gate began to measure under both plan modes (#1853):
  // these meet the bar with plans made for their values and miss it with
  // the generic plans a warm instance keeps.
  "chat.list_open_changes":
    "FIXME(#1853) under a generic plan it sends 20 statements on the small fixture and 17 on the large one; not explained yet",
  "pages.search {query}":
    "FIXME(#1853) under a generic plan the search reads ten times the buffers on ten times the pages (13,108 → 132,809)",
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
  "content_instances.list":
    "FIXME(#1269) unbounded: with every instance listed, the overlay joins the 20,000 pending states to the whole content-instance history",
  "quality_audits.classify_stage {draft chat}":
    "FIXME(#1853) a Stage's selection loads every pending header of the branch; for the fixture's 20,000 the planner joins the history tables whole",
  // Under a generic plan only (#1853), found with the two plan modes:
  "modules.list":
    "FIXME(#1853) under a generic plan its buffers follow the closed history (112 → 379)",
  "modules.update":
    "FIXME(#1853) under a generic plan its buffers follow the closed history (285 → 4,893)",
  "quality_audits.classify_stage":
    "FIXME(#1853) under a generic plan an isolated chat's classification follows the closed history (16,480 → 21,591 buffers)",
};

/** What an allowlisted entry measured when it was recorded: the larger fixture over the smaller. */
export interface AllowlistCeiling {
  /** Statements, smaller and larger fixture: the larger may send no more than this. */
  readonly statements: readonly [number, number];
  /** Rows of the larger fixture over the smaller's. */
  readonly rows: number;
  /** Buffers of the larger fixture over the smaller's. */
  readonly buffers: number;
}

/**
 * An entry on a list is not free to grow: each is held to the growth it
 * had when it was recorded (the worse of the two plan modes the test
 * measures under), plus {@link CEILING_MARGIN}. An entry without a
 * ceiling fails the test. So the lists still only shrink: a listed
 * operation that gets worse fails like any other.
 */
export const ALLOWLIST_CEILINGS: Readonly<Record<string, AllowlistCeiling>> = {
  "pages.list": { statements: [12, 13], rows: 10, buffers: 14.9 },
  "content_instances.list": { statements: [6, 6], rows: 9.99, buffers: 10.53 },
  // 3.58x until #1899: recorded with a cold connection's first-run cost in both runs.
  "lists.list": { statements: [15, 15], rows: 7, buffers: 9.24 },
  "chat.list_open_changes": { statements: [20, 20], rows: 1.33, buffers: 1.21 },
  "pages.search {query}": { statements: [15, 15], rows: 1, buffers: 10.13 },
};

/** The same for {@link HISTORY_ALLOWLIST}, between the two history phases. */
export const HISTORY_ALLOWLIST_CEILINGS: Readonly<Record<string, AllowlistCeiling>> = {
  "content_instances.list": { statements: [6, 6], rows: 1.001, buffers: 16.38 },
  "quality_audits.classify_stage {draft chat}": {
    statements: [267, 267],
    rows: 1.001,
    buffers: 1.55,
  },
  "modules.list": { statements: [6, 6], rows: 1.23, buffers: 3.38 },
  // 5.17x until #1899, recorded with a cold connection's first-run cost in both phases.
  "modules.update": { statements: [18, 18], rows: 1, buffers: 17.17 },
  "quality_audits.classify_stage": { statements: [8, 8], rows: 1, buffers: 1.31 },
};

/** How far past its recorded growth an allowlisted entry may measure (the spread between runs and machines). */
export const CEILING_MARGIN = 1.25;
