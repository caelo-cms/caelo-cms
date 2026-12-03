// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 (docs/dev/external-plugin-brokers.md §4.5) — how a page's frame and
 * modules read around each other, for the plugin values inside them.
 *
 * A module's values are checked against its own template read as a
 * `<body>`'s content (`template-contexts.ts`). That holds on the page only
 * where the module stands in plain HTML element content, and only while
 * nothing before it left raw text, SVG, MathML or a `<select>` open. So:
 *
 * - a module in a `<caelo-slot>` of the layout or template that stands
 *   anywhere else (inside `<noscript>`, `<svg>`, `<math>`, a `<select>`, or
 *   where the browser does not read the slot as an element at all) renders
 *   with every plugin value in it refused;
 * - when a module on the page (a nested one included) does not end in plain
 *   HTML content, every plugin value AFTER it is refused (#1875 D1, below);
 *   when the template that frames the page does not end in it inside the
 *   layout, or the order of the page's parts is not known (a slot the
 *   layout or template repeats), every plugin value on the page is.
 *
 * Both checks are about plugins' values only: a core value renders as it
 * always has, so a page without plugin values renders exactly as before.
 * The refusals are render failures (listed in the preview, recorded by a
 * Stage, blocking Publish live), so the module that ends outside content
 * gets fixed rather than silently tolerated.
 *
 * **Why only the values after an open part (#1875 D1, soundness).** A
 * placed module's values are verified where they land in the module's own
 * render, read as a `<body>`'s content (`template-verification.ts`). On the
 * page that reading holds when the bytes before the module leave the
 * parser in plain HTML element content, and the rule above keeps exactly
 * that: the frame places the module's slot in plain content, and every part
 * before the module ends in it. The bytes after the module play no part:
 *
 * 1. The HTML tokenizer reads left to right. Its state at a byte (data,
 *    RCDATA, raw text, script data, a tag, an attribute value, a comment)
 *    follows from the bytes before it alone, so what a later part leaves
 *    open cannot change how an earlier value was tokenized.
 * 2. The tree builder inserts each token by the insertion mode, the stack of
 *    open elements and the namespace that the earlier tokens left. A later
 *    token never changes a node's namespace or an attribute's value, and
 *    never moves a node into or out of raw text, RCDATA, SVG, MathML, a
 *    `<select>` or a `<template>`'s content. The only changes a later token
 *    makes to earlier nodes are the adoption agency's re-parenting of HTML
 *    nodes among HTML elements, which keeps every text node and attribute
 *    in the kind of place it was read in: the kind the verification checks
 *    (`ValuePlace`), never a parent.
 *
 * 3. A later `<meta charset>` could make a browser decode the document
 *    again from the start with another encoding, which would reread every
 *    byte before it. That never happens here: the published site is served
 *    with `charset=utf-8` in its `Content-Type`, and a charset the transport
 *    names wins over any `<meta>` in the page.
 *
 * So a part that ends outside content can only move the values after it,
 * and those are refused. The order is the document's: the layout's slots
 * in the order they stand, the template's (inside the layout's `content`
 * slot) in theirs, a block's modules in their order, every module nested in
 * a placement inside it. A placement's own values are verified in its own
 * render, nested modules and all, so a nested module that leaves markup
 * open inside its parent refuses the parent's later values there; only
 * where the placement as a whole ends counts for the parts after it. A slot
 * the frame repeats would put one part at two places: the order is then
 * unknown and the old rule (every value of the page) holds, as it does when
 * the template ends outside content in its layout. Refusing more is always
 * sound; this refuses less only where the argument above holds. Held
 * against a reading of the whole page by `page-reading-order.test.ts`.
 */

import { Parser } from "htmlparser2";
import {
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  html as H,
  parse,
  parseFragment,
} from "parse5";
import { listSlotNames } from "./preview-scanner.js";
import { placeholderContexts } from "./template-contexts.js";
import { renderedEndsInContent } from "./template-verification.js";

/** The rule a plugin value is refused with when its module is placed outside plain content. */
export const SLOT_PLACEMENT_RULE = "context-slot-placement";
/** The rule every plugin value of a page is refused with when part of the page ends outside content. */
export const OPEN_MARKUP_RULE = "context-open-markup";

