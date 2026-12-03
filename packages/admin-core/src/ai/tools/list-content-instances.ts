// SPDX-License-Identifier: MPL-2.0

/**
 * v0.12.0 — `list_content_instances` (2026-07: makeListReadTool — TOON
 * output, uniform filter/limit/offset/full). `pages` = blast radius (#627:
 * own placements plus every page a parent renders on); check it BEFORE
 * set_content_instance_values_many.
 *
 * It is also the decision support the retired `## Content Library`
 * prompt block carried (CLAUDE.md §1A, §11: site state is fetched, never
 * put in the system prompt): each row's `purpose` and module kind let the
 * AI decide reuse vs fork vs mint without asking the operator.
 *
 * #1853 — it pages: the op reads one page off an index in the order
 * "named instances first" (`order: "shared-first"`), and counts each row's
 * pages up to {@link USAGE_PAGE_CAP}. Before, it read every instance of the
 * site with its usage and ranked them in memory, and on a 3,620-page site
 * (168,000 instances) the call failed on the transaction's idle timeout.
 * The named instances are the reuse candidates, so they lead without a
 * site-wide ranking.
 */

import { z } from "zod";
import { makeListReadTool } from "./_list-read-tool.js";

/** Pages counted per row; past it the row shows `≥N` (`get_content_instance` names them all). */
const USAGE_PAGE_CAP = 100;
/** Largest page the tool asks for: each row costs a reach walk. */
const MAX_PAGE = 200;

const listContentInstancesInput = z
  .object({
    moduleId: z.string().uuid().optional(),
    slug: z.string().min(1).max(64).optional(),
    pageId: z.string().uuid().optional(),
  })
  .strict();

/** One row of the op's answer, with usage. */
interface InstanceRow {
  id: string;
  moduleSlug: string;
  moduleKind?: string;
  slug: string | null;
  displayName: string | null;
  purpose: string | null;
  placementCount: number;
  parentCount: number;
  renderedPageCount: number;
  rendersSiteWide: boolean;
  renderedPagesCapped?: boolean;
}

/** `12`, `≥100` past the cap, and `+site` when layout chrome or a shared list shows it. */
function pagesCell(i: InstanceRow): string {
  const n = i.renderedPagesCapped ? `≥${i.renderedPageCount}` : `${i.renderedPageCount}`;
  return i.rendersSiteWide ? `${n}+site` : n;
}

export const listContentInstancesTool = makeListReadTool<
  z.infer<typeof listContentInstancesInput>,
  InstanceRow
>({
  name: "list_content_instances",
  description: [
    "List content_instances — values filling module placeholders (TOON rows: id, module, kind, slug, displayName, purpose, placements, parents, pages); counts as this chat's draft sees them.",
    "- Named rows (slug / displayName / purpose: minted to be shared) come first, then the private rows each placement mints; follow `next cursor` for more.",
    "- `purpose` = why a shared row exists: read it BEFORE minting (`create_content_instances`); reuse a row whose purpose + module fit.",
    "- `placements` = its own placements; `parents` = instances, module defaults (layout chrome) and shared lists that show it inside them.",
    `- \`pages\` = blast radius: every page it renders on, its own placements plus everything its parents render on (\`+site\` = also layout chrome or a shared list; \`≥${USAGE_PAGE_CAP}\` = at least that many) -> check BEFORE \`set_content_instance_values_many\`; \`get_content_instance\` names them.`,
    "- ORPHAN (safe to delete) = placements 0 AND parents 0.",
    "Narrow by `moduleId` / `slug` / `pageId` (instances used on that page).",
  ].join("\n"),
  opName: "content_instances.list",
  paging: {
    kind: "cursor",
    maxLimit: MAX_PAGE,
    nextCursor: (value) => (value as { nextCursor: string | null }).nextCursor,
  },
  listParamDescriptions: {
    filter:
      "Substring of slug / displayName / purpose / module, or an instance id (or its first 8+ digits). A rename pending in this chat matches and sorts by its live name until the Stage.",
  },
  input: listContentInstancesInput,
  // The reuse decision rests on usage: ask the op for it, counted up to the cap.
  buildOpInput: (input) => {
    const { filter, limit: _l, cursor: _c, full: _fu, offset: _o, ...domain } = input;
    return {
      ...domain,
      ...(filter !== undefined ? { search: filter } : {}),
      usage: true,
      usagePageCap: USAGE_PAGE_CAP,
      order: "shared-first",
    };
  },
  label: "content_instances",
  rows: (value) => (value as { instances: InstanceRow[] }).instances,
  columns: [
    { key: "id", value: (i) => i.id },
    { key: "module", value: (i) => i.moduleSlug },
    { key: "kind", value: (i) => i.moduleKind ?? "" },
    { key: "slug", value: (i) => i.slug ?? "" },
    { key: "displayName", value: (i) => i.displayName ?? "" },
    { key: "purpose", value: (i) => i.purpose ?? "" },
    {
      key: "placements",
      // The op counts up to the cap: a capped row at the cap has at least that many.
      value: (i) =>
        i.renderedPagesCapped && i.placementCount >= USAGE_PAGE_CAP
          ? `≥${i.placementCount}`
          : i.placementCount,
    },
    { key: "parents", value: (i) => i.parentCount },
    { key: "pages", value: pagesCell },
  ],
  emptyMessage: "No content_instances match. Call create_content_instances to mint one.",
});
