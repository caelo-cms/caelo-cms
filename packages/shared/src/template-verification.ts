// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 (docs/dev/external-plugin-brokers.md §4.5) — every plugin value is
 * checked where it lands in the rendered HTML, not only where the static
 * reading of the module template (`template-contexts.ts`) says it lands.
 *
 * The reading and the engine are different programs: the engine renders
 * sections first (`template-sections.ts`) and then hands the rest to
 * Mustache, the reading parses the template with every section rendered
 * once. Every difference between the two is a place where a plugin's value
 * would be escaped for one context and land in another: a section tag inside
 * a `{{! comment }}` or a `{{{triple}}}`, a repeated block that leaves an
 * element open, an undeclared section rendered raw inside a tag, an empty
 * core value before a foreign element's `/>` (#1822 A–D). This check closes
 * that class without naming its spellings.
 *
 * The engine renders each module once, and puts every plugin value into it
 * as a sentinel the final pass replaces (`template-engine.ts`). That pass
 * runs twice: once with the escaped values (the page's HTML) and once with a
 * mark in place of each value, a word of lowercase letters and digits that
 * no context reads specially (`renderedMarks`). Everything else is the same
 * text, so the second output is built exactly like the first. It is parsed
 * here as a `<body>`'s content by parse5, an implementation of the HTML
 * standard's tokenizer and tree construction (foreign content, the
 * scripting flag on), and each mark must be found exactly once, in the place
 * the reading gave its value:
 *
 * - the same {@link ValuePlace}: the same kind of text (element content, the
 *   text of a `<textarea>` or `<title>`, SVG, MathML, a `<select>`), a
 *   comment, or the value of the same attribute of the same element,
 *   quoted the same way;
 * - the same context there, worked out from the rendered HTML with the
 *   reading's own rules (`textContext`, `attributeClass`): a URL's position
 *   from the rendered value before and after the mark, at most as loose as
 *   the one the value was checked for (`whole` holds the scheme to the link
 *   rule, `path` only the characters), and a form's target only as the
 *   whole value.
 *
 * A mark found nowhere, twice, after markup that parse5 and browsers read
 * differently (inside a `<select>`), or anywhere else refuses that value
 * with `context-rendered-<where it landed>`. A nested module whose partial
 * the reading placed in plain content gets a mark in front of its HTML, which
 * must land in plain content too; otherwise its plugin values are refused
 * (`context-rendered-nested`). The check never changes how a value is
 * escaped, only whether it renders, and a check that fails to run refuses
 * every value it was asked about (`context-rendered-unreadable`): never an
 * accepted value it could not verify (CLAUDE.md §2).
 *
 * The rendered mark stands for the value, not for its text. A `richtext`
 * value in element content is markup in the page and a word here; the prose
 * rules it passed (`richtextProblem`) leave the tokenizer in element
 * content and open no raw text, SVG, MathML or `<select>`, so the marks after
 * it land where its markup leaves them. A value that renders empty gets no
 * mark: it adds nothing to the page, and both outputs then have nothing
 * there. Internal links (`caelo:page/<id>`) are resolved in the page's HTML
 * only: a reference and the URL it resolves to are both plain URL text.
 */

import { defaultTreeAdapter, html as H, parseFragment } from "parse5";
import {
  isLinkScheme,
  type PlaceholderContext,
  pluginValueRefusedMarker,
} from "./lists/plugin-values.js";
import {
  attributeClass,
  attributeLocation,
  attributeName,
  attributeValueSpan,
  isPlainContent,
  type Place,
  parseBody,
  placeholderContexts,
  placesOf,
  selectDivergence,
  textContext,
  type ValuePlace,
  valuePlaceOf,
} from "./template-contexts.js";
import type { PlacedPluginValue } from "./template-sections.js";

/** The prefix of every rule the verification refuses a value with: a `context-*` rule, about the module's markup. */
export const RENDERED_RULE_PREFIX = "context-rendered-";

/** A nested module whose partial does not land in plain content: every plugin value in it is refused with this. */
export const RENDERED_NESTED_RULE = `${RENDERED_RULE_PREFIX}nested`;

