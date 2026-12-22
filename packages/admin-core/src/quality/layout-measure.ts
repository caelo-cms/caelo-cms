// SPDX-License-Identifier: MPL-2.0

/**
 * The layout measurement of an audited page (the core `layout` check,
 * checks/layout.ts): text cut off inside its box and a page wider than the
 * screen, measured with `measureClippedText` (@caelo-cms/shared) at two
 * widths. This file holds its widths, its wire shape and the page
 * functions that settle a page; layout-width.ts measures one width, and
 * page-browser.ts runs every width next to the rendered-text read (#1886).
 *
 * It runs in the audit browser after a page's Lighthouse runs: the
 * parallel audit task on Google Cloud, the in-process child on self-hosted
 * installs. That browser already loads every page the audit renders, and
 * it is the only browser an audit may start: the audit's own job passes
 * IAP and runs none (CLAUDE.md §11.B, Tier 5).
 *
 * Widths: Lighthouse's mobile device (the same emulation its runs use, so
 * a finding and a Lighthouse score describe one phone) and 1280px, the
 * laptop width `screenshot_page` captures by default.
 *
 * A finding must never depend on how far an animation got: a slide-in
 * reveal starts 60px to the right and reads as text cut at the screen's
 * edge until it ran. So each width is loaded with reduced motion, the page
 * scrolled through once (scroll-triggered reveals run) and its animations
 * finished ({@link settleForLayout}), and then measured step by step while
 * scrolled through again (layout-width.ts). A width that did not settle
 * (fonts still loading, animations still being started) is marked, and the
 * acceptance ratchet leaves the page alone (checks/runner.ts).
 *
 * The page functions run in an isolated world of the page
 * (`openIsolatedWorld`), so the page's own scripts cannot replace what they
 * call.
 */

import { clippedTextMeasurementSchema } from "@caelo-cms/shared";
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

/** How long the page may take to settle at one width (scrolling, animations). */
export const SETTLE_MS = 8_000;
/** How long web fonts may take to load at one width. */
export const FONT_MS = 5_000;
/** One width's measurement as validated off the wire. */
export type Measurement = z.infer<typeof clippedTextMeasurementSchema>;

/**
 * Most clipped boxes one width reports. With the page-wider finding that
 * keeps a page within the layout check's share of the runner's bound for
 * the five pages an audit samples (checks/layout.ts); a page with more is
 * measured incompletely, which the check reports as an error no acceptance
 * covers (checks/runner.ts).
 */
export const LAYOUT_MAX_ITEMS = 45;

/** How long the page is left alone between the two measurements of a width. */
export const REMEASURE_MS = 400;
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
      /**
       * Widths that could not be measured while others were (each width is
       * its own load): each is an error of the check on the page, and the
       * page moves no acceptance.
       */
      failedWidths: z
        .array(
          z
            .object({
              width: z.number().int().min(1).max(10_000),
              message: z.string().min(1).max(LAYOUT_MESSAGE_MAX),
            })
            .strict(),
        )
        .min(1)
        .max(4)
        .optional(),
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

