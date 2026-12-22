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
 * `aria-label` is a segment. Nothing inside `<script>`, `<style>`,
 * `<noscript>`, a `<template>` or another raw-text element ever is.
 *
 * Read from the TREE a browser builds (parse5 `parseFragment` as a
 * `<body>`'s content, scripting on, with source locations), not from the
 * tokens: what counts as text is what the tree holds as a Text node, so
 * an SVG left open before a `<script>`, a breakout tag, an end tag the
 * tree builder ignores or a CDATA section can never make script source
 * look like text (#1821 review). A Text node is a segment only when its
 * source bytes read back as exactly its text (a node the tree builder
 * merged across markup, or one with dropped characters, is none), an
 * attribute only when the element is in the tree and its written value
 * reads back as its value, and either only where the token reading agrees
 * it is no raw text: parse5 drops a `<style>` inside a `<select>` and keeps
 * its CSS as text, Chromium's customizable select keeps the element (round
 * 2 of the #1821 review), so text right in a `<select>` is none either.
 *
 * Everything that is not a segment is copied byte for byte: tags, the
 * other attributes, SVG geometry, comments, character references outside
 * the segments, and the whitespace around a segment. A translated text is
 * never parsed: it is escaped for its place, so a `<` in an answer stays a
 * `<` on the page. {@link onSourceMarkup} lets a plugin's translated value
 * keep the markup of the core value at its address: only the core value's
 * bytes reach the page, with the plugin's texts escaped in its segments.
 */

import {
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  html as H,
  parseFragment,
  type Token,
  Tokenizer,
  TokenizerMode,
} from "parse5";
import { htmlTokens } from "./html-tokens.js";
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

/** Elements whose content a reader never reads as text (raw text, inert or code). */
const NO_TEXT_ANCESTORS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
  "template",
]);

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

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** `html` as a `<body>`'s content, read the way a browser with scripting on reads it. */
function parseBody(html: string): DefaultTreeAdapterTypes.DocumentFragment {
  const body = defaultTreeAdapter.createElement("body", H.NS.HTML, []);
  return parseFragment(body, html, { scriptingEnabled: true, sourceCodeLocationInfo: true });
}

/** The value of the attribute written as `written` (`name="…"`), as a browser reads it; null when unreadable. */
function writtenAttributeValue(name: string, written: string): string | null {
  const el = parseBody(`<b ${written}>`).childNodes[0];
  if (!el || !("attrs" in el)) return null;
  const attrs = el.attrs.filter((a) => a.name === name);
  return attrs.length === 1 ? (attrs[0] as { value: string }).value : null;
}

/** The segments of `html`, in source order (see the file header). */
function findSegments(html: string): Found[] {
  const found: Found[] = [];
  const isElement = (n: Node): n is Element => "tagName" in n;

  const textOf = (node: DefaultTreeAdapterTypes.TextNode, path: readonly string[]) => {
    const loc = node.sourceCodeLocation;
    if (!loc) return;
    const raw = html.slice(loc.startOffset, loc.endOffset);
    // The tree builder joins text across markup it moves (a table's
    // foster parenting) and drops some characters: only a node whose
    // bytes are exactly its text is a place a translation may fill.
    if (decodedText(raw) !== node.value) return;
    const lead = (LEADING_SPACE.exec(raw)?.[0] ?? "").length;
    if (lead === raw.length) return;
    const trail = (TRAILING_SPACE.exec(raw)?.[0] ?? "").length;
    const start = loc.startOffset + lead;
    const end = loc.endOffset - trail;
    const text = decodedText(html.slice(start, end));
    if (text.trim().length === 0) return;
    found.push({
      start,
      end,
      place: "text",
      text,
      context: path.length > 0 ? `text in ${path.slice(-3).join(" > ")}` : "text",
    });
  };

  const attributesOf = (el: Element) => {
    const foreign = el.namespaceURI !== H.NS.HTML;
    const locs = el.sourceCodeLocation?.attrs;
    if (!locs) return;
    for (const a of el.attrs) {
      const isText = foreign ? a.name === "aria-label" : TEXT_ATTRIBUTES.has(a.name);
      if (!isText || a.value.trim().length === 0) continue;
      const at = locs[a.name];
      if (!at) continue;
      const written = html.slice(at.startOffset, at.endOffset);
      // A repeated attribute: the tree keeps the first, the location may
      // name another; only a written value that reads back as the
      // element's is a place a translation may fill.
      if (writtenAttributeValue(a.name, written) !== a.value) continue;
      // `name`, optional whitespace, `=`, optional whitespace, then the value.
      const eq = /^[\t\n\f\r ]*=[\t\n\f\r ]*/.exec(written.slice(a.name.length));
      if (!eq) continue;
      let valueStart = at.startOffset + a.name.length + eq[0].length;
      let valueEnd = at.endOffset;
      const q = html[valueStart];
      const quote: '"' | "'" | "" = q === '"' || q === "'" ? q : "";
      if (quote !== "") {
        valueStart += 1;
        if (valueEnd > valueStart && html[valueEnd - 1] === quote) valueEnd -= 1;
        else continue;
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
        context: `${a.name} of ${el.tagName.toLowerCase()}`,
      });
    }
  };

  // Depth-first without recursion: deep markup cannot run out of stack.
  const stack: { node: Node; path: readonly string[]; inMath: boolean }[] = [];
  const frag = parseBody(html);
  for (let i = frag.childNodes.length - 1; i >= 0; i -= 1) {
    stack.push({ node: frag.childNodes[i] as Node, path: [], inMath: false });
  }
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { node, path, inMath } = next;
    if (node.nodeName === "#text") {
      const parent = node.parentNode;
      if (!parent || !isElement(parent)) {
        textOf(node as DefaultTreeAdapterTypes.TextNode, path);
        continue;
      }
      if (parent.namespaceURI === H.NS.HTML) {
        // Text right in a <select> is what a tree builder leaves of
        // elements it dropped there (#1821 review); an option's is text.
        if (parent.tagName === "select") continue;
        textOf(node as DefaultTreeAdapterTypes.TextNode, path);
      } else if (
        parent.namespaceURI === H.NS.SVG &&
        SVG_TEXT_ELEMENTS.has(parent.tagName.toLowerCase())
      ) {
        textOf(node as DefaultTreeAdapterTypes.TextNode, path);
      }
      continue;
    }
    if (!isElement(node)) continue;
    const name = node.tagName.toLowerCase();
    // No text and no attribute below these is read as text by a reader.
    if (NO_TEXT_ANCESTORS.has(name)) continue;
    const math = inMath || node.namespaceURI === H.NS.MATHML;
    attributesOf(node);
    const childPath = [...path, name];
    for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
      const child = node.childNodes[i] as Node;
      // MathML is notation: its own text is no segment (HTML inside it is).
      if (math && child.nodeName === "#text" && node.namespaceURI === H.NS.MATHML) continue;
      stack.push({ node: child, path: childPath, inMath: math });
    }
  }
  // Source order; a place that would overlap an earlier one is dropped,
  // and so is one the token reading puts in raw text (#1821 review: parse5
  // drops a `<style>` inside a `<select>` and keeps its CSS as text, while
  // Chromium's customizable select keeps the style element) — a text is a
  // text only where both readings agree.
  const raw = rawTextRanges(html);
  found.sort((a, b) => a.start - b.start);
  const out: Found[] = [];
  for (const f of found) {
    const last = out[out.length - 1];
    if (last && f.start < last.end) continue;
    if (raw.some(([from, to]) => f.start < to && from < f.end)) continue;
    out.push(f);
  }
  return out;
}