/** How a layout's or template's slots stand, and how it ends. */
export interface FrameReading {
  /** Names of slots that do not stand in plain HTML element content. */
  readonly slotsOutside: ReadonlySet<string>;
  /** The frame's markup ends in plain HTML content. */
  readonly endsInContent: boolean;
  /**
   * #1875 D1 — the names of the frame's slots in the order they stand (a
   * layout's), or null when a name stands twice: the order of the page's
   * parts is then unknown.
   */
  readonly slotOrder: readonly string[] | null;
  /**
   * The same for the slots in the region a layout takes of a template (its
   * `<body>`'s content, `extractBodyInner`), null as well when a slot
   * stands outside it.
   */
  readonly bodySlotOrder: readonly string[] | null;
}

const FRAME_CACHE_SIZE = 256;
const frames = new Map<string, FrameReading>();

/** How `html`'s slots stand and whether it ends in content, worked out once per frame text. */
export function frameReading(html: string): FrameReading {
  const hit = frames.get(html);
  if (hit) {
    frames.delete(html);
    frames.set(html, hit);
    return hit;
  }
  const read: FrameReading = {
    slotsOutside: slotsOutside(html),
    endsInContent: templateEndsInContent(html),
    slotOrder: slotOrder(html, false),
    bodySlotOrder: slotOrder(html, true),
  };
  frames.set(html, read);
  if (frames.size > FRAME_CACHE_SIZE) {
    const oldest = frames.keys().next().value;
    if (oldest !== undefined) frames.delete(oldest);
  }
  return read;
}

/** Whether a module's or frame's template ends in plain HTML content (`template-contexts.ts`). */
export function templateEndsInContent(html: string): boolean {
  return placeholderContexts(html).endsInContent;
}

/**
 * The slots the page fills (`applySlotReplacements` finds them) that a
 * browser does not read as an element in plain HTML content: inside SVG,
 * MathML or a `<select>`, or not as an element at all (inside `<noscript>`,
 * a comment, a `<textarea>`).
 */
function slotsOutside(html: string): Set<string> {
  const filled = listSlotNames(html);
  if (filled.length === 0) return new Set();
  const document = /<(?:html|head|body)[\s>]/i.test(html);
  const root: DefaultTreeAdapterTypes.ParentNode = document
    ? parse(html, { scriptingEnabled: true })
    : parseFragment(defaultTreeAdapter.createElement("body", H.NS.HTML, []), html, {
        scriptingEnabled: true,
      });
  const inContent = new Set<string>();
  const outside = new Set<string>();
  type Frame = { readonly node: DefaultTreeAdapterTypes.ParentNode; readonly plain: boolean };
  const stack: Frame[] = [{ node: root, plain: true }];
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const { node, plain } = frame;
    const children =
      "content" in node && node.content
        ? (node.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : node.childNodes;
    for (const child of children) {
      if (!("tagName" in child)) continue;
      const element = child as DefaultTreeAdapterTypes.Element;
      const html5 = element.namespaceURI === H.NS.HTML;
      if (html5 && element.tagName === "caelo-slot") {
        const name = element.attrs.find((a) => a.name === "name")?.value ?? "";
        (plain ? inContent : outside).add(name);
      }
      stack.push({ node: element, plain: plain && html5 && element.tagName !== "select" });
    }
  }
  return new Set(filled.filter((name) => outside.has(name) || !inContent.has(name)));
}

const BODY_OPEN_RE = /<body\b[^>]*>/i;
const BODY_CLOSE_RE = /<\/body\s*>/i;

/**
 * #1875 D1 — the frame's slots in the order they stand ({@link FrameReading.slotOrder}):
 * every slot, or (`body`) the ones inside the region a layout takes of a
 * template, found as the composer finds it (`extractBodyInner`: the first
 * `<body …>` to the first `</body>`, the whole text without them). Slots
 * are found as `applySlotReplacements` finds them.
 */
function slotOrder(html: string, body: boolean): string[] | null {
  const slots: { readonly name: string; readonly at: number }[] = [];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name === "caelo-slot") slots.push({ name: attrs.name ?? "", at: parser.startIndex });
      },
    },
    { lowerCaseTags: true, recognizeSelfClosing: false },
  );
  parser.write(html);
  parser.end();
  const names = new Set(slots.map((s) => s.name));
  if (names.size !== slots.length) return null;
  if (body) {
    const open = BODY_OPEN_RE.exec(html);
    const close = BODY_CLOSE_RE.exec(html);
    if (open && close && close.index >= open.index) {
      const from = open.index + open[0].length;
      if (slots.some((s) => s.at < from || s.at >= close.index)) return null;
    }
  }
  return slots.map((s) => s.name);
}

/**
 * #1875 D1 — where a placed module stands in the page, in document order:
 * the layout slot, the template slot inside the layout's `content` slot (0
 * for a layout block), and the module's index in its block. Compared with
 * {@link positionBefore}.
 */