/** The verification could not run: every value it was asked about is refused with this. */
export const RENDERED_UNREADABLE_RULE = `${RENDERED_RULE_PREFIX}unreadable`;

/** What one mark of the verification text stands for. */
export type RenderedCheck =
  | {
      readonly kind: "value";
      /** The context the value was escaped for (the reading's). */
      readonly context: PlaceholderContext;
      /** Where the reading put its tag; undefined when it put it in no single place. */
      readonly expected: ValuePlace | undefined;
    }
  /** The start of a nested module's HTML, placed where the reading saw plain content. */
  | { readonly kind: "partial" };

/** The marks of one render: `mark(i)` stands for check `i`. */
export interface RenderedMarks {
  mark(i: number): string;
  /** The check numbers of the marks in `text`, in order. */
  find(text: string): number[];
}

/**
 * Marks for one render: `q`, 96 random bits written as letters `a`–`p` (one
 * per four bits), the check's number and `z`. Lowercase letters and digits
 * only, so they read alike in text, an attribute value (quoted or not), a
 * comment and a name (which parse5 lowercases), and none of their
 * characters ends or starts anything. The bits are drawn per render, so no
 * value or template can hold a mark.
 */
export function renderedMarks(): RenderedMarks {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  let prefix = "q";
  for (const b of bytes) {
    prefix += String.fromCharCode(97 + (b >> 4), 97 + (b & 15));
  }
  const re = new RegExp(`${prefix}(\\d+)z`, "g");
  return {
    mark: (i) => `${prefix}${i}z`,
    find: (text) =>
      text.includes(prefix) ? [...text.matchAll(re)].map((m) => Number(m[1] as string)) : [],
  };
}

/** What the verification found. */
export interface RenderedVerification {
  /** Per value check (by number), the rule it is refused with; a value not named here may render. */
  readonly refused: ReadonlyMap<number, string>;
  /** The partial checks (by number) whose nested module does not land in plain content. */
  readonly outside: ReadonlySet<number>;
  /** The rendered HTML ends in plain HTML content (see `isPlainContent`). */
  readonly endsInContent: boolean;
}

/**
 * Check where each mark of `text` (the render with a mark for every value
 * and in front of every nested module of `checks`) lands. Never throws: a
 * verification that cannot run refuses every value and places every nested
 * module outside content.
 */
export function verifyRenderedPlaces(
  text: string,
  checks: readonly RenderedCheck[],
  marks: RenderedMarks,
): RenderedVerification {
  try {
    return verify(text, checks, marks);
  } catch {
    const refused = new Map<number, string>();
    const outside = new Set<number>();
    for (const [i, check] of checks.entries()) {
      if (check.kind === "value") refused.set(i, RENDERED_UNREADABLE_RULE);
      else outside.add(i);
    }
    return { refused, outside, endsInContent: false };
  }
}

function verify(
  html: string,
  checks: readonly RenderedCheck[],
  marks: RenderedMarks,
): RenderedVerification {
  const end = checks.length;
  const text = `${html}${marks.mark(end)}`;
  const root = parseBody(text);
  const places = placesOf(root, marks);
  // parse5 drops markup inside a `<select>` that browsers keep: from there
  // on its tree is not the browser's, so no mark after it is verified.
  const divergence = selectDivergence(root, text);
  const refused = new Map<number, string>();
  const outside = new Set<number>();
  for (const [i, check] of checks.entries()) {
    const found = places.get(i) ?? [];
    const rule =
      found.length === 0
        ? `${RENDERED_RULE_PREFIX}missing`
        : found.length > 1 && !reopened(found)
          ? `${RENDERED_RULE_PREFIX}duplicated`
          : text.indexOf(marks.mark(i)) >= divergence
            ? `${RENDERED_RULE_PREFIX}select`
            : check.kind === "partial"
              ? isPlainContent(found)
                ? null
                : RENDERED_NESTED_RULE
              : valueRule(found[0] as Place, check, text, marks, i);
    if (rule === null) continue;
    if (check.kind === "partial") outside.add(i);
    else refused.set(i, rule);
  }
  const endsInContent = isPlainContent(places.get(end)) && html.length < divergence;
  return { refused, outside, endsInContent };
}

