// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 (docs/dev/external-plugin-brokers.md §4.5) — where each `{{…}}` tag
 * of a module template sits in its HTML, for the value a plugin hands it.
 * This static reading decides how a value is escaped; since #1822 the
 * render-time verification (`template-verification.ts`) checks each value
 * where it then lands in the rendered HTML and wins where the two disagree,
 * so a gap in this reading refuses a value instead of running it.
 * Module HTML substitutes raw (CMS_REQUIREMENTS §3.1), so a value is safe
 * only for the place it lands: HTML-escaped text is safe in element content
 * and in a quoted attribute, but not in an event handler, and a URL needs
 * the link rule. The template engine asks {@link placeholderContextAt} for
 * a tag's place and `contextualPluginValue` (lists/plugin-values.ts)
 * decides what a plugin's value becomes there. Core values substitute as
 * they always have.
 *
 * **The browser's reading decides.** The template is parsed by parse5, an
 * implementation of the HTML standard's tokenizer and tree construction
 * (foreign content and its integration points, the scripting flag on as in
 * a browser), as the content of a `<body>`. A parser that reads HTML
 * differently from a browser puts a value somewhere other than where the
 * browser puts it: htmlparser2 read `<script/>`, `<noscript>`, an SVG
 * `<title>`, `<!-->` and a double-escaped `</script>` differently, and each
 * difference ran a plugin's value as code (#1732 review).
 *
 * Worked out once per template text and kept for the most recent templates
 * ({@link CONTEXT_CACHE_SIZE}); a render with no plugin value never asks.
 * Two readings:
 *
 * - **Values.** Every section rendered once: section, comment and partial
 *   tags are left out, and each value tag becomes a marker of letters, so it
 *   reads where a value would (inside a name, a value or text). Where parse5
 *   puts a marker is where the browser puts the value; a marker it drops (an
 *   `<img>` inside `<select>`, a repeated attribute) refuses the value.
 * - **Sections.** Reading with every section rendered once holds for every
 *   render only when no section can change the HTML state around it:
 *   removing a block, or repeating it, must leave every other tag where it
 *   was. Every tag becomes a marker, and a section's open and close tag must
 *   stand at the same kind of boundary, where joining the text on either
 *   side reads as before:
 *   - both in element content of the same HTML or foreign (SVG, MathML)
 *     context, not in a comment and not in the text of `<script>`,
 *     `<style>`, `<title>`, `<textarea>`, `<noscript>` or another element
 *     whose content is text;
 *   - both in the value of the same attribute, and not at the start of an
 *     unquoted one (`title={{#a}}x{{/a}} class="…"` would lose its value and
 *     take the next attribute as it);
 *   - both between the attributes of the same tag, each right after
 *     whitespace or a closing quote (`<a {{#ext}}target="_blank"{{/ext}}>`);
 *     the open tag may also end the tag name (`<li{{#on}} class="on"{{/on}}>`)
 *     and the close tag a valueless name (`<input {{#r}}checked{{/r}}>`)
 *     when what follows the close tag cannot continue that name, and a
 *     block that ends a name and starts one must not repeat into a join
 *     that moves a value (see `sectionKeeps`). Not between the attributes
 *     of a `<font>` or an `<annotation-xml>`, nor in the latter's
 *     `encoding`: those decide whether what follows is SVG, MathML or HTML.
 *
 *   Tags written right next to each other (`{{/r}}{{#p}}`) stand at one
 *   place: they are read as one run, at the boundary of the run. Where
 *   such a run stands between a tag's attributes, a section's neighbour is
 *   another section, so every join a render can make in that attribute
 *   list is checked instead (`template-attribute-joins.ts`, #1818). So it
 *   is on an SVG or MathML element, where a `/` before the tag's `>`
 *   closes the element (#1818 review).
 *
 *   Sections pair by name, as the engine pairs them (`section-pairs.ts`);
 *   where that stops nesting, nothing after the crossing is trusted. A
 *   refusal inside a section that may repeat reaches back to its open tag:
 *   the next round renders its block after the markup that failed.
 *
 *   A section anywhere else, a `{{! comment }}` where a section could not
 *   stand, a nested module's partial outside HTML element content, a
 *   delimiter change, and a value tag that is all an unquoted attribute
 *   value holds (it may render empty, and the next attribute becomes the
 *   value) refuse every plugin value after them, as
 *   `context-conditional-markup`.
 *
 * An attribute or element a value names is unknown until the render: its
 * attribute values are refused (`context-tag`), and when the element could
 * be one that changes how its content is read (`<{{tag}}>` could be
 * `script` or `svg`), so is every plugin value after it.
 */

import { type DefaultTreeAdapterTypes, defaultTreeAdapter, html as H, parseFragment } from "parse5";
import { htmlTokens } from "./html-tokens.js";
import { isLinkScheme, type PlaceholderContext } from "./lists/plugin-values.js";
import { pairSections } from "./section-pairs.js";
import {
  END_ATTRIBUTE_NAME,
  END_FRESH,
  END_SLASH,
  END_TAG_NAME,
  END_UNKNOWN,
  failingJoins,
  type JoinTag,
  START_BARE_NAME,
  START_EQUALS,
  START_FRESH,
  START_GREATER_THAN,
  START_NAME,
  START_UNKNOWN,
} from "./template-attribute-joins.js";

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;
type Attribute = Element["attrs"][number];

/** Attributes whose value is a URL: a plugin's value there is held to the link rule. */
const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "srcset",
  "imagesrcset",
  "cite",
  "action",
  "formaction",
  "poster",
  "background",
  "xlink:href",
  "data",
  "ping",
  "longdesc",
  "usemap",
  "manifest",
  "codebase",
  "archive",
  "classid",
  "lowsrc",
  "dynsrc",
  "icon",
  "profile",
]);

/** SVG animation elements, whose `to`/`from`/`values`/`by` can set any attribute (an `href` to `javascript:`). */
const SVG_ANIMATION = new Set(["set", "animate", "animatetransform", "animatemotion"]);
const SVG_ANIMATION_ATTRIBUTES = new Set(["to", "from", "values", "by", "attributename"]);

/** HTML elements whose content a browser reads as text (RCDATA, RAWTEXT with scripting on, PLAINTEXT). */
const TEXT_ONLY_ELEMENTS = new Set([
  "title",
  "textarea",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
]);

/** Elements that change how what follows them is read: an element a value names could be one. */
const READING_ELEMENTS = [...TEXT_ONLY_ELEMENTS, "script", "style", "svg", "math", "select"];

/**
 * Elements whose attributes decide how what follows them is read: a
 * `<font>` with a `color`, `face` or `size` ends SVG or MathML, and an
 * `<annotation-xml>` whose `encoding` is `text/html` reads its content as
 * HTML. A value or a section there could move every value after it into
 * another namespace, where a `<script href>` loads code.
 */
const READING_ATTRIBUTE_ELEMENTS: ReadonlySet<string> = new Set(["font", "annotation-xml"]);

/** Whether attribute `n` of `element` is one whose value decides how what follows is read. */
function readingAttribute(element: Element, n: string): boolean {
  return element.tagName.toLowerCase() === "annotation-xml" && n === "encoding";
}

/** How many templates' contexts are kept: enough for every module a build renders over and over. */
export const CONTEXT_CACHE_SIZE = 512;

/** What a `{{…}}` tag is: a value, a section's open or close tag, a comment, a partial, a delimiter change. */
type TagKind = "value" | "open" | "close" | "comment" | "partial" | "delimiters";

/** One `{{…}}` / `{{{…}}}` tag of a template: `[start, end)` and its kind. */
interface MustacheSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: TagKind;
}

/** The contexts of one template, by the offset of a tag's `{{`. */
export interface PlaceholderContexts {
  readonly byStart: ReadonlyMap<number, PlaceholderContext>;
  /**
   * The nested modules (`{{>name}}` partials, `{{#name}}` module lists,
   * a list entry's `{{>field}}`) placed anywhere but plain HTML element
   * content: in an attribute, raw text, SVG or MathML, a `<select>`, or
   * after markup a section can change. A nested module's values are
   * checked against its own template read as a `<body>`'s content, which
   * only holds there; elsewhere every plugin value inside it is refused.
   */
  readonly nestedOutsideContent: ReadonlySet<string>;
  /**
   * The template ends in plain HTML element content, in every render: not
   * in raw text, SVG, MathML, a `<select>`, a comment or an unfinished tag,
   * and no section or value-named element could make it end elsewhere. A
   * module that does not changes how everything after it on the page reads
   * (see `page-reading.ts`).
   */
  readonly endsInContent: boolean;
  /**
   * Where the markup starts that keeps the template from ending in plain
   * content, when it does not: the first section, partial, delimiter
   * change or value that can change how what follows reads, or the
   * template's length when its own end is the problem (raw text, SVG,
   * MathML, a `<select>`, a comment or an unfinished tag left open).
   * Null when {@link endsInContent}. What the AI is shown to rewrite.
   */
  readonly endsOutsideFrom: number | null;
  /**
   * #1748 — where each value tag sits for a CORE value, by the offset of
   * its `{{` (the inner one of a `{{{…}}}` too), checked by
   * `core-value-structure.ts`. The values reading's places (more than one
   * where parse5 copied a marker), kept also where a plugin's value is
   * refused because a section could change the reading: a core value is
   * refused only where it surely changes the structure around it. A tag
   * the reading lost (a marker parse5 dropped) has no entry.
   */
  readonly corePlaces: ReadonlyMap<number, readonly CorePlace[]>;
  /**
   * #1822 — where the values reading puts each value tag, by the offset of
   * its `{{` (the inner one of a `{{{…}}}` too), for a tag the reading put
   * in one place (a formatting element parse5 reopens copies its attributes:
   * each copy is the same place). The render-time verification
   * (`template-verification.ts`) holds a plugin's value to it: the value
   * must land there in the rendered HTML.
   */
  readonly expected: ReadonlyMap<number, ValuePlace>;
}

/**
 * #1822 — a place a value can land in a parse, as the static reading
 * expects it and as the render-time verification finds it
 * ({@link valuePlaceOf}). Two places are the same when they are equal
 * field by field.
 *
 * - `text`: a text node; `kind` says how its element reads text
 *   ({@link textPlaceKind}): `content`, `select`, `foreign:svg`,
 *   `foreign:math`, `text-only:<element>` (RCDATA, RAWTEXT, PLAINTEXT) or
 *   `raw:<script|style>`;
 * - `comment`: a comment's text (a bogus comment included);
 * - `attribute`: the value of attribute `attribute` (lowercased, `xlink:href`
 *   for an adjusted foreign one) of `element` in `namespace`, quoted or not;
 * - `name`: a tag's or an attribute's name;
 * - `doctype`: a doctype.
 */
export type ValuePlace =
  | { readonly at: "text"; readonly kind: string }
  | { readonly at: "comment" }
  | {
      readonly at: "attribute";
      readonly namespace: string;
      readonly element: string;
      readonly attribute: string;
      readonly quoted: boolean;
    }
  | { readonly at: "name" }
  | { readonly at: "doctype" };