export type PagePosition = readonly [number, number, number];

/** Whether `a` stands before `b` in the page. */
export function positionBefore(a: PagePosition, b: PagePosition): boolean {
  for (let i = 0; i < 3; i += 1) {
    const x = a[i] as number;
    const y = b[i] as number;
    if (x !== y) return x < y;
  }
  return false;
}

/**
 * #1875 D1 — where the page stops reading as plain content: at the end of
 * the placement at `position`, or (`including`) inside it, before its own
 * values (a module nested in it, or a withheld module's placeholder, ends
 * outside content; the placement's own values are refused too, as the rule
 * always did there).
 */
export interface OpenFrom {
  readonly position: PagePosition;
  readonly including: boolean;
}

/**
 * #1875 D1 — which plugin values a render refuses because part of the page
 * ends outside content: none, every one (`"all"`), or the ones from an
 * {@link OpenFrom} on.
 */
export type OpenRefusal = null | "all" | OpenFrom;

/** Whether refusal `a` refuses values `b` keeps (it starts earlier). */
export function refusesMore(a: OpenRefusal, b: OpenRefusal): boolean {
  if (a === null || b === "all") return false;
  if (a === "all" || b === null) return true;
  if (positionBefore(a.position, b.position)) return true;
  return !positionBefore(b.position, a.position) && a.including && !b.including;
}

/** Whether the placement at `at` stands where `from` refuses its values. */
export function refusedFrom(from: OpenFrom, at: PagePosition): boolean {
  return (
    positionBefore(from.position, at) || (from.including && !positionBefore(at, from.position))
  );
}

/**
 * Where a page's frame (its layout and template) puts the modules, for
 * their plugins' values.
 */
export interface PageFrame {
  /**
   * The template ends outside plain content inside the layout, so the
   * layout's later parts read otherwise: every plugin value on the page is
   * refused.
   */
  readonly open: boolean;
  /**
   * #1875 D1 — the order of the page's parts is known: an open part refuses
   * the values after it ({@link positionOf}). Without a layout, or when a
   * frame repeats a slot, it is not, and an open part refuses every value.
   */
  readonly ordered: boolean;
  /**
   * The rule a module in `block` (a template block, or a layout block when
   * `inLayout`) refuses its plugin values with, or undefined. `open`: a
   * part of the page ends outside content, so every module refuses them.
   */
  refusalFor(block: string, inLayout: boolean, open: boolean): string | undefined;
  /**
   * #1875 D1 — where the `index`th module of `block` stands, or null when
   * its block's content does not reach the page (no slot takes it). Only
   * when {@link ordered}.
   */
  positionOf(block: string, inLayout: boolean, index: number): PagePosition | null;
  /**
   * #1875 D1 — the rule the `index`th module of `block` refuses its plugin
   * values with under `refuse`, or undefined.
   */
  refusalAt(
    block: string,
    inLayout: boolean,
    index: number,
    refuse: OpenRefusal,
  ): string | undefined;
}

/** How the page's layout (when it has one) and template place its modules. */
export function pageFrame(input: {
  readonly templateHtml: string;
  readonly layoutHtml?: string;
}): PageFrame {
  const template = frameReading(input.templateHtml);
  const layout = input.layoutHtml !== undefined ? frameReading(input.layoutHtml) : null;
  const contentOutside = layout?.slotsOutside.has("content") ?? false;
  const frameOpen = layout !== null && !template.endsInContent;
  const layoutOrder = layout?.slotOrder ?? null;
  const templateOrder = layout !== null ? template.bodySlotOrder : null;
  const contentAt = layoutOrder?.indexOf("content") ?? -1;
  const ordered = layoutOrder !== null && templateOrder !== null && contentAt !== -1;
  const refusalFor = (block: string, inLayout: boolean, open: boolean): string | undefined => {
    if (open || frameOpen) return OPEN_MARKUP_RULE;
    const outside = inLayout
      ? (layout?.slotsOutside.has(block) ?? false)
      : contentOutside || template.slotsOutside.has(block);
    return outside ? SLOT_PLACEMENT_RULE : undefined;
  };
  const positionOf = (block: string, inLayout: boolean, index: number): PagePosition | null => {
    if (!ordered || layoutOrder === null || templateOrder === null) {
      throw new Error("pageFrame.positionOf: the order of this page's parts is not known");
    }
    if (inLayout) {
      const at = block === "content" ? -1 : layoutOrder.indexOf(block);
      return at === -1 ? null : [at, 0, index];
    }
    const at = templateOrder.indexOf(block);
    return at === -1 ? null : [contentAt, at, index];
  };
  return {
    open: frameOpen,
    ordered,
    refusalFor,
    positionOf,
    refusalAt(block, inLayout, index, refuse) {
      if (refuse === "all") return refusalFor(block, inLayout, true);
      if (refuse !== null) {
        const at = positionOf(block, inLayout, index);
        if (at !== null && refusedFrom(refuse, at)) return OPEN_MARKUP_RULE;
      }
      return refusalFor(block, inLayout, false);
    },
  };
}

