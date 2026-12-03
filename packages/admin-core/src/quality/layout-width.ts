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
 * through again from the top: at each step only the lines in one band of
 * the screen count (`measureClippedText`'s `band`), so a line is judged
 * where a visitor sees it, never above or below the screen, where a reveal
 * that hides again on leaving the screen (an `IntersectionObserver`
 * without `once`, AOS `mirror`) is back in its hidden state. The bands of
 * the steps meet, so every line is judged at one step; the first step's
 * band reaches the page's top, the last one's its end.
 *
 * Text in a fixed or sticky element is judged at every step where it is on
 * the screen, whatever the band: a bar that shows only once the hero is
 * scrolled past sits at the screen's edge at every step.
 *
 * The bands lie in the upper part of the screen (15% to 50% of its
 * height, steps of 35%): a reveal that waits until its element is well up
 * the screen (`rootMargin: "0px 0px -30% 0px"`, `threshold: 0.5`, GSAP
 * `start: "top 70%"`) has run where its lines are judged.
 *
 * A step that found a cut not confirmed yet (an ellipsis is information
 * and does not count) is measured once more a moment later, and a box's
 * cut counts only when both measurements saw it at the same place
 * (`confirmCuts`, box by box): what a script still moves gives no finding,
 * and never takes another box of its selector with it. The steps are bounded in number, never in time, so the
 * result does not depend on the CPU; past the last one, the rest of the
 * page is measured in one final pass at its end, as one measurement of the
 * whole page reads it, so a long page is measured in full and a real cut
 * in its rest is never missed.
 *
 * Every page function runs in an isolated world of the page
 * (`openIsolatedWorld`), so the page's own scripts cannot replace what
 * they call.
 */

import { clippedTextMeasurementSchema, measureClippedText } from "@caelo-cms/shared";
import { type IsolatedWorldPage, openIsolatedWorld } from "@caelo-cms/site-importer";
import {
  confirmCuts,
  FONT_MS,
  LAYOUT_MAX_ITEMS,
  type LayoutWidth,
  type Measurement,
  needsSecondLook,
  type PageLayout,
  pauseInPage,
  REMEASURE_MS,
  SETTLE_MS,
  settleForLayout,
  steadyMeasurement,
} from "./layout-measure.js";

/** Lighthouse's own page-load ceiling, for each load. */
export const LOAD_TIMEOUT_MS = 45_000;
/**
 * The most steps the scroll-through takes: 400 steps of 0.35 screens is
 * 140 screens, 115,000px on the phone. Past them the rest of the page is
 * measured in one final pass (see the file's comment): a step limit is
 * never an error, and how many steps run never depends on the CPU.
 */
const MAX_STEPS = 400;
/** The most one step may take to settle (what scrolling to it started). */
const STEP_SETTLE_MS = 1_000;
/**
 * What the width's budget allows one step on a slow CPU: scrolling, two
 * frames for the reveals it starts, and a measurement that reads only its
 * band (a step of a 6,000-element page takes about 50ms on a laptop).
 */
const STEP_BUDGET_MS = 150;
/** One step's distance, and the band it judges, as fractions of the screen. */
const STEP = 0.35;
const BAND_TOP = 0.15;
/** Stands in for "no edge" in a band (it crosses the wire as JSON). */
const NO_EDGE = 1e9;
/** Context start and close, the final pass and the two re-measurements, per width. */
const WIDTH_OVERHEAD_MS = 15_000;
/** Where a step's two measurements keep their cuts, and the confirmed ones. */
const STEP_FIRST = "__caeloLayoutStepFirst";
const STEP_SECOND = "__caeloLayoutStepSecond";
const STABLE = "__caeloLayoutConfirmed";

/** The longest one width takes, every wait at its ceiling (about 128 s). */
export const LAYOUT_WIDTH_BUDGET_MS =
  LOAD_TIMEOUT_MS + SETTLE_MS + MAX_STEPS * STEP_BUDGET_MS + WIDTH_OVERHEAD_MS;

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
      // A web font that never arrived is waited for once, in the settle
      // step, not again at every step.
      const stepFontMs = settling.fontsLoaded ? STEP_SETTLE_MS : 0;
      let settled = settling.settled;
      const measure = async (options: {
        readonly accumulate: string;
        readonly band?: { top: number; bottom: number };
        readonly judgeText?: boolean;
      }): Promise<Measurement> => {
        const parsed = clippedTextMeasurementSchema.safeParse(
          await world.evaluate(measureClippedText, { maxItems: LAYOUT_MAX_ITEMS, ...options }),
        );
        if (!parsed.success) {
          throw new Error(`the measurement returned an invalid result: ${parsed.error.message}`);
        }
        return parsed.data;
      };
      /** Scroll to `at`, settle, and judge the band (document px) there, box by box. */
      const stepAt = async (at: number, top: number, bottom: number): Promise<void> => {
        const reached = await world.evaluate(settleForLayout, {
          maxMs: STEP_SETTLE_MS,
          fontMs: stepFontMs,
          at,
        });
        settled &&= reached.settled;
        // The band on the screen, where the scroller really stands.
        const band = {
          top: top === -NO_EDGE ? -NO_EDGE : top - reached.scrollTop,
          bottom: bottom === NO_EDGE ? NO_EDGE : bottom - reached.scrollTop,
        };
        await measure({ accumulate: STEP_FIRST, band });
        // Twice, a moment apart, where the step found a cut not confirmed
        // yet: what a script still moves (a requestAnimationFrame tween the
        // settle step cannot see) differs between the two and is no
        // finding. An ellipsis never asks for it.
        const again = await world.evaluate(needsSecondLook, { first: STEP_FIRST, into: STABLE });
        if (again) {
          await world.evaluate(pauseInPage, REMEASURE_MS);
          await measure({ accumulate: STEP_SECOND, band });
        }
        const step = await world.evaluate(confirmCuts, {
          first: STEP_FIRST,
          second: again ? STEP_SECOND : null,
          into: STABLE,
        });
        settled &&= step.same;
      };
      for (const step of steps) await stepAt(step.at, step.top, step.bottom);
      if (capped) {
        // Past the last step: the rest of the page in one pass at its end,
        // as one measurement of the whole page reads it, so a cut there is
        // never missed (a reveal that hides again off screen may be read
        // hidden there, which only a page this long risks).
        const lastStep = steps[steps.length - 1] as (typeof steps)[number];
        await stepAt(settling.maxScroll, lastStep.bottom, NO_EDGE);
      }
      // The confirmed boxes, grouped, and the page's width, twice: a page
      // wider than the screen counts when both see it.
      const reported = await measure({ accumulate: STABLE, judgeText: false });
      await world.evaluate(pauseInPage, REMEASURE_MS);
      const stable = steadyMeasurement(
        reported,
        await measure({ accumulate: STABLE, judgeText: false }),
      );
      return {
        ok: true,
        width: { width: w.width, measurement: stable.measurement, settled: settled && stable.same },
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