/**
 * #1748 — where a value tag sits, as the structure rule for a CORE value
 * reads it (`core-value-structure.ts`): what in the value would change the
 * markup around it depends only on this. `before` and `after` are the
 * template's text right before and after the tag ({@link CORE_AFTER}
 * characters each, up to another value tag), which can complete what the
 * value starts or the value what they start: the `>` of a `</textarea` or
 * of a comment's `--`, the letter after a trailing `<`.
 */
export type CorePlace =
  /**
   * Element content. `open`: the start tags of the elements around the
   * value, outermost first (`<div><template>`), to read the value inside
   * them; null when they cannot be written back (inside `<head>`).
   * `plain`: no SVG, MathML or `<select>` around it.
   */
  | {
      readonly kind: "content";
      readonly open: string | null;
      readonly plain: boolean;
      readonly after: string;
      /** Another value tag follows right after `after`. */
      readonly valueAfter: boolean;
      /**
       * The tag stands right inside a table's structure (`<table>{{x}}<tr>`),
       * where the parser foster-parents text out of the table but still
       * reads every tag against it: any markup there can restructure it.
       */
      readonly inTable: boolean;
    }
  /** The text of an HTML element only its end tag ends: `script`, `style`, `title`, `textarea`, … */
  | ({ readonly kind: "raw-text"; readonly element: string } & Neighbours)
  /** A comment's text. */
  | ({ readonly kind: "comment" } & Neighbours)
  /** An attribute's value: its quote (null unquoted), and whether the value starts it. */
  | { readonly kind: "attribute"; readonly quote: '"' | "'" | null; readonly atStart: boolean }
  /** A place the reading lost (its marker dropped by the parse): every place's rule at once. */
  | { readonly kind: "unknown" }
  /** A tag's name (`inName`) or its attribute list (`<div {{attrs}}>`). */
  | {
      readonly kind: "tag";
      readonly inName: boolean;
      /** The template's text right before (up to another value tag): a name may start right after its `<`. */
      readonly before: string;
      readonly after: string;
      /**
       * #1822 — the tag is an SVG or MathML element's, where a `/` right
       * before its `>` closes the element (`<foreignObject a/{{c}}>` with an
       * empty `c`).
       */
      readonly foreign: boolean;
    };

/**
 * The template's text right before and after a value tag in raw text or a
 * comment (never past another value tag), and whether another value tag is
 * that near: its value may supply the rest of an end the value starts.
 */
export interface Neighbours {
  readonly before: string;
  readonly after: string;
  readonly valueBefore: boolean;
  readonly valueAfter: boolean;
}

const cache = new Map<string, PlaceholderContexts>();

