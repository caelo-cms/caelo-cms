// SPDX-License-Identifier: MPL-2.0

/**
 * The audit browser's one pass over an audited page, after its Lighthouse
 * runs (lighthouse-session.ts `measurePage`): what only a browser knows, for
 * two checks at once, so a page is loaded once per width and never twice
 * for two measurements.
 *
 * - **Rendered text** (#1886, rendered-text.ts): every module's words in
 *   the page the scripts left, compared with its words in the HTML source,
 *   at 1280px, the way a crawler renders it. Read before anything else
 *   touches the page: the scripts get the network's quiet and two seconds,
 *   without reduced motion (a crawler asks for none), and nothing has
 *   scrolled or fast-forwarded the page yet.
 * - **Layout** (layout-measure.ts, the `layout` check): text cut off in its
 *   box and a page wider than the screen, at Lighthouse's mobile width and
 *   at 1280px, measured with reduced motion after the page settled
 *   (`settleForLayout`) and twice, a moment apart.
 *
 * At 1280px both run in the same context and the same isolated world
 * (`openIsolatedWorld`: the page's own scripts cannot replace what the
 * measurements call); reduced motion is switched on after the text is
 * read. One wire shape carries both (`pageBrowserSchema`): the parallel
 * audit task's full run and the in-process child report it per page.
 */

import { clippedTextMeasurementSchema, measureClippedText } from "@caelo-cms/shared";
import { type IsolatedWorldPage, openIsolatedWorld } from "@caelo-cms/site-importer";
import { z } from "zod";
import {
  FONT_MS,
  LAYOUT_MAX_ITEMS,
  LAYOUT_WIDTHS,
  layoutFailure,
  type Measurement,
  type PageLayout,
  pageLayoutSchema,
  pauseInPage,
  REMEASURE_MS,
  SETTLE_MS,
  settleForLayout,
  steadyMeasurement,
} from "./layout-measure.js";
import {
  moduleTextDifferences,
  type RenderedTextCapture,
  renderedTextCaptureSchema,
} from "./rendered-text.js";

/** Lighthouse's own page-load ceiling, for each width's load. */
const LOAD_TIMEOUT_MS = 45_000;
/** How long the text read waits for the network to go quiet. */
const NETWORK_IDLE_TIMEOUT_MS = 5_000;
/** Time the page's scripts get after that: an intro animation, a delayed fetch. */
const RENDER_SETTLE_MS = 2_000;
/** The width the rendered text is read at (a crawler's desktop render). */
const TEXT_WIDTH = 1280;
/** A context's start and close, the measurements and serialisations, per width. */
const WIDTH_OVERHEAD_MS = 5_000;

/**
 * The longest one page's pass takes, every wait at its ceiling: each width
 * loads, settles (scrolling and fonts, `SETTLE_MS` in all) and is measured
 * twice; the text width also waits for the network and the scripts. About
 * 124 s; the audit budgets count it once per page (lighthouse-runner.ts
 * `auditTimeoutMs`, parallel-runner.ts `parallelAuditTimeoutMs`).
 */
export const PAGE_BROWSER_BUDGET_MS =
  LAYOUT_WIDTHS.length * (LOAD_TIMEOUT_MS + SETTLE_MS + REMEASURE_MS + WIDTH_OVERHEAD_MS) +
  NETWORK_IDLE_TIMEOUT_MS +
  RENDER_SETTLE_MS;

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

function textFailure(message: string): Extract<RenderedTextCapture, { ok: false }> {
  const text = message.trim() || "the rendered text could not be read";
  return {
    ok: false,
    message: text.length > TEXT_MESSAGE_MAX ? `${text.slice(0, TEXT_MESSAGE_MAX - 1)}…` : text,
  };
}

/**
 * `measured` after its URLs moved to another origin (readdress.ts): a
 * failure's message can grow with a longer origin, so both are capped
 * again where the result is built (audit-task.ts, lighthouse-child.ts).
 */
export function cappedPageBrowser(measured: PageBrowser): PageBrowser {
  return {
    layout:
      measured.layout.kind === "failed" ? layoutFailure(measured.layout.message) : measured.layout,
    renderedText: measured.renderedText.ok
      ? measured.renderedText
      : textFailure(measured.renderedText.message),
  };
}

/** The Playwright response surface this file uses. */
interface PageResponse {
  status(): number;
  ok(): boolean;
  text(): Promise<string>;
}