/**
 * Whether the places of one mark are copies of one start tag's attribute:
 * a formatting element the tree builder reopens (`<b title=…>` closed by an
 * outer `</div>`, then text) gets that tag's attributes again, and a
 * browser does the same. Any other second place means the render put the
 * value in two places, which no reading of one place covers.
 */
function reopened(found: readonly Place[]): boolean {
  const first = found[0];
  if (first?.at !== "attr-value") return false;
  const at = first.element.sourceCodeLocation?.startTag?.startOffset;
  return (
    at !== undefined &&
    found.every(
      (p) =>
        p.at === "attr-value" &&
        p.element.sourceCodeLocation?.startTag?.startOffset === at &&
        attributeName(p.attribute) === attributeName(first.attribute),
    )
  );
}

/** The rule value check `i` at `place` is refused with, or null where it may render. */
function valueRule(
  place: Place,
  check: Extract<RenderedCheck, { readonly kind: "value" }>,
  text: string,
  marks: RenderedMarks,
  i: number,
): string | null {
  const actual = renderedContext(place, text, marks, i);
  const where = valuePlaceOf(place, text);
  if (
    contextHolds(check.context, actual) &&
    where !== null &&
    check.expected !== undefined &&
    samePlace(check.expected, where)
  ) {
    return null;
  }
  return renderedRule(actual);
}

/**
 * The context a value at `place` of the rendered HTML has, by the reading's
 * own rules; a URL's position is read from the rendered value around mark
 * `i`, where the template's sections have already rendered.
 */
function renderedContext(
  place: Place,
  text: string,
  marks: RenderedMarks,
  i: number,
): PlaceholderContext {
  const refused = (rule: string): PlaceholderContext => ({ kind: "refused", rule });
  switch (place.at) {
    case "text":
      return textContext(place);
    case "comment":
      return { kind: "text", markup: false };
    case "doctype":
      return refused("context-markup");
    case "tag-name":
    case "attr-name":
      return refused("context-tag");
    case "attr-value": {
      const name = attributeName(place.attribute);
      if (marks.find(place.element.tagName).length > 0 || marks.find(name).length > 0) {
        return refused("context-tag");
      }
      const loc = attributeLocation(place.element, place.attribute);
      const span = loc ? attributeValueSpan(text, loc.startOffset, loc.endOffset) : null;
      if (!span) return refused("context-markup");
      const cls = attributeClass(place.element, name);
      const value = place.attribute.value;
      switch (cls.kind) {
        case "refused":
          return refused(cls.rule);
        case "attribute":
          return { kind: "attribute", quoted: span.quoted };
        case "form-target":
          return value === marks.mark(i)
            ? { kind: "form-target", quoted: span.quoted }
            : refused("context-form-target");
        case "url":
          return renderedUrl(value, name, span.quoted, marks, i);
      }
    }
  }
}

/**
 * Where mark `i` stands in the rendered (decoded) value of URL attribute
 * `n`, by the rules `urlPosition` (`template-contexts.ts`) applies to the
 * template: `path` when the text before it ends the scheme part with a link
 * scheme, `whole` when nothing but whitespace precedes it and no `:` follows
 * before the scheme part ends, `composed` when another plugin value or text
 * before it takes part in the scheme.
 */
