// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #727 — run the findings checks over the pages of a staged build.
 *
 * Every check's output is validated at this boundary (CLAUDE.md §4: Zod at
 * every boundary — plugin-contributed checks are untrusted). A check
 * that throws, hangs, or returns something malformed is NOT skipped: it is
 * reported as a check error, which fails the audit loudly (no fallbacks,
 * CLAUDE.md §2) — a silently missing check would read as "no findings".
 */

import type { PageLayout } from "../layout-measure.js";
import type { AuditPage, RenderedPage, StagedBuild } from "./check.js";
import { checkIdOfRule, type Finding, findingSchema } from "./findings.js";
import type { ChecksOutcome } from "./outcome.js";
import type { RegisteredCheck } from "./registry.js";

type FindingsEntry = Extract<RegisteredCheck, { kind: "findings" }>;
type RenderedEntry = Extract<RegisteredCheck, { kind: "rendered" }>;

/** Most findings one call of a check may return before it counts as broken. */
export const MAX_FINDINGS_PER_CALL = 500;

/** A check call slower than this is treated as hung (unless it sets its own `timeoutMs`). */
export const CHECK_CALL_TIMEOUT_MS = 30_000;

/** The most any check may ask for with `timeoutMs` (#849). */
export const MAX_CHECK_CALL_TIMEOUT_MS = 300_000;

/** A check that could not produce a valid result. */
export interface CheckRunError {
  readonly checkId: string;
  /** The page it failed on (page-scope checks). */
  readonly pageId?: string;
  readonly message: string;
}

export interface FindingRunResult {
  /** Every valid finding; page-scope findings always carry their pageId. */
  readonly findings: readonly Finding[];
  readonly errors: readonly CheckRunError[];
  /** How long each check's calls took in all, in run order (the audit's log). */
  readonly timings: readonly { readonly checkId: string; readonly ms: number }[];
}

/** `work`, or a rejection naming `what` once it has run `ms` without settling. */
export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validate one call's output. Returns the findings (page scope: stamped
 * with the page) or the reason the output is unusable.
 */
function validateOutput(
  entry: { readonly id: string },
  output: unknown,
  scopePage: AuditPage | null,
  pageIds: ReadonlySet<string>,
): { ok: true; findings: Finding[] } | { ok: false; message: string } {
  if (!Array.isArray(output)) return { ok: false, message: "run() did not return an array" };
  if (output.length > MAX_FINDINGS_PER_CALL) {
    return {
      ok: false,
      message: `run() returned ${output.length} findings (at most ${MAX_FINDINGS_PER_CALL} per call)`,
    };
  }
  const findings: Finding[] = [];
  for (const raw of output) {
    const parsed = findingSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        ok: false,
        message: `invalid finding (${issue?.path.join(".") || "finding"}: ${issue?.message ?? "invalid"})`,
      };
    }
    const f = parsed.data;
    if (checkIdOfRule(f.ruleId) !== entry.id) {
      return {
        ok: false,
        message: `finding rule '${f.ruleId}' does not belong to check '${entry.id}' (rule ids start with '${entry.id}/')`,
      };
    }
    if (scopePage) {
      if (f.pageId !== undefined && f.pageId !== scopePage.pageId) {
        return {
          ok: false,
          message: `a page check reported a finding for page ${f.pageId} while checking ${scopePage.path}`,
        };
      }
      findings.push({ ...f, pageId: scopePage.pageId });
      continue;
    }
    if (f.pageId !== undefined && !pageIds.has(f.pageId)) {
      return {
        ok: false,
        message: `finding names page ${f.pageId}, which is not a page of the staged build`,
      };
    }
    findings.push(f);
  }
  return { ok: true, findings };
}

/**
 * When the findings checks must have ended (epoch ms), with the clock that
 * reads it (tests pass a fake one): the audit's other phases are reserved
 * first (quality/audit-time.ts).
 */
export interface CheckDeadline {
  readonly at: number;
  readonly now?: () => number;
}

