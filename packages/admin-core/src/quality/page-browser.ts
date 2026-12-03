// SPDX-License-Identifier: MPL-2.0

/**
 * The audit browser's pass over an audited page, after its Lighthouse
 * runs (lighthouse-session.ts `measurePage`): what only a browser knows,
 * for two checks, in one place, one result.
 *
 * - **Rendered text** (#1886, rendered-text.ts): every module's words in
 *   the page the scripts left, compared with its words in the HTML source,
 *   at 1280px, the way a crawler renders it: without reduced motion, the
 *   scripts given the network's quiet and two seconds, nothing scrolled or
 *   fast-forwarded.
 * - **Layout** (layout-width.ts, the `layout` check): text cut off in its
 *   box and a page wider than the screen, at Lighthouse's mobile width and
 *   at 1280px, each on a load with reduced motion from the start (a script
 *   that reads the preference once at startup runs as it does for such a
 *   visitor), settled and measured while scrolled through.
 *
 * Each of the three is its own load and runs whatever the others did: a
 * failure of one is that one's error (an unread text, a failed width) and
 * never skips the rest. Every page function runs in an isolated world of
 * the page (`openIsolatedWorld`: the page's own scripts cannot replace
 * what the measurements call). One wire shape carries both results
 * (`pageBrowserSchema`): the parallel audit task's full run and the
 * in-process child report it per page.
 */

import { openIsolatedWorld } from "@caelo-cms/site-importer";
import { z } from "zod";
import {
  LAYOUT_MESSAGE_MAX,
  LAYOUT_WIDTHS,
  layoutFailure,
  type PageLayout,
  pageLayoutSchema,
} from "./layout-measure.js";
import {
  LAYOUT_WIDTH_BUDGET_MS,
  LOAD_TIMEOUT_MS,
  type MeasuringBrowser,
  measureLayoutWidth,
} from "./layout-width.js";
import {
  moduleTextDifferences,
  type RenderedTextCapture,
  renderedTextCaptureSchema,
} from "./rendered-text.js";

/** How long the text read waits for the network to go quiet. */
const NETWORK_IDLE_TIMEOUT_MS = 5_000;
/** Time the page's scripts get after that: an intro animation, a delayed fetch. */
const RENDER_SETTLE_MS = 2_000;
/** The screen the text is read on (a crawler's desktop render). */
const TEXT_VIEWPORT = { width: 1280, height: 800 };
/** The text read's context start and close and its serialisation. */
const TEXT_OVERHEAD_MS = 5_000;

/**
 * The longest one page's pass takes, every wait at its ceiling: the text
 * read's load and waits, and every width's (layout-width.ts), about 313 s.
 * The audit budgets count it once per page (lighthouse-runner.ts
 * `auditTimeoutMs`, parallel-runner.ts `parallelAuditTimeoutMs`).
 */
export const PAGE_BROWSER_BUDGET_MS =
  LOAD_TIMEOUT_MS +
  NETWORK_IDLE_TIMEOUT_MS +
  RENDER_SETTLE_MS +
  TEXT_OVERHEAD_MS +
  LAYOUT_WIDTHS.length * LAYOUT_WIDTH_BUDGET_MS;

/** What the audit browser measured on one page, as both protocols carry it. */
export const pageBrowserSchema = z
  .object({
    /** The `layout` check's measurement (layout-measure.ts). */
    layout: pageLayoutSchema,
    /** #1886 — the modules whose text the page's scripts changed (rendered-text.ts). */
    renderedText: renderedTextCaptureSchema,
  })
  .strict();

export type PageBrowser = z.infer<typeof pageBrowserSchema>;

/** The longest message an unread text capture carries (its wire bound). */
const TEXT_MESSAGE_MAX = 1000;

