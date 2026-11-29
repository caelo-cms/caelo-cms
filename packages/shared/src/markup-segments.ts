// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — the text of a piece of markup a translator translates, apart
 * from the markup it sits in.
 *
 * A translation of rich text or an inline graphic changes words, never
 * markup: sending the markup through a language model costs tokens and
 * lets it break or drop a tag, an SVG path or an attribute. So a
 * translation call sees only the SEGMENTS of a value — each run of text
 * and each human-readable attribute (`alt`, `title`, `aria-label`,
 * `aria-description`, `placeholder`), with an id and the element it sits
 * in — and the value is rebuilt from its own markup with the translated
 * text ({@link rebuildMarkup}). Inside SVG only what a reader meets is
 * text: the content of `<title>`, `<desc>`, `<text>`, `<tspan>`,
 * `<textPath>` and `aria-label`; MathML is notation, only its
 * `aria-label` is a segment. The content of raw-text elements (`<script>`,
 * `<style>`, `<noscript>`, …) never is.
 *
 * Everything that is not a segment is copied byte for byte: tags, the
 * other attributes, SVG geometry, comments, character references outside
 * the segments, and the whitespace around a segment. That remainder is the
 * value's SKELETON ({@link markupSkeleton}). Two values with the same
 * skeleton differ only in their text, which is what a translation is; the
 * list resolver uses that to let a translated overlay keep the markup of
 * the core value at its address ({@link onSourceMarkup}).
 *
 * Read like {@link htmlTokens} with `textElements`: parse5's tokenizer,
 * switched into raw text / RCDATA after the elements a browser's tree
 * builder switches it for, foreign content tracked with its HTML
 * integration points and breakout tags — so what this calls text is what
 * a browser reads as text. The translated text is never parsed: it is
 * escaped for its place, so a `<` in an answer stays a `<` on the page.
 */

import { type Token, Tokenizer, TokenizerMode } from "parse5";
import {
  escapePluginText,
  escapeUnquotedPluginText,
  richtextProblem,
} from "./lists/plugin-values.js";

/** One piece of text a translator sees. */
export interface MarkupSegment {
  /** `t1`, `t2`, … in source order; stable for one value. */
  readonly id: string;
  /** The text as a reader reads it: character references decoded, surrounding whitespace left out. */
  readonly text: string;
  /** Where it sits, for the translator: `text in p > strong`, `alt of img`, `aria-label of svg`. */
  readonly context: string;
}

/** A part of a segmented value: source bytes, or a segment's place. Opaque to callers. */
export type SegmentedPart =
  | { readonly kind: "raw"; readonly source: string }
  | {
      readonly kind: "segment";
      readonly id: string;
      /** `text` (element content) or an attribute value with its quote (`""` = unquoted). */
      readonly place: "text" | { readonly quote: '"' | "'" | "" };
      /** The segment as written, kept when its text is answered unchanged. */
      readonly source: string;
      /** The decoded text, as {@link MarkupSegment.text}. */
      readonly text: string;
    };

/** A value split into its skeleton and its segments. */
export interface SegmentedMarkup {
  readonly segments: readonly MarkupSegment[];
  readonly parts: readonly SegmentedPart[];
}

/** Human-readable attributes of HTML elements. */
const TEXT_ATTRIBUTES: ReadonlySet<string> = new Set([
  "alt",
  "title",
  "aria-label",
  "aria-description",
  "placeholder",
]);

/** SVG elements whose content a reader reads. */
const SVG_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  "title",
  "desc",
  "text",
  "tspan",
  "textpath",
]);

/** HTML elements without content: never on the element stack. */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

type TokenizerState = (typeof TokenizerMode)[keyof typeof TokenizerMode];

/** How a tree builder switches the tokenizer after an HTML start tag (as `html-tokens.ts`). */
const TEXT_STATES: Readonly<Record<string, TokenizerState>> = {
  title: TokenizerMode.RCDATA,
  textarea: TokenizerMode.RCDATA,
  style: TokenizerMode.RAWTEXT,
  xmp: TokenizerMode.RAWTEXT,
  iframe: TokenizerMode.RAWTEXT,
  noembed: TokenizerMode.RAWTEXT,
  noframes: TokenizerMode.RAWTEXT,
  // Scripting on, as in a browser.
  noscript: TokenizerMode.RAWTEXT,
  script: TokenizerMode.SCRIPT_DATA,
  plaintext: TokenizerMode.PLAINTEXT,
};

