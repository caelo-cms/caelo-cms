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
 * - when any module on the page (a nested one included), or the template
 *   that frames the page, does not end in plain HTML content, every plugin
 *   value on the page is refused: what follows it reads otherwise, and the
 *   order of the page's parts is not tracked here, so all of them.
 *
 * Both checks are about plugins' values only: a core value renders as it
 * always has, so a page without plugin values renders exactly as before.
 * The refusals are render failures (listed in the preview, recorded by a
 * Stage, blocking Publish live), so the module that ends outside content
 * gets fixed rather than silently tolerated.
 */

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
   * The rule a module in `block` (a template block, or a layout block when
   * `inLayout`) refuses its plugin values with, or undefined. `open`: a
   * part of the page ends outside content, so every module refuses them.
   */
  refusalFor(block: string, inLayout: boolean, open: boolean): string | undefined;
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
  return {
    open: frameOpen,
    refusalFor(block, inLayout, open) {
      if (open || frameOpen) return OPEN_MARKUP_RULE;
      const outside = inLayout
        ? (layout?.slotsOutside.has(block) ?? false)
        : contentOutside || template.slotsOutside.has(block);
      return outside ? SLOT_PLACEMENT_RULE : undefined;
    },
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