function capped(message: string, max: number, empty: string): string {
  const text = message.trim() || empty;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function textFailure(message: string): Extract<RenderedTextCapture, { ok: false }> {
  return {
    ok: false,
    message: capped(message, TEXT_MESSAGE_MAX, "the rendered text could not be read"),
  };
}

function cappedLayout(layout: PageLayout): PageLayout {
  if (layout.kind === "failed") return layoutFailure(layout.message);
  if (!layout.failedWidths) return layout;
  return {
    ...layout,
    failedWidths: layout.failedWidths.map((f) => ({
      width: f.width,
      message: capped(f.message, LAYOUT_MESSAGE_MAX, "the width could not be measured"),
    })),
  };
}

/**
 * `measured` after its URLs moved to another origin (readdress.ts): a
 * failure's message can grow with a longer origin, so every one is capped
 * again where the result is built (audit-task.ts, lighthouse-child.ts).
 */
export function cappedPageBrowser(measured: PageBrowser): PageBrowser {
  return {
    layout: cappedLayout(measured.layout),
    renderedText: measured.renderedText.ok
      ? measured.renderedText
      : textFailure(measured.renderedText.message),
  };
}

/**
 * The page's document as the server sent it and as its scripts left it,
 * both serialised by this browser (a page function: it references nothing
 * outside its body). `DOMParser` runs no scripts, so both sides share one
 * parser and only the scripts differ.
 */
function documentsOf(source: string): [string, string] {
  return [
    new DOMParser().parseFromString(source, "text/html").documentElement.outerHTML,
    document.documentElement.outerHTML,
  ];
}

/**
 * #1886 — load `url` without reduced motion, give its scripts time to run,
 * and compare every module's text with the page's source. Never throws: a
 * page that cannot be read is a failed capture, never "no difference".
 */
async function readRenderedText(
  browser: MeasuringBrowser,
  url: string,
): Promise<RenderedTextCapture> {
  let context: Awaited<ReturnType<MeasuringBrowser["newContext"]>> | undefined;
  try {
    context = await browser.newContext({
      viewport: TEXT_VIEWPORT,
      reducedMotion: "no-preference",
    });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
    if (!response) return textFailure(`the browser got no document for ${url}`);
    if (!response.ok()) {
      return textFailure(`${url} answered HTTP ${response.status()} to the browser`);
    }
    const source = await response.text();
    // A page that keeps the network busy (a poll, a stream) never goes
    // quiet; the bounded wait ends and the scripts' time still applies.
    await page
      .waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS })
      .catch(() => undefined);
    await page.waitForTimeout(RENDER_SETTLE_MS);
    // Opened after the waits: a meta refresh or a script's redirect in
    // that time replaces the document, and a world opened on the old one
    // would be gone.
    const world = await openIsolatedWorld(page);
    try {
      const [sourceDom, renderedDom] = await world.evaluate(documentsOf, source);
      return { ok: true, differences: moduleTextDifferences(sourceDom, renderedDom) };
    } finally {
      await world.close().catch(() => undefined);
    }
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
    return textFailure(`the text of ${url} after its scripts ran could not be read: ${reason}`);
  } finally {
    await context?.close().catch(() => undefined);
  }
}

/**
 * The `layout` check's measurement: `url` at every {@link LAYOUT_WIDTHS}
 * width, each on a load of its own (layout-width.ts). Never throws: a
 * width that cannot be measured is listed with why, and when none could
 * be the layout is `failed`; the check reports each as an error, never as
 * a clean page.
 */
export async function measurePageLayout(
  browser: MeasuringBrowser,
  url: string,
): Promise<PageLayout> {
  const widths: Extract<PageLayout, { kind: "measured" }>["widths"] = [];
  const failedWidths: { width: number; message: string }[] = [];
  for (const w of LAYOUT_WIDTHS) {
    const result = await measureLayoutWidth(browser, url, w);
    if (result.ok) widths.push(result.width);
    else failedWidths.push({ width: w.width, message: result.message });
  }
  return widths.length === 0
    ? layoutFailure(failedWidths.map((f) => `${f.message} at ${f.width}px`).join("; "))
    : cappedLayout({
        kind: "measured",
        widths,
        ...(failedWidths.length > 0 ? { failedWidths } : {}),
      });
}

/**
 * The browser's pass over a page: its text after its scripts ran, then
 * its layout. Each is its own load, run whatever the other gave.
 */
export async function measurePageInBrowser(
  browser: MeasuringBrowser,
  url: string,
): Promise<PageBrowser> {
  const renderedText = await readRenderedText(browser, url);
  const layout = await measurePageLayout(browser, url);
  return { layout, renderedText };
}