/** What {@link settleForLayout} found. */
export interface LayoutSettling {
  /** Fonts loaded and no animation still running. */
  readonly settled: boolean;
  readonly fontsLoaded: boolean;
  /** Animations still running when it gave up (started again and again). */
  readonly running: number;
  /** Where the page's scroller stands afterwards (CSS px from its top). */
  readonly scrollTop: number;
  /** The scroller's visible height: the screen the visitor sees. */
  readonly view: number;
  /** How far the scroller can scroll (its top at the page's end). */
  readonly maxScroll: number;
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
 * The page stays scrolled to the end. With `at`, the page is not scrolled
 * through: it is scrolled to `at` (one step of the measurement's own
 * scroll-through, quality/page-browser.ts) and what that starts (a reveal
 * coming back into view) is finished the same way, the repeating motion
 * it finds added to what earlier steps found.
 */
export async function settleForLayout(options: {
  readonly maxMs: number;
  readonly fontMs: number;
  readonly at?: number;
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
  // The scroller that moves the page: the window, unless only <body> scrolls.
  const main =
    scrollers.length > 1 && root.scrollHeight <= root.clientHeight + 1
      ? (scrollers[1] as Element)
      : root;
  const viewOf = (el: Element): number => (el === root ? window.innerHeight : el.clientHeight);
  if (options.at === undefined) {
    for (const el of scrollers) {
      const step = Math.max(100, Math.floor(viewOf(el) * 0.75));
      for (let i = 0; i < 400 && left() > 0; i += 1) {
        const before = el.scrollTop;
        el.scrollTo({ top: before + step, behavior: "instant" });
        await frame();
        if (el.scrollTop <= before) break;
      }
    }
  } else {
    main.scrollTo({ top: options.at, behavior: "instant" });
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
  const holder = window as unknown as {
    __caeloSettledMotion?: Map<Element, { x: number; y: number }>;
  };
  const motion =
    options.at !== undefined && holder.__caeloSettledMotion
      ? holder.__caeloSettledMotion
      : new Map<Element, { x: number; y: number }>();
  holder.__caeloSettledMotion = motion;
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
    scrollTop: main.scrollTop,
    view: viewOf(main),
    maxScroll: Math.max(0, main.scrollHeight - viewOf(main)),
  };
}

/**
 * One step of the scroll-through, box by box (a page function: it
 * references nothing outside its body; layout-width.ts). `first` holds the
 * cuts the step's first measurement found (`measureClippedText`'s
 * `accumulate` store, one per box), `second` those of its measurement a
 * moment later, or null when no box needed one. A box's cut counts only
 * when both saw it at the same place (within a pixel), or when it is
 * already confirmed in `into` at that place; then it is added to `into`.
 * An ellipsis (information) is added as it is. Each box stands on its own,
 * so a box a script still moves never takes another box of its selector
 * with it (Codex on fb4403518). Clears both step stores.
 *
 * @returns `same`: every cut of the step was confirmed (a box a script
 *   still moves makes the width unsettled).
 */
export function confirmCuts(o: {
  readonly first: string;
  readonly second: string | null;
  readonly into: string;
}): { same: boolean } {
  interface Cut {
    px: number;
    text: string;
    severity: "error" | "warning" | "info";
    overflow: string;
  }
  interface Store {
    x: Map<Element, Cut>;
    y: Map<Element, Cut>;
    truncated: boolean;
  }
  const holder = window as unknown as Record<string, Store | undefined>;
  const first = holder[o.first];
  const second = o.second === null ? undefined : holder[o.second];
  let into = holder[o.into];
  if (!into) {
    into = { x: new Map(), y: new Map(), truncated: false };
    holder[o.into] = into;
  }
  const near = (a: Cut, b: Cut): boolean => a.severity === b.severity && Math.abs(a.px - b.px) <= 1;
  const add = (store: Store, axis: "x" | "y", el: Element, cut: Cut): void => {
    const known = store[axis].get(el);
    if (!known) {
      store[axis].set(el, { ...cut });
      return;
    }
    known.px = Math.max(known.px, cut.px);
    if (cut.severity === "error") known.severity = "error";
  };
  let same = true;
  for (const axis of ["x", "y"] as const) {
    for (const [el, cut] of first?.[axis] ?? []) {
      if (cut.severity === "info") {
        add(into, axis, el, cut);
        continue;
      }
      const again = second?.[axis].get(el);
      const confirmed = into[axis].get(el);
      if (again && near(cut, again)) add(into, axis, el, again);
      else if (!second && confirmed && near(cut, confirmed)) continue;
      else same = false;
    }
    for (const [el, cut] of second?.[axis] ?? []) {
      if (cut.severity !== "info" && !first?.[axis].has(el)) same = false;
    }
  }
  if (first?.truncated || second?.truncated) into.truncated = true;
  delete holder[o.first];
  if (o.second !== null) delete holder[o.second];
  return { same };
}

/**
 * Whether a step's first measurement found a cut not yet confirmed at that
 * place (a page function, layout-width.ts): only then is the step measured
 * a second time, so a fixed bar confirmed once does not cost a pause at
 * every step.
 */
export function needsSecondLook(o: { readonly first: string; readonly into: string }): boolean {
  interface Cut {
    px: number;
    severity: "error" | "warning" | "info";
  }
  interface Store {
    x: Map<Element, Cut>;
    y: Map<Element, Cut>;
  }
  const holder = window as unknown as Record<string, Store | undefined>;
  const first = holder[o.first];
  const into = holder[o.into];
  for (const axis of ["x", "y"] as const) {
    for (const [el, cut] of first?.[axis] ?? []) {
      if (cut.severity === "info") continue;
      const confirmed = into?.[axis].get(el);
      if (
        !confirmed ||
        confirmed.severity !== cut.severity ||
        Math.abs(confirmed.px - cut.px) > 1
      ) {
        return true;
      }
    }
  }
  return false;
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
  // An ellipsis is information and gates nothing: the scroll-through
  // measures a step twice only where it found a cut (layout-width.ts), so
  // the first measurement's ellipses stand as they are.
  const cutsOf = (m: Measurement) => m.clipped.filter((c) => c.severity !== "info");
  const before = new Map(cutsOf(first).map((c) => [key(c), c]));
  const cuts = cutsOf(second).filter((c) => {
    const earlier = before.get(key(c));
    return earlier !== undefined && Math.abs(earlier.px - c.px) <= 1;
  });
  const overflow =
    first.pageOverflow &&
    second.pageOverflow &&
    Math.abs(first.pageOverflow.px - second.pageOverflow.px) <= 1
      ? second.pageOverflow
      : null;
  const gating = (m: Measurement) =>
    JSON.stringify([cutsOf(m), m.pageOverflow, m.truncated, m.viewportWidth]);
  return {
    measurement: {
      viewportWidth: second.viewportWidth,
      clipped: [...cuts, ...first.clipped.filter((c) => c.severity === "info")],
      pageOverflow: overflow,
      truncated: first.truncated || second.truncated,
    },
    same: gating(first) === gating(second),
  };
}
