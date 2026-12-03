// SPDX-License-Identifier: MPL-2.0

/**
 * The `layout` check's measurement at one width (layout-measure.ts has the
 * page functions and the wire shape; page-browser.ts runs every width and
 * the rendered-text read of a page, each on its own load).
 *
 * The page loads in a fresh browser context with reduced motion from the
 * start, so a script that asks `matchMedia('(prefers-reduced-motion:
 * reduce)')` once at startup runs in the mode it gives such a visitor. It
 * settles (`settleForLayout`: fonts, one scroll through it, animations
 * finished), and is then measured step by step while it is scrolled
 * through again from the top: at each step only the lines in the middle of
 * the screen count (`measureClippedText`'s `band`), so a line is judged
 * where a visitor sees it, never above or below the screen, where a reveal
 * that hides again on leaving the screen (an `IntersectionObserver`
 * without `once`, AOS `mirror`) is back in its hidden state. The bands of
 * the steps meet, so every line is judged at one step; the first step's
 * band reaches the page's top, the last one's its end.
 *
 * A step whose cuts grew is measured once more a moment later, and a cut
 * counts only when both measurements report it (`steadyMeasurement`): what
 * a script still moves gives no finding. The steps are bounded in number
 * and time; a page longer than they reach is measured incompletely
 * (`truncated`), which the check reports as an error no acceptance covers.
 *
 * Every page function runs in an isolated world of the page
 * (`openIsolatedWorld`), so the page's own scripts cannot replace what
 * they call.
 */

import { clippedTextMeasurementSchema, measureClippedText } from "@caelo-cms/shared";
import { type IsolatedWorldPage, openIsolatedWorld } from "@caelo-cms/site-importer";
import {
  FONT_MS,
  LAYOUT_MAX_ITEMS,
  type LayoutWidth,
  type Measurement,
  type PageLayout,
  pauseInPage,
  REMEASURE_MS,
  SETTLE_MS,
  settleForLayout,
  steadyMeasurement,
} from "./layout-measure.js";

/** Lighthouse's own page-load ceiling, for each load. */
export const LOAD_TIMEOUT_MS = 45_000;
/** The most the scroll-through measurement of one width may take. */
const SCROLL_MEASURE_MS = 20_000;
/** The most steps it takes: 60 steps of 0.6 screens is about 36 screens. */
const MAX_STEPS = 60;
/** The most one step may take to settle (what scrolling to it started). */
const STEP_SETTLE_MS = 1_000;
/** One step's distance, and the band it judges, as fractions of the screen. */
const STEP = 0.6;
const BAND_TOP = 0.2;
/** Stands in for "no edge" in a band (it crosses the wire as JSON). */
const NO_EDGE = 1e9;
/** Context start and close, the last step's overrun, per width. */
const WIDTH_OVERHEAD_MS = 5_000;
/** Where the two measurements of the scroll-through keep their cuts. */
const FIRST = "__caeloLayoutCutsFirst";
const SECOND = "__caeloLayoutCutsSecond";

/** The longest one width takes, every wait at its ceiling (about 78 s). */
export const LAYOUT_WIDTH_BUDGET_MS =
  LOAD_TIMEOUT_MS + SETTLE_MS + SCROLL_MEASURE_MS + WIDTH_OVERHEAD_MS;

/** The Playwright page surface the measurements use (Playwright is a dynamic import). */
export interface MeasuredPage extends IsolatedWorldPage {
  goto(
    url: string,
    options: Record<string, unknown>,
  ): Promise<{ status(): number; ok(): boolean; text(): Promise<string> } | null>;
  waitForLoadState(state: string, options: Record<string, unknown>): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
}

/** The Playwright browser surface the measurements use. */
export interface MeasuringBrowser {
  newContext(options: Record<string, unknown>): Promise<{
    newPage(): Promise<MeasuredPage>;
    close(): Promise<void>;
  }>;
}

/** One width's result: its measurement, or why it has none. */
export type WidthResult =
  | {
      readonly ok: true;
      readonly width: Extract<PageLayout, { kind: "measured" }>["widths"][number];
    }
  | { readonly ok: false; readonly message: string };

/**
 * The scroll positions of the steps and the band each judges, in document
 * px (`top` of the first and `bottom` of the last are open). Pure;
 * exported for its test.
 *
 * @param view - the screen's height.
 * @param maxScroll - how far the page scrolls.
 */
