// SPDX-License-Identifier: MPL-2.0

/**
 * Text cut off inside its box, measured in a rendered page (the core
 * `layout` quality check and `screenshot_page`'s result).
 *
 * Why a browser measurement: whether a line fits its box is layout, which
 * no HTML or CSS reading can answer. A one-line command pill with
 * `white-space: nowrap; overflow-x: auto` in a 302px card cut
 * "pricing-refresh" by 19px on a homepage the AI built (real-AI suite,
 * 2026-12-02): every core check reads markup without rendering, and
 * Lighthouse only compares the page's width with the screen's.
 *
 * {@link measureClippedText} runs IN the page: Playwright passes it to
 * `page.evaluate` (its source is serialised, so it references nothing
 * outside its own body), and the chat panel calls it on its capture
 * frame's document. It reports:
 *
 * - **clipped text**: a text line that starts inside a box whose
 *   `overflow-x` is hidden, clip, auto or scroll (`text-overflow` only acts
 *   inside such a box) and runs past the box's content edge. The box is the
 *   innermost one that cuts the line. Measured on the text's own line boxes
 *   (`Range.getClientRects`), so a decorative element sticking out of a box
 *   is never reported, only text.
 * - **a page wider than the screen**: the document scrolls sideways, with
 *   the outermost elements that stick out.
 *
 * Exempt: a scroller or carousel that moves whole items (slides, cards,
 * table cells): a line that fits a block item no wider than the box, laid
 * beside a sibling item, is the item being cut, not the line. A cut line
 * of a multi-line `<pre>` listing in a box the visitor can scroll is a
 * warning, not an error: code listings may scroll, short snippets may not.
 * Text without a box (`display: none`) and a screen-reader-only box of a
 * few pixels are never measured; transparent text is (a section that fades
 * in on scroll starts transparent).
 */

import { z } from "zod";

/** Options of one measurement. */
export interface ClippedTextOptions {
  /** Most entries reported per list; the rest is counted as `truncated`. */
  readonly maxItems?: number;
}

/** One box (or several with the same selector in one module) that cuts a text line. */
export interface ClippedTextItem {
  /** A short CSS selector of the box, as the module's CSS would name it. */
  readonly selector: string;
  /** The module the box belongs to (nearest `data-caelo-module-id`), or null. */
  readonly moduleId: string | null;
  /** How far the longest cut line runs past the box's content edge (CSS px). */
  readonly px: number;
  /** How many boxes with this selector in this module cut a line. */
  readonly count: number;
  /** The start of the first cut text. */
  readonly text: string;
  /** `error`: a cut line; `warning`: a multi-line `<pre>` listing that scrolls. */
  readonly severity: "error" | "warning";
  /**
   * How the box cuts: its `overflow-x`, `ellipsis` for `text-overflow`, or
   * `page` for the screen's edge when `<html>` / `<body>` hide what sticks
   * out (the selector then names the element that runs past the edge).
   */
  readonly overflow: string;
}

/** An element that sticks out past the screen's edge. */
export interface PageOverflowItem {
  readonly selector: string;
  readonly moduleId: string | null;
  /** How far past the screen's right edge it reaches (CSS px). */
  readonly px: number;
}

/** What one measurement at one width found. */
export interface ClippedTextMeasurement {
  /** The layout width the page was measured at (CSS px, the document's client width). */
  readonly viewportWidth: number;
  readonly clipped: readonly ClippedTextItem[];
  /** The page scrolls sideways: by how much, and what sticks out. Null when it fits. */
  readonly pageOverflow: {
    readonly px: number;
    readonly culprits: readonly PageOverflowItem[];
  } | null;
  /** More boxes or elements than `maxItems` (or the walk's element cap) were found. */
  readonly truncated: boolean;
}

const selectorText = z.string().min(1).max(300);
const moduleIdSchema = z.string().uuid().nullable();
const px = z.number().int().min(0).max(100_000);

/**
 * The wire shape of a {@link ClippedTextMeasurement}. It crosses process
 * and trust boundaries (the audit task's and the capture job's results, the
 * chat panel's upload), so every reader validates it.
 */
export const clippedTextMeasurementSchema = z
  .object({
    viewportWidth: z.number().int().min(1).max(100_000),
    clipped: z
      .array(
        z
          .object({
            selector: selectorText,
            moduleId: moduleIdSchema,
            px,
            count: z.number().int().min(1).max(100_000),
            text: z.string().max(200),
            severity: z.enum(["error", "warning"]),
            overflow: z.string().min(1).max(20),
          })
          .strict(),
      )
      .max(200),
    pageOverflow: z
      .object({
        px,
        culprits: z
          .array(z.object({ selector: selectorText, moduleId: moduleIdSchema, px }).strict())
          .max(200),
      })
      .strict()
      .nullable(),
    truncated: z.boolean(),
  })
  .strict();