/**
 * Run every findings check: page checks once per page, site checks once.
 * With a deadline, no call runs past it: the calls that would start after
 * it are not run, and are one error of their check that counts them (one
 * per check, so a site of 50,000 pages cannot swell the audit's report), so
 * the audit ends loudly within its job's run instead of being cut off.
 *
 * @param checks - the registry's findings entries, in run order.
 * @param pages - every page of the staged build the checks judge, with
 *   the facts each check took of it (#1885: never its HTML).
 * @param build - the staged build, handed to site checks (#849).
 * @param deadline - when the checks must have ended.
 */
export async function runFindingChecks(
  checks: readonly FindingsEntry[],
  pages: readonly AuditPage[],
  build: StagedBuild,
  deadline?: CheckDeadline,
): Promise<FindingRunResult> {
  const now = deadline?.now ?? Date.now;
  const findings: Finding[] = [];
  const errors: CheckRunError[] = [];
  const timings: { checkId: string; ms: number }[] = [];
  const pageIds = new Set(pages.map((p) => p.pageId));
  for (const entry of checks) {
    const startedAt = performance.now();
    const check = entry.check;
    const calls: { page: AuditPage | null; invoke: () => unknown }[] =
      check.scope === "page"
        ? pages.map((page) => ({ page, invoke: () => check.run({ page }) }))
        : [{ page: null, invoke: () => check.run({ pages, build }) }];
    const timeoutMs = Math.min(check.timeoutMs ?? CHECK_CALL_TIMEOUT_MS, MAX_CHECK_CALL_TIMEOUT_MS);
    const skipped: (AuditPage | null)[] = [];
    for (const call of calls) {
      const where = call.page ? ` on ${call.page.path}` : "";
      const left = deadline ? deadline.at - now() : timeoutMs;
      if (left <= 0) {
        skipped.push(call.page);
        continue;
      }
      try {
        const output = await withTimeout(
          Promise.resolve().then(call.invoke),
          Math.min(timeoutMs, left),
          `check '${entry.id}'${where}`,
        );
        const valid = validateOutput(entry, output, call.page, pageIds);
        if (!valid.ok) {
          errors.push({
            checkId: entry.id,
            ...(call.page ? { pageId: call.page.pageId } : {}),
            message: `check '${entry.id}'${where}: ${valid.message}`,
          });
          continue;
        }
        findings.push(...valid.findings);
      } catch (e) {
        errors.push({
          checkId: entry.id,
          ...(call.page ? { pageId: call.page.pageId } : {}),
          message: `check '${entry.id}'${where} failed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    if (skipped.length > 0) {
      const first = skipped[0];
      const what =
        check.scope === "page"
          ? `${skipped.length} of its ${calls.length} page calls were not run (the first on ${first?.path ?? "a page"})`
          : "it was not run";
      // A check-level error: the check counts as not measured anywhere, so
      // none of its acceptances move (record-checks.ts).
      errors.push({
        checkId: entry.id,
        message: `check '${entry.id}': ${what}: the audit's time for its findings checks ran out (its job also keeps room for Lighthouse and its reports). Next step: Stage again; if it happens again, report it with bug_report, naming the checks that took the time.`,
      });
    }
    timings.push({ checkId: entry.id, ms: Math.round(performance.now() - startedAt) });
  }
  return { findings, errors, timings };
}

/** A page Lighthouse audited, with the audit browser's layout measurement. */
export interface MeasuredPage {
  readonly pageId: string;
  readonly path: string;
  readonly url: string;
  readonly layout: PageLayout;
}

/**
 * Run the rendered checks once over the pages the audit browser measured.
 * A page it could not measure is an error of every rendered check (the
 * audit fails loudly, never "no findings"), and the check runs on the rest.
 *
 * @returns the part of {@link ChecksOutcome} the rendered checks add: each
 *   ran entry names the pages whose measurement may move an acceptance
 *   (`pageIds`): measured, and settled at every width
 *   (layout-measure.ts). The ratchet never tightens a rule on a page the
 *   check did not look at, nor on a measurement that may depend on how far
 *   an animation got.
 */
export async function runRenderedChecks(
  checks: readonly RenderedEntry[],
  pages: readonly MeasuredPage[],
): Promise<Pick<ChecksOutcome, "ran" | "findings" | "errors">> {
  const measured: RenderedPage[] = [];
  const unmeasured: MeasuredPage[] = [];
  for (const p of pages) {
    if (p.layout.kind === "measured") measured.push({ ...p, layout: p.layout });
    else unmeasured.push(p);
  }
  const pageIds = new Set(measured.map((p) => p.pageId));
  // A measurement that stopped early (more cut boxes than it reports, or
  // a page past the element walk) cannot vouch for the rest: a count the
  // gate compares with an acceptance would hide every box past the cap.
  const incomplete = measured.filter((p) => p.layout.widths.some((w) => w.measurement.truncated));
  // A width that could not be measured beside one that was: the page is
  // checked at the widths it has, and moves no acceptance.
  const partial = measured.filter((p) => p.layout.failedWidths !== undefined);
  const settledPageIds = measured
    .filter(
      (p) =>
        !incomplete.includes(p) && !partial.includes(p) && p.layout.widths.every((w) => w.settled),
    )
    .map((p) => p.pageId);
  const ran: ChecksOutcome["ran"] = [];
  const findings: Finding[] = [];
  const errors: ChecksOutcome["errors"] = [];
  for (const entry of checks) {
    ran.push({
      id: entry.id,
      title: entry.title,
      scope: "rendered",
      source: entry.source,
      pageIds: settledPageIds,
    });
    for (const p of incomplete) {
      const widths = p.layout.widths
        .filter((w) => w.measurement.truncated)
        .map((w) => `${w.width}px`);
      errors.push({
        checkId: entry.id,
        pageId: p.pageId,
        url: p.url,
        code: "check-incomplete",
        message: `check '${entry.id}' on ${p.path}: the measurement at ${widths.join(" and ")} is not the whole count (the page cuts text in more boxes than one measurement reports, or has more than 50,000 elements outside inline SVG, more than it reads), so no acceptance can cover the rest. Next step: fix the boxes named here (often one module's CSS fixes many), or cut a page of that many elements down, then Stage again; the next audit names what is left.`,
      });
    }
    for (const p of partial) {
      for (const f of p.layout.failedWidths ?? []) {
        errors.push({
          checkId: entry.id,
          pageId: p.pageId,
          url: p.url,
          code: "check-failed",
          message: `check '${entry.id}' on ${p.path}: the audit browser could not measure the page at ${f.width}px: ${f.message}`,
        });
      }
    }
    for (const p of unmeasured) {
      errors.push({
        checkId: entry.id,
        pageId: p.pageId,
        url: p.url,
        code: "check-failed",
        message: `check '${entry.id}' on ${p.path}: the audit browser could not measure the page: ${
          p.layout.kind === "failed" ? p.layout.message : "no measurement"
        }`,
      });
    }
    if (measured.length === 0) continue;
    const timeoutMs = Math.min(
      entry.check.timeoutMs ?? CHECK_CALL_TIMEOUT_MS,
      MAX_CHECK_CALL_TIMEOUT_MS,
    );
    try {
      const output = await withTimeout(
        Promise.resolve().then(() => entry.check.run({ pages: measured })),
        timeoutMs,
        `check '${entry.id}'`,
      );
      const valid = validateOutput(entry, output, null, pageIds);
      const pageless = valid.ok ? valid.findings.find((f) => f.pageId === undefined) : undefined;
      if (!valid.ok || pageless) {
        errors.push({
          checkId: entry.id,
          code: "check-failed",
          message: `check '${entry.id}': ${
            valid.ok
              ? `finding '${pageless?.ruleId}' names no page (a rendered check reports on the pages it measured)`
              : valid.message
          }`,
        });
        continue;
      }
      findings.push(...valid.findings);
    } catch (e) {
      errors.push({
        checkId: entry.id,
        code: "check-failed",
        message: `check '${entry.id}' failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  return { ran, findings, errors };
}