/** SVG and MathML elements whose content is HTML again (the HTML standard's integration points). */
const INTEGRATION_POINTS: ReadonlySet<string> = new Set([
  "foreignobject",
  "desc",
  "title",
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "annotation-xml",
]);

/** HTML start tags that end SVG and MathML content around them. */
const FOREIGN_BREAKOUT: ReadonlySet<string> = new Set([
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "strike",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var",
]);

function breaksOutOfForeign(t: Token.TagToken): boolean {
  if (FOREIGN_BREAKOUT.has(t.tagName)) return true;
  return t.tagName === "font" && t.attrs.some((a) => ["color", "face", "size"].includes(a.name));
}

/** HTML whitespace, as the standard defines it (a segment's surroundings). */
const LEADING_SPACE = /^[\t\n\f\r ]*/;
const TRAILING_SPACE = /[\t\n\f\r ]*$/;

/** A segment found while reading, before ids are given. */
interface Found {
  readonly start: number;
  readonly end: number;
  readonly place: "text" | { readonly quote: '"' | "'" | "" };
  readonly text: string;
  readonly context: string;
}

/**
 * The decoded text of a run of element content, as the tokenizer reads
 * RCDATA (character references decoded, `<` is text): a run's raw bytes
 * hold no tag, so this is exactly what the run's tokens said.
 */
function decodedText(raw: string): string {
  let out = "";
  const take = (t: Token.CharacterToken) => {
    out += t.chars;
  };
  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: false },
    {
      onStartTag() {},
      onEndTag() {},
      onComment() {},
      onDoctype() {},
      onCharacter: take,
      onNullCharacter: take,
      onWhitespaceCharacter: take,
      onEof() {},
    },
  );
  tokenizer.state = TokenizerMode.RCDATA;
  tokenizer.write(raw, true);
  return out;
}