/** Elements whose content the tokenizer reads as raw text (never markup, never a reader's text). */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
]);

/** The source ranges `[from, to)` the token reading holds as raw-text element content. */
function rawTextRanges(html: string): [number, number][] {
  const tokens = htmlTokens(html, { textElements: true });
  const ranges: [number, number][] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t?.kind !== "start" || !RAW_TEXT_ELEMENTS.has(t.name) || t.selfClosing) continue;
    const next = tokens.slice(i + 1).find((x) => x.kind !== "text");
    ranges.push([t.end, next && "start" in next ? next.start : html.length]);
  }
  return ranges;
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
  // In element content only `&` and `<` start markup: the stored value
  // stays as written otherwise (#1821 review: no `&#39;` in a page's text).
  if (part.place === "text")
    return t.replaceAll("\u0000", "\ufffd").replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  if (part.place.quote !== "") return escapePluginText(t);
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

/** The places of a segmented value: count, order, text or attribute, the quote. */
function placesOf(seg: SegmentedMarkup): string {
  return JSON.stringify(
    seg.parts.flatMap((p) =>
      p.kind === "raw" ? [] : [p.place === "text" ? "text" : `attr${p.place.quote}`],
    ),
  );
}

/**
 * Whether `html` holds markup that runs or styles anything: a `<script>`
 * or `<style>` (any namespace), or an `on*` attribute — read by its
 * tokens, so a tag a tree builder would drop counts too. A core value with
 * such markup is never a frame for a plugin's text ({@link onSourceMarkup}),
 * and a translation leaves it untouched (the plugin offers none of it).
 */
export function carriesActiveMarkup(html: string): boolean {
  for (const t of htmlTokens(html, { textElements: true })) {
    if (t.kind !== "start") continue;
    if (t.name === "script" || t.name === "style") return true;
    if (t.attrs.some((a) => a.name.toLowerCase().startsWith("on"))) return true;
  }
  return false;
}

/**
 * `value`'s segment texts on `source`'s markup, each escaped for its place
 * by this function (never `value`'s own bytes), or null when they do not
 * fit: another number of segments, another order of text and attribute
 * places, another quote — or a source with markup that runs anything
 * (`<script>`, `<style>`, `on*`). Only the source's bytes reach the page,
 * so a source whose markup changed since the translation (an SVG path, a
 * class) still frames the translated texts, in the source's new markup;
 * the translation is stale and redone by its plugin, never refused for it.
 */
export function onSourceMarkup(source: string, value: string): string | null {
  if (carriesActiveMarkup(source)) return null;
  const s = segmentMarkup(source);
  const v = segmentMarkup(value);
  if (s.segments.length === 0 || placesOf(s) !== placesOf(v)) return null;
  const texts: Record<string, string> = {};
  v.segments.forEach((seg, i) => {
    texts[(s.segments[i] as MarkupSegment).id] = seg.text;
  });
  return s.parts
    .map((p) => (p.kind === "raw" ? p.source : escapedFor(p, texts[p.id] as string)))
    .join("");
}

/**
 * The value to keep as a translation of `source`: `value` itself when it
 * is prose (the richtext rule every plugin value meets), else `value`'s
 * texts on `source`'s markup ({@link onSourceMarkup}), or null when it is
 * neither — then its markup is its own.
 */
export function translationOnSource(source: string, value: string): string | null {
  if (richtextProblem(value) === null) return value;
  return onSourceMarkup(source, value);
}

/**
 * Why `value` may not stand as a translation of `source`, or null when it
 * may ({@link translationOnSource}): the prose rule's name otherwise
 * (`element-svg`, `attribute-onload`, …).
 */
export function translationMarkupProblem(source: string, value: string): string | null {
  const problem = richtextProblem(value);
  if (problem === null) return null;
  return onSourceMarkup(source, value) === null ? problem : null;
}
