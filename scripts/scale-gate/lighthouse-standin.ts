// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 load evidence (evidence branch only) — a stand-in for the
 * quality audit's Lighthouse child (`CAELO_LIGHTHOUSE_CHILD`): the gate's
 * admin container has no browser, and on Google Cloud the Lighthouse runs
 * are a separate job that touches neither the admin's CPU nor the database
 * (CLAUDE.md §11.B Tier 5). It reads the job, measures nothing and reports
 * every page as not audited, so the audit's own work (core's checks and the
 * plugins' checks over every staged page) still runs and ends.
 */

const chunks: Uint8Array[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Uint8Array);
const job = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
  pages: { pageId: string; url: string }[];
};
const out = (event: unknown): void => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};
for (const page of job.pages) {
  out({
    kind: "page-error",
    pageId: page.pageId,
    url: page.url,
    code: "NOT_MEASURED",
    message: "scale-gate stand-in: Lighthouse does not run in the load evidence runs",
  });
}
out({ kind: "done" });
