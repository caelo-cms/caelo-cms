// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1886 — read one page's module text after its scripts ran, in the
 * audit browser (lighthouse-session.ts calls it after the page's
 * Lighthouse runs). The comparison itself is pure: rendered-text.ts.
 */

import { moduleTextDifferences, type RenderedTextCapture } from "./rendered-text.js";

/** Lighthouse's own page-load ceiling, for the rendered-text load (#1886). */
const RENDER_LOAD_TIMEOUT_MS = 45_000;
/** How long the load waits for the network to go quiet. */
const NETWORK_IDLE_TIMEOUT_MS = 5_000;
/** Time the page's scripts get after that: an intro animation, a delayed fetch. */
const RENDER_SETTLE_MS = 2_000;

/**
 * The longest one capture takes: the load, the quiet wait, the settle time
 * and a few seconds for the context and the serialisation. The audit
 * budgets count it once per page (lighthouse-runner.ts `auditTimeoutMs`;
 * parallel-runner.ts `parallelAuditTimeoutMs` has the room in its round).
 */
export const RENDERED_TEXT_CAPTURE_BUDGET_MS =
  RENDER_LOAD_TIMEOUT_MS + NETWORK_IDLE_TIMEOUT_MS + RENDER_SETTLE_MS + 5_000;

/**
 * #1886 — load `url` in a fresh context, give its scripts time to run, and
 * compare every module's text with the page's source (rendered-text.ts).
 * The source is the document the server sent, parsed by this browser
 * without scripts (`DOMParser` runs none), so both sides share one parser.
 * A page that cannot be read is a failed capture, never "no difference".
 */
export async function captureRenderedText(
  // biome-ignore lint/suspicious/noExplicitAny: opaque Playwright Browser handle (launchBundledChromium)
  browser: any,
  url: string,
): Promise<RenderedTextCapture> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "load", timeout: RENDER_LOAD_TIMEOUT_MS });
    if (!response) return { ok: false, message: `the browser got no document for ${url}` };
    if (!response.ok()) {
      return { ok: false, message: `${url} answered HTTP ${response.status()} to the browser` };
    }
    const source = (await response.text()) as string;
    // A page that keeps the network busy (a poll, a stream) never goes
    // quiet; the bounded wait ends and the settle time still applies.
    await page
      .waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS })
      .catch(() => undefined);
    await page.waitForTimeout(RENDER_SETTLE_MS);
    const [sourceDom, renderedDom] = (await page.evaluate(
      (html: string) => [
        new DOMParser().parseFromString(html, "text/html").documentElement.outerHTML,
        document.documentElement.outerHTML,
      ],
      source,
    )) as [string, string];
    return { ok: true, differences: moduleTextDifferences(sourceDom, renderedDom) };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      message: `the text of ${url} after its scripts ran could not be read: ${reason}`.slice(
        0,
        1000,
      ),
    };
  } finally {
    await context.close();
  }
}