/** The Playwright page surface this file uses (Playwright is a dynamic import). */
export interface PageBrowserPage extends IsolatedWorldPage {
  goto(url: string, options: Record<string, unknown>): Promise<PageResponse | null>;
  waitForLoadState(state: string, options: Record<string, unknown>): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  emulateMedia(options: Record<string, unknown>): Promise<void>;
}

/** The Playwright browser surface this file uses. */
export interface PageBrowserHost {
  newContext(options: Record<string, unknown>): Promise<{
    newPage(): Promise<PageBrowserPage>;
    close(): Promise<void>;
  }>;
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
 * Load `url` at every {@link LAYOUT_WIDTHS} width, each in a fresh browser
 * context (scripts run, as for a visitor), read the rendered text at
 * {@link TEXT_WIDTH} and measure the layout at every width. Never throws:
 * a page that cannot be measured gives a `failed` layout and an unread
 * text capture, which the checks report as errors, never as a clean page.
 */
export async function measurePageInBrowser(
  browser: PageBrowserHost,
  url: string,
): Promise<PageBrowser> {
  const widths: Extract<PageLayout, { kind: "measured" }>["widths"] = [];
  let renderedText: RenderedTextCapture | null = null;
  const failed = (message: string): PageBrowser => ({
    layout: layoutFailure(message),
    renderedText: renderedText ?? textFailure(message),
  });
  try {
    for (const w of LAYOUT_WIDTHS) {
      const readsText = w.width === TEXT_WIDTH;
      const context = await browser.newContext({
        viewport: { width: w.width, height: w.height },
        deviceScaleFactor: w.deviceScaleFactor,
        isMobile: w.isMobile,
        hasTouch: w.isMobile,
        // The text is read as a crawler renders it, which asks for no
        // reduced motion; the layout is measured with it (below).
        reducedMotion: readsText ? "no-preference" : "reduce",
      });
      try {
        const page = await context.newPage();
        const response = await page.goto(url, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
        if (!response) return failed(`the browser got no document for ${url} at ${w.width}px`);
        if (!response.ok()) {
          return failed(`${url} answered HTTP ${response.status()} at ${w.width}px`);
        }
        const source = readsText ? await response.text() : "";
        const world = await openIsolatedWorld(page);
        try {
          if (readsText) {
            // A page that keeps the network busy (a poll, a stream) never
            // goes quiet; the bounded wait ends and the scripts' time
            // still applies.
            await page
              .waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS })
              .catch(() => undefined);
            await page.waitForTimeout(RENDER_SETTLE_MS);
            try {
              const [sourceDom, renderedDom] = await world.evaluate(documentsOf, source);
              renderedText = {
                ok: true,
                differences: moduleTextDifferences(sourceDom, renderedDom),
              };
            } catch (e) {
              const reason = e instanceof Error ? e.message : String(e);
              renderedText = textFailure(
                `the text of ${url} after its scripts ran could not be read: ${reason}`,
              );
            }
            await page.emulateMedia({ reducedMotion: "reduce" });
          }
          const settling = await world.evaluate(settleForLayout, {
            maxMs: SETTLE_MS,
            fontMs: FONT_MS,
          });
          // Twice, a moment apart: what a script still moves (a
          // requestAnimationFrame tween the settle step cannot see)
          // differs between the two and is no finding.
          const measured: Measurement[] = [];
          for (const pause of [0, REMEASURE_MS]) {
            if (pause > 0) await world.evaluate(pauseInPage, pause);
            const parsed = clippedTextMeasurementSchema.safeParse(
              await world.evaluate(measureClippedText, { maxItems: LAYOUT_MAX_ITEMS }),
            );
            if (!parsed.success) {
              return failed(
                `the measurement at ${w.width}px returned an invalid result: ${parsed.error.message.slice(0, 300)}`,
              );
            }
            measured.push(parsed.data);
          }
          const [first, second] = measured as [Measurement, Measurement];
          const stable = steadyMeasurement(first, second);
          widths.push({
            width: w.width,
            measurement: stable.measurement,
            settled: settling.settled && stable.same,
          });
        } finally {
          await world.close();
        }
      } finally {
        await context.close();
      }
    }
  } catch (e) {
    // A Playwright error carries a call log after its first line; the first
    // line says what failed.
    const message = (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
    return failed(`could not measure ${url}: ${message}`);
  }
  return {
    layout: { kind: "measured", widths },
    renderedText: renderedText ?? textFailure(`no width read the text of ${url}`),
  };
}