/** The segments of `html`, in source order. */
function findSegments(html: string): Found[] {
  const found: Found[] = [];
  // The SVG / MathML elements open around the current token, and which of
  // them are HTML integration points.
  const foreign: { readonly name: string; readonly html: boolean }[] = [];
  const inHtml = () =>
    foreign.length === 0 || (foreign[foreign.length - 1] as { html: boolean }).html;
  const inMath = () => foreign.some((f) => f.name === "math");
  // Open elements, for the translator's context only.
  const open: string[] = [];
  // A raw-text element whose content is being read (never a segment).
  let rawText: string | null = null;
  // The text run being read: [start, end) of its source.
  let runStart = -1;
  let runEnd = -1;

  const where = () => open.slice(-3).join(" > ");

  /** Whether element content read now is text a reader reads. */
  const textIsSegment = (): boolean => {
    if (rawText !== null) return false;
    if (inMath()) return false;
    const top = foreign[foreign.length - 1];
    if (top === undefined) return true;
    // Inside SVG: its text elements, and an integration point's HTML
    // (`<title>`, `<desc>`, a `<foreignObject>`'s content).
    return top.html || SVG_TEXT_ELEMENTS.has(top.name);
  };

  const flushRun = () => {
    if (runStart < 0) return;
    const start = runStart;
    const end = runEnd;
    runStart = -1;
    runEnd = -1;
    if (!textIsSegment()) return;
    const raw = html.slice(start, end);
    const lead = (LEADING_SPACE.exec(raw)?.[0] ?? "").length;
    if (lead === raw.length) return;
    const trail = (TRAILING_SPACE.exec(raw)?.[0] ?? "").length;
    const coreStart = start + lead;
    const coreEnd = end - trail;
    const text = decodedText(html.slice(coreStart, coreEnd));
    if (text.trim().length === 0) return;
    found.push({
      start: coreStart,
      end: coreEnd,
      place: "text",
      text,
      context: open.length > 0 ? `text in ${where()}` : "text",
    });
  };

  const chars = (t: Token.CharacterToken) => {
    const loc = t.location;
    if (!loc) return;
    if (runStart < 0) runStart = loc.startOffset;
    runEnd = loc.endOffset;
  };

  /** The attribute segments of a start tag, read as an HTML or a foreign element. */
  const attributes = (t: Token.TagToken, foreignElement: boolean) => {
    for (const a of t.attrs) {
      const isText = foreignElement
        ? a.name === "aria-label"
        : TEXT_ATTRIBUTES.has(a.name) && !inMath();
      if (!isText || a.value.trim().length === 0) continue;
      const at = t.location?.attrs?.[a.name];
      if (!at) continue;
      const written = html.slice(at.startOffset, at.endOffset);
      // `name`, optional whitespace, `=`, optional whitespace, then the value.
      const eq = /^[\t\n\f\r ]*=[\t\n\f\r ]*/.exec(written.slice(a.name.length));
      if (!eq) continue;
      let valueStart = at.startOffset + a.name.length + eq[0].length;
      let valueEnd = at.endOffset;
      const q = html[valueStart];
      const quote: '"' | "'" | "" = q === '"' || q === "'" ? q : "";
      if (quote !== "") {
        valueStart += 1;
        // An unterminated quote has no closing character to leave out.
        if (valueEnd > valueStart && html[valueEnd - 1] === quote) valueEnd -= 1;
      }
      // The whitespace around the text stays in the skeleton, as for element content.
      const raw = html.slice(valueStart, valueEnd);
      const lead = (LEADING_SPACE.exec(raw)?.[0] ?? "").length;
      if (lead === raw.length) continue;
      const trail = (TRAILING_SPACE.exec(raw)?.[0] ?? "").length;
      found.push({
        start: valueStart + lead,
        end: valueEnd - trail,
        place: { quote },
        text: a.value.trim(),
        context: `${a.name} of ${t.tagName}`,
      });
    }
  };

  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: true },
    {
      onStartTag(t) {
        flushRun();
        if (!inHtml() && breaksOutOfForeign(t)) {
          while (foreign.length > 0 && !inHtml()) foreign.pop();
        }
        const foreignElement = !inHtml() || t.tagName === "svg" || t.tagName === "math";
        attributes(t, foreignElement);
        if (inHtml()) {
          const textState = TEXT_STATES[t.tagName];
          if (textState !== undefined) {
            tokenizer.state = textState;
            if (textState !== TokenizerMode.RCDATA) rawText = t.tagName;
          } else if ((t.tagName === "svg" || t.tagName === "math") && !t.selfClosing) {
            foreign.push({ name: t.tagName, html: false });
          }
        } else if (!t.selfClosing) {
          foreign.push({ name: t.tagName, html: INTEGRATION_POINTS.has(t.tagName) });
        }
        const isVoid = !foreignElement && VOID_ELEMENTS.has(t.tagName);
        if (!isVoid && !(foreignElement && t.selfClosing)) open.push(t.tagName);
      },
      onEndTag(t) {
        flushRun();
        if (rawText === t.tagName) rawText = null;
        if (foreign[foreign.length - 1]?.name === t.tagName) foreign.pop();
        const at = open.lastIndexOf(t.tagName);
        if (at !== -1) open.length = at;
      },
      onComment() {
        flushRun();
      },
      onDoctype() {
        flushRun();
      },
      onCharacter: chars,
      onNullCharacter: chars,
      onWhitespaceCharacter: chars,
      onEof() {
        flushRun();
      },
    },
  );
  tokenizer.write(html, true);
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Split `html` into its segments and its skeleton. A value without
 * markup is one text segment; one without text has none (nothing to
 * translate: the value is its own translation).
 */
export function segmentMarkup(html: string): SegmentedMarkup {
  const found = findSegments(html);
  const parts: SegmentedPart[] = [];
  const segments: MarkupSegment[] = [];
  let at = 0;
  found.forEach((f, i) => {
    const id = `t${i + 1}`;
    if (f.start > at) parts.push({ kind: "raw", source: html.slice(at, f.start) });
    parts.push({
      kind: "segment",
      id,
      place: f.place,
      source: html.slice(f.start, f.end),
      text: f.text,
    });
    segments.push({ id, text: f.text, context: f.context });
    at = f.end;
  });
  if (at < html.length) parts.push({ kind: "raw", source: html.slice(at) });
  return { segments, parts };
}

