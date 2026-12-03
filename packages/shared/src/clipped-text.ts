// SPDX-License-Identifier: MPL-2.0

/**
 * Text cut off inside its box, measured in a rendered page (the core
 * `layout` quality check and `screenshot_page`'s result).
 *
 * Why a browser measurement: whether a line fits its box is layout, which
 * no HTML or CSS reading can answer. A one-line command pill with
 * `white-space: nowrap; overflow-x: auto` in a 302px card cut
 * "pricing-refresh" on a homepage the AI built (real-AI suite, 2026-12-02):
 * every core check reads markup without rendering, and Lighthouse only
 * compares the page's width with the screen's.
 *
 * {@link measureClippedText} runs IN the page: the audit and the capture
 * job evaluate its source in an isolated world of the page, so the page's
 * own scripts cannot replace what it calls, and the chat panel calls it on
 * its script-less capture frame. It references nothing outside its own
 * body. It reports:
 *
 * - **clipped text**: a text line that a box hides part of. Sideways (`x`):
 *   the line starts inside a box whose `overflow-x` is hidden, clip, auto or
 *   scroll and runs past the box's padding edge, where overflow clips.
 *   Downwards (`y`): a line of the box's own flow runs below the bottom of
 *   a box whose `overflow-y` is hidden or clip (a fixed height). The box is
 *   the innermost one that cuts the line. Measured on the text's own line
 *   boxes (`Range.getClientRects`), so a decorative element sticking out of
 *   a box is never reported, only text. The pixels reported are the part
 *   hidden.
 * - **a page wider than the screen**: the document scrolls sideways, with
 *   the outermost elements that stick out.
 *
 * Severity: a cut line is an `error`. A cut line of a multi-line `<pre>`
 * listing the visitor can scroll is a `warning` (code listings may scroll,
 * short snippets may not). A truncation the visitor sees as one
 * (`text-overflow: ellipsis`, `line-clamp`) is `info`: the designer chose
 * it, and the ellipsis shows that the text goes on.
 *
 * Not measured at all:
 * - text without a box (`display: none`), text in an `aria-hidden="true"`
 *   subtree (decoration), and screen-reader-only text: inside a box of a
 *   few pixels that clips (`.sr-only`, `.visually-hidden`), or a `clip` /
 *   `clip-path` that leaves nothing visible. Transparent text is measured
 *   (the audit lets animations finish first, quality/layout-measure.ts).
 * - a scroller or carousel that moves whole items: items of one kind (same
 *   tag and first class; a classless item must be a list item, link,
 *   button or table cell) laid beside each other that make up the row on
 *   their own, or the snap items of a scroll-snap container. One text run,
 *   a label next to a command, and text inside `<code>` / `<pre>` are
 *   text, and measured.
 * - text moved out on purpose: a line whose row has no text inside the box
 *   (an off-screen slide), and, downwards, a line moved by a transform or
 *   absolute positioning (a hover overlay) or in a region a collapsed
 *   control declares (`aria-expanded="false"` + `aria-controls`).
 *
 * Open shadow roots (plugin components) are measured like the page; a box
 * inside one names its component.
 */

import { z } from "zod";

/** Options of one measurement. */
export interface ClippedTextOptions {
  /** Most entries reported per list; the rest is counted as `truncated`. */
  readonly maxItems?: number;
  /**
   * Judge only the text lines in this band of the screen (client px, from
   * the top of the viewport), for a measurement taken step by step while
   * the page is scrolled through (the audit, quality/page-browser.ts): a
   * line counts at the scroll position where it is in view, never while it
   * is above or below the screen, where a reveal that hides again
   * (`IntersectionObserver` without `once`) has put it back in its hidden
   * state. A line is placed at its middle, kept within the box that clips
   * it (a hidden rest below a pill is placed at the pill's bottom edge).
   * Absent: every line, wherever it is (`screenshot_page`'s one render).
   * The page-wide check (a page wider than the screen) ignores the band.
   */
  readonly band?: { readonly top: number; readonly bottom: number };
  /**
   * Add this measurement's cuts to those of earlier calls that passed the
   * same name, and report them all: a box is counted once however many
   * steps saw it cut. The cuts are kept on the page's window under that
   * name, in the world the measurement runs in (the audit's isolated
   * world, where the page's scripts cannot reach them).
   */
  readonly accumulate?: string;
  /**
   * False: judge no text at all, only report the cuts `accumulate` holds
   * (grouped as any measurement groups them) and the page's width. The
   * audit's scroll-through confirms each box's cut on its own and then
   * reports the confirmed ones this way (quality/layout-width.ts).
   */
  readonly judgeText?: boolean;
}

/** The largest pixel value a measurement reports (the wire schema's bound). */
export const CLIPPED_TEXT_MAX_PX = 100_000;

/** One box (or several with the same selector in one module) that cuts a text line. */
export interface ClippedTextItem {
  /** A short CSS selector of the box, as the module's CSS would name it. */
  readonly selector: string;
  /** The module the box belongs to (nearest `data-caelo-module-id`), or null. */
  readonly moduleId: string | null;
  /**
   * The custom element whose open shadow root holds the box (a plugin
   * component, lower-case tag name), or null in the page's own markup.
   */
  readonly component: string | null;
  /**
   * How much of the longest cut line the box hides: past its padding edge
   * (`axis` x) or below its bottom padding edge (`axis` y), in CSS px, at
   * most {@link CLIPPED_TEXT_MAX_PX}.
   */
  readonly px: number;
  /** How many boxes with this selector in this module cut a line. */
  readonly count: number;
  /** The start of the first cut text (page text, so untrusted). */
  readonly text: string;
  /**
   * `error`: a cut line; `warning`: a multi-line `<pre>` listing that
   * scrolls; `info`: a truncation the visitor sees (an ellipsis).
   */
  readonly severity: "error" | "warning" | "info";
  /** Which edge cuts: `x` the box's end edge, `y` its bottom edge. */
  readonly axis: "x" | "y";
  /**
   * How the box cuts: its `overflow-x` (axis x) or `overflow-y` (axis y),
   * `ellipsis` for `text-overflow`, `line-clamp`, or `page` for the
   * screen's edge when `<html>` / `<body>` hide what sticks out (the
   * selector then names the element that runs past the edge).
   */
  readonly overflow: string;
}