export function scrollSteps(
  view: number,
  maxScroll: number,
): { steps: { at: number; top: number; bottom: number }[]; capped: boolean } {
  const step = Math.max(1, Math.floor(view * STEP));
  const positions: number[] = [];
  for (let at = 0; ; at += step) {
    positions.push(Math.min(at, maxScroll));
    if (at >= maxScroll) break;
  }
  const capped = positions.length > MAX_STEPS;
  const kept = positions.slice(0, MAX_STEPS);
  const steps = kept.map((at, i) => ({
    at,
    top: i === 0 ? -NO_EDGE : 0,
    bottom: i === positions.length - 1 ? NO_EDGE : at + Math.floor(view * BAND_TOP) + step,
  }));
  // Each band starts where the one before ended, so every line has one.
  for (let i = 1; i < steps.length; i += 1) {
    (steps[i] as { top: number }).top = (steps[i - 1] as { bottom: number }).bottom;
  }
  return { steps, capped };
}

/** The first line of an error (a Playwright error carries a call log after it). */
function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
}

/**
 * Load `url` at `w` with reduced motion and measure it (see the file's
 * comment). Never throws: a width that cannot be measured says why.
 */
export async function measureLayoutWidth(
  browser: MeasuringBrowser,
  url: string,
  w: LayoutWidth,
): Promise<WidthResult> {
  let context: Awaited<ReturnType<MeasuringBrowser["newContext"]>> | undefined;
  try {
    context = await browser.newContext({
      viewport: { width: w.width, height: w.height },
      deviceScaleFactor: w.deviceScaleFactor,
      isMobile: w.isMobile,
      hasTouch: w.isMobile,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
    if (!response) return { ok: false, message: `the browser got no document for ${url}` };
    if (!response.ok()) return { ok: false, message: `${url} answered HTTP ${response.status()}` };
    const world = await openIsolatedWorld(page);
    try {
      const settling = await world.evaluate(settleForLayout, {
        maxMs: SETTLE_MS,
        fontMs: FONT_MS,
      });
      const { steps, capped } = scrollSteps(settling.view, settling.maxScroll);
      const start = Date.now();
      let settled = settling.settled;
      let truncated = capped;
      let first: Measurement | null = null;
      let second: Measurement | null = null;
      let before = "";
      const measure = async (
        accumulate: string,
        band: { top: number; bottom: number },
      ): Promise<Measurement> => {
        const parsed = clippedTextMeasurementSchema.safeParse(
          await world.evaluate(measureClippedText, {
            maxItems: LAYOUT_MAX_ITEMS,
            band,
            accumulate,
          }),
        );
        if (!parsed.success) {
          throw new Error(`the measurement returned an invalid result: ${parsed.error.message}`);
        }
        return parsed.data;
      };
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i] as (typeof steps)[number];
        const at = await world.evaluate(settleForLayout, {
          maxMs: STEP_SETTLE_MS,
          fontMs: STEP_SETTLE_MS,
          at: step.at,
        });
        settled &&= at.settled;
        // The band on the screen, where the scroller really stands.
        const band = {
          top: step.top === -NO_EDGE ? -NO_EDGE : step.top - at.scrollTop,
          bottom: step.bottom === NO_EDGE ? NO_EDGE : step.bottom - at.scrollTop,
        };
        first = await measure(FIRST, band);
        const out = i < steps.length - 1 && Date.now() - start > SCROLL_MEASURE_MS;
        const now = JSON.stringify(first.clipped);
        // Twice, a moment apart, where this step found a cut, and at the
        // end: what a script still moves (a requestAnimationFrame tween the
        // settle step cannot see) differs between the two and is no finding.
        if (now !== before || out || i === steps.length - 1) {
          await world.evaluate(pauseInPage, REMEASURE_MS);
          second = await measure(SECOND, band);
        }
        before = now;
        if (out) {
          truncated = true;
          break;
        }
      }
      if (!first || !second) return { ok: false, message: "the page gave no step to measure" };
      const stable = steadyMeasurement(first, second);
      return {
        ok: true,
        width: {
          width: w.width,
          measurement: {
            ...stable.measurement,
            truncated: stable.measurement.truncated || truncated,
          },
          settled: settled && stable.same,
        },
      };
    } finally {
      await world.close().catch(() => undefined);
    }
  } catch (e) {
    return { ok: false, message: `could not measure ${url}: ${firstLine(e)}` };
  } finally {
    await context?.close().catch(() => undefined);
  }
}
