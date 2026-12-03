// SPDX-License-Identifier: MPL-2.0

/**
 * The layout measurement of an audited page (the core `layout` check,
 * checks/layout.ts): text cut off inside its box and a page wider than the
 * screen, measured with `measureClippedText` (@caelo-cms/shared) at two
 * widths.
 *
 * It runs in the audit browser, after the page's Lighthouse runs and in a
 * browser context of its own (lighthouse-session.ts): the parallel audit
 * task on Google Cloud, the in-process child on self-hosted installs. That
 * browser already loads every page the audit renders, and it is the only
 * browser an audit may start: the audit's own job passes IAP and runs none
 * (CLAUDE.md §11.B, Tier 5).
 *
 * Widths: Lighthouse's mobile device (the same emulation its runs use, so
 * a finding and a Lighthouse score describe one phone) and 1280px, the
 * laptop width `screenshot_page` captures by default.
 *
 * A finding must never depend on how far an animation got: a slide-in
 * reveal starts 60px to the right and reads as text cut at the screen's
 * edge until it ran. So each width is measured with reduced motion, after
 * the page was scrolled through once (scroll-triggered reveals run) and its
 * animations finished ({@link settleForLayout}). A width that did not
 * settle (fonts still loading, animations still being started) is marked,
 * and the acceptance ratchet leaves the page alone (checks/runner.ts).
 *
 * Both page functions run in an isolated world of the page
 * (`openIsolatedWorld`), so the page's own scripts cannot replace what they
 * call.
 */

import { clippedTextMeasurementSchema, measureClippedText } from "@caelo-cms/shared";
import { type IsolatedWorldPage, openIsolatedWorld } from "@caelo-cms/site-importer";
import { z } from "zod";

/** One width the audit lays a page out at. */
export interface LayoutWidth {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly isMobile: boolean;
}

/**
 * Lighthouse's mobile screen emulation (`screenEmulationMetrics.mobile`,
 * lighthouse/core/config/constants.js; a test pins it) and a 1280px laptop.
 */
export const LAYOUT_WIDTHS: readonly LayoutWidth[] = [
  { width: 412, height: 823, deviceScaleFactor: 1.75, isMobile: true },
  { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false },
];

/** How long one width may take to load before the measurement fails. */
const LOAD_TIMEOUT_MS = 30_000;
/** How long the page may take to settle at one width (scrolling, animations). */
const SETTLE_MS = 8_000;
/** How long web fonts may take to load at one width. */
const FONT_MS = 5_000;
/** One width's measurement as validated off the wire. */
type Measurement = z.infer<typeof clippedTextMeasurementSchema>;

/**
 * Most clipped boxes one width reports. With the page-wider finding that
 * keeps a page within the layout check's share of the runner's bound for
 * the five pages an audit samples (checks/layout.ts); a page with more is
 * measured incompletely, which the check reports as an error no acceptance
 * covers (checks/runner.ts).
 */
export const LAYOUT_MAX_ITEMS = 45;

/** How long the page is left alone between the two measurements of a width. */
const REMEASURE_MS = 400;
/** The longest message a failed measurement carries (the wire schema's bound). */
export const LAYOUT_MESSAGE_MAX = 2000;

/** A page's layout measurement, as the audit browser reports it. */
export const pageLayoutSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("measured"),
      widths: z
        .array(
          z
            .object({
              width: z.number().int().min(1).max(10_000),
              measurement: clippedTextMeasurementSchema,
              /**
               * The page came to rest before it was measured (fonts in, no
               * animation still running). A measurement that did not may
               * depend on timing, so it never tightens an acceptance.
               */
              settled: z.boolean(),
            })
            .strict(),
        )
        .min(1)
        .max(4),
    })
    .strict(),
  /** The page could not be measured (did not load, the script failed). */
  z
    .object({ kind: z.literal("failed"), message: z.string().min(1).max(LAYOUT_MESSAGE_MAX) })
    .strict(),
]);

export type PageLayout = z.infer<typeof pageLayoutSchema>;

/**
 * A failed measurement, its message capped where it is built: a message
 * past the schema's bound would fail the whole audit result instead of
 * naming the page.
 */
export function layoutFailure(message: string): Extract<PageLayout, { kind: "failed" }> {
  const text = message.trim() || "the layout measurement failed without a message";
  return {
    kind: "failed",
    message: text.length > LAYOUT_MESSAGE_MAX ? `${text.slice(0, LAYOUT_MESSAGE_MAX - 1)}…` : text,
  };
}

/**
 * `layout` after its URLs moved to another origin (readdress.ts): a failed
 * measurement's message can grow with the longer origin, so it is capped
 * again.
 */
export function cappedLayout(layout: PageLayout): PageLayout {
  return layout.kind === "failed" ? layoutFailure(layout.message) : layout;
}