/**
 * #1875 D1 — one placement on a page as the open-markup rule reads it: its
 * position (null: its block reaches no slot), the part of the placed module
 * itself (`end`, how the placement ends), the parts inside it (`within`:
 * every module nested in it, a withheld module's placeholder, which stands
 * before the module's markup), whether a plugin's value renders in it, and
 * whether one was refused there (for any rule: a value refused where it
 * landed is still a value the page carries).
 */
export interface PageUnit {
  readonly position: PagePosition | null;
  readonly end: readonly RenderedPart[];
  readonly within: readonly RenderedPart[];
  readonly pluginValues: boolean;
  readonly refusedValues: boolean;
}

/** What {@link readOpenUnits} found. */
export interface OpenUnits {
  /**
   * Where the page first stops reading as plain content before a plugin
   * value that renders (or was refused for it): the values from there on
   * are refused. Null when nowhere.
   */
  readonly openFrom: OpenFrom | null;
  /**
   * #1818 — the parts that do not end in content, as the AI repairs them,
   * in the order they were added: read from their renders up to the last
   * placement with plugin values, from their templates after it.
   */
  readonly leftOpen: MarkupLeftOpen[];
}

/**
 * #1875 D1 — the open-markup rule over a page whose parts' order is known.
 * Only the placements up to the last one with plugin values are read from
 * their renders ({@link readRenderedParts}): what a part leaves open moves
 * nothing before it (file header). A placement whose nested module or
 * placeholder ends outside content refuses its own values too; one that
 * ends outside content itself refuses the values after it.
 */
export function readOpenUnits(units: readonly PageUnit[]): OpenUnits {
  const placed = units
    .filter((u): u is PageUnit & { readonly position: PagePosition } => u.position !== null)
    .sort((a, b) =>
      positionBefore(a.position, b.position) ? -1 : positionBefore(b.position, a.position) ? 1 : 0,
    );
  let last = -1;
  for (let k = placed.length - 1; k >= 0; k -= 1) {
    const u = placed[k];
    if (u && (u.pluginValues || u.refusedValues)) {
      last = k;
      break;
    }
  }
  let openFrom: OpenFrom | null = null;
  const readOf = new Map<PageUnit, RenderedPart[]>();
  for (let k = 0; k <= last; k += 1) {
    const u = placed[k];
    if (!u) continue;
    const within = readRenderedParts(u.within, true);
    // The last placement's own end moves nothing that carries a value.
    const end = k < last ? readRenderedParts(u.end, true) : u.end;
    readOf.set(u, [...end, ...within]);
    if (openFrom !== null) continue;
    if (anyPartEndsOutsideContent(within)) {
      openFrom = { position: u.position, including: true };
    } else if (k < last && anyPartEndsOutsideContent(end)) {
      openFrom = { position: u.position, including: false };
    }
  }
  // Named as the rule always named them: the placed module, then those in it.
  return {
    openFrom,
    leftOpen: partsLeftOpen(units.flatMap((u) => readOf.get(u) ?? [...u.end, ...u.within])),
  };
}

/** How much of the markup {@link markupLeavingContent} shows. */
const EXCERPT_LENGTH = 80;

/**
 * #1787 — the markup that keeps a module's or frame's template from ending
 * in plain HTML content, as an excerpt the AI can find and rewrite (`…`
 * marks text cut off), or null when it ends in content: from the first
 * section, partial or value that can change how what follows reads, or the
 * template's end when that is left open (`<textarea>`, `<svg>`, a comment).
 */
export function markupLeavingContent(html: string): string | null {
  const at = placeholderContexts(html).endsOutsideFrom;
  if (at === null) return null;
  if (at >= html.length) return templateEnd(html);
  const end = Math.min(html.length, at + EXCERPT_LENGTH);
  return `${html.slice(at, end)}${end < html.length ? "…" : ""}`;
}

/**
 * #1818 — a part of a page whose markup does not end in plain HTML content,
 * which makes the page refuse every plugin value on it
 * ({@link OPEN_MARKUP_RULE}). Named so the AI repairs that part instead of
 * looking for it: on searchVIU it was a nested form-field module, and the
 * preview named no module at all.
 */