function renderedUrl(
  value: string,
  n: string,
  quoted: boolean,
  marks: RenderedMarks,
  i: number,
): PlaceholderContext {
  const mark = marks.mark(i);
  const srcset = n === "srcset" || n === "imagesrcset";
  const at = value.indexOf(mark);
  let prefix = value.slice(0, at);
  if (srcset) prefix = prefix.slice(prefix.lastIndexOf(",") + 1);
  const composed: PlaceholderContext = {
    kind: "url",
    quoted,
    position: "composed",
    afterSlash: false,
  };
  const end = prefix.search(/[:/?#]/);
  const head = end === -1 ? prefix : prefix.slice(0, end);
  if (marks.find(head).length > 0) return composed;
  if (end !== -1) {
    const afterSlash = /[/\\]$/.test(prefix);
    if (prefix[end] !== ":") return { kind: "url", quoted, position: "path", afterSlash };
    const scheme = head
      .replace(/[\t\n\r]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser strips them.
      .replace(/^[\u0000- ]+/, "");
    return isLinkScheme(scheme)
      ? { kind: "url", quoted, position: "path", afterSlash }
      : { kind: "refused", rule: "context-url-scheme" };
  }
  if (prefix.trim() !== "") return composed;
  const after = value.slice(at + mark.length);
  const stop = after.search(srcset ? /[/?#,\s]/ : /[/?#]/);
  const tail = stop === -1 ? after : after.slice(0, stop);
  if (tail.includes(":") || marks.find(tail).length > 0) return composed;
  return { kind: "url", quoted, position: "whole", afterSlash: false };
}

/**
 * Whether a value escaped for `assumed` is safe at `actual`: the same
 * context, except that a URL's position may be stricter than it needs to be
 * (`whole` holds the scheme to the link rule; `afterSlash` refuses a leading
 * `/`). The reading works a URL's position out for every render a section
 * allows, so the one render here may be looser than that.
 */
function contextHolds(assumed: PlaceholderContext, actual: PlaceholderContext): boolean {
  if (actual.kind === "refused" || assumed.kind === "refused") return false;
  if (assumed.kind !== actual.kind) return false;
  switch (actual.kind) {
    case "text":
      return assumed.kind === "text" && assumed.markup === actual.markup;
    case "attribute":
    case "form-target":
      return "quoted" in assumed && assumed.quoted === actual.quoted;
    case "url": {
      if (assumed.kind !== "url" || assumed.quoted !== actual.quoted) return false;
      if (actual.position === "composed" || assumed.position === "composed") return false;
      if (actual.position === "whole") return assumed.position === "whole";
      // `path` here: a scheme the link rule held, or only the characters.
      return !actual.afterSlash || (assumed.position === "path" && assumed.afterSlash);
    }
  }
}

/** Whether two places are the same, field by field. */
function samePlace(a: ValuePlace, b: ValuePlace): boolean {
  switch (a.at) {
    case "text":
      return b.at === "text" && a.kind === b.kind;
    case "attribute":
      return (
        b.at === "attribute" &&
        a.namespace === b.namespace &&
        a.element === b.element &&
        a.attribute === b.attribute &&
        a.quoted === b.quoted
      );
    default:
      return a.at === b.at;
  }
}

/** The rule a value landing at `actual` is refused with: where it landed, `context-rendered-*`. */
function renderedRule(actual: PlaceholderContext): string {
  if (actual.kind === "refused") {
    const rule = actual.rule.startsWith("context-")
      ? actual.rule.slice("context-".length)
      : actual.rule;
    return `${RENDERED_RULE_PREFIX}${rule}`;
  }
  return `${RENDERED_RULE_PREFIX}${actual.kind}`;
}

/** A nested module carrying plugin values that a render placed in content. */
export interface PlacedPartial {
  /** The sentinel its HTML stands behind in the rendered text. */
  readonly sentinel: string;
  readonly key: string;
  readonly ref?: { readonly moduleId: string; readonly contentInstanceId: string };
}

/**
 * The engine's side of the check (`template-engine.ts`, step 5b): verify
 * where the plugin values and the nested modules carrying them landed,
 * refusing the ones that landed elsewhere. A value's sentinel then restores
 * to its tag's source and its refusal is recorded; a nested module renders
 * again with every plugin value in it refused (`renderOutside`). Repeats on
 * what is left until nothing more is refused, each round refusing at least
 * one, so it ends.
 *
 * @param env.sentinels the render's sentinels (updated in place); `restore`
 *   replaces them in the rendered text, with `over` taking precedence.
 */
export function verifyPlacedValues(env: {
  readonly sourceHtml: string;
  readonly values: readonly PlacedPluginValue[];
  readonly partials: readonly PlacedPartial[];
  readonly sentinels: Map<string, string>;
  readonly restore: (over?: ReadonlyMap<string, string>) => string;
  readonly missing: string[];
  readonly renderOutside: (p: PlacedPartial) => string;
}): {
  readonly changed: boolean;
  readonly pluginValues: boolean;
  readonly endsInContent?: boolean;
} {
  let values = env.values;
  let partials = env.partials;
  if (values.length === 0 && partials.length === 0) return { changed: false, pluginValues: false };
  const expected = placeholderContexts(env.sourceHtml).expected;
  const marks = renderedMarks();
  let changed = false;
  for (;;) {
    const over = new Map<string, string>();
    const checks: RenderedCheck[] = [];
    for (const v of values) {
      over.set(v.key, marks.mark(checks.length));
      checks.push({ kind: "value", context: v.context, expected: expected.get(v.start) });
    }
    for (const p of partials) {
      over.set(p.sentinel, `${marks.mark(checks.length)}${env.sentinels.get(p.sentinel) ?? ""}`);
      checks.push({ kind: "partial" });
    }
    const result = verifyRenderedPlaces(env.restore(over), checks, marks);
    if (result.refused.size === 0 && result.outside.size === 0) {
      return {
        changed,
        pluginValues: values.length > 0 || partials.length > 0,
        endsInContent: result.endsInContent,
      };
    }
    changed = true;
    const keptValues: PlacedPluginValue[] = [];
    for (const [i, v] of values.entries()) {
      const rule = result.refused.get(i);
      if (rule === undefined) {
        keptValues.push(v);
        continue;
      }
      const { plugin, point, address } = v.origin;
      env.missing.push(pluginValueRefusedMarker(plugin, point, address, rule));
      env.sentinels.set(v.key, v.source);
    }
    const keptPartials: PlacedPartial[] = [];
    for (const [k, p] of partials.entries()) {
      if (!result.outside.has(values.length + k)) {
        keptPartials.push(p);
        continue;
      }
      env.sentinels.set(p.sentinel, env.renderOutside(p));
    }
    values = keptValues;
    partials = keptPartials;
  }
}

/** How many rendered parts' ends {@link renderedEndsInContent} keeps: the chrome every page repeats. */
const RENDERED_END_CACHE_SIZE = 256;
const renderedEnds = new Map<string, boolean>();

/**
 * #1822 — whether a part's rendered HTML (a placed module's render) ends in
 * plain HTML content, read as a browser reads it: the render-time check of
 * what `templateEndsInContent` reads from a template. A page that carries
 * plugin values holds every part to it, whether the part has plugin values
 * of its own or not: a part that leaves raw text, SVG, MathML, a `<select>`
 * or a comment open moves every value after it. Kept for the most recent
 * renders (a page's chrome renders the same on every page of a language);
 * a parse that fails reads as outside content.
 */
export function renderedEndsInContent(html: string): boolean {
  const hit = renderedEnds.get(html);
  if (hit !== undefined) {
    renderedEnds.delete(html);
    renderedEnds.set(html, hit);
    return hit;
  }
  let ends = false;
  try {
    ends = endsInContent(html);
  } catch {
    ends = false;
  }
  renderedEnds.set(html, ends);
  if (renderedEnds.size > RENDERED_END_CACHE_SIZE) {
    const oldest = renderedEnds.keys().next().value;
    if (oldest !== undefined) renderedEnds.delete(oldest);
  }
  return ends;
}

/**
 * Whether `html` read as a `<body>`'s content ends in plain content. Parsed
 * without source locations (a third faster) unless a `<select>` needs them:
 * parse5 and browsers read the markup inside one differently, and only its
 * source says where that starts.
 */
function endsInContent(html: string): boolean {
  const marks = renderedMarks();
  const text = `${html}${marks.mark(0)}`;
  const select = /<select/i.test(html);
  const body = defaultTreeAdapter.createElement("body", H.NS.HTML, []);
  const root = parseFragment(body, text, {
    scriptingEnabled: true,
    sourceCodeLocationInfo: select,
  });
  if (!isPlainContent(placesOf(root, marks).get(0))) return false;
  return !select || html.length < selectDivergence(root, text);
}
