// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what a pipeline Stage reports of its
 * links: the findings of the `core:references` consumer that still stand,
 * for every built page, rendered now or kept, as the run's link check
 * (`deploy_runs.reference_check`: what the quality audit reports and
 * Publish live refuses) and as the Stage's warnings.
 *
 * A finding is a by-product of rendering: the composer resolved the
 * reference to write the link (consumers.ts). The record keeps the
 * findings of every page that has one (record.ts), so the report is read
 * from there and needs no page read again. A link in the layout's chrome
 * is one finding on every page that shows it; here those are one issue
 * with its pages.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import type { RecordedReferenceCheck } from "../../ops/content/link-integrity.js";

/** Standing findings a report reads at most: beyond it the report says it is cut. */
const FINDINGS_READ = 20_000;

/** Issues the run's record keeps per list (`RECORDED_REFERENCE_ISSUES`). */
const RECORDED_ISSUES = 500;

/** Pages one issue names; the count beyond them is in its message. */
const ISSUE_PAGES = 50;

/** One finding of the references consumer that still stands. */
export interface StandingReference {
  readonly pageId: string;
  readonly code: "missing-target" | "unpublished-target" | "variant-missing";
  readonly targetKind: "page" | "media";
  readonly targetRef: string;
  readonly detail: { readonly variant?: string; readonly url?: string } | null;
}

/**
 * The reference findings of the target's built pages that are not closed:
 * read by the run that wrote the next generation, so its own findings and
 * those of the pages it kept.
 */
export async function standingReferences(
  tx: TransactionRunner,
  targetId: string,
): Promise<{ readonly findings: StandingReference[]; readonly cut: boolean }> {
  const rows = (await tx.execute(sql`
    SELECT f.page_id::text AS page_id, f.code, f.target_kind, f.target_ref, f.detail
    FROM stage_pipeline_findings f
    WHERE f.target_id = ${targetId}::uuid AND f.severity = 'block' AND f.gen_to IS NULL
      AND f.consumer = 'core:references'
    ORDER BY f.page_id
    LIMIT ${FINDINGS_READ + 1}
  `)) as unknown as {
    page_id: string;
    code: StandingReference["code"];
    target_kind: "page" | "media" | null;
    target_ref: string | null;
    detail: StandingReference["detail"];
  }[];
  return {
    cut: rows.length > FINDINGS_READ,
    findings: rows.slice(0, FINDINGS_READ).flatMap((r) =>
      r.target_kind === null || r.target_ref === null
        ? []
        : [
            {
              pageId: r.page_id,
              code: r.code,
              targetKind: r.target_kind,
              targetRef: r.target_ref,
              detail: r.detail,
            },
          ],
    ),
  };
}

/** The standing findings as issues: one per problem and target, with the pages that show it. */
function issuesOf(
  findings: readonly StandingReference[],
  pathOf: (pageId: string) => string | null,
): RecordedReferenceCheck["issues"] {
  const groups = new Map<string, StandingReference[]>();
  for (const f of findings) {
    const key = `${f.code}\u0000${f.targetKind}\u0000${f.targetRef}`;
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  }
  const issues: RecordedReferenceCheck["issues"] = [];
  for (const group of groups.values()) {
    const first = group[0] as StandingReference;
    const targetPath = first.targetKind === "page" ? pathOf(first.targetRef) : null;
    const target = targetPath ?? first.detail?.url ?? first.targetRef;
    const pages = group.slice(0, ISSUE_PAGES);
    const where =
      group.length === 1
        ? `page ${pathOf(first.pageId) ?? first.pageId}`
        : `${group.length} pages (${pages
            .slice(0, 3)
            .map((f) => pathOf(f.pageId) ?? f.pageId)
            .join(", ")}${group.length > 3 ? ", …" : ""})`;
    const what =
      first.code === "missing-target"
        ? first.targetKind === "media"
          ? `references a media file that no longer exists (${first.targetRef})`
          : `links to a page that no longer exists (${first.targetRef})`
        : first.code === "unpublished-target"
          ? `links to ${target}, which is not published`
          : `links to ${target}, which has no version in the linking page's language (${first.detail?.variant ?? "its language"})`;
    issues.push({
      problem: first.code,
      // The Publish policy: each of these blocks Publish live.
      severity: "block",
      target,
      targetPageId:
        first.targetKind === "page" && first.code !== "missing-target" ? first.targetRef : null,
      targetPath,
      variant: first.detail?.variant ?? null,
      where: "html",
      place: { kind: "rendered", pageId: first.pageId, pagePath: pathOf(first.pageId) },
      pageIds: pages.map((f) => f.pageId),
      pagePaths: pages.map((f) => pathOf(f.pageId) ?? f.pageId),
      shipped: true,
      area: "the page as it was built",
      message: `${where} ${what}`,
      fix:
        first.code === "unpublished-target"
          ? {
              tool: "set_pages_status_many",
              hint: `Publish ${target} (set_pages_status_many), or run check_links for a linking page to see where the link is stored and remove it.`,
            }
          : {
              tool: "check_links",
              hint: "Run check_links for a linking page: it names the module, the field and the tool that repairs the link.",
            },
    });
  }
  // Blocks first is the record's order; all of these block, so by their pages.
  return issues.sort((a, b) => b.pageIds.length - a.pageIds.length);
}

/** The run's link check as the quality audit and Publish live read it. */
export function recordedCheckOf(
  standing: { readonly findings: readonly StandingReference[]; readonly cut: boolean },
  pathOf: (pageId: string) => string | null,
): RecordedReferenceCheck {
  const issues = issuesOf(standing.findings, pathOf);
  const draft = issues.filter(
    (i) => i.problem === "unpublished-target" || i.problem === "variant-missing",
  );
  return {
    issues: issues.slice(0, RECORDED_ISSUES),
    truncated: standing.cut || issues.length > RECORDED_ISSUES,
    draftLinks: draft.slice(0, RECORDED_ISSUES),
  };
}

/** The Stage's warnings: what Publish live will refuse, a line per issue. */
export function linkWarningsOf(check: RecordedReferenceCheck): string[] {
  return check.issues.slice(0, 20).map((i) => i.message);
}

/** Record the run's link check (`deploy_runs.reference_check`). */
export async function recordReferenceCheck(
  tx: TransactionRunner,
  runId: string,
  check: RecordedReferenceCheck,
): Promise<void> {
  await tx.execute(sql`
    UPDATE deploy_runs SET reference_check = ${JSON.stringify(check)}::text::jsonb
    WHERE id = ${runId}::uuid
  `);
}