export interface MarkupLeftOpen {
  /** A module's template, the page's template in its layout, or a plugin's placeholder for a withheld module. */
  readonly part: "module" | "template" | "placeholder";
  /** The module (for `module`, and the withheld module for `placeholder`); null for the template. */
  readonly moduleId: string | null;
  readonly moduleSlug: string | null;
  /** For a module rendered inside another one's field: the slug of the module placed on the page. */
  readonly nestedIn: string | null;
  /**
   * The markup to rewrite ({@link markupLeavingContent}); null for a
   * placeholder, whose markup carries the plugin's values: those reach the
   * AI only marked as the plugin's data, so they are left out here.
   */
  readonly markup: string | null;
}

/** How many open parts a page names: one is the usual case, a few say enough. */
export const MARKUP_LEFT_OPEN_LISTED = 3;

/** One part of a page's render, as {@link partsLeftOpen} reads it. */
export interface RenderedPart {
  readonly part: MarkupLeftOpen["part"];
  readonly html: string;
  readonly moduleId: string | null;
  readonly moduleSlug: string | null;
  readonly nestedIn: string | null;
  /**
   * #1822 — the part's rendered HTML (a placed module's render), when the
   * caller has it: on a page that carries plugin values its end is read
   * from the render too ({@link readRenderedParts}).
   */
  readonly rendered?: string;
  /**
   * #1822 — whether its render ends outside plain content, as the
   * render-time verification of its plugin values read it
   * (`template-verification.ts`, `true` when it does), whatever the
   * reading of its template says: the render wins. Unset when no render
   * was read.
   */
  readonly renderedOpen?: boolean;
}

/**
 * #1822 — `parts` with the end of each render read where it matters: on a
 * page that carries plugin values (`read`), a part whose template's reading
 * ends in content and whose render was not verified already is read from
 * its render ({@link renderedEndsInContent}), so a module without plugin
 * values of its own that leaves markup open still refuses the page's. The
 * same reading of the template and of the engine can disagree there as
 * anywhere (#1822 A–D); the render is what the page holds.
 */
export function readRenderedParts(parts: readonly RenderedPart[], read: boolean): RenderedPart[] {
  if (!read) return [...parts];
  return parts.map((p) =>
    p.renderedOpen !== undefined || p.rendered === undefined || !templateEndsInContent(p.html)
      ? p
      : { ...p, renderedOpen: !renderedEndsInContent(p.rendered) },
  );
}

/**
 * #1818 — the parts of a page's render that do not end in plain content,
 * each once (a module placed or nested twice is one part), at most
 * {@link MARKUP_LEFT_OPEN_LISTED}.
 */
export function partsLeftOpen(parts: Iterable<RenderedPart>): MarkupLeftOpen[] {
  const out: MarkupLeftOpen[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (out.length >= MARKUP_LEFT_OPEN_LISTED) break;
    const id = `${p.part}:${p.moduleId ?? ""}:${p.moduleId === null ? p.html : ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const markup = markupLeavingContent(p.html) ?? (p.renderedOpen ? templateEnd(p.html) : null);
    if (markup === null) continue;
    out.push({
      part: p.part,
      moduleId: p.moduleId,
      moduleSlug: p.moduleSlug,
      nestedIn: p.nestedIn,
      markup: p.part === "placeholder" ? null : markup,
    });
  }
  return out;
}

/**
 * #1822 — the end of a template whose reading ends in content while its
 * render did not: the reading cannot say where its markup goes wrong, so
 * the AI is shown where the template ends.
 */
function templateEnd(html: string): string {
  const from = Math.max(0, html.length - EXCERPT_LENGTH);
  return `${from > 0 ? "…" : ""}${html.slice(from)}`;
}

/**
 * Whether one of the parts of a page's render ends outside plain content.
 * The caller passes what the renderer itself rendered: each placed
 * module's template and the template of every module the render embedded
 * at any depth, whatever carried the reference (a `module` field, a module
 * list, a shared or local list entry, a plugin list source, a content
 * variant), as the renderer reports them, and the markup the composer
 * inserts. A part ends outside content when its template's reading says so
 * ({@link templateEndsInContent}) or (#1822) when its render-time
 * verification did ({@link RenderedPart.renderedOpen}). When one does, the
 * page is rendered again with every plugin value refused
 * ({@link OPEN_MARKUP_RULE}).
 */
export function anyPartEndsOutsideContent(parts: Iterable<RenderedPart>): boolean {
  for (const p of parts) if (p.renderedOpen === true || !templateEndsInContent(p.html)) return true;
  return false;
}