/** The Playwright page surface this file uses (Playwright is a dynamic import). */
export interface LayoutPage extends IsolatedWorldPage {
  goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>;
}

/** The Playwright browser surface this file uses. */
export interface LayoutBrowser {
  newContext(options: Record<string, unknown>): Promise<{
    newPage(): Promise<LayoutPage>;
    close(): Promise<void>;
  }>;
}

/** What {@link settleForLayout} found. */
export interface LayoutSettling {
  /** Fonts loaded and no animation still running. */
  readonly settled: boolean;
  readonly fontsLoaded: boolean;
  /** Animations still running when it gave up (started again and again). */
  readonly running: number;
}

/**
 * Bring a loaded page to the state a visitor sees once it stopped moving,
 * in the page (its source is evaluated: it references nothing outside its
 * body). Waits for the web fonts, scrolls the page through once so
 * scroll-triggered reveals run, then finishes every animation that ends
 * (`Animation.finish()`: the state the visitor sees once it ran, without
 * waiting out a staggered reveal) and stops the endless ones (a ticker is
 * measured at rest), in rounds, since a finished animation can start the
 * next. Bounded by `maxMs`.
 *
 * The page stays scrolled to the end: a reveal that hides again when it
 * is scrolled back below the screen (`once: false`) stays revealed there.
 */
export async function settleForLayout(options: {
  readonly maxMs: number;
  readonly fontMs: number;
}): Promise<LayoutSettling> {
  const start = performance.now();
  const left = (): number => options.maxMs - (performance.now() - start);
  // Two animation frames: the IntersectionObserver callbacks run and the
  // class changes they make are styled. Bounded, so a page that stops
  // painting cannot hold the audit.
  const frame = (): Promise<void> =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 100);
    });
  // Laid out first: a web font starts loading only once text needs it.
  document.body?.getBoundingClientRect();
  const fontsLoaded = await Promise.race([
    document.fonts.ready.then(() => document.fonts.status === "loaded"),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), Math.min(options.fontMs, options.maxMs)),
    ),
  ]);
  // The window, and <body> when it is the scroller
  // (`html, body { height: 100%; overflow-x: hidden }`).
  const root = document.scrollingElement ?? document.documentElement;
  const scrollers: Element[] = [root];
  const body = document.body;
  if (body && body !== root) {
    const overflowY = getComputedStyle(body).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      body.scrollHeight > body.clientHeight + 1
    ) {
      scrollers.push(body);
    }
  }
  for (const el of scrollers) {
    const view = el === root ? window.innerHeight : el.clientHeight;
    const step = Math.max(100, Math.floor(view * 0.75));
    for (let i = 0; i < 400 && left() > 0; i += 1) {
      const before = el.scrollTop;
      el.scrollTo({ top: before + step, behavior: "instant" });
      await frame();
      if (el.scrollTop <= before) break;
    }
  }
  await frame();
  const active = (): Animation[] =>
    document.getAnimations().filter((a) => a.playState === "running" || a.pending);
  // Elements whose motion repeats (a ticker, a rotating headline, a
  // floating card), with how far it moves them along each axis: the
  // measurement takes them at rest, and a cut no larger than that range
  // depends on when a visitor looks, so it is no finding
  // (`measureClippedText` reads this map in the same isolated world). A
  // single run (a reveal) comes to rest where `finish()` puts it, and is
  // measured there. Only motion counts: a pulsing glow moves no text. The
  // range is sampled from the animation itself, over one iteration.
  const MOVES =
    /^(transform|translate|scale|rotate|left|right|top|bottom|inset|margin|width|height|offset)/i;
  const motion = new Map<Element, { x: number; y: number }>();
  (
    window as unknown as { __caeloSettledMotion?: Map<Element, { x: number; y: number }> }
  ).__caeloSettledMotion = motion;
  const markMotion = (a: Animation): void => {
    const effect = a.effect as KeyframeEffect | null;
    const target = effect?.target;
    if (!effect || !target || effect.pseudoElement) return;
    const timing = effect.getComputedTiming();
    if (Number.isFinite(timing.iterations ?? 1) && (timing.iterations ?? 1) <= 1) return;
    const moves = effect
      .getKeyframes()
      .some((k) => Object.keys(k).some((prop) => MOVES.test(prop)));
    const duration = Number(timing.duration) || 0;
    if (!moves || duration <= 0) return;
    const edges = {
      left: [] as number[],
      right: [] as number[],
      top: [] as number[],
      bottom: [] as number[],
    };
    try {
      a.pause();
      for (let k = 0; k < 8; k += 1) {
        a.currentTime = (Number(timing.delay) || 0) + (duration * k) / 8;
        const r = target.getBoundingClientRect();
        edges.left.push(r.left);
        edges.right.push(r.right);
        edges.top.push(r.top);
        edges.bottom.push(r.bottom);
      }
    } catch {
      return;
    }
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    const known = motion.get(target) ?? { x: 0, y: 0 };
    motion.set(target, {
      x: Math.max(known.x, spread(edges.left), spread(edges.right)),
      y: Math.max(known.y, spread(edges.top), spread(edges.bottom)),
    });
  };
  for (let round = 0; round < 10 && left() > 0; round += 1) {
    const now = active();
    if (now.length === 0) break;
    for (const a of now) {
      markMotion(a);
      const end = a.effect?.getComputedTiming().endTime;
      try {
        if (typeof end === "number" && Number.isFinite(end)) a.finish();
        else a.cancel();
      } catch {
        a.cancel();
      }
    }
    await frame();
  }
  const running = active().length;
  // Scrolling can reveal text in a font nothing used before (a section
  // shown on scroll): it starts loading only now, so wait for the fonts
  // again, within what is left of the budget.
  document.body?.getBoundingClientRect();
  const fontsAfter = await Promise.race([
    document.fonts.ready.then(() => document.fonts.status === "loaded"),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), Math.max(0, Math.min(options.fontMs, left()))),
    ),
  ]);
  return {
    settled: fontsLoaded && fontsAfter && running === 0,
    fontsLoaded: fontsLoaded && fontsAfter,
    running,
  };
}