/**
 * Why `texts` is no answer for `seg`, or null when it is: every segment id
 * answered once, no id `seg` does not have, no segment answered empty.
 */
export function segmentAnswerProblem(
  seg: SegmentedMarkup,
  texts: Readonly<Record<string, string>>,
): string | null {
  const ids = new Set(seg.segments.map((s) => s.id));
  const unknown = Object.keys(texts).filter((k) => !ids.has(k));
  const missing = seg.segments.filter((s) => !Object.hasOwn(texts, s.id)).map((s) => s.id);
  const empty = seg.segments
    .filter((s) => Object.hasOwn(texts, s.id) && (texts[s.id] ?? "").trim().length === 0)
    .map((s) => s.id);
  const problems: string[] = [];
  if (unknown.length > 0) {
    problems.push(
      `segment id${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not offered (offered: ${[...ids].join(", ") || "none"})`,
    );
  }
  if (missing.length > 0) {
    problems.push(
      `segment${missing.length === 1 ? "" : "s"} ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not answered — a text is answered whole: every one of its segment ids`,
    );
  }
  if (empty.length > 0) {
    problems.push(
      `segment${empty.length === 1 ? "" : "s"} ${empty.join(", ")} ${empty.length === 1 ? "is" : "are"} empty — translate it, or repeat the source text when it stays as it is`,
    );
  }
  return problems.length === 0 ? null : problems.join("; ");
}

/** A segment's new text as it may stand in its place, never parsed as markup. */
function escapedFor(part: Extract<SegmentedPart, { kind: "segment" }>, text: string): string {
  if (text === part.text) return part.source;
  const t = text.trim();
  if (t === part.text.trim()) return part.source;
  if (part.place === "text" || part.place.quote !== "") return escapePluginText(t);
  return escapeUnquotedPluginText(t);
}

/**
 * `seg`'s value with each segment's text replaced by `texts[id]`: the
 * skeleton byte for byte, each new text escaped for its place (an
 * unchanged one keeps its bytes, so answering every text unchanged gives
 * the source back exactly).
 *
 * @throws when `texts` is no answer for `seg` ({@link segmentAnswerProblem}).
 */
export function rebuildMarkup(
  seg: SegmentedMarkup,
  texts: Readonly<Record<string, string>>,
): string {
  const problem = segmentAnswerProblem(seg, texts);
  if (problem !== null) throw new Error(`translation answer refused: ${problem}`);
  return seg.parts
    .map((p) => (p.kind === "raw" ? p.source : escapedFor(p, texts[p.id] as string)))
    .join("");
}

/** The skeleton of a segmented value as one comparable string. */
function skeletonOf(seg: SegmentedMarkup): string {
  return JSON.stringify(
    seg.parts.map((p) =>
      p.kind === "raw" ? p.source : p.place === "text" ? { s: "text" } : { s: p.place.quote },
    ),
  );
}

/**
 * Everything of `html` but its segment texts, as one string: two values
 * with equal skeletons differ only in text a reader reads.
 */
export function markupSkeleton(html: string): string {
  return skeletonOf(segmentMarkup(html));
}

/**
 * `value`'s segment texts on `source`'s markup, each escaped for its
 * place by this function (never `value`'s own bytes), or null when the two
 * skeletons differ in any byte, segment count, place or quote.
 */
export function onSourceMarkup(source: string, value: string): string | null {
  const s = segmentMarkup(source);
  const v = segmentMarkup(value);
  if (skeletonOf(s) !== skeletonOf(v)) return null;
  const texts: Record<string, string> = {};
  v.segments.forEach((seg, i) => {
    texts[(s.segments[i] as MarkupSegment).id] = seg.text;
  });
  return s.parts
    .map((p) => (p.kind === "raw" ? p.source : escapedFor(p, texts[p.id] as string)))
    .join("");
}

/**
 * Why `value` may not stand as a translation of `source`, or null when it
 * may: it is prose (the richtext rule every plugin value meets), or it
 * keeps `source`'s markup and changes only text. Otherwise the prose
 * rule's name (`element-svg`, `attribute-onload`, …).
 */
export function translationMarkupProblem(source: string, value: string): string | null {
  const problem = richtextProblem(value);
  if (problem === null) return null;
  return onSourceMarkup(source, value) === null ? problem : null;
}