/**
 * Measure clipped text and page overflow in a rendered document. Runs in
 * the page: it references nothing but its arguments and the document's own
 * window, so `page.evaluate(measureClippedText, options)` serialises it
 * whole, and a same-origin frame's document can be passed as `doc`.
 *
 * @param options - the report caps.
 * @param doc - the document to measure; the global `document` when absent.
 * @returns the measurement (see {@link ClippedTextMeasurement}).
 */
export function measureClippedText(
  options: ClippedTextOptions = {},
  doc?: Document,
): ClippedTextMeasurement {
  const d = doc ?? document;
  const w = d.defaultView;
  const html = d.documentElement;
  const body = d.body;
  if (!w || !body) {
    return { viewportWidth: 1, clipped: [], pageOverflow: null, truncated: false };
  }
  // Sub-pixel layout and font hinting move line edges by a fraction of a
  // pixel; a cut is reported from 2px, the smallest a visitor can see.
  const TOLERANCE = 1;
  const MIN_CUT = 2;
  const MAX_ELEMENTS = 50_000;
  const maxItems = options.maxItems ?? 50;
  // The layout viewport: on an emulated phone it stays the device width
  // (with `width=device-width`) when content overflows, and it leaves out
  // a classic scrollbar.
  const viewportWidth = html.clientWidth;
  const CUTTING = new Set(["hidden", "clip", "auto", "scroll"]);
  const SKIP_TEXT_IN = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "OPTION"]);

  const styles = new Map<Element, CSSStyleDeclaration>();
  const style = (el: Element): CSSStyleDeclaration => {
    let s = styles.get(el);
    if (!s) {
      s = w.getComputedStyle(el);
      styles.set(el, s);
    }
    return s;
  };
  const describe = (el: Element): string => {
    const classes = [...el.classList].filter((c) => /^-?[_a-zA-Z][\w-]*$/.test(c)).slice(0, 2);
    if (classes.length > 0) return `.${classes.join(".")}`;
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`;
    return el.tagName.toLowerCase();
  };
  // A box with a class or id is named by it; a bare tag gets the nearest
  // named ancestor in front (`.feature-card__code code`), the way module
  // CSS selects it.
  const selectorOf = (el: Element): string => {
    const own = describe(el);
    if (own.startsWith(".") || own.startsWith("#")) return own.slice(0, 300);
    for (let a = el.parentElement; a && a !== html; a = a.parentElement) {
      const named = describe(a);
      if (named.startsWith(".") || named.startsWith("#")) return `${named} ${own}`.slice(0, 300);
    }
    return own;
  };
  const moduleOf = (el: Element): string | null => {
    const id = el.closest("[data-caelo-module-id]")?.getAttribute("data-caelo-module-id") ?? null;
    return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? id.toLowerCase()
      : null;
  };
  // Text counts while it has a box. Transparent or `visibility: hidden`
  // text is measured too: a section that fades in on scroll starts at
  // opacity 0, and a hidden dropdown shows the same cut line once it opens.
  const rendered = (el: Element): boolean => {
    const check = (el as Element & { checkVisibility?: () => boolean }).checkVisibility;
    return typeof check === "function" ? check.call(el) : true;
  };
  const snippet = (text: string): string => {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
  };

  // Overflow on <body> moves to the viewport when <html> leaves it visible.
  const htmlOverflowX = style(html).overflowX;
  const bodyPropagates = htmlOverflowX === "visible";
  const viewportOverflowX = bodyPropagates ? style(body).overflowX : htmlOverflowX;
  const viewportCuts = viewportOverflowX === "hidden" || viewportOverflowX === "clip";

  // 1. The boxes that can cut a line: a clipping or scrolling overflow-x,
  //    a real size (a screen-reader-only box of a pixel is hidden by design)
  //    and content wider than the box.
  const all = body.querySelectorAll("*");
  const truncatedWalk = all.length > MAX_ELEMENTS;
  const cutters = new Set<Element>();
  for (let i = 0; i < all.length && i < MAX_ELEMENTS; i += 1) {
    const el = all[i] as Element;
    if (el.closest("svg")) continue;
    const s = style(el);
    if (!CUTTING.has(s.overflowX)) continue;
    if (el.clientWidth < 4 || el.clientHeight < 4) continue;
    if (el.scrollWidth <= el.clientWidth + TOLERANCE && s.overflowX !== "clip") continue;
    cutters.add(el);
  }
  if (!bodyPropagates && CUTTING.has(style(body).overflowX)) cutters.add(body);

  // The cutting boxes around an element, innermost first (memoised: text
  // nodes of one paragraph share their ancestors).
  const chains = new Map<Element, readonly Element[]>();
  const chainOf = (el: Element | null): readonly Element[] => {
    if (!el || el === html) return [];
    const known = chains.get(el);
    if (known) return known;
    const outer = chainOf(el.parentElement);
    const chain = cutters.has(el) ? [el, ...outer] : outer;
    chains.set(el, chain);
    return chain;
  };

  interface Geometry {
    readonly x: number;
    readonly y: number;
    readonly padLeft: number;
    readonly padRight: number;
    readonly rtl: boolean;
  }
  const geometries = new Map<Element, Geometry>();
  const geometryOf = (box: Element): Geometry => {
    let g = geometries.get(box);
    if (!g) {
      const r = box.getBoundingClientRect();
      const s = style(box);
      // The padding box's top-left corner in viewport coordinates, moved
      // by the box's own scroll: a line's position inside the box is then
      // the same whatever the box is scrolled to.
      g = {
        x: r.left + box.clientLeft - box.scrollLeft,
        y: r.top + box.clientTop - box.scrollTop,
        padLeft: Number.parseFloat(s.paddingLeft) || 0,
        padRight: Number.parseFloat(s.paddingRight) || 0,
        rtl: s.direction === "rtl",
      };
      geometries.set(box, g);
    }
    return g;
  };

  // A scroller or carousel moves whole items: the cut line fits a block
  // item no wider than the box, laid beside a sibling item.
  const movesWholeItem = (
    from: Element,
    box: Element,
    boxWidth: number,
    line: DOMRect,
  ): boolean => {
    for (let el: Element | null = from; el && el !== box; el = el.parentElement) {
      const display = style(el).display;
      if (display === "inline" || display === "contents") continue;
      const r = el.getBoundingClientRect();
      if (r.width > boxWidth + TOLERANCE) continue;
      if (line.left < r.left - TOLERANCE || line.right > r.right + TOLERANCE) continue;
      const parent: Element | null = el.parentElement;
      if (!parent) continue;
      for (const sibling of Array.from(parent.children)) {
        if (sibling === el) continue;
        const sr = sibling.getBoundingClientRect();
        if (sr.width === 0 || sr.height === 0) continue;
        const sameRow = Math.min(sr.bottom, r.bottom) - Math.max(sr.top, r.top) > 0;
        const beside = sr.left >= r.right - TOLERANCE || sr.right <= r.left + TOLERANCE;
        if (sameRow && beside) return true;
      }
    }
    return false;
  };

  // A cut line of a multi-line <pre> listing in a box the visitor can
  // scroll is a warning: long code lines may scroll, a one-line snippet may not.
  const scrollingListing = (from: Element, box: Element): boolean => {
    const pre = from.closest("pre");
    if (!pre) return false;
    const overflow = style(box).overflowX;
    if (overflow !== "auto" && overflow !== "scroll") return false;
    return (pre.textContent ?? "").trim().split("\n").length >= 2;
  };

  // The element that carries a line past the screen's edge: the outermost
  // ancestor below <body> that reaches past it.
  const runsPastScreen = (from: Element): Element => {
    let found = from;
    for (let el: Element | null = from; el && el !== body && el !== html; el = el.parentElement) {
      if (el.getBoundingClientRect().right + w.scrollX > viewportWidth + TOLERANCE) found = el;
    }
    return found;
  };

  interface Cut {
    px: number;
    text: string;
    severity: "error" | "warning";
    overflow: string;
  }
  const cuts = new Map<Element, Cut>();
  const record = (el: Element, cut: number, text: string, listing: boolean, overflow: string) => {
    const known = cuts.get(el);
    if (!known) {
      cuts.set(el, {
        px: cut,
        text: snippet(text),
        severity: listing ? "warning" : "error",
        overflow,
      });
      return;
    }
    known.px = Math.max(known.px, cut);
    if (!listing) known.severity = "error";
  };
  const overflowOf = (box: Element): string => {
    const s = style(box);
    return s.textOverflow && s.textOverflow !== "clip" ? "ellipsis" : s.overflowX;
  };
  const walker = d.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */);
  const range = d.createRange();
  const parentRendered = new Map<Element, boolean>();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? "";
    if (text.trim().length === 0) continue;
    const parent = node.parentElement;
    if (!parent || SKIP_TEXT_IN.has(parent.tagName) || parent.closest("svg")) continue;
    const chain = chainOf(parent);
    if (chain.length === 0 && !viewportCuts) continue;
    let shown = parentRendered.get(parent);
    if (shown === undefined) {
      shown = rendered(parent);
      parentRendered.set(parent, shown);
    }
    if (!shown) continue;
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    for (const line of lines) {
      let settled = false;
      for (const box of chain) {
        const g = geometryOf(box);
        const left = line.left - g.x;
        const right = line.right - g.x;
        const top = line.top - g.y;
        const bottom = line.bottom - g.y;
        const startsInside = g.rtl
          ? right <= box.clientWidth + TOLERANCE && right > TOLERANCE
          : left >= -TOLERANCE && left < box.clientWidth - TOLERANCE;
        // A line the box hides vertically is not this rule's concern, and a
        // line that starts outside the box was moved out whole (an
        // off-screen slide): nothing of it is cut.
        const hiddenVertically = bottom <= TOLERANCE || top >= box.clientHeight - TOLERANCE;
        if (hiddenVertically || !startsInside) {
          settled = true;
          break;
        }
        const cut = g.rtl ? g.padLeft - left : right - (box.clientWidth - g.padRight);
        if (cut < MIN_CUT) continue;
        settled = true;
        if (!movesWholeItem(parent, box, box.clientWidth, line)) {
          record(box, cut, text, scrollingListing(parent, box), overflowOf(box));
        }
        break;
      }
      // Overflow hidden on <html> / <body>: the screen's edge cuts what no
      // box inside cut already.
      if (settled || !viewportCuts) continue;
      const left = line.left + w.scrollX;
      const cut = line.right + w.scrollX - viewportWidth;
      if (left < -TOLERANCE || left >= viewportWidth - TOLERANCE || cut < MIN_CUT) continue;
      if (movesWholeItem(parent, body, viewportWidth, line)) continue;
      record(runsPastScreen(parent), cut, text, false, "page");
    }
  }

  // Boxes with one selector in one module (the cards of a grid) are one entry.
  const groups = new Map<string, ClippedTextItem & { count: number; px: number }>();
  for (const [el, cut] of cuts) {
    const selector = selectorOf(el);
    const moduleId = moduleOf(el);
    const key = `${moduleId ?? ""}|${selector}|${cut.severity}|${cut.overflow}`;
    const px = Math.round(cut.px);
    const known = groups.get(key);
    if (known) {
      known.count += 1;
      known.px = Math.max(known.px, px);
      continue;
    }
    groups.set(key, {
      selector,
      moduleId,
      px,
      count: 1,
      text: cut.text,
      severity: cut.severity,
      overflow: cut.overflow,
    });
  }
  const clipped = [...groups.values()].sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
      b.px - a.px ||
      a.selector.localeCompare(b.selector),
  );

  // 2. A page wider than the screen: it scrolls sideways, and the outermost
  //    elements that reach past the edge (inside no box that clips them,
  //    never in or at `position: fixed`, which does not scroll) are named.
  let pageOverflow: ClippedTextMeasurement["pageOverflow"] = null;
  const pageWidth = Math.max(html.scrollWidth, body.scrollWidth);
  const over = pageWidth - viewportWidth;
  let culpritsTruncated = false;
  if (!viewportCuts && over >= MIN_CUT) {
    const sticksOut = new Set<Element>();
    const culprits: PageOverflowItem[] = [];
    for (let i = 0; i < all.length && i < MAX_ELEMENTS; i += 1) {
      const el = all[i] as Element;
      const s = style(el);
      if (s.position === "fixed" || (el.closest("svg") !== null && el.tagName !== "svg")) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const reach = r.right + w.scrollX - viewportWidth;
      if (reach < MIN_CUT) continue;
      sticksOut.add(el);
      let outermost = true;
      let contained = false;
      for (let a = el.parentElement; a && a !== body && a !== html; a = a.parentElement) {
        if (sticksOut.has(a)) {
          outermost = false;
          break;
        }
        // A box that clips it, or a fixed ancestor (a header's off-canvas
        // menu), keeps it from widening the page.
        const as = style(a);
        if (CUTTING.has(as.overflowX) || as.position === "fixed") {
          contained = true;
          break;
        }
      }
      if (!outermost || contained) continue;
      if (culprits.length >= maxItems) {
        culpritsTruncated = true;
        continue;
      }
      culprits.push({ selector: selectorOf(el), moduleId: moduleOf(el), px: Math.round(reach) });
    }
    pageOverflow = { px: Math.round(over), culprits };
  }

  return {
    viewportWidth: Math.max(1, Math.round(viewportWidth)),
    clipped: clipped.slice(0, maxItems),
    pageOverflow,
    truncated: truncatedWalk || culpritsTruncated || clipped.length > maxItems,
  };
}