/** Wait `ms` in the page (a page function: it references nothing outside its body). */
export function pauseInPage(ms: number): Promise<boolean> {
  return new Promise((resolve) => setTimeout(() => resolve(true), ms));
}

/**
 * What two measurements of one settled page agree on: a cut both report at
 * the same place (within a pixel), and a page wider than the screen both
 * report. `same` says whether they agree in full; if not, something still
 * moved, and the width counts as unsettled. Pure.
 */
export function steadyMeasurement(
  first: Measurement,
  second: Measurement,
): { measurement: Measurement; same: boolean } {
  const key = (c: Measurement["clipped"][number]) =>
    [c.moduleId, c.component, c.selector, c.axis, c.severity, c.overflow].join("|");
  const before = new Map(first.clipped.map((c) => [key(c), c]));
  const clipped = second.clipped.filter((c) => {
    const earlier = before.get(key(c));
    return earlier !== undefined && Math.abs(earlier.px - c.px) <= 1;
  });
  const overflow =
    first.pageOverflow &&
    second.pageOverflow &&
    Math.abs(first.pageOverflow.px - second.pageOverflow.px) <= 1
      ? second.pageOverflow
      : null;
  return {
    measurement: {
      viewportWidth: second.viewportWidth,
      clipped,
      pageOverflow: overflow,
      truncated: first.truncated || second.truncated,
    },
    same: JSON.stringify(first) === JSON.stringify(second),
  };
}

/**
 * Load `url` at every {@link LAYOUT_WIDTHS} width, each in a fresh browser
 * context with reduced motion (scripts run, as for a visitor), let it
 * settle ({@link settleForLayout}) and measure it. Never throws: a page
 * that cannot be measured is a `failed` result, which the `layout` check
 * reports as a check error.
 */
export async function measurePageLayout(browser: LayoutBrowser, url: string): Promise<PageLayout> {
  const widths: Extract<PageLayout, { kind: "measured" }>["widths"] = [];
  try {
    for (const w of LAYOUT_WIDTHS) {
      const context = await browser.newContext({
        viewport: { width: w.width, height: w.height },
        deviceScaleFactor: w.deviceScaleFactor,
        isMobile: w.isMobile,
        hasTouch: w.isMobile,
        reducedMotion: "reduce",
      });
      try {
        const page = await context.newPage();
        const response = await page.goto(url, { waitUntil: "load", timeout: LOAD_TIMEOUT_MS });
        const status = response?.status() ?? 0;
        if (status >= 400) return layoutFailure(`${url} answered HTTP ${status} at ${w.width}px`);
        const world = await openIsolatedWorld(page);
        try {
          const settling = await world.evaluate(settleForLayout, {
            maxMs: SETTLE_MS,
            fontMs: FONT_MS,
          });
          // Twice, a moment apart: what a script still moves (a
          // requestAnimationFrame tween the settle step cannot see) differs
          // between the two and is no finding.
          const measured: Measurement[] = [];
          for (const pause of [0, REMEASURE_MS]) {
            if (pause > 0) await world.evaluate(pauseInPage, pause);
            const parsed = clippedTextMeasurementSchema.safeParse(
              await world.evaluate(measureClippedText, { maxItems: LAYOUT_MAX_ITEMS }),
            );
            if (!parsed.success) {
              return layoutFailure(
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
    return layoutFailure(`could not measure ${url}: ${message}`);
  }
  return { kind: "measured", widths };
}