/** An element that sticks out past the screen's edge. */
export interface PageOverflowItem {
  readonly selector: string;
  readonly moduleId: string | null;
  /** How far past the screen's edge it reaches (CSS px). */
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
  /**
   * The measurement is not the whole story: more cut boxes (errors and
   * warnings) than `maxItems` were found, or the page has more elements
   * than the walk reads (50,000, an inline SVG's shapes not counted), so a
   * box past them was never looked at. An ellipsis (information) never
   * counts toward `maxItems`.
   */
  readonly truncated: boolean;
}

const selectorText = z.string().min(1).max(300);
const moduleIdSchema = z.string().uuid().nullable();
const px = z.number().int().min(0).max(CLIPPED_TEXT_MAX_PX);

/**
 * The wire shape of a {@link ClippedTextMeasurement}. It crosses process
 * and trust boundaries (the audit task's and the capture job's results, the
 * chat panel's upload), so every reader validates it.
 */
export const clippedTextMeasurementSchema = z
  .object({
    viewportWidth: z.number().int().min(1).max(CLIPPED_TEXT_MAX_PX),
    clipped: z
      .array(
        z
          .object({
            selector: selectorText,
            moduleId: moduleIdSchema,
            component: z.string().min(1).max(100).nullable(),
            px,
            count: z.number().int().min(1).max(CLIPPED_TEXT_MAX_PX),
            text: z.string().max(200),
            severity: z.enum(["error", "warning", "info"]),
            axis: z.enum(["x", "y"]),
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
 * window, so its source can be evaluated in the page whole, and a
 * same-origin frame's document can be passed as `doc`.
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
  // The wire schema's bound: one 13,000-character line measures 124,520px,
  // and a value past the bound would fail the whole result.
  const MAX_PX = 100_000;
  const maxItems = options.maxItems ?? 50;
  const band = options.band;
  const clampPx = (v: number): number => Math.min(MAX_PX, Math.max(0, Math.round(v)));
  // The layout viewport: on an emulated phone it stays the device width
  // (with `width=device-width`) when content overflows, and it leaves out
  // a classic scrollbar.
  const viewportWidth = html.clientWidth;
  const CUTTING = new Set(["hidden", "clip", "auto", "scroll"]);
  const SKIP_TEXT_IN = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "OPTION"]);
  // Code is text: its tokens are never the items of a scroller.
  const CODE = new Set(["PRE", "CODE", "KBD", "SAMP"]);
  // A classless element is an item of a row only when its tag says so.
  const ITEM_TAGS = new Set(["LI", "A", "BUTTON", "TD", "TH", "DT", "DD", "FIGURE", "ARTICLE"]);

  const styles = new Map<Element, CSSStyleDeclaration>();
  const style = (el: Element): CSSStyleDeclaration => {
    let s = styles.get(el);
    if (!s) {
      s = w.getComputedStyle(el);
      styles.set(el, s);
    }
    return s;
  };
  // The flat tree, as layout sees it: a slotted node lays out in its slot,
  // the top of a shadow root in its host.
  const parentOf = (n: Node): Element | null => {
    const slot = (n as Element | Text).assignedSlot;
    if (slot) return slot;
    const p = n.parentNode;
    if (!p) return null;
    if (p.nodeType === 11) return (p as ShadowRoot).host ?? null;
    return p.nodeType === 1 ? (p as Element) : null;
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
    for (let a = parentOf(el); a && a !== html; a = parentOf(a)) {
      const named = describe(a);
      if (named.startsWith(".") || named.startsWith("#")) return `${named} ${own}`.slice(0, 300);
    }
    return own;
  };
  const moduleOf = (el: Element): string | null => {
    for (let a: Element | null = el; a; a = parentOf(a)) {
      const id = a.getAttribute("data-caelo-module-id");
      if (id === null) continue;
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
        ? id.toLowerCase()
        : null;
    }
    return null;
  };
  const componentOf = (el: Element): string | null => {
    const root = el.getRootNode();
    // A custom element's name has no length limit; the wire schema's has.
    return root.nodeType === 11
      ? (root as ShadowRoot).host.tagName.toLowerCase().slice(0, 100)
      : null;
  };
  // Text counts while the visitor sees it: it has a box, no ancestor is
  // transparent (opacity 0) or `visibility: hidden`. A dropdown that would
  // be cut once it opens is not seen cut until then; a screenshot of the
  // opened state shows it. The audit lets animations finish first, so a
  // section that fades in is measured where it comes to rest.
  type VisibilityCheck = (options?: {
    opacityProperty?: boolean;
    visibilityProperty?: boolean;
  }) => boolean;
  const rendered = (from: Element): boolean => {
    // A `display: contents` wrapper has no box of its own, but its text
    // renders: its nearest ancestor with a box decides.
    let el: Element = from;
    while (style(el).display === "contents") {
      const up = parentOf(el);
      if (!up) break;
      el = up;
    }
    const check = (el as Element & { checkVisibility?: VisibilityCheck }).checkVisibility;
    return typeof check === "function"
      ? check.call(el, { opacityProperty: true, visibilityProperty: true })
      : true;
  };
  // How far the repeating motion the audit's settle step stopped (a
  // ticker, a rotating headline, a floating card) moves an element, per
  // axis, handed over in this isolated world (quality/layout-measure.ts
  // `settleForLayout`). A cut no larger than the motion around the text
  // depends on when one looks, so it is no finding; a cut larger than it
  // (a 6px float around a pill cut by 40px) shows at every moment.
  type Range2 = { readonly x: number; readonly y: number };
  const motion = (w as unknown as { __caeloSettledMotion?: Map<Element, Range2> })
    .__caeloSettledMotion;
  const motionMemo = new Map<Element, Range2>();
  const motionOf = (el: Element | null): Range2 => {
    if (!motion || motion.size === 0 || !el || el === html) return { x: 0, y: 0 };
    const known = motionMemo.get(el);
    if (known) return known;
    const own = motion.get(el);
    const up = motionOf(parentOf(el));
    const v = own ? { x: own.x + up.x, y: own.y + up.y } : up;
    motionMemo.set(el, v);
    return v;
  };
  const snippet = (text: string): string => {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
  };

  // Hidden on purpose, so neither clipped nor measured: a box of a few
  // pixels that clips (`.sr-only`, `.visually-hidden`, a collapsed panel),
  // a `clip` / `clip-path` that leaves nothing, or an `aria-hidden` subtree
  // (a big decorative word behind a hero).
  const clipsToNothing = (el: Element, s: CSSStyleDeclaration): boolean => {
    if ((s.position === "absolute" || s.position === "fixed") && s.clip.startsWith("rect(")) {
      const [top, right, bottom, left] = s.clip
        .slice(5, -1)
        .split(/[\s,]+/)
        .map((v) => (v === "auto" ? null : Number.parseFloat(v)));
      if (right != null && left != null && right - left < 4) return true;
      if (bottom != null && top != null && bottom - top < 4) return true;
    }
    const cp = s.clipPath;
    if (cp.startsWith("inset(")) {
      const he = el as HTMLElement;
      const bw = he.offsetWidth ?? 0;
      const bh = he.offsetHeight ?? 0;
      const [t = "0", r = t, b = t, l = r] = (cp.slice(6, -1).split(/\s+round\s+/)[0] ?? "")
        .trim()
        .split(/\s+/);
      const len = (v: string, size: number): number =>
        v.endsWith("%") ? (Number.parseFloat(v) / 100) * size : Number.parseFloat(v) || 0;
      if (bw - len(l, bw) - len(r, bw) < 4 || bh - len(t, bh) - len(b, bh) < 4) return true;
    }
    return /^(circle|ellipse)\(\s*0(px|%)?[\s)]/.test(cp);
  };
  const concealed = new Map<Element, boolean>();
  const isConcealed = (el: Element | null): boolean => {
    if (!el || el === html) return false;
    const known = concealed.get(el);
    if (known !== undefined) return known;
    const s = style(el);
    const tinyClip =
      el !== body &&
      s.display !== "inline" &&
      s.display !== "contents" &&
      (s.overflowX !== "visible" || s.overflowY !== "visible") &&
      (el.clientWidth < 4 || el.clientHeight < 4);
    const v =
      el.getAttribute("aria-hidden") === "true" ||
      tinyClip ||
      clipsToNothing(el, s) ||
      isConcealed(parentOf(el));
    concealed.set(el, v);
    return v;
  };

  // Overflow on <body> moves to the viewport when <html> leaves it visible.
  const htmlOverflowX = style(html).overflowX;
  const bodyPropagates = htmlOverflowX === "visible";
  const viewportOverflowX = bodyPropagates ? style(body).overflowX : htmlOverflowX;
  const viewportCuts = viewportOverflowX === "hidden" || viewportOverflowX === "clip";
  const pageRtl = style(body).direction === "rtl";

  // Every element, the open shadow roots' included (plugin components),
  // and the roots whose text is walked.
  const roots: (HTMLElement | ShadowRoot)[] = [body];
  const all: Element[] = [];
  let truncatedWalk = false;
  for (let i = 0; i < roots.length && !truncatedWalk; i += 1) {
    const found = (roots[i] as HTMLElement | ShadowRoot).querySelectorAll("*");
    for (const el of Array.from(found)) {
      if (all.length >= MAX_ELEMENTS) {
        truncatedWalk = true;
        break;
      }
      // An inline SVG's shapes are drawing, not layout boxes: a chart of
      // 50,000 circles must not exhaust the walk.
      if (el.namespaceURI === "http://www.w3.org/2000/svg" && el.localName !== "svg") continue;
      all.push(el);
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }

  // 1. The boxes that can cut a line: a real size, and content that runs
  //    past them sideways (a clipping or scrolling overflow-x) or below
  //    them (overflow-y hidden or clip hides it; auto or scroll lets the
  //    visitor scroll to it, which only says where the line is).
  interface Box {
    readonly cutsX: boolean;
    readonly y: "hides" | "scrolls" | null;
  }
  const boxes = new Map<Element, Box>();
  const consider = (el: Element): void => {
    const s = style(el);
    if (s.display === "inline" || s.display === "contents") return;
    if (s.overflowX === "visible" && s.overflowY === "visible") return;
    if (el.clientWidth < 4 || el.clientHeight < 4) return;
    // Every box whose overflow-x clips: a line that runs past its left
    // edge in a left-to-right box (`text-align: right` with `nowrap`, a
    // negative margin) adds nothing to `scrollWidth`, so overflow there is
    // found only by the line boxes themselves (Codex on 6ab98ac6f).
    const cutsX = CUTTING.has(s.overflowX);
    const overY = s.overflowY === "clip" || el.scrollHeight > el.clientHeight + TOLERANCE;
    const y = !overY
      ? null
      : s.overflowY === "hidden" || s.overflowY === "clip"
        ? "hides"
        : s.overflowY === "auto" || s.overflowY === "scroll"
          ? "scrolls"
          : null;
    if (cutsX || y !== null) boxes.set(el, { cutsX, y });
  };
  for (const el of all) {
    if (el.closest("svg") || isConcealed(el)) continue;
    consider(el);
  }
  if (!bodyPropagates) consider(body);

  // An ancestor that is the containing block of fixed descendants too: a
  // transform, filter, perspective, paint or layout containment, or a
  // will-change of one of them.
  const holdsFixed = (s: CSSStyleDeclaration): boolean =>
    (s.transform !== "none" && s.transform !== "") ||
    (s.filter !== "none" && s.filter !== "") ||
    (s.perspective !== "none" && s.perspective !== "") ||
    /paint|layout|strict|content/.test(s.contain) ||
    /transform|perspective|filter/.test(s.willChange);
  // Where the boxes that can clip an element continue above it: overflow
  // clips a descendant only when the box is, or holds, its containing
  // block. A fixed element escapes every box below its containing block
  // (the viewport, unless an ancestor holds it); an absolute one escapes
  // the boxes below its nearest positioned ancestor.
  const clipParentOf = (el: Element): Element | null => {
    const position = style(el).position;
    if (position !== "fixed" && position !== "absolute") return parentOf(el);
    for (let a = parentOf(el); a && a !== html; a = parentOf(a)) {
      const s = style(a);
      if (holdsFixed(s)) return a;
      if (position === "absolute" && s.position !== "static") return a;
    }
    return null;
  };
  // The boxes around an element, innermost first (memoised: text nodes of
  // one paragraph share their ancestors).
  const chains = new Map<Element, readonly Element[]>();
  const chainOf = (el: Element | null): readonly Element[] => {
    if (!el || el === html) return [];
    const known = chains.get(el);
    if (known) return known;
    const outer = chainOf(clipParentOf(el));
    const chain = boxes.has(el) ? [el, ...outer] : outer;
    chains.set(el, chain);
    return chain;
  };

  // A box as the text inside it is compared with: positions in the box's
  // own layout pixels, from its padding box's top-left edge, independent of
  // how far it is scrolled and of a `transform: scale()` on it or around it
  // (the rectangles are drawn scaled, `clientWidth` is not). Overflow clips
  // at the padding edge, so that is the edge a line is measured against;
  // `overflow: clip` moves it by its `overflow-clip-margin`.
  interface Frame {
    /** The box, or <body> for the screen. */
    readonly el: Element;
    /** The padding box's size (for what fits the box whole). */
    readonly width: number;
    readonly height: number;
    /** Where the box clips, in its own coordinates. */
    readonly clipLeft: number;
    readonly clipRight: number;
    readonly clipTop: number;
    readonly clipBottom: number;
    readonly rtl: boolean;
    readonly cutsX: boolean;
    readonly y: "hides" | "scrolls" | null;
    /** Screen pixels per layout pixel, sideways and downwards. */
    readonly scaleX: number;
    readonly scaleY: number;
    local(r: DOMRectReadOnly): { left: number; right: number; top: number; bottom: number };
  }
  const frames = new Map<Element, Frame | null>();
  // How far `overflow-clip-margin` moves each clip edge out from the
  // padding edge (in, for `content-box`). Chromium applies it only when
  // both axes clip.
  const clipMarginOf = (
    box: Element,
  ): { left: number; right: number; top: number; bottom: number } => {
    const s = style(box);
    const none = { left: 0, right: 0, top: 0, bottom: 0 };
    if (s.overflowX !== "clip" || s.overflowY !== "clip") return none;
    const words = (s.overflowClipMargin || "").trim().split(/\s+/);
    const length = Number.parseFloat(words.find((v) => /^-?[\d.]/.test(v)) ?? "0") || 0;
    const side = (pad: string, border: string): number =>
      words.includes("content-box")
        ? length - (Number.parseFloat(pad) || 0)
        : words.includes("border-box")
          ? length + (Number.parseFloat(border) || 0)
          : length;
    return {
      left: side(s.paddingLeft, s.borderLeftWidth),
      right: side(s.paddingRight, s.borderRightWidth),
      top: side(s.paddingTop, s.borderTopWidth),
      bottom: side(s.paddingBottom, s.borderBottomWidth),
    };
  };
  /** The box's frame, or null when it is drawn at no size (`scale(0)`). */
  const frameOf = (box: Element): Frame | null => {
    const known = frames.get(box);
    if (known !== undefined) return known;
    const r = box.getBoundingClientRect();
    const kind = boxes.get(box);
    const ow = (box as HTMLElement).offsetWidth || 0;
    const oh = (box as HTMLElement).offsetHeight || 0;
    let frame: Frame | null = null;
    if (r.width > 0 && r.height > 0 && kind) {
      const sx = ow > 0 ? r.width / ow : 1;
      const sy = oh > 0 ? r.height / oh : 1;
      const x0 = box.clientLeft - box.scrollLeft;
      const y0 = box.clientTop - box.scrollTop;
      const margin = clipMarginOf(box);
      frame = {
        el: box,
        width: box.clientWidth,
        height: box.clientHeight,
        clipLeft: -margin.left,
        clipRight: box.clientWidth + margin.right,
        clipTop: -margin.top,
        clipBottom: box.clientHeight + margin.bottom,
        rtl: style(box).direction === "rtl",
        cutsX: kind.cutsX,
        y: kind.y,
        scaleX: sx,
        scaleY: sy,
        local: (q) => ({
          left: (q.left - r.left) / sx - x0,
          right: (q.right - r.left) / sx - x0,
          top: (q.top - r.top) / sy - y0,
          bottom: (q.bottom - r.top) / sy - y0,
        }),
      };
    }
    frames.set(box, frame);
    return frame;
  };
  // The screen, when <html> / <body> hide what runs past its edge: in
  // document coordinates, so a line below the first screen is measured too.
  // A right-to-left page overflows to the left, past 0.
  const screen: Frame = {
    el: body,
    width: viewportWidth,
    height: Number.POSITIVE_INFINITY,
    clipLeft: 0,
    clipRight: viewportWidth,
    clipTop: Number.NEGATIVE_INFINITY,
    clipBottom: Number.POSITIVE_INFINITY,
    rtl: pageRtl,
    cutsX: true,
    y: null,
    scaleX: 1,
    scaleY: 1,
    local: (q) => ({
      left: q.left + w.scrollX,
      right: q.right + w.scrollX,
      top: q.top + w.scrollY,
      bottom: q.bottom + w.scrollY,
    }),
  };
  const startsInside = (f: Frame, b: { left: number; right: number }): boolean =>
    f.rtl
      ? b.right <= f.clipRight + TOLERANCE && b.right > f.clipLeft + TOLERANCE
      : b.left >= f.clipLeft - TOLERANCE && b.left < f.clipRight - TOLERANCE;
  // The part of a line the box hides, on either side: a line centred in a
  // box too narrow for it (`justify-content: center`) loses both ends. On
  // the side the line starts, the line box begins before the first glyph's
  // ink by its side bearing, and a large heading is pulled out by about
  // that much on purpose (optical alignment): up to a tenth of the font
  // size there hides no ink and is no cut.
  const cutOf = (f: Frame, b: { left: number; right: number }, bearing: number): number => {
    const left = Math.max(0, f.clipLeft - b.left);
    const right = Math.max(0, b.right - f.clipRight);
    return f.rtl ? left + (right > bearing ? right : 0) : (left > bearing ? left : 0) + right;
  };
  const bearings = new Map<Element, number>();
  const bearingOf = (el: Element): number => {
    let v = bearings.get(el);
    if (v === undefined) {
      v = (Number.parseFloat(style(el).fontSize) || 0) * 0.1;
      bearings.set(el, v);
    }
    return v;
  };
  // Some of the line shows inside the box.
  const showsIn = (f: Frame, b: { left: number; right: number }): boolean =>
    Math.min(b.right, f.clipRight) - Math.max(b.left, f.clipLeft) > TOLERANCE;

  // The block a line of text belongs to: the nearest ancestor that is not
  // inline-level (syntax tokens and inline-blocks sit on their parent's line).
  const lineContainerOf = (from: Element, stop: Element): Element => {
    for (let el: Element | null = from; el && el !== stop; el = parentOf(el)) {
      const display = style(el).display;
      if (!display.startsWith("inline") && display !== "contents") return el;
    }
    return stop;
  };

  // A text fragment that starts past the box's edge is still part of a cut
  // line when its row started inside: `caelo branch create` fits and the
  // next token, `pricing-refresh`, begins exactly at the edge. Only a row
  // with no text inside the box (an off-screen slide, text moved out on
  // purpose) was moved out whole.
  const rowStartsInside = (node: Text, from: Element, f: Frame, line: DOMRectReadOnly): boolean => {
    const container = lineContainerOf(from, f.el);
    if (container !== f.el && !startsInside(f, f.local(container.getBoundingClientRect()))) {
      return false;
    }
    // A range spans one tree: across a shadow boundary the container's own
    // start decides.
    if (container.getRootNode() !== node.getRootNode()) return container !== f.el;
    const before = d.createRange();
    before.setStart(container, 0);
    before.setEnd(node, 0);
    for (const r of Array.from(before.getClientRects())) {
      if (r.width === 0 || r.height === 0) continue;
      if (Math.min(r.bottom, line.bottom) - Math.max(r.top, line.top) <= 0) continue;
      if (startsInside(f, f.local(r))) return true;
    }
    return false;
  };

  const inCodeMemo = new Map<Element, boolean>();
  const inCode = (el: Element | null): boolean => {
    if (!el || el === html) return false;
    const known = inCodeMemo.get(el);
    if (known !== undefined) return known;
    const v = CODE.has(el.tagName) || inCode(parentOf(el));
    inCodeMemo.set(el, v);
    return v;
  };
  const kindOf = (el: Element): string => `${el.tagName}.${el.classList[0] ?? ""}`;
  const siblingsOf = (el: Element): readonly Element[] =>
    el.assignedSlot
      ? el.assignedSlot.assignedElements()
      : el.parentNode
        ? Array.from((el.parentNode as ParentNode).children)
        : [];
  // Text of the row itself, between its items (`$ <span>…</span>`): then
  // the row is a text run, not a row of items. With `separators`, text of
  // punctuation and symbols only (a breadcrumb's `›`) is allowed.
  const rowHasLooseText = (item: Element, separators = false): boolean => {
    const nodes = item.assignedSlot
      ? item.assignedSlot.assignedNodes()
      : Array.from(item.parentNode?.childNodes ?? []);
    return nodes.some((n) => {
      if (n.nodeType !== 3) return false;
      const t = (n.nodeValue ?? "").trim();
      return t.length > 0 && !(separators && /^[\p{P}\p{S}\s]+$/u.test(t));
    });
  };

  // Items laid beside `el` on its row (`kind`: of that kind only).
  const besideOnRow = (el: Element, r: DOMRect, kind: string | null): number => {
    let n = 0;
    for (const sibling of siblingsOf(el)) {
      if (sibling === el || (kind !== null && kindOf(sibling) !== kind)) continue;
      const sr = sibling.getBoundingClientRect();
      if (sr.width === 0 || sr.height === 0) continue;
      const sameRow = Math.min(sr.bottom, r.bottom) - Math.max(sr.top, r.top) > 0;
      const beside = sr.left >= r.right - TOLERANCE || sr.right <= r.left + TOLERANCE;
      if (sameRow && beside) n += 1;
    }
    return n;
  };
  // A scroller or carousel moves whole items: the cut line fits an item no
  // wider than the box, laid beside items of its own kind (same tag and
  // first class) on its row. In a box the visitor scrolls (`overflow-x` auto
  // or scroll): at least two such siblings, classless ones too, with
  // nothing but separators between them (gallery cards, chips, `<code>`
  // chips, a breadcrumb), and a table's cells. Everywhere: one such
  // sibling when the items are classed or list items, links, buttons or
  // cells and the row holds no loose text, and the snap items of a
  // scroll-snap container. One text run, a prompt next to its command (with
  // or without a Copy button), and the tokens of a code block are text.
  const movesWholeItem = (from: Element, f: Frame, line: DOMRectReadOnly): boolean => {
    const ox = style(f.el).overflowX;
    const scrolls = f !== screen && f.el !== body && (ox === "auto" || ox === "scroll");
    const snapping = (style(f.el).scrollSnapType || "none") !== "none";
    for (let el: Element | null = from; el && el !== f.el; el = parentOf(el)) {
      const s = style(el);
      if (scrolls && (el.tagName === "TD" || el.tagName === "TH" || s.display === "table-cell")) {
        return true;
      }
      if (s.display === "contents") continue;
      const r = el.getBoundingClientRect();
      if (r.width / f.scaleX > f.width + TOLERANCE) continue;
      if (line.left < r.left - TOLERANCE || line.right > r.right + TOLERANCE) continue;
      if (snapping && (s.scrollSnapAlign || "none") !== "none") return true;
      const row = parentOf(el);
      // The tokens of a code block sit on the block's own lines.
      if (!row || inCode(row)) continue;
      if (scrolls && !rowHasLooseText(el, true) && besideOnRow(el, r, kindOf(el)) >= 2) {
        return true;
      }
      if (el.classList.length === 0 && !ITEM_TAGS.has(el.tagName)) continue;
      if (rowHasLooseText(el)) continue;
      if (besideOnRow(el, r, kindOf(el)) >= 1) return true;
    }
    return false;
  };

  // A cut line of a multi-line <pre> listing in a box the visitor can
  // scroll is a warning: long code lines may scroll, a one-line snippet may not.
  const scrollingListing = (from: Element, box: Element): boolean => {
    let pre: Element | null = from;
    while (pre && pre.tagName !== "PRE") pre = parentOf(pre);
    if (!pre) return false;
    const overflow = style(box).overflowX;
    if (overflow !== "auto" && overflow !== "scroll") return false;
    return (pre.textContent ?? "").trim().split("\n").length >= 2;
  };

  // Downwards, only the box's own flow is cut by accident: a line moved by
  // a transform or absolute positioning (a hover overlay that slides in, a
  // parallax layer) sits outside on purpose.
  const inFlowWithin = (from: Element, box: Element): boolean => {
    for (let el: Element | null = from; el && el !== box; el = parentOf(el)) {
      const s = style(el);
      if (s.position === "absolute" || s.position === "fixed" || s.transform !== "none") {
        return false;
      }
    }
    return true;
  };
  // A region a collapsed control declares (`aria-expanded="false"` +
  // `aria-controls`, a "Read more" toggle) hides its rest on purpose.
  // An id names an element in its own tree: a plugin component's control
  // and region both sit in its shadow root.
  const collapsedIds = new Map<Node, Set<string>>();
  for (const scope of [d, ...roots.filter((r) => r !== body)] as (Document | ShadowRoot)[]) {
    for (const control of Array.from(
      scope.querySelectorAll('[aria-expanded="false"][aria-controls]'),
    )) {
      for (const id of (control.getAttribute("aria-controls") ?? "").split(/\s+/)) {
        if (!id) continue;
        const ids = collapsedIds.get(scope) ?? new Set<string>();
        ids.add(id);
        collapsedIds.set(scope, ids);
      }
    }
  }
  // ... or a sibling that is itself the collapsed control (a "Read more"
  // button right under its excerpt, a menu button right above its list),
  // without aria-controls. A toggle somewhere inside a neighbour (the
  // header's menu button next to the hero) says nothing about this box.
  const collapsedRegion = (box: Element): boolean => {
    for (const sibling of [box.previousElementSibling, box.nextElementSibling]) {
      if (sibling?.getAttribute("aria-expanded") === "false") return true;
    }
    if (collapsedIds.size === 0) return false;
    for (let el: Element | null = box; el && el !== html; el = parentOf(el)) {
      if (el.id && collapsedIds.get(el.getRootNode())?.has(el.id)) return true;
    }
    return false;
  };
  // Whether any text of a block shows inside a box (memoised per box): a
  // line hidden below counts as cut only when its block visibly started in
  // the box.
  const shownBlocks = new Map<Element, Map<Element, boolean>>();
  const blockShowsIn = (container: Element, f: Frame): boolean => {
    let perBox = shownBlocks.get(f.el);
    if (!perBox) {
      perBox = new Map();
      shownBlocks.set(f.el, perBox);
    }
    const known = perBox.get(container);
    if (known !== undefined) return known;
    let shows = false;
    const texts = d.createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */);
    const r = d.createRange();
    for (let t = texts.nextNode(); t && !shows; t = texts.nextNode()) {
      if ((t.nodeValue ?? "").trim().length === 0) continue;
      r.selectNodeContents(t);
      shows = Array.from(r.getClientRects()).some((q) => {
        if (q.width === 0 || q.height === 0) return false;
        const b = f.local(q);
        return b.top < f.clipBottom - TOLERANCE && b.bottom > f.clipTop + TOLERANCE;
      });
    }
    perBox.set(container, shows);
    return shows;
  };
  // A line box can be taller than its line-height (the font's ascent and
  // descent): what reaches into that half-leading carries no ink.
  const slackOf = (from: Element, height: number): number => {
    const lineHeight = Number.parseFloat(style(from).lineHeight);
    return Number.isFinite(lineHeight) && height > lineHeight ? (height - lineHeight) / 2 : 0;
  };
  // Clamping that applies: the standard `line-clamp`, or the legacy
  // `-webkit-line-clamp` in a vertical `-webkit-box` (which Chromium
  // computes as `flow-root`). Declared without the box, it clamps nothing.
  const lineClamped = (box: Element): boolean => {
    const s = style(box);
    const value = (p: string) => s.getPropertyValue(p).trim();
    const set = (v: string) => v !== "" && v !== "none";
    if (set(value("line-clamp"))) return true;
    return (
      set(value("-webkit-line-clamp")) &&
      value("-webkit-box-orient") === "vertical" &&
      /^(-webkit-(inline-)?box|(inline-)?flow-root)$/.test(s.display)
    );
  };

  // The element that carries a line past the frame's edge: the outermost
  // ancestor below the frame (or <body>) that reaches past it.
  const runsPast = (from: Element, f: Frame): Element => {
    let found = from;
    for (
      let el: Element | null = from;
      el && el !== f.el && el !== body && el !== html;
      el = parentOf(el)
    ) {
      const b = f.local(el.getBoundingClientRect());
      if (f.rtl ? b.left < f.clipLeft - TOLERANCE : b.right > f.clipRight + TOLERANCE) found = el;
    }
    return found;
  };

  interface Cut {
    px: number;
    text: string;
    severity: "error" | "warning" | "info";
    overflow: string;
  }
  // Earlier steps' cuts when accumulating (`options.accumulate`).
  interface Accumulated {
    x: Map<Element, Cut>;
    y: Map<Element, Cut>;
    truncated: boolean;
  }
  const holder = w as unknown as Record<string, Accumulated | undefined>;
  const kept = options.accumulate ? holder[options.accumulate] : undefined;
  const cuts: Accumulated = kept ?? { x: new Map(), y: new Map(), truncated: false };
  if (options.accumulate) holder[options.accumulate] = cuts;
  // Where a line sits on the screen when only a band counts: its middle,
  // within the client box of the innermost box that clips it.
  const rects = new Map<Element, DOMRect>();
  const rectOf = (el: Element): DOMRect => {
    let r = rects.get(el);
    if (!r) {
      r = el.getBoundingClientRect();
      rects.set(el, r);
    }
    return r;
  };
  // Text in a fixed or sticky element stays on the screen while the page
  // scrolls under it (a header, a call-to-action bar that shows after the
  // hero): it is judged at every step where it is on the screen at all,
  // whatever the band.
  const pinnedMemo = new Map<Element, boolean>();
  const pinned = (el: Element | null): boolean => {
    if (!el || el === html) return false;
    const known = pinnedMemo.get(el);
    if (known !== undefined) return known;
    const position = style(el).position;
    const result = position === "fixed" || position === "sticky" || pinned(parentOf(el));
    pinnedMemo.set(el, result);
    return result;
  };
  const screenHeight = w.innerHeight;
  // The band, or the whole screen for pinned text.
  const windowOf = (parent: Element): { top: number; bottom: number } =>
    band && pinned(parent) ? { top: 0, bottom: screenHeight } : (band ?? { top: 0, bottom: 0 });
  const inBand = (line: DOMRect, chain: readonly Element[], parent: Element): boolean => {
    if (!band) return true;
    let y = (line.top + line.bottom) / 2;
    const inner = chain[0];
    if (inner) {
      const r = rectOf(inner);
      y = Math.min(Math.max(y, r.top), r.bottom);
    }
    const { top, bottom } = windowOf(parent);
    return y >= top && y < bottom;
  };
  // A text whose element and innermost clipping box both lie wholly
  // outside the band has no line placed there: skipped before any line is
  // read, so a step costs what its band holds, not what the page holds.
  const nearBand = (parent: Element, chain: readonly Element[]): boolean => {
    if (!band) return true;
    const { top, bottom } = windowOf(parent);
    const meets = (r: DOMRect): boolean => r.bottom >= top && r.top < bottom;
    const inner = chain[0];
    return meets(rectOf(parent)) || (inner !== undefined && meets(rectOf(inner)));
  };
  const record = (
    axis: "x" | "y",
    el: Element,
    cut: number,
    text: string,
    severity: Cut["severity"],
    overflow: string,
  ): void => {
    const known = cuts[axis].get(el);
    if (!known) {
      cuts[axis].set(el, { px: cut, text: snippet(text), severity, overflow });
      return;
    }
    known.px = Math.max(known.px, cut);
    if (severity === "error") known.severity = "error";
  };
  // A sideways cut: <body> as a box is the page, and the selector names
  // what runs past it; `text-overflow` shows an ellipsis.
  const recordX = (from: Element, f: Frame, cut: number, text: string): void => {
    if (f === screen || f.el === body) {
      record("x", runsPast(from, f), cut, text, "error", "page");
      return;
    }
    const s = style(f.el);
    // `text-overflow` draws its ellipsis on the box's own lines only, never
    // on a line of a block inside it.
    if (s.textOverflow && s.textOverflow !== "clip" && lineContainerOf(from, f.el) === f.el) {
      record("x", f.el, cut, text, "info", "ellipsis");
      return;
    }
    record("x", f.el, cut, text, scrollingListing(from, f.el) ? "warning" : "error", s.overflowX);
  };

  for (const root of options.judgeText === false ? [] : roots) {
    const walker = d.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    const range = d.createRange();
    const parentRendered = new Map<Element, boolean>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const node = n as Text;
      const text = node.nodeValue ?? "";
      if (text.trim().length === 0) continue;
      const parent = parentOf(node);
      if (!parent || SKIP_TEXT_IN.has(parent.tagName) || parent.closest("svg")) continue;
      if (isConcealed(parent)) continue;
      const chain = chainOf(parent);
      if (chain.length === 0 && !viewportCuts) continue;
      if (!nearBand(parent, chain)) continue;
      let shown = parentRendered.get(parent);
      if (shown === undefined) {
        shown = rendered(parent);
        parentRendered.set(parent, shown);
      }
      if (!shown) continue;
      range.selectNodeContents(node);
      const lines = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      for (const line of lines) {
        if (!inBand(line, chain, parent)) continue;
        let settled = false;
        // Set once a box bounds the line's height (it scrolls the line out
        // of its window, or lets it run below): the boxes around it never
        // see the line at that height.
        let placedY = false;
        for (const box of chain) {
          const f = frameOf(box);
          if (!f) {
            settled = true;
            break;
          }
          const b = f.local(line);
          if (f.y !== null && !placedY) {
            // Above a box that hides or scrolls: moved or scrolled away.
            if (b.bottom <= f.clipTop + TOLERANCE) {
              settled = true;
              break;
            }
            if (f.y === "hides") {
              // A line wholly below is hidden, not cut: the visitor sees no
              // part of it (a rotating headline's other words, a collapsed
              // menu). Only a line the bottom edge slices through is cut.
              // `line-clamp` hides its rest on purpose and shows an
              // ellipsis: information only.
              if (b.top >= f.clipBottom - TOLERANCE) {
                settled = true;
                if (lineClamped(box)) {
                  record("y", box, b.bottom - f.clipBottom, text, "info", "line-clamp");
                } else if (
                  blockShowsIn(lineContainerOf(parent, box), f) &&
                  inFlowWithin(parent, box) &&
                  !collapsedRegion(box) &&
                  b.bottom - f.clipBottom > motionOf(parent).y
                ) {
                  // ...unless another line of the same text block shows in
                  // the box: then the text visibly stops mid-way (a pill's
                  // wrapped rest under a fixed height). A rotating word, a
                  // testimonial or a collapsed menu is a block of its own.
                  record("y", box, b.bottom - f.clipBottom, text, "error", style(box).overflowY);
                }
                break;
              }
              const below = b.bottom - f.clipBottom - slackOf(parent, b.bottom - b.top);
              const deliberate = !inFlowWithin(parent, box) || collapsedRegion(box);
              if (!deliberate && below >= MIN_CUT && below > motionOf(parent).y) {
                settled = true;
                const clamped = lineClamped(box);
                record(
                  "y",
                  box,
                  below,
                  text,
                  clamped ? "info" : "error",
                  clamped ? "line-clamp" : style(box).overflowY,
                );
                break;
              }
            }
            if (b.bottom > f.clipBottom + TOLERANCE) placedY = true;
          }
          if (!f.cutsX) continue;
          if (!startsInside(f, b) && !showsIn(f, b) && !rowStartsInside(node, parent, f, line)) {
            settled = true;
            break;
          }
          const cut = cutOf(f, b, bearingOf(parent));
          if (cut < MIN_CUT) continue;
          settled = true;
          if (!movesWholeItem(parent, f, line) && cut > motionOf(parent).x) {
            recordX(parent, f, cut, text);
          }
          break;
        }
        // Overflow hidden on <html> / <body>: the screen's edge cuts what no
        // box inside cut already.
        if (settled || !viewportCuts) continue;
        const b = screen.local(line);
        if (
          !startsInside(screen, b) &&
          !showsIn(screen, b) &&
          !rowStartsInside(node, parent, screen, line)
        ) {
          continue;
        }
        const cut = cutOf(screen, b, bearingOf(parent));
        if (cut < MIN_CUT || cut <= motionOf(parent).x || movesWholeItem(parent, screen, line)) {
          continue;
        }
        recordX(parent, screen, cut, text);
      }
    }
  }

  // Boxes with one selector in one module (the cards of a grid) are one entry.
  const groups = new Map<string, ClippedTextItem & { count: number; px: number }>();
  for (const axis of ["x", "y"] as const) {
    for (const [el, cut] of cuts[axis]) {
      const selector = selectorOf(el);
      const moduleId = moduleOf(el);
      const component = componentOf(el);
      const key = [moduleId, component, selector, axis, cut.severity, cut.overflow].join("|");
      const px = clampPx(cut.px);
      const known = groups.get(key);
      if (known) {
        known.count += 1;
        known.px = Math.max(known.px, px);
        continue;
      }
      groups.set(key, {
        selector,
        moduleId,
        component,
        px,
        count: 1,
        text: cut.text,
        severity: cut.severity,
        axis,
        overflow: cut.overflow,
      });
    }
  }
  const rank = { error: 0, warning: 1, info: 2 } as const;
  const clipped = [...groups.values()].sort(
    (a, b) =>
      rank[a.severity] - rank[b.severity] || b.px - a.px || a.selector.localeCompare(b.selector),
  );
  // The cap counts cut boxes (errors and warnings); an ellipsis is only
  // information and rides along up to the wire schema's 200 entries.
  const cutBoxes = clipped.filter((c) => c.severity !== "info");
  const shownCuts = cutBoxes.slice(0, maxItems);
  const reported = [
    ...shownCuts,
    ...clipped.filter((c) => c.severity === "info").slice(0, Math.max(0, 200 - shownCuts.length)),
  ];

  // A walk cut short in an earlier step leaves the accumulated count short.
  if (truncatedWalk) cuts.truncated = true;

  // 2. A page wider than the screen: it scrolls sideways, and the outermost
  //    elements that reach past the edge (inside no box that clips them,
  //    never in or at `position: fixed`, which does not scroll) are named.
  //    A right-to-left page reaches past the left edge.
  let pageOverflow: ClippedTextMeasurement["pageOverflow"] = null;
  // <body>'s own scroll width counts only when the viewport scrolls what
  // it holds: a <body> that clips or scrolls by itself (its overflow does
  // not propagate) keeps the page from getting wider.
  const bodyContains = !bodyPropagates && style(body).overflowX !== "visible";
  const pageWidth = bodyContains ? html.scrollWidth : Math.max(html.scrollWidth, body.scrollWidth);
  const over = pageWidth - viewportWidth;
  if (!viewportCuts && over >= MIN_CUT) {
    const sticksOut = new Set<Element>();
    const culprits: PageOverflowItem[] = [];
    for (const el of all) {
      const s = style(el);
      if (s.position === "fixed" || (el.closest("svg") !== null && el.tagName !== "svg")) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const reach = pageRtl ? -(r.left + w.scrollX) : r.right + w.scrollX - viewportWidth;
      if (reach < MIN_CUT) continue;
      sticksOut.add(el);
      let outermost = true;
      let contained = false;
      for (let a = parentOf(el); a && a !== body && a !== html; a = parentOf(a)) {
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
      // The first ones name what to fix; the page's width says how much.
      if (culprits.length >= maxItems) continue;
      culprits.push({ selector: selectorOf(el), moduleId: moduleOf(el), px: clampPx(reach) });
    }
    pageOverflow = { px: clampPx(over), culprits };
  }

  return {
    viewportWidth: Math.min(MAX_PX, Math.max(1, Math.round(viewportWidth))),
    clipped: reported,
    pageOverflow,
    truncated: cuts.truncated || cutBoxes.length > maxItems,
  };
}

/**
 * Measure a same-origin document once its web fonts are in, for the
 * operator's capture frame (the chat panel): a web font wider than its
 * fallback can turn a fitting line into a cut one. Throws when the fonts
 * are still loading after `fontTimeoutMs`, so the result says the
 * measurement is missing instead of reporting a fallback font's layout.
 *
 * @param doc - the frame's document.
 * @param options - the report caps, and how long to wait for fonts (3 s).
 */
export async function measureClippedTextWhenFontsReady(
  doc: Document,
  options: ClippedTextOptions & { readonly fontTimeoutMs?: number } = {},
): Promise<ClippedTextMeasurement> {
  const timeoutMs = options.fontTimeoutMs ?? 3000;
  // Lay the frame out first: a web font starts loading only once text
  // needs it, and `fonts.ready` does not wait for a load not yet started.
  doc.body?.getBoundingClientRect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loaded = await Promise.race([
    doc.fonts.ready.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (!loaded || doc.fonts.status !== "loaded") {
    throw new Error(`the page's web fonts were still loading after ${timeoutMs} ms`);
  }
  return measureClippedText(
    options.maxItems === undefined ? {} : { maxItems: options.maxItems },
    doc,
  );
}