/** The contexts of `html`'s tags, worked out once and kept for the recent templates. */
export function placeholderContexts(html: string): PlaceholderContexts {
  const hit = cache.get(html);
  if (hit) {
    cache.delete(html);
    cache.set(html, hit);
    return hit;
  }
  const computed = computeContexts(html);
  cache.set(html, computed);
  if (cache.size > CONTEXT_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return computed;
}

/**
 * The context of the tag whose `{{` starts at `offset` in `html` (the
 * inner `{{` of a `{{{…}}}` included). A tag the template does not have
 * reads as markup: refused for a plugin's value, never guessed.
 */
export function placeholderContextAt(html: string, offset: number): PlaceholderContext {
  return (
    placeholderContexts(html).byStart.get(offset) ?? { kind: "refused", rule: "context-markup" }
  );
}

/** Every `{{…}}` / `{{{…}}}` tag of `html`, in order (linear: one `indexOf` pair per tag). */
function mustacheSpans(html: string): MustacheSpan[] {
  const out: MustacheSpan[] = [];
  let from = 0;
  for (;;) {
    const start = html.indexOf("{{", from);
    if (start === -1) break;
    const close = html.indexOf("}}", start + 2);
    if (close === -1) break;
    let end = close + 2;
    if (html[start + 2] === "{" && html[end] === "}") end += 1;
    const sigil = html.slice(start + 2, close).trimStart()[0];
    const kind: TagKind =
      sigil === "#" || sigil === "^"
        ? "open"
        : sigil === "/"
          ? "close"
          : sigil === "!"
            ? "comment"
            : sigil === ">"
              ? "partial"
              : sigil === "="
                ? "delimiters"
                : "value";
    out.push({ start, end, kind });
    from = end;
  }
  return out;
}

const CONTENT: PlaceholderContext = { kind: "text", markup: true };
const PLAIN_TEXT: PlaceholderContext = { kind: "text", markup: false };
const refusal = (rule: string): PlaceholderContext => ({ kind: "refused", rule });

function computeContexts(html: string): PlaceholderContexts {
  const tags = mustacheSpans(html);
  const byStart = new Map<number, PlaceholderContext>();
  const markers = markerSet(html);
  if (tags.length === 0) {
    const text = `${html}${markers.mark(0)}`;
    const root = parseBody(text);
    // A browser keeps markup in a `<select>` that this reading drops.
    const select = selectDivergence(root, text);
    const ends = isPlainContent(placesOf(root, markers).get(0));
    return {
      byStart,
      nestedOutsideContent: new Set(),
      corePlaces: new Map(),
      expected: new Map(),
      endsInContent: ends && select === Number.POSITIVE_INFINITY,
      endsOutsideFrom:
        select !== Number.POSITIVE_INFINITY
          ? Math.min(select, html.length)
          : ends
            ? null
            : html.length,
    };
  }

  const values = readValues(html, tags, markers);
  const sections = sectionsUnsafeFrom(html, tags, markers);
  // #1818 review — a section that may repeat renders its block again after
  // markup that changed how what follows reads: the values its block holds
  // before that markup then stand after it too. A value's own local failure
  // (its tag's end holds) changes nothing after its tag.
  const unsafeFrom = Math.min(
    values.endHolds ? values.unsafeFrom : repeatedFrom(values.unsafeFrom, sections.repeating),
    repeatedFrom(sections.from, sections.repeating),
  );
  const nestedOutsideContent = new Set(sections.outside);
  for (const [i, tag] of tags.entries()) {
    if ((tag.kind === "partial" || tag.kind === "open") && tag.start > unsafeFrom) {
      nestedOutsideContent.add(tagName(html, tags[i] as MustacheSpan));
    }
  }
  const conditional = refusal("context-conditional-markup");
  for (const [i, tag] of tags.entries()) {
    if (tag.kind !== "value") continue;
    const context =
      tag.start > unsafeFrom ? conditional : (values.contexts.get(i) ?? refusal("context-markup"));
    byStart.set(tag.start, context);
    // A triple-stache's inner `{{` is where the section pass sees the tag.
    if (html[tag.start + 2] === "{") byStart.set(tag.start + 1, context);
  }
  const expected = new Map<number, ValuePlace>();
  for (const [i, place] of values.expected) {
    const tag = tags[i] as MustacheSpan;
    expected.set(tag.start, place);
    if (html[tag.start + 2] === "{") expected.set(tag.start + 1, place);
  }
  const corePlaces = new Map<number, readonly CorePlace[]>();
  for (const [i, tag] of tags.entries()) {
    if (tag.kind !== "value") continue;
    let places = values.corePlaces.get(i) ?? [];
    // Where a section or a value-named element could change the reading
    // (`{{#show}}<textarea>{{/show}}{{body}}`), a render may put the value
    // in plain content too: it must keep that markup as well.
    if (tag.start > unsafeFrom) {
      const content = places.find((p) => p.kind === "content");
      places = [
        ...places,
        {
          kind: "content",
          open: "",
          plain: true,
          after: content?.kind === "content" ? content.after : "",
          valueAfter: content?.kind === "content" ? content.valueAfter : false,
          inTable: false,
        },
      ];
    }
    if (places.length === 0) continue;
    corePlaces.set(tag.start, places);
    if (html[tag.start + 2] === "{") corePlaces.set(tag.start + 1, places);
  }
  // Where the reading of the end marker holds in every render (not where
  // the value rules stop trusting the reading: a value after an unquoted
  // `alt={{alt}}` is refused, but the module still ends where it ends).
  const endsInContent = values.endsInContent && values.endHolds && sections.endHolds;
  const changesFrom = Math.min(
    values.endHolds ? Number.POSITIVE_INFINITY : values.unsafeFrom,
    sections.endHolds ? Number.POSITIVE_INFINITY : sections.shownFrom,
  );
  return {
    byStart,
    nestedOutsideContent,
    corePlaces,
    expected,
    endsInContent,
    endsOutsideFrom: endsInContent
      ? null
      : changesFrom !== Number.POSITIVE_INFINITY
        ? changesFrom
        : html.length,
  };
}

/**
 * #1822 (C) — the section tags (`{{#…}}`, `{{^…}}`, `{{/…}}`) that stand
 * inside a tag, by the offset of their `{{`: `"tag"` in a start tag's name or
 * attribute list, or where the parse drops them (an end tag), `"value"` in
 * an attribute's value. A section the engine cannot render (no field of
 * that name) keeps its tags as literal text: in a tag they change it
 * (`<noscript{{#cls}}` is no `<noscript>` to a browser) and everything read
 * after it; in a value they show as text. The reading puts every tag in as a
 * marker of letters, which stands where literal text would.
 */
export function sectionTagsInMarkup(html: string): ReadonlyMap<number, "tag" | "value"> {
  const tags = mustacheSpans(html);
  const out = new Map<number, "tag" | "value">();
  if (!tags.some((t) => t.kind === "open" || t.kind === "close")) return out;
  const markers = markerSet(html);
  const places = placesOf(parseBody(markedTemplate(html, tags, markers, new Set()).text), markers);
  for (const [i, tag] of tags.entries()) {
    if (tag.kind !== "open" && tag.kind !== "close") continue;
    const found = places.get(i) ?? [];
    if (
      found.length === 0 ||
      found.some((p) => p.at !== "text" && p.at !== "comment" && p.at !== "attr-value")
    ) {
      out.set(tag.start, "tag");
    } else if (found.some((p) => p.at === "attr-value")) {
      out.set(tag.start, "value");
    }
  }
  return out;
}

/** The name a `{{#name}}` / `{{>name}}` tag names. */
function tagName(html: string, tag: MustacheSpan): string {
  return html
    .slice(tag.start + 2, tag.end - 2)
    .replace(/^\s*[#^/>!=&]?\s*/, "")
    .trim();
}

// ── Markers ────────────────────────────────────────────────────────────

/** Letters a marker's number is written in; the fence around it uses others. */
const DIGITS = "abcdefghijklmnop";

/** Markers of letters standing for numbered tags (or, in the verification, numbered values) in a text to parse. */
export interface MarkerSet {
  /** The marker of tag `i`. */
  mark(i: number): string;
  /** The tag numbers of the markers in `text`, in order. */
  find(text: string): number[];
}

/**
 * Markers for `html`'s tags: a fence the template does not hold, around
 * the tag's number written in `a`–`p`. Letters only: parse5 lowercases
 * names, and a marker must read where a value would.
 *
 * The fence is `q` and then letters from `r`–`z`, so no concatenation of
 * template text and markers forms it by accident (its first letter occurs
 * nowhere else in it). Its length is the least for which there are more
 * fences than places a fence could start in the template (each `q`), so one
 * is free: a module of inline base64, which holds every short fence, gets a
 * longer one, and this never fails.
 */
function markerSet(html: string): MarkerSet {
  const lower = html.toLowerCase();
  const starts: number[] = [];
  for (let at = lower.indexOf("q"); at !== -1; at = lower.indexOf("q", at + 1)) starts.push(at);
  const TAIL = "rstuvwxyz";
  let length = 3;
  while (TAIL.length ** (length - 1) <= starts.length) length += 1;
  const taken = new Set(starts.map((at) => lower.slice(at, at + length)));
  let fence = "";
  for (let n = 0; ; n += 1) {
    let tail = "";
    for (let k = n, d = 0; d < length - 1; d += 1, k = Math.floor(k / TAIL.length)) {
      tail += TAIL[k % TAIL.length];
    }
    if (!taken.has(`q${tail}`)) {
      fence = `q${tail}`;
      break;
    }
  }
  const f = fence;
  const re = new RegExp(`${f}([${DIGITS}]+)${f}`, "g");
  return {
    mark: (i) =>
      f +
      i
        .toString(16)
        .split("")
        .map((d) => DIGITS[Number.parseInt(d, 16)])
        .join("") +
      f,
    find: (text) =>
      text.includes(f)
        ? [...text.matchAll(re)].map((m) =>
            Number.parseInt(
              [...(m[1] as string)].map((d) => DIGITS.indexOf(d).toString(16)).join(""),
              16,
            ),
          )
        : [],
  };
}

// ── Reading a marked template ──────────────────────────────────────────

/** Where parse5 put a marker (shared with `template-verification.ts`, which reads a render the same way). */
export type Place =
  | {
      readonly at: "text";
      readonly parent: Element | null;
      /** The nearest SVG or MathML ancestor (the element itself included), or null. */
      readonly foreign: Element | null;
      /** The nearest `<select>` ancestor, or null (see {@link selectContent}). */
      readonly select: Element | null;
      /** The open elements around it, innermost first (#1748: a core value's check rebuilds them). */
      readonly chain: Ancestors | null;
    }
  | { readonly at: "comment"; readonly node: DefaultTreeAdapterTypes.CommentNode }
  | { readonly at: "doctype" }
  | { readonly at: "tag-name"; readonly element: Element }
  | {
      readonly at: "attr-name" | "attr-value";
      readonly element: Element;
      readonly attribute: Attribute;
    };

/** The elements open around a place, innermost first, as a linked list (no copy per level). */
interface Ancestors {
  readonly element: Element;
  readonly up: Ancestors | null;
}

/** Parse `text` as a `<body>`'s content, the way a browser with scripting on reads it. */
export function parseBody(text: string): DefaultTreeAdapterTypes.DocumentFragment {
  const body = defaultTreeAdapter.createElement("body", H.NS.HTML, []);
  return parseFragment(body, text, { sourceCodeLocationInfo: true, scriptingEnabled: true });
}

/**
 * Every marker of `text`'s parse, by tag number (a marker parse5 copied, as
 * a cloned formatting element's attribute, more than once). Walked with a
 * stack of its own, never by recursion: a template nested thousands deep
 * is read, not a stack overflow.
 */
export function placesOf(root: Node, markers: Pick<MarkerSet, "find">): Map<number, Place[]> {
  const out = new Map<number, Place[]>();
  const add = (s: string, place: Place) => {
    for (const i of markers.find(s)) {
      const list = out.get(i);
      if (list) list.push(place);
      else out.set(i, [place]);
    }
  };
  type Frame = {
    readonly node: Node;
    readonly parent: Element | null;
    readonly foreign: Element | null;
    readonly select: Element | null;
    readonly chain: Ancestors | null;
  };
  const stack: Frame[] = [{ node: root, parent: null, foreign: null, select: null, chain: null }];
  // Children are pushed in reverse, so they come off the stack in document order.
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const { node, parent, foreign, select, chain } = frame;
    const children: readonly Node[] =
      "content" in node && node.content
        ? (node.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : "childNodes" in node
          ? node.childNodes
          : [];
    const next: Frame[] = [];
    for (const child of children) {
      if (child.nodeName === "#text") {
        add((child as DefaultTreeAdapterTypes.TextNode).value, {
          at: "text",
          parent,
          foreign,
          select,
          chain,
        });
      } else if (child.nodeName === "#comment") {
        const comment = child as DefaultTreeAdapterTypes.CommentNode;
        add(comment.data, { at: "comment", node: comment });
      } else if (child.nodeName === "#documentType") {
        const d = child as DefaultTreeAdapterTypes.DocumentType;
        add(`${d.name} ${d.publicId} ${d.systemId}`, { at: "doctype" });
      } else if ("tagName" in child) {
        const element = child as Element;
        add(element.tagName, { at: "tag-name", element });
        for (const attribute of element.attrs) {
          add(attributeName(attribute), { at: "attr-name", element, attribute });
          add(attribute.value, { at: "attr-value", element, attribute });
        }
        next.push({
          node: element,
          parent: element,
          foreign: element.namespaceURI !== H.NS.HTML ? element : foreign,
          select:
            element.namespaceURI === H.NS.HTML && element.tagName === "select" ? element : select,
          chain: { element, up: chain },
        });
      }
    }
    for (let k = next.length - 1; k >= 0; k -= 1) stack.push(next[k] as Frame);
  }
  return out;
}

/** An attribute's name as written (`xlink:href` for an adjusted foreign one), lowercased. */
export function attributeName(a: Attribute): string {
  return (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase();
}

/** Where an attribute's source location is, by the name it was written with. */
export function attributeLocation(
  element: Element,
  a: Attribute,
): { readonly startOffset: number; readonly endOffset: number } | undefined {
  const attrs = element.sourceCodeLocation?.attrs;
  if (!attrs) return undefined;
  return attrs[attributeName(a)] ?? attrs[a.name] ?? attrs[a.name.toLowerCase()];
}

/**
 * The value part of an attribute written at `[start, end)` of `text`:
 * `[valueStart, valueEnd)` without the quotes, and whether it is quoted.
 */
export function attributeValueSpan(
  text: string,
  start: number,
  end: number,
): {
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly quoted: boolean;
  /** For a quoted value: whether its closing quote is there (`valueEnd` is then its offset). */
  readonly closed: boolean;
} | null {
  // The `=` the tokenizer reads after the name, which may itself start with
  // one (`<input ="x={{v}}>`: the name is `="x`, its value unquoted; #1818
  // review). The first character always belongs to the name.
  let eq = start + 1;
  while (eq < end && !/[\t\n\f\r />=]/.test(text[eq] as string)) eq += 1;
  while (eq < end && /[\t\n\f\r ]/.test(text[eq] as string)) eq += 1;
  if (eq >= end || text[eq] !== "=") return null;
  let v = eq + 1;
  while (v < end && /[\t\n\f\r ]/.test(text[v] as string)) v += 1;
  const q = text[v];
  if (q === '"' || q === "'") {
    const closed = text[end - 1] === q && end - 1 > v;
    return { valueStart: v + 1, valueEnd: closed ? end - 1 : end, quoted: true, closed };
  }
  return { valueStart: v, valueEnd: end, quoted: false, closed: false };
}

// ── Values ─────────────────────────────────────────────────────────────

/** One literal run of the values reading: `len` characters at `a` there, `t` in the template. */
interface Segment {
  readonly a: number;
  readonly t: number;
  readonly len: number;
}

/**
 * The context of every value tag, read with every section rendered once,
 * and the offset from which an element a value names could change how the
 * rest is read (Infinity when none).
 */
function readValues(
  html: string,
  tags: readonly MustacheSpan[],
  markers: MarkerSet,
): {
  readonly contexts: Map<number, PlaceholderContext>;
  readonly unsafeFrom: number;
  /** The end marker reads as plain HTML content (see {@link isPlainContent}). */
  readonly endsInContent: boolean;
  /**
   * No render ends elsewhere than this reading: no markup in a `<select>`,
   * no value naming an element that could change the reading, and no
   * unquoted value that renders empty moves the end of its tag.
   */
  readonly endHolds: boolean;
  /** Per value tag (by index), its places for a core value. */
  readonly corePlaces: ReadonlyMap<number, readonly CorePlace[]>;
  /** Per value tag (by index) the reading put in one place (each copy of it the same), that place (#1822). */
  readonly expected: ReadonlyMap<number, ValuePlace>;
} {
  let text = "";
  const segments: Segment[] = [];
  const markerSpans: { readonly a: number; readonly end: number; readonly tag: number }[] = [];
  let at = 0;
  for (const [i, tag] of tags.entries()) {
    if (tag.start > at) {
      segments.push({ a: text.length, t: at, len: tag.start - at });
      text += html.slice(at, tag.start);
    }
    if (tag.kind === "value") {
      const m = markers.mark(i);
      markerSpans.push({ a: text.length, end: text.length + m.length, tag: i });
      text += m;
    }
    at = tag.end;
  }
  if (at < html.length) {
    segments.push({ a: text.length, t: at, len: html.length - at });
    text += html.slice(at);
  }
  // Where the template ends: a marker after it must be text in plain HTML
  // content, or what follows this module on the page reads otherwise.
  const end = tags.length;
  text += markers.mark(end);

  // The template offset of the character at `a` of the reading (a marker's: its tag's start).
  const toTemplate = (a: number): number => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = segments[mid] as Segment;
      if (a < s.a) hi = mid - 1;
      else if (a >= s.a + s.len) lo = mid + 1;
      else return s.t + (a - s.a);
    }
    const m = markerAt(a);
    return m ? (tags[m.tag] as MustacheSpan).start : html.length;
  };
  // The marker holding the character at `a`, if one does.
  const markerAt = (a: number) => {
    let lo = 0;
    let hi = markerSpans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const m = markerSpans[mid] as (typeof markerSpans)[number];
      if (a < m.a) hi = mid - 1;
      else if (a >= m.end) lo = mid + 1;
      else return m;
    }
    return undefined;
  };
  // The template offset just after the character at `a - 1`.
  const endToTemplate = (a: number): number => {
    if (a <= 0) return 0;
    const m = markerAt(a - 1);
    return m ? (tags[m.tag] as MustacheSpan).end : toTemplate(a - 1) + 1;
  };

  const root = parseBody(text);
  const places = placesOf(root, markers);
  const contexts = new Map<number, PlaceholderContext>();
  let unsafeFrom = selectDivergence(root, text);
  if (unsafeFrom !== Number.POSITIVE_INFINITY) unsafeFrom = toTemplate(unsafeFrom);
  unsafeFrom = Math.min(unsafeFrom, endTagNameValues(html, tags));
  // Each of those can end a render elsewhere: a browser keeps markup in a
  // `<select>` that this reading drops, and an end tag a value names may
  // close raw text this reading keeps open.
  let endHolds = unsafeFrom === Number.POSITIVE_INFINITY;
  // Per start tag, the unquoted values that may render empty.
  const emptyable = new Map<Element, Map<number, number>>();
  // Where each value tag's marker stands in the reading, and its neighbours'.
  const around = new Map<number, Around>();
  for (const [k, m] of markerSpans.entries()) {
    const prev = markerSpans[k - 1];
    const next = markerSpans[k + 1];
    const from = Math.max(m.a - CORE_AFTER, prev?.end ?? 0);
    const to = Math.min(m.end + CORE_AFTER, next?.a ?? text.length);
    around.set(m.tag, {
      before: text.slice(from, m.a),
      after: text.slice(m.end, to),
      valueBefore: prev !== undefined && prev.end >= m.a - CORE_AFTER,
      valueAfter: next !== undefined && next.a <= m.end + CORE_AFTER,
      at: m.a,
    });
  }
  const tableRanges = tableStructureRanges(root);
  const corePlaces = new Map<number, readonly CorePlace[]>();
  const expected = new Map<number, ValuePlace>();
  for (const [i, tag] of tags.entries()) {
    if (tag.kind !== "value") continue;
    const found = places.get(i) ?? [];
    // Where parse5 copied the marker (a formatting element it reopened), every copy is the same place.
    const where = found.map((place) => valuePlaceOf(place, text));
    const one = where[0];
    if (one && where.every((w) => w !== null && JSON.stringify(w) === JSON.stringify(one))) {
      expected.set(i, one);
    }
    const near = around.get(i) ?? NOWHERE;
    const core = found
      .map((place) =>
        corePlaceOf(place, near, text, markers, fosteredFrom(place, near.at, tableRanges)),
      )
      .filter((c): c is CorePlace => c !== null);
    // A marker the parse dropped (a repeated attribute, an `<img>` in a
    // `<select>`): the browser still reads the value somewhere this reading
    // cannot say, so it is held to every place at once.
    if (found.length === 0) core.push({ kind: "unknown" });
    if (core.length > 0) corePlaces.set(i, core);
    const read: PlaceholderContext[] = [];
    for (const place of found) {
      if (place.at === "tag-name" && couldChangeReading(place.element.tagName, markers)) {
        unsafeFrom = Math.min(unsafeFrom, tag.start);
        endHolds = false;
      }
      if (namesReadingAttribute(place)) {
        // `<svg><font {{a}}>` may be a `color` that ends the SVG;
        // `encoding="{{e}}"` may read an `<annotation-xml>` as HTML.
        unsafeFrom = Math.min(unsafeFrom, tag.start);
        endHolds = false;
      }
      if (spellingMayEndText(place, i, { html, tags, toTemplate })) {
        // Empty, or spelled with `-`/`!`, it may end the raw text or the
        // comment it stands in (`<{{v}}/textarea>`, `<!--{{v}}->`).
        unsafeFrom = Math.min(unsafeFrom, tag.start);
        endHolds = false;
      }
      if (place.at === "attr-value" && valueIsOnlyTags(place.attribute, markers, text, place)) {
        // It may render empty: the browser then takes the next attribute as this value.
        unsafeFrom = Math.min(unsafeFrom, tag.start);
        const loc = attributeLocation(place.element, place.attribute);
        const span = loc ? attributeValueSpan(text, loc.startOffset, loc.endOffset) : null;
        if (span) {
          const ranges = emptyable.get(place.element) ?? new Map<number, number>();
          ranges.set(span.valueStart, span.valueEnd);
          emptyable.set(place.element, ranges);
        } else {
          endHolds = false;
        }
      }
      read.push(valueContext(place, tag, { html, tags, text, toTemplate, endToTemplate, markers }));
    }
    const first = read[0];
    contexts.set(
      i,
      first && read.every((c) => JSON.stringify(c) === JSON.stringify(first))
        ? first
        : refusal("context-markup"),
    );
  }
  for (const [element, ranges] of emptyable) {
    if (!tagEndHolds(text, element, ranges)) endHolds = false;
  }
  return {
    contexts,
    unsafeFrom,
    endsInContent: isPlainContent(places.get(end)),
    endHolds,
    corePlaces,
    expected,
  };
}

/**
 * #1748 — a value tag's place as the core value rule reads it, or null
 * where no value can change the structure (a doctype).
 *
 * @param mark the tag's marker; `at` where it starts in `text`, the reading.
 */
/** The content ranges of the table structure elements of a parse (`table`, `tbody`, `thead`, `tfoot`, `tr`). */
function tableStructureRanges(
  root: Node,
): readonly { readonly element: Element; readonly from: number; readonly to: number }[] {
  const out: { element: Element; from: number; to: number }[] = [];
  const stack: Node[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const children: readonly Node[] =
      "content" in node && node.content
        ? (node.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : "childNodes" in node
          ? node.childNodes
          : [];
    for (const child of children) if ("tagName" in child) stack.push(child);
    if (!("tagName" in node)) continue;
    const e = node as Element;
    if (e.namespaceURI !== H.NS.HTML || !TABLE_STRUCTURE.has(e.tagName)) continue;
    const loc = e.sourceCodeLocation;
    const from = loc?.startTag?.endOffset;
    if (from === undefined) continue;
    out.push({ element: e, from, to: loc?.endTag?.startOffset ?? loc?.endOffset ?? from });
  }
  return out;
}

/** Whether `text` (of the reading) holds nothing but value markers. */
function onlyMarkers(text: string, markers: MarkerSet): boolean {
  let rest = text;
  for (const i of markers.find(text)) rest = rest.replace(markers.mark(i), "");
  return rest === "";
}

/** Elements whose own content is table structure: text right inside one is foster-parented. */
const TABLE_STRUCTURE: ReadonlySet<string> = new Set(["table", "tbody", "thead", "tfoot", "tr"]);

/**
 * Whether a text place at reading offset `at` stands right inside table
 * structure: its marker lies inside a table structure element that is not
 * among the elements the parse put it in (it was foster-parented out).
 */
function fosteredFrom(
  place: Place,
  at: number,
  ranges: readonly { readonly element: Element; readonly from: number; readonly to: number }[],
): boolean {
  if (place.at !== "text" || at < 0) return false;
  const chain = new Set<Element>();
  for (let c = place.chain; c !== null; c = c.up) chain.add(c.element);
  return ranges.some((r) => at >= r.from && at < r.to && !chain.has(r.element));
}

function corePlaceOf(
  place: Place,
  near: Around,
  text: string,
  markers: MarkerSet,
  inTable = false,
): CorePlace | null {
  const { before, after, valueBefore, valueAfter, at } = near;
  switch (place.at) {
    case "text": {
      const parent = place.parent;
      const name = parent?.tagName.toLowerCase() ?? "";
      if (
        parent?.namespaceURI === H.NS.HTML &&
        (name === "script" || name === "style" || TEXT_ONLY_ELEMENTS.has(name))
      ) {
        return { kind: "raw-text", element: name, before, after, valueBefore, valueAfter };
      }
      return {
        kind: "content",
        open: openTagsOf(place.chain),
        plain: place.foreign === null && place.select === null,
        after,
        valueAfter: valueAfter && after.length === 0,
        inTable,
      };
    }
    case "comment":
      return { kind: "comment", before, after, valueBefore, valueAfter };
    case "attr-value": {
      const loc = attributeLocation(place.element, place.attribute);
      const span = loc ? attributeValueSpan(text, loc.startOffset, loc.endOffset) : null;
      if (!span) return null;
      const q = text[span.valueStart - 1];
      return {
        kind: "attribute",
        quote: span.quoted && (q === '"' || q === "'") ? q : null,
        // At the value's start, or after values only, which may render empty.
        atStart: at >= span.valueStart && onlyMarkers(text.slice(span.valueStart, at), markers),
      };
    }
    case "tag-name":
      return {
        kind: "tag",
        inName: true,
        before,
        after,
        foreign: place.element.namespaceURI !== H.NS.HTML,
      };
    case "attr-name":
      return {
        kind: "tag",
        inName: false,
        before,
        after,
        foreign: place.element.namespaceURI !== H.NS.HTML,
      };
    case "doctype":
      return null;
  }
}

/** How much of the template around a value tag a {@link CorePlace} keeps: enough for an end tag's name. */
const CORE_AFTER = 16;

/**
 * The template's text around a value tag's marker in the values reading,
 * up to {@link CORE_AFTER} characters and never past another value tag's
 * marker, and whether such a tag is that near (its value may supply the
 * rest of what the window holds).
 */
interface Around {
  readonly before: string;
  readonly after: string;
  readonly valueBefore: boolean;
  readonly valueAfter: boolean;
  /** The marker's offset in the reading; -1 when it has none. */
  readonly at: number;
}

const NOWHERE: Around = { before: "", after: "", valueBefore: false, valueAfter: false, at: -1 };

/**
 * The start tags of `chain`'s elements, outermost first, which put a value
 * read after them where the template puts it; null when they cannot (an
 * element of `<head>` or a frameset reads otherwise in a body). Attributes
 * are left out: none changes how the content is read, but the encoding
 * that makes a MathML `<annotation-xml>` hold HTML.
 */
function openTagsOf(chain: Ancestors | null): string | null {
  const tags: string[] = [];
  for (let c = chain; c !== null; c = c.up) {
    const e = c.element;
    const name = e.tagName;
    if (e.namespaceURI === H.NS.HTML) {
      if (name === "html" || name === "body") continue;
      if (name === "head" || name === "frameset" || name === "frame") return null;
    }
    const encoding =
      e.namespaceURI === H.NS.MATHML && name === "annotation-xml"
        ? e.attrs.find((a) => a.name === "encoding")
        : undefined;
    tags.push(
      encoding
        ? `<${name} encoding="${encoding.value.replaceAll('"', "&quot;").replaceAll("<", "&lt;")}">`
        : `<${name}>`,
    );
  }
  return tags.reverse().join("");
}

/**
 * Up to `n` characters of the template next to tag `i` (after it, or
 * before it), with every other tag left out: a tag may render nothing.
 * `offsets` are the characters' template offsets.
 */
function nearbyText(
  html: string,
  tags: readonly MustacheSpan[],
  i: number,
  direction: 1 | -1,
  n: number,
): { readonly text: string; readonly offsets: readonly number[] } {
  const chars: string[] = [];
  const offsets: number[] = [];
  const self = tags[i] as MustacheSpan;
  let k = i + direction;
  let at = direction === 1 ? self.end : self.start - 1;
  while (chars.length < n && at >= 0 && at < html.length) {
    const t = tags[k];
    if (t !== undefined && (direction === 1 ? at === t.start : at === t.end - 1)) {
      at = direction === 1 ? t.end : t.start - 1;
      k += direction;
      continue;
    }
    chars.push(html[at] as string);
    offsets.push(at);
    at += direction;
  }
  if (direction === -1) {
    chars.reverse();
    offsets.reverse();
  }
  return { text: chars.join(""), offsets };
}

/**
 * Whether value tag `i`, where this reading puts it (as a marker: a
 * non-empty word), may end the text it stands in once it renders empty or
 * spelled with characters an escaped value can hold (`-`, `!`, `]`): an
 * end tag of raw text or RCDATA (`<{{v}}/textarea>`), a comment's end
 * (`<!--{{v}}->`, `-{{v}}->` before a later `-->`) or start (`<!{{v}}--`),
 * an end tag or comment where this reading has a start tag
 * (`<{{v}}/p>`, `<{{v}}!--`), or the end of CDATA in SVG or MathML. A
 * value can spell no `<` or `>`, so the template's own characters next to
 * it decide; real modules write none of this.
 */
function spellingMayEndText(
  place: Place,
  i: number,
  env: {
    readonly html: string;
    readonly tags: readonly MustacheSpan[];
    readonly toTemplate: (a: number) => number;
  },
): boolean {
  const before = nearbyText(env.html, env.tags, i, -1, 3).text;
  const after = nearbyText(env.html, env.tags, i, 1, 8);
  switch (place.at) {
    case "comment": {
      // `<!` and a word read as a bogus comment, ending at the first `>`;
      // empty, `<!{{v}}--` starts a real one.
      if (/<!-?$/.test(before)) return true;
      // Only `-` and `!` before a `>`: the value may complete `-->` or
      // `--!>` there (or `<!-->`), unless that `>` ends the comment anyway.
      const close = /^[-!]*>/.exec(after.text);
      if (close === null) return false;
      const gt = after.offsets[close[0].length - 1];
      const loc = place.node.sourceCodeLocation;
      return loc == null || env.toTemplate(loc.endOffset - 1) !== gt;
    }
    case "text": {
      if (place.foreign !== null && env.html.includes("<![CDATA[")) return true;
      const parent = place.parent;
      if (parent === null || parent.namespaceURI !== H.NS.HTML) return false;
      const name = parent.tagName.toLowerCase();
      if (name === "script") {
        // `</script`, `<!--` (the escaped states), `<script` inside them…
        if (/<!?-?$/.test(before)) return true;
        // …and `-->`, which leaves them.
        return env.html.includes("<!--") && /^[-!]*>/.test(after.text);
      }
      // An end tag `</name` needs the template's `<` right before the value.
      return (name === "style" || TEXT_ONLY_ELEMENTS.has(name)) && before.endsWith("<");
    }
    case "tag-name":
      // `<{{v}}/p>`, `<{{v}}!--`, `<{{v}}?`: empty, no start tag at all.
      return before.endsWith("<") && /^[!/?]/.test(after.text);
    default:
      return false;
  }
}

/** More unquoted values that may render empty in one start tag than this are not tried one by one. */
const MAX_EMPTYABLE_PER_TAG = 4;

/**
 * Whether `element`'s start tag ends where it does in this reading however
 * many of its unquoted values (`ranges`: value start to end in `text`)
 * render empty. An empty one makes the next attribute its value
 * (`alt= loading="lazy"`), which moves the end of the tag only when a `>`
 * or a quote in what follows then reads otherwise; everything after a tag
 * that ends in the same place reads the same. In SVG and MathML a tag's
 * closing `/` counts too: `r=/>` leaves `<foreignObject r={{v}}/>` open.
 */
function tagEndHolds(text: string, element: Element, ranges: ReadonlyMap<number, number>): boolean {
  const loc = element.sourceCodeLocation?.startTag;
  if (!loc || ranges.size > MAX_EMPTYABLE_PER_TAG) return false;
  const src = text.slice(loc.startOffset, loc.endOffset);
  const own = htmlTokens(src)[0];
  const selfClosing = own?.kind === "start" && own.selfClosing;
  const foreign = element.namespaceURI !== H.NS.HTML;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  for (let mask = 1; mask < 1 << sorted.length; mask += 1) {
    let variant = "";
    let at = 0;
    for (const [k, [from, to]] of sorted.entries()) {
      if ((mask & (1 << k)) === 0) continue;
      variant += src.slice(at, from - loc.startOffset);
      at = to - loc.startOffset;
    }
    variant += src.slice(at);
    // One start tag, ending where the source ends (an unfinished one is no token).
    const tokens = htmlTokens(variant);
    const token = tokens[0];
    if (tokens.length !== 1 || token?.kind !== "start") return false;
    if (foreign && token.selfClosing !== selfClosing) return false;
  }
  return true;
}

/**
 * Whether an end marker's places say the markup before it ends in plain
 * HTML element content: one text place, not in raw text, SVG, MathML or a
 * `<select>` (and not a comment, an attribute or an unfinished tag).
 */
export function isPlainContent(found: readonly Place[] | undefined): boolean {
  if (found?.length !== 1) return false;
  const place = found[0] as Place;
  if (place.at !== "text" || place.foreign || place.select) return false;
  const name = place.parent?.tagName.toLowerCase() ?? "";
  if (name === "script" || name === "style") return false;
  return !(place.parent?.namespaceURI === H.NS.HTML && TEXT_ONLY_ELEMENTS.has(name));
}

/**
 * The offset of the first tag inside an end tag's name whose name could
 * close a reading element (`</{{end}}>`, `</{{e1}}{{e2}}>`, `</text{{a}}>`),
 * or Infinity. The tree shows raw text there; the render may close it.
 * Every tag in the name counts as any text, however many there are;
 * `</h{{n}}>` closes no element that changes how its content is read.
 */
function endTagNameValues(html: string, tags: readonly MustacheSpan[]): number {
  let first = Number.POSITIVE_INFINITY;
  for (let at = html.indexOf("</"); at !== -1; at = html.indexOf("</", at + 2)) {
    const pieces: string[] = [""];
    let tagStart = -1;
    let p = at + 2;
    for (;;) {
      if (html.startsWith("{{", p)) {
        const k = firstTagAfter(tags, p);
        const t = tags[k];
        if (t === undefined || t.start !== p) break;
        if (tagStart === -1) tagStart = t.start;
        pieces.push("");
        p = t.end;
      } else if (/[a-zA-Z0-9:_-]/.test(html[p] ?? "")) {
        pieces[pieces.length - 1] = `${pieces[pieces.length - 1] ?? ""}${html[p]}`;
        p += 1;
      } else break;
    }
    if (tagStart !== -1 && couldBeReadingElement(pieces)) first = Math.min(first, tagStart);
  }
  return first;
}

/**
 * Whether a value at `place` could decide how what follows is read: it
 * names an attribute of a `<font>` or an `<annotation-xml>`, or stands in
 * the `encoding` of an `<annotation-xml>` ({@link READING_ATTRIBUTE_ELEMENTS}).
 */
function namesReadingAttribute(place: Place): boolean {
  if (place.at === "attr-name") {
    return READING_ATTRIBUTE_ELEMENTS.has(place.element.tagName.toLowerCase());
  }
  return (
    place.at === "attr-value" && readingAttribute(place.element, attributeName(place.attribute))
  );
}

/** Whether an element whose name holds a value (`<{{tag}}>`, `<h{{n}}>`) could be one of {@link READING_ELEMENTS}. */
function couldChangeReading(tagName: string, markers: MarkerSet): boolean {
  const name = tagName.toLowerCase();
  const pieces: string[] = [];
  let at = 0;
  for (const i of markers.find(name)) {
    const m = markers.mark(i);
    const k = name.indexOf(m, at);
    pieces.push(name.slice(at, k));
    at = k + m.length;
  }
  pieces.push(name.slice(at));
  return couldBeReadingElement(pieces);
}

/** Whether a name of these literal pieces, with any text between them, could be one of {@link READING_ELEMENTS}. */
function couldBeReadingElement(pieces: readonly string[]): boolean {
  const pattern = new RegExp(
    `^${pieces.map((p) => p.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`,
  );
  return READING_ELEMENTS.some((e) => pattern.test(e));
}

/**
 * Where markup inside a `<select>` starts that browsers and parse5 read
 * differently (an offset of `text`), or Infinity. parse5 keeps only
 * `<option>`, `<optgroup>` and `<hr>` there and drops the rest; Chromium and
 * Firefox keep it, so a `<noscript>` inside a `<select>` is raw text to them
 * and not to the analysis. The selects are the tree's (a `<select>` in a
 * script's string or a `<textarea>` is text, and raw text before one hides
 * nothing), and each one's own source is read by its tokens, so a tag the
 * tree dropped counts. A `<select>` without its end tag diverges at once.
 */
export function selectDivergence(root: Node, text: string): number {
  let first = Number.POSITIVE_INFINITY;
  const stack: Node[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const children: readonly Node[] =
      "content" in node && node.content
        ? (node.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : "childNodes" in node
          ? node.childNodes
          : [];
    for (const child of children) if ("tagName" in child) stack.push(child);
    if (!("tagName" in node)) continue;
    const element = node as Element;
    if (element.namespaceURI !== H.NS.HTML || element.tagName !== "select") continue;
    const loc = element.sourceCodeLocation;
    const from = loc?.startTag?.endOffset;
    const to = loc?.endTag?.startOffset;
    if (from === undefined || to === undefined) {
      first = Math.min(first, loc?.startOffset ?? 0);
      continue;
    }
    for (const t of htmlTokens(text.slice(from, to))) {
      if ((t.kind === "start" || t.kind === "end") && !SELECT_CONTENT.has(t.name)) {
        first = Math.min(first, from + t.start);
        break;
      }
    }
  }
  return first;
}

/** What a `<select>` holds that every parser reads alike. */
const SELECT_CONTENT = new Set(["option", "optgroup", "hr"]);

/** Whether an unquoted attribute value holds nothing but tags. */
function valueIsOnlyTags(
  attribute: Attribute,
  markers: MarkerSet,
  text: string,
  place: { readonly element: Element },
): boolean {
  const loc = attributeLocation(place.element, attribute);
  if (!loc) return false;
  const span = attributeValueSpan(text, loc.startOffset, loc.endOffset);
  if (!span || span.quoted) return false;
  let rest = attribute.value;
  for (const i of markers.find(rest)) rest = rest.replace(markers.mark(i), "");
  return rest === "";
}

interface ReadingEnv {
  readonly html: string;
  readonly tags: readonly MustacheSpan[];
  readonly text: string;
  readonly toTemplate: (a: number) => number;
  readonly endToTemplate: (a: number) => number;
  readonly markers: MarkerSet;
}

/**
 * #1822 — how a text place reads, as {@link ValuePlace}'s `kind`: a
 * `<script>` or `<style>` body (HTML or SVG), the text of an HTML text-only
 * element, text inside SVG or MathML, inside a `<select>`, or element
 * content. Shared by the reading and the render-time verification.
 */
export function textPlaceKind(place: Extract<Place, { readonly at: "text" }>): string {
  const parent = place.parent;
  const name = parent?.tagName.toLowerCase() ?? "";
  if (name === "script" || name === "style") return `raw:${name}`;
  if (parent?.namespaceURI === H.NS.HTML && TEXT_ONLY_ELEMENTS.has(name)) {
    return `text-only:${name}`;
  }
  if (place.foreign)
    return place.foreign.namespaceURI === H.NS.SVG ? "foreign:svg" : "foreign:math";
  return place.select ? "select" : "content";
}

/**
 * The context of a value in a text place: refused in a script or style
 * body; markup only in element content. Markup inside SVG or MathML leaves
 * it (`<p>` breaks out), so a richtext there is escaped like every other
 * value; so it is inside a `<select>`, whose content browsers and parse5
 * read differently, and in a text-only element.
 */
export function textContext(place: Extract<Place, { readonly at: "text" }>): PlaceholderContext {
  const kind = textPlaceKind(place);
  if (kind === "raw:script") return refusal("context-script");
  if (kind === "raw:style") return refusal("context-style");
  return kind === "content" ? CONTENT : PLAIN_TEXT;
}

/**
 * #1822 — `place` as a {@link ValuePlace}, `text` being the parsed text
 * (for an attribute's quoting); null for an attribute whose source the
 * parse does not locate (a formatting element parse5 cloned).
 */
export function valuePlaceOf(place: Place, text: string): ValuePlace | null {
  switch (place.at) {
    case "text":
      return { at: "text", kind: textPlaceKind(place) };
    case "comment":
      return { at: "comment" };
    case "doctype":
      return { at: "doctype" };
    case "tag-name":
    case "attr-name":
      return { at: "name" };
    case "attr-value": {
      const loc = attributeLocation(place.element, place.attribute);
      const span = loc ? attributeValueSpan(text, loc.startOffset, loc.endOffset) : null;
      if (!span) return null;
      return {
        at: "attribute",
        namespace: place.element.namespaceURI,
        element: place.element.tagName.toLowerCase(),
        attribute: attributeName(place.attribute),
        quoted: span.quoted,
      };
    }
  }
}

/** The context of a value tag at `place`. */
function valueContext(place: Place, tag: MustacheSpan, env: ReadingEnv): PlaceholderContext {
  switch (place.at) {
    case "comment":
      return PLAIN_TEXT;
    case "doctype":
      return refusal("context-markup");
    case "tag-name":
    case "attr-name":
      return refusal("context-tag");
    case "text":
      return textContext(place);
    case "attr-value": {
      const element = place.element;
      const name = attributeName(place.attribute);
      if (env.markers.find(element.tagName).length > 0 || env.markers.find(name).length > 0) {
        return refusal("context-tag");
      }
      const loc = attributeLocation(element, place.attribute);
      const span = loc ? attributeValueSpan(env.text, loc.startOffset, loc.endOffset) : null;
      if (!loc || !span) return refusal("context-markup");
      return attributeContext(element, name, span.quoted, tag, {
        html: env.html,
        tags: env.tags,
        // After the opening quote, or the `=` (or space) before an unquoted value.
        start: env.toTemplate(span.valueStart - 1) + 1,
        end: span.closed ? env.toTemplate(span.valueEnd) : env.endToTemplate(span.valueEnd),
      });
    }
  }
}

/**
 * #1822 — what a value in attribute `n` of `element` is held to, before its
 * position in the value counts: refused, a form's target, a URL or a plain
 * attribute. Shared by the reading ({@link attributeContext}) and the
 * render-time verification, which works out a URL's position from the
 * rendered value instead of the template.
 */
export type AttributeClass =
  | { readonly kind: "refused"; readonly rule: string }
  | { readonly kind: "form-target" }
  | { readonly kind: "url" }
  | { readonly kind: "attribute" };

/** The {@link AttributeClass} of attribute `n` (as {@link attributeName} writes it) of `element`. */
export function attributeClass(element: Element, n: string): AttributeClass {
  const el = element.tagName.toLowerCase();
  const ns = element.namespaceURI;
  const refused = (rule: string): AttributeClass => ({ kind: "refused", rule });
  if (n.startsWith("on")) return refused("context-event-handler");
  if (n === "style") return refused("context-style-attribute");
  if (n === "srcdoc") return refused("context-srcdoc");
  // It decides how the content is read, like a tag name would.
  if (readingAttribute(element, n)) return refused("context-tag");
  if (ns === H.NS.HTML && el === "meta") return refused("context-meta");
  if (ns === H.NS.HTML && el === "base") return refused("context-base");
  if (ns === H.NS.SVG && SVG_ANIMATION.has(el) && SVG_ANIMATION_ATTRIBUTES.has(n)) {
    return refused("context-svg-animation");
  }
  // #1817 — a form sends what the visitor typed: a plugin's value may name
  // its target only as the whole attribute, held to the same-origin path
  // rule (`formTargetProblem`). Text around it or a section in the value
  // could make it a host or a scheme, which no check of the value can see.
  if (n === "formaction" || (el === "form" && n === "action")) return { kind: "form-target" };
  const target = loadsOrSends(ns, el, n);
  if (target) return refused(target);
  return URL_ATTRIBUTES.has(n) ? { kind: "url" } : { kind: "attribute" };
}

/** The context of `tag` inside the value of attribute `n` of `element`. */
function attributeContext(
  element: Element,
  n: string,
  quoted: boolean,
  tag: MustacheSpan,
  value: {
    readonly html: string;
    readonly tags: readonly MustacheSpan[];
    readonly start: number;
    readonly end: number;
  },
): PlaceholderContext {
  const cls = attributeClass(element, n);
  switch (cls.kind) {
    case "refused":
      return refusal(cls.rule);
    case "attribute":
      return { kind: "attribute", quoted };
    case "form-target":
      return tag.start === value.start && tag.end === value.end
        ? { kind: "form-target", quoted }
        : refusal("context-form-target");
    case "url": {
      const { position, afterSlash } = urlPosition(value.html, value.tags, n, value, tag);
      if (position === "template-scheme") return refusal("context-url-scheme");
      return { kind: "url", quoted, position, afterSlash };
    }
  }
}

/**
 * The rule for a URL attribute whose target the page runs as code, or
 * null: a plugin's value never becomes code, and a link rule that admits
 * any https address would load a script from it. (A form's target is
 * {@link attributeContext}'s: a same-origin path may stand there.)
 */
function loadsOrSends(ns: string, el: string, n: string): string | null {
  if (ns === H.NS.SVG)
    return el === "script" && (n === "href" || n === "xlink:href") ? "context-code-url" : null;
  if (ns !== H.NS.HTML) return null;
  const code =
    (el === "script" && n === "src") ||
    (el === "link" && (n === "href" || n === "imagesrcset")) ||
    ((el === "iframe" || el === "frame" || el === "embed" || el === "portal") && n === "src") ||
    (el === "object" && (n === "data" || n === "codebase" || n === "classid" || n === "archive")) ||
    (el === "applet" && (n === "code" || n === "codebase" || n === "archive")) ||
    (el === "html" && n === "manifest");
  return code ? "context-code-url" : null;
}

// ── Sections ───────────────────────────────────────────────────────────

/**
 * The offset from which the section structure can change the HTML state
 * around a tag (see the file note), or Infinity when it cannot.
 */
function sectionsUnsafeFrom(
  html: string,
  tags: readonly MustacheSpan[],
  markers: MarkerSet,
): {
  readonly from: number;
  readonly outside: readonly string[];
  /**
   * Every render ends where the values reading ends: each section keeps
   * what follows it, and every partial stands in plain content. A
   * `{{! }}` renders nothing, so it changes no render's end.
   */
  readonly endHolds: boolean;
  /** #1818 review — the sections that may render their block more than once: `[open start, close end)`. */
  readonly repeating: readonly Span[];
  /** Where the markup to show the AI starts: at or before `from` (a failing join's first section). */
  readonly shownFrom: number;
} {
  const boundary = (k: TagKind) => k !== "value";
  if (!tags.some((t) => boundary(t.kind))) {
    return {
      from: Number.POSITIVE_INFINITY,
      shownFrom: Number.POSITIVE_INFINITY,
      outside: [],
      endHolds: true,
      repeating: [],
    };
  }

  // #1818 — tags written right next to each other (`{{/r}}{{#p}}`) stand at
  // one place: their markers read as one token, so each run of them is
  // read as a unit, and its tags share the run's boundary.
  const runs = boundaryRuns(tags);
  // First reading: which runs end a name (`<li{{#a}}`, the valueless
  // `disabled{{/a}}`, an unquoted `x=1{{/a}}`), by their first tag.
  const first = markedTemplate(html, tags, markers, new Set());
  const firstPlaces = placesOf(parseBody(first.text), markers);
  const glued = new Set<number>();
  const tagNameEnd = new Set<number>();
  for (const run of new Set(runs)) {
    if (run === undefined) continue;
    const place = runPlace(firstPlaces, run);
    const ends = place ? endsName(place, runMark(run, markers)) : false;
    if (ends) glued.add(run.first);
    if (ends && place?.at === "tag-name") tagNameEnd.add(run.first);
  }
  // Second reading: a marker that ended a tag name stands apart, so the
  // element is the one a render has (`<script{{#a}} x{{/a}}>` is a script
  // either way). An attribute's name or value does not change how what
  // follows is read.
  const second = tagNameEnd.size > 0 ? markedTemplate(html, tags, markers, tagNameEnd) : first;
  const places = tagNameEnd.size > 0 ? placesOf(parseBody(second.text), markers) : firstPlaces;

  const ids = new Map<Element, number>();
  const id = (e: Element) => {
    let n = ids.get(e);
    if (n === undefined) {
      n = ids.size;
      ids.set(e, n);
    }
    return n;
  };
  const cdata = html.includes("<![CDATA[");
  const keys = new Map<Run, Boundary | null>();
  const key = (i: number): Boundary | null => {
    const run = runs[i];
    if (run === undefined) return null;
    if (!keys.has(run)) keys.set(run, runKey(run));
    return keys.get(run) ?? null;
  };
  // The boundary a run stands at, read at its first tag.
  const runKey = (run: Run): Boundary | null => {
    const place = runPlace(places, run);
    if (place === undefined) return null;
    const at = second.at[run.first] as number;
    const mark = runMark(run, markers);
    switch (place.at) {
      case "text": {
        const parent = place.parent;
        const name = parent?.tagName.toLowerCase() ?? "";
        if (name === "script" || name === "style") return null;
        if (parent?.namespaceURI === H.NS.HTML && TEXT_ONLY_ELEMENTS.has(name)) return null;
        // In foreign content a CDATA section is text too; a block could end it.
        if (place.foreign && cdata) return null;
        // A block that opens or closes a `<select>` changes how what follows is read.
        const where = `${place.foreign ? id(place.foreign) : "html"}:${place.select ? id(place.select) : "-"}`;
        return { key: `text:${where}`, glued: false, bare: false };
      }
      case "attr-value": {
        // `encoding` decides how an `<annotation-xml>`'s content is read.
        if (readingAttribute(place.element, attributeName(place.attribute))) return null;
        const loc = attributeLocation(place.element, place.attribute);
        const span = loc ? attributeValueSpan(second.text, loc.startOffset, loc.endOffset) : null;
        if (!span || (!span.quoted && span.valueStart === at)) return null;
        return {
          key: `value:${id(place.element)}:${attributeName(place.attribute)}`,
          glued: false,
          bare: false,
        };
      }
      case "attr-name": {
        // Which attributes a `<font>` or an `<annotation-xml>` has decides
        // how what follows is read: no block may add or drop one.
        if (READING_ATTRIBUTE_ELEMENTS.has(place.element.tagName.toLowerCase())) return null;
        const loc = attributeLocation(place.element, place.attribute);
        // It starts a name (after whitespace or a closing quote), or ends
        // one that has no value (`disabled{{/a}}`).
        const starts = loc?.startOffset === at;
        if (!starts && !glued.has(run.first)) return null;
        const valueless =
          loc !== undefined &&
          attributeValueSpan(second.text, loc.startOffset, loc.endOffset) === null;
        // A tag that starts a name leaves that name to what follows it. As
        // the whole name, with an `=` after it, it would hand the browser an
        // `=` where no name stands: `{{/a}}="{{v}}"` without the block reads
        // the value's words as attributes (`="x onfocus=…`).
        // Where the joins are worked out, the `=` after it is one of them
        // (`START_EQUALS`), refused from where it stands.
        const equalsName = starts && !valueless && attributeName(place.attribute) === mark;
        const bare = starts && valueless && place.element.namespaceURI === H.NS.HTML;
        return {
          key: `tag:${id(place.element)}`,
          ...(equalsName ? { equalsName } : {}),
          glued: glued.has(run.first),
          // `{{#a}}checked …`: the name it starts has no `=`, on an HTML element.
          bare,
          joins: {
            ends: glued.has(run.first)
              ? tagNameEnd.has(run.first)
                ? END_TAG_NAME
                : END_ATTRIBUTE_NAME
              : html[(tags[run.first] as MustacheSpan).start - 1] === "/"
                ? END_SLASH
                : END_FRESH,
            starts: startOfTextAfter(html, tags, run, bare),
            foreign: place.element.namespaceURI !== H.NS.HTML,
          },
        };
      }
      default:
        return null;
    }
  };

  let from = Number.POSITIVE_INFINITY;
  // Where the markup the AI is shown starts: `from`, or before it for a join.
  let shownFrom = Number.POSITIVE_INFINITY;
  let endHolds = true;
  // Where a nested module renders: a partial's place, a section's (a module list).
  const outside: string[] = [];
  const nestedAt = (tag: MustacheSpan, k: Boundary | null) => {
    if (k?.key !== "text:html:-") outside.push(tagName(html, tag));
  };
  // #1818 — the start tags where tags touch between the attributes: there
  // a section's neighbour is another section, so the joins of every render
  // are worked out for the whole attribute list (template-attribute-joins.ts)
  // instead of one section's two sides.
  const joined = new Set<string>();
  for (const run of new Set(runs)) {
    if (run === undefined) continue;
    const k = key(run.first);
    // In SVG and MathML a `/` before the tag's `>` closes the element, so
    // every section there is held to the joins too (#1818 review).
    if (k?.joins !== undefined && (run.first !== run.last || k.joins.foreign)) joined.add(k.key);
  }
  const keeps = (o: Boundary | null, c: Boundary | null, from: MustacheSpan, to: MustacheSpan) =>
    o !== null && joined.has(o.key)
      ? c?.key === o.key
      : o?.equalsName !== true && c?.equalsName !== true && sectionKeeps(html, o, c, from, to);
  // #1818 review — the engine's pairing (`section-pairs.ts`), by name. Where
  // it stops nesting, no reading matches the render: refuse from the
  // outermost crossed section on.
  const { pairs, crossedAt } = pairSections(
    tags.map((t) => ({
      role: t.kind === "open" || t.kind === "close" ? t.kind : "other",
      name: tagName(html, t),
    })),
  );
  if (crossedAt !== null && crossedAt.open !== null) {
    from = Math.min(from, (tags[crossedAt.open] as MustacheSpan).start);
    endHolds = false;
  }
  const partner = new Map<number, number>();
  for (const [o, c] of pairs) {
    partner.set(o, c);
    partner.set(c, o);
  }
  for (const [i, tag] of tags.entries()) {
    switch (tag.kind) {
      case "value":
        break;
      case "open": {
        const k = key(i);
        nestedAt(tag, k);
        if (!partner.has(i)) {
          // Never closed.
          from = Math.min(from, tag.start);
          endHolds = false;
        }
        break;
      }
      case "close": {
        const o = partner.get(i);
        // No section of its name is open: the engine renders it raw, and Mustache fails.
        if (o === undefined) {
          return { from: 0, shownFrom: 0, outside, endHolds: false, repeating: [] };
        }
        const opening = tags[o] as MustacheSpan;
        if (!keeps(key(o), key(i), opening, tag)) {
          from = Math.min(from, opening.start);
          endHolds = false;
        }
        break;
      }
      case "comment": {
        // A comment is a section with no block.
        const k = key(i);
        if (!keeps(k, k, tag, tag)) from = Math.min(from, tag.start);
        break;
      }
      case "partial": {
        const k = key(i);
        nestedAt(tag, k);
        if (k?.key !== "text:html:-") {
          // Its module's markup may end the raw text or the value it stands in.
          from = Math.min(from, tag.start);
          endHolds = false;
        }
        break;
      }
      case "delimiters":
        from = Math.min(from, tag.start);
        endHolds = false;
        break;
    }
  }
  const members = new Map<string, number[]>();
  for (const i of tags.keys()) {
    const k = key(i)?.key;
    if (k === undefined || !joined.has(k)) continue;
    const list = members.get(k);
    if (list) list.push(i);
    else members.set(k, [i]);
  }
  for (const group of members.values()) {
    const foreign = key(group[0] as number)?.joins?.foreign ?? true;
    const failing = failingJoins(joinTags(html, tags, group, runs, partner, key), { foreign });
    // A join changes the reading from where the text after it starts: the
    // values before keep theirs (a section that repeats renders some again
    // after it, `repeatedFrom`). The AI is shown the join from the first
    // section whose tag stands at it.
    for (const { index: k, from: at } of failing) {
      const run = runs[group[k] as number] as Run;
      from = Math.min(from, at);
      for (let t = run.first; t <= run.last; t += 1) {
        const other = partner.get(t);
        const at = (tags[t] as MustacheSpan).kind === "close" && other !== undefined ? other : t;
        shownFrom = Math.min(shownFrom, (tags[at] as MustacheSpan).start);
      }
      endHolds = false;
    }
  }
  const repeating: Span[] = [];
  for (const [o, c] of pairs) {
    const opening = tags[o] as MustacheSpan;
    if (!isInverted(html, opening)) {
      repeating.push({ start: opening.start, end: (tags[c] as MustacheSpan).end });
    }
  }
  return { from, shownFrom: Math.min(from, shownFrom), outside, endHolds, repeating };
}

/** A `[start, end)` range of the template. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * #1818 review — where plugin values stop being trusted when the reading
 * stops holding at `from`: from there, or from the open tag of the
 * outermost section around it that may repeat, whose next round renders
 * its block (the values before `from` included) after the markup at `from`.
 */
function repeatedFrom(from: number, repeating: readonly Span[]): number {
  let at = from;
  for (const r of repeating) if (r.start < from && from < r.end) at = Math.min(at, r.start);
  return at;
}

/** A run of `{{…}}` tags written right next to each other, none of them a value tag: `[first, last]`. */
interface Run {
  readonly first: number;
  readonly last: number;
}

/**
 * #1818 — each boundary tag's run (the same object for every tag of one
 * run); undefined for a value tag. A value tag ends a run: its marker is a
 * value's place, which the values reading checks.
 */
function boundaryRuns(tags: readonly MustacheSpan[]): (Run | undefined)[] {
  const out: (Run | undefined)[] = new Array(tags.length).fill(undefined);
  for (let i = 0; i < tags.length; ) {
    if ((tags[i] as MustacheSpan).kind === "value") {
      i += 1;
      continue;
    }
    let last = i;
    while (
      last + 1 < tags.length &&
      (tags[last + 1] as MustacheSpan).kind !== "value" &&
      (tags[last + 1] as MustacheSpan).start === (tags[last] as MustacheSpan).end
    ) {
      last += 1;
    }
    const run: Run = { first: i, last };
    for (let k = i; k <= last; k += 1) out[k] = run;
    i = last + 1;
  }
  return out;
}

/** The markers of a run's tags, as they stand in a reading: one token. */
function runMark(run: Run, markers: MarkerSet): string {
  let mark = "";
  for (let k = run.first; k <= run.last; k += 1) mark += markers.mark(k);
  return mark;
}

/** Where a run's markers stand: one place for all of them, or undefined when the reading split or lost them. */
function runPlace(places: ReadonlyMap<number, Place[]>, run: Run): Place | undefined {
  const found = places.get(run.first);
  if (found?.length !== 1) return undefined;
  const place = found[0] as Place;
  for (let k = run.first + 1; k <= run.last; k += 1) {
    const other = places.get(k);
    if (other?.length !== 1 || other[0] !== place) return undefined;
  }
  return place;
}

/**
 * #1818 — what the template text right after a run between a start tag's
 * attributes starts with (`template-attribute-joins.ts`). `bare`: the run
 * starts the name of an attribute without a value on an HTML element, so
 * name characters after it start such a name.
 */
function startOfTextAfter(
  html: string,
  tags: readonly MustacheSpan[],
  run: Run,
  bare: boolean,
): number {
  const at = (tags[run.last] as MustacheSpan).end;
  if (tags[run.last + 1]?.start === at) return START_UNKNOWN;
  let k = at;
  while (k < html.length && /[\t\n\f\r ]/.test(html[k] as string)) k += 1;
  if (html[k] === "=") {
    // `=>` gives no value: it is a name `=` of its own, or the empty value
    // of the name before it, so it is held like a name starting there, or
    // like whitespace when whitespace comes first.
    let after = k + 1;
    while (after < html.length && /[\t\n\f\r ]/.test(html[after] as string)) after += 1;
    if (html[after] !== ">") return START_EQUALS;
    return k > at ? START_FRESH : START_NAME;
  }
  // The tag's end: after a `/`, in SVG or MathML, it closes the element.
  if (html[at] === ">") return START_GREATER_THAN;
  if (at >= html.length || ENDS_NAME.test(html[at] as string)) return START_FRESH;
  return bare ? START_BARE_NAME : START_NAME;
}

/**
 * The tags of one start tag's attribute list (`members`, in order) as
 * {@link attributeJoinsHold} reads them: each run's first tag carries what
 * the text before the run ends with, its last what the text after starts
 * with; a value tag right before a run makes its end unknown.
 */
function joinTags(
  html: string,
  tags: readonly MustacheSpan[],
  members: readonly number[],
  runs: readonly (Run | undefined)[],
  partner: ReadonlyMap<number, number>,
  key: (i: number) => Boundary | null,
): JoinTag[] {
  const index = new Map(members.map((i, k) => [i, k]));
  return members.map((i) => {
    const tag = tags[i] as MustacheSpan;
    const run = runs[i] as Run;
    const joins = key(i)?.joins;
    const other = partner.get(i);
    const open = tag.kind === "open" ? tag : other !== undefined ? tags[other] : undefined;
    const valueBefore = tags[run.first - 1]?.end === (tags[run.first] as MustacheSpan).start;
    return {
      kind:
        tag.kind === "open" || tag.kind === "close" || tag.kind === "comment" ? tag.kind : "other",
      inverted: open !== undefined && isInverted(html, open),
      partner: other !== undefined ? (index.get(other) ?? -1) : -1,
      endsBefore:
        i !== run.first ? null : joins === undefined || valueBefore ? END_UNKNOWN : joins.ends,
      startsAfter: i !== run.last ? null : (joins?.starts ?? START_UNKNOWN),
      start: tag.start,
      end: tag.end,
    };
  });
}

/**
 * `html` with every tag as its marker, a space before those in `apart`;
 * `at[i]` is where tag `i`'s marker starts.
 */
function markedTemplate(
  html: string,
  tags: readonly MustacheSpan[],
  markers: MarkerSet,
  apart: ReadonlySet<number>,
): { readonly text: string; readonly at: number[] } {
  let text = "";
  const at: number[] = [];
  let from = 0;
  for (const [i, tag] of tags.entries()) {
    text += html.slice(from, tag.start);
    if (apart.has(i)) text += " ";
    at[i] = text.length;
    text += markers.mark(i);
    from = tag.end;
  }
  return { text: text + html.slice(from), at };
}

/**
 * A boundary a section tag stands at: `key` names it (a matching tag must
 * share it), `glued` when the tag ends a name, so a name character after
 * the block would continue that name, and `bare` when the tag starts the
 * name of an attribute written without `=` on an HTML element
 * (`{{#a}}checked`).
 */
interface Boundary {
  readonly key: string;
  readonly glued: boolean;
  readonly bare: boolean;
  /**
   * The tag is the whole name of an attribute with a value
   * (`{{/a}}="{{v}}"`): without the block the browser gets an `=` where no
   * name stands. Never kept by one section's look at its sides.
   */
  readonly equalsName?: true;
  /**
   * #1818 — between a start tag's attributes: what the text right before
   * the tag's run ends with (`END_*`) and what the text right after it
   * starts with (`START_*`, template-attribute-joins.ts).
   */
  readonly joins?: {
    readonly ends: number;
    readonly starts: number;
    /** The tag is an SVG or MathML element's, where a `/` before its `>` closes it. */
    readonly foreign: boolean;
  };
}

/**
 * Whether a boundary marker at `place` (first reading) ends a tag name or
 * a valueless attribute name, written right after its last character.
 */
function endsName(place: Place, mark: string): boolean {
  const name =
    place.at === "tag-name"
      ? place.element.tagName.toLowerCase()
      : place.at === "attr-name" && place.attribute.value === ""
        ? attributeName(place.attribute)
        : "";
  return name.length > mark.length && name.endsWith(mark);
}

/** What ends a name or an unquoted value: whitespace, `/` or `>`. */
const ENDS_NAME = /[\t\n\f\r />]/;

/**
 * Whether a section from boundary `open` (the open tag `from`) to `close`
 * (the close tag `to`) leaves the HTML around it as it is: both at the same
 * boundary, and no name continued across the block. A comment is a section
 * with no block (`from` is `to`).
 *
 * A block that starts with a name and ends one, between the attributes of
 * one tag (`<input {{#required}}checked disabled{{/required}}>`), joins the
 * two names when it repeats (`checked disabledchecked disabled`). That join
 * is what would move a value: `{{#l}}click="{{v}}" on{{/l}}` repeated puts
 * the second `v` in an `onclick`. It cannot happen when the block renders at
 * most once, which an inverted section always does, and it moves nothing
 * when the name the block starts has no value: the join then makes one
 * more attribute without a value, and on an HTML element (not a `<font>`,
 * whose attributes {@link READING_ATTRIBUTE_ELEMENTS} keeps out of every
 * block) no attribute without a value changes how anything after it is read.
 */
function sectionKeeps(
  html: string,
  open: Boundary | null,
  close: Boundary | null,
  from: MustacheSpan,
  to: MustacheSpan,
): boolean {
  if (open === null || close === null || open.key !== close.key) return false;
  // Inside one attribute value a block only adds characters to that value.
  if (!open.key.startsWith("tag:")) return true;
  // Without the block, what follows the close tag joins the name the open tag ended.
  if (open.glued && !ENDS_NAME.test(html[to.end] ?? "")) return false;
  // Repeated, the block's start joins the name its end ends.
  if (
    close.glued &&
    from !== to &&
    from.end !== to.start &&
    !ENDS_NAME.test(html[from.end] ?? "") &&
    !isInverted(html, from) &&
    !open.bare
  ) {
    return false;
  }
  return true;
}

/** Whether `tag` opens an inverted section (`{{^a}}`), whose block renders at most once. */
function isInverted(html: string, tag: MustacheSpan): boolean {
  return (
    tag.kind === "open" &&
    html
      .slice(tag.start + 2, tag.end)
      .trimStart()
      .startsWith("^")
  );
}

// ── URL attributes ─────────────────────────────────────────────────────

/**
 * A part of an attribute value: literal text (as written, at its section
 * depth), a value tag, or a section tag (`#`/`^` open one, `/` closes it),
 * which carries no value. Comments and partials carry none either.
 */
type Part =
  | { readonly kind: "text"; readonly text: string; readonly conditional: boolean }
  | { readonly kind: "value"; readonly start: number; readonly conditional: boolean }
  | { readonly kind: "open" }
  | { readonly kind: "close" };

/** What `tag`'s place in its URL attribute is ({@link urlPosition}). */
type UrlPosition = "whole" | "path" | "composed" | "template-scheme";

/** The index of the first tag ending after `offset` (tags are in order and do not overlap). */
function firstTagAfter(tags: readonly MustacheSpan[], offset: number): number {
  let lo = 0;
  let hi = tags.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((tags[mid] as MustacheSpan).end <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Where `tag` sits in its URL attribute's value `[value.start, value.end)`,
 * judged on the template's text as written, with only text outside sections
 * taken as always there (a section may render nothing). A `&` in that text
 * before the scheme part ends could start a character reference the
 * browser completes with the value or with text a section adds
 * (`{{x}}&#58;…`, `jav&#{{x}};…`), so it makes the URL composed: no
 * analysis of pieces can say what such a reference decodes to. (A plugin's
 * own `&` reaches a URL as `&amp;`, see `contextualPluginValue`, so the
 * value starts none.)
 *
 * - `path`: unconditional template text before it ends the scheme part
 *   (`/de/{{slug}}`, `mailto:{{x}}`); the value can only be a path, query
 *   or fragment. `afterSlash` when that text ends in `/`: a value starting
 *   with `/` would make `//host`;
 * - `template-scheme`: that text names a scheme that is no link scheme
 *   (`javascript:{{x}}`): the value would be code;
 * - `composed`: the scheme could be made of the value and other parts:
 *   text or a value before it without such an end, a `:`, a `&` or another
 *   value after it before one, a `&` before the end, or a section around
 *   it (a list section repeats it, and its entries could spell a scheme
 *   together);
 * - `whole`: the value decides the URL's scheme.
 *
 * A `srcset` holds one URL per comma; a `&` anywhere before the value in
 * its candidate could be a comma (`&#44;`) and makes it composed.
 */
function urlPosition(
  html: string,
  tags: readonly MustacheSpan[],
  name: string,
  value: { readonly start: number; readonly end: number },
  tag: MustacheSpan,
): { readonly position: UrlPosition; readonly afterSlash: boolean } {
  const parts: Part[] = [];
  let depth = 0;
  let at = value.start;
  const text = (from: number, to: number) => {
    if (to > from) parts.push({ kind: "text", text: html.slice(from, to), conditional: depth > 0 });
  };
  for (let k = firstTagAfter(tags, value.start); k < tags.length; k += 1) {
    const t = tags[k] as MustacheSpan;
    if (t.start >= value.end) break;
    text(at, t.start);
    if (t.kind === "value") parts.push({ kind: "value", start: t.start, conditional: depth > 0 });
    else if (t.kind === "close") {
      parts.push({ kind: "close" });
      depth = Math.max(0, depth - 1);
    } else if (t.kind === "open") {
      parts.push({ kind: "open" });
      depth += 1;
    }
    at = t.end;
  }
  text(at, value.end);
  const composed = { position: "composed", afterSlash: false } as const;
  const srcset = name === "srcset" || name === "imagesrcset";
  const index = parts.findIndex((p) => p.kind === "value" && p.start === tag.start);
  const self = parts[index];
  if (self === undefined || (self.kind === "value" && self.conditional)) return composed;

  // Before the value: from the last unconditional comma of a srcset on.
  let from = 0;
  if (srcset) {
    for (let k = index - 1; k >= 0; k -= 1) {
      const p = parts[k] as Part;
      if (p.kind === "text" && p.text.includes(",")) {
        if (p.conditional) return composed;
        from = k;
        break;
      }
    }
  }
  let prefix = "";
  // The same without the text sections add: what a render without them has.
  let always = "";
  for (const [k, p] of parts.slice(from, index).entries()) {
    if (p.kind === "value") return composed;
    // A section tag renders only its own block, whose text counts below.
    if (p.kind !== "text") continue;
    const t = srcset && k === 0 ? p.text.slice(p.text.lastIndexOf(",") + 1) : p.text;
    if (p.conditional && !/[:/?#]/.test(prefix)) {
      if (t.trim() !== "") return composed;
      continue;
    }
    prefix += t;
    if (!p.conditional) always += t;
  }
  const end = prefix.search(/[:/?#]/);
  if (prefix.slice(0, srcset || end === -1 ? prefix.length : end).includes("&")) return composed;
  if (end !== -1) {
    // With or without a section's text, the value may follow a `/`.
    const afterSlash = /[/\\]$/.test(prefix) || /[/\\]$/.test(always);
    if (prefix[end] !== ":") return { position: "path", afterSlash };
    const scheme = prefix
      .slice(0, end)
      .replace(/[\t\n\r]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser strips them.
      .replace(/^[\u0000- ]+/, "");
    return isLinkScheme(scheme)
      ? { position: "path", afterSlash }
      : { position: "template-scheme", afterSlash: false };
  }
  if (prefix.trim() !== "") return composed;

  // After the value: up to the first unconditional end of the scheme part.
  const ends = srcset ? /[/?#,\s]/ : /[/?#]/;
  for (const p of parts.slice(index + 1)) {
    if (p.kind === "open" || p.kind === "close") continue;
    if (p.kind === "value") return composed;
    const stop = p.conditional ? -1 : p.text.search(ends);
    const head = stop === -1 ? p.text : p.text.slice(0, stop);
    if (/[:&]/.test(head)) return composed;
    if (stop !== -1) return { position: "whole", afterSlash: false };
  }
  return { position: "whole", afterSlash: false };
}
