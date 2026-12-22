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
 * core value before a foreign element's `/>`, an empty value written `""`
 * where the template's text right after it starts a new attribute (#1822).
 * This check closes that class without naming its spellings.
 *
 * **The page's own bytes are read.** The engine knows where in its rendered
 * HTML each accepted plugin value stands (the sentinel it pasted it behind,
 * {@link verifyPlacedValues}); that HTML is parsed once as a browser parses
 * it (`rendered-reading.ts`: parse5, a `<body>`'s content, source locations,
 * every character token's text node), and each value's byte range must lie
 * wholly inside the place its escaping assumed:
 *
 * - the same {@link ValuePlace} the reading gave it: the same kind of text
 *   (element content, a `<textarea>` or `<title>`, SVG, MathML, a
 *   `<select>`) or a comment, or the value of the same attribute of the same
 *   element in the same namespace, quoted the same way;
 * - the same context there, worked out with the reading's own rules
 *   (`textContext`, `attributeClass`), and a form's target only as the
 *   whole attribute value;
 * - in a URL attribute, the whole rendered value: no script scheme, and no
 *   `//host` that the template's own text, with the values left out, does
 *   not already have (`/{{lang}}/kontakt/` with an empty `lang`);
 * - an empty value written `""` in an unquoted attribute only before
 *   whitespace or the tag's `>`: anywhere else the next character starts an
 *   attribute or, in SVG and MathML, closes the element;
 * - a `richtext` value standing as markup, and a nested module carrying
 *   plugin values, start in plain HTML content.
 *
 * A browser with JavaScript off reads a `<noscript>`'s content as markup, so
 * a render holding one is read a second time with scripting off, where each
 * value the reading saw as that text is judged where it lands by the rules
 * a value there is held to anyway (`scriptingOffRule`). Characters parse5 and browsers read differently (inside a
 * `<select>`) vouch for nothing after them.
 *
 * A value that lands anywhere else is refused as
 * `context-rendered-<where it landed>`; a nested module that does renders
 * again refusing every plugin value in it (`context-rendered-nested`). The
 * check never changes how a value is escaped, only whether it renders, and
 * a check that fails to run refuses every value it was asked about
 * (`context-rendered-unreadable`), never accepts one (CLAUDE.md §2).
 * Internal links (`caelo:page/<id>`) resolve after the check: a reference
 * and the page or media URL it resolves to are both plain URL text.
 */

import type { DefaultTreeAdapterTypes } from "parse5";
import {
  formTargetProblem,
  isLinkScheme,
  type PlaceholderContext,
  type PluginValueOrigin,
  pluginValueRefusedMarker,
} from "./lists/plugin-values.js";
import {
  type NodeContext,
  type RenderedReading,
  readRendered,
  scanAttributes,
} from "./rendered-reading.js";
import {
  attributeClass,
  attributeLocation,
  attributeName,
  attributeValueSpan,
  type Place,
  placeholderContexts,
  textContext,
  textPlaceKind,
  type ValuePlace,
  valuePlaceOf,
} from "./template-contexts.js";
import { forgetOnNewStore, verdictStore } from "./verdict-store.js";

type Element = DefaultTreeAdapterTypes.Element;
type Attribute = Element["attrs"][number];

/** The prefix of every rule the verification refuses a value with: a `context-*` rule, about the module's markup. */
export const RENDERED_RULE_PREFIX = "context-rendered-";

/** A nested module whose partial does not land in plain content: every plugin value in it is refused with this. */
export const RENDERED_NESTED_RULE = `${RENDERED_RULE_PREFIX}nested`;

/** The verification could not run: every value it was asked about is refused with this. */
export const RENDERED_UNREADABLE_RULE = `${RENDERED_RULE_PREFIX}unreadable`;

/** The prefix of the rule of a value in a repeated attribute (`…-repeated-<name>`), which the browser drops. */
export const RENDERED_REPEATED_RULE_PREFIX = `${RENDERED_RULE_PREFIX}repeated-`;

/** What one range of the rendered HTML holds. */
export type RenderedCheck =
  | {
      readonly kind: "value";
      /** The value's bytes in the rendered HTML: `[start, end)`, empty for an empty value. */
      readonly start: number;
      readonly end: number;
      /** The context the value was escaped for (the reading's). */
      readonly context: PlaceholderContext;
      /** Where the reading put its tag; undefined when it put it in no single place. */
      readonly expected: ValuePlace | undefined;
      /** A `richtext` value that stands as markup (element content): it must start in plain content. */
      readonly markup: boolean;
      /** An empty value of an unquoted attribute, written `""`. */
      readonly emptyUnquoted: boolean;
    }
  /** A nested module's HTML, placed where the reading saw plain content. */
  | { readonly kind: "partial"; readonly start: number; readonly end: number };

/** What the verification found. */
export interface RenderedVerification {
  /** Per value check (by number), the rule it is refused with; a value not named here may render. */
  readonly refused: ReadonlyMap<number, string>;
  /** The partial checks (by number) whose nested module does not land in plain content. */
  readonly outside: ReadonlySet<number>;
  /** The rendered HTML ends in plain HTML content (scripting on and, with a `<noscript>`, off). */
  readonly endsInContent: boolean;
}

/**
 * Check where each range of `html` (a module's rendered HTML) listed in
 * `checks` landed. Never throws: a verification that cannot run refuses
 * every value and places every nested module outside content.
 */
export function verifyRenderedPlaces(
  html: string,
  checks: readonly RenderedCheck[],
): RenderedVerification {
  // #1875 (decision 4) — the verdict is a function of the rendered text and
  // the checks alone: one render seen again (the same module with the same
  // values, on many pages) is read once.
  if (checks.length === 0 || html.length > VERIFIED_ENTRY_CHARS) return verifyAnew(html, checks);
  const key = `${JSON.stringify(checks)}\u0000${html}`;
  const hit = verified.get(key);
  if (hit !== undefined) {
    verified.delete(key);
    verified.set(key, hit);
    return hit;
  }
  const result = verifyAnew(html, checks);
  verified.set(key, result);
  verifiedChars += key.length;
  for (const [oldest] of verified) {
    if (verifiedChars <= VERIFIED_CACHE_CHARS) break;
    verified.delete(oldest);
    verifiedChars -= oldest.length;
  }
  return result;
}

/** How many characters of rendered text (with its checks) remembered verifications hold, at most. */
const VERIFIED_CACHE_CHARS = 2 * 1024 * 1024;
/** A render longer than this is verified every time: it would push out many others. */
const VERIFIED_ENTRY_CHARS = VERIFIED_CACHE_CHARS / 16;
/** Remembered verifications, least recently used first; never mutated once stored. */
const verified = new Map<string, RenderedVerification>();
let verifiedChars = 0;
/** How many verifications with checks were worked out (not remembered), for tests. */
let verifications = 0;

/** Test hook: how many verifications with checks were worked out. */
export function renderedVerificationCount(): number {
  return verifications;
}

/** {@link verifyRenderedPlaces} without the remembered verdicts. */
function verifyAnew(html: string, checks: readonly RenderedCheck[]): RenderedVerification {
  if (checks.length > 0) verifications += 1;
  try {
    const on = verifyIn(html, checks, true);
    if (!/<noscript/i.test(html)) return on;
    const off = verifyIn(html, checks, false);
    const refused = new Map(on.refused);
    for (const [i, rule] of off.refused) if (!refused.has(i)) refused.set(i, rule);
    return {
      refused,
      outside: new Set([...on.outside, ...off.outside]),
      endsInContent: on.endsInContent && off.endsInContent,
    };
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

/** A mark of letters `html` does not hold: what follows the module, to read where it ends. */
function endMark(html: string): string {
  for (let n = 0; ; n += 1) {
    const mark = `qzxend${n.toString(36)}zq`;
    if (!html.includes(mark)) return mark;
  }
}

/** The verification with scripting on (the reading's) or off (`<noscript>` content as markup). */
function verifyIn(
  html: string,
  checks: readonly RenderedCheck[],
  scripting: boolean,
): RenderedVerification {
  const text = `${html}${endMark(html)}`;
  const read = readRendered(text, scripting);
  const refused = new Map<number, string>();
  const outside = new Set<number>();
  // URL attributes holding plugin values, for the whole value's check.
  const urls = new Map<Attribute, { readonly element: Element; readonly checks: number[] }>();
  for (const [i, check] of checks.entries()) {
    if (check.start >= read.selectFrom) {
      if (check.kind === "partial") outside.add(i);
      else refused.set(i, `${RENDERED_RULE_PREFIX}select`);
      continue;
    }
    if (check.kind === "partial") {
      if (check.end > check.start && !startsInContent(read, check.start)) outside.add(i);
      continue;
    }
    const found = valueRule(read, check, scripting);
    if (found.rule !== null) refused.set(i, found.rule);
    if (found.url) {
      const group = urls.get(found.url.attribute) ?? { element: found.url.element, checks: [] };
      group.checks.push(i);
      urls.set(found.url.attribute, group);
    }
  }
  for (const [attribute, group] of urls) {
    const rule = wholeUrlRule(
      read,
      group.element,
      attribute,
      group.checks.map((i) => checks[i] as RenderedCheck),
    );
    if (rule === null) continue;
    for (const i of group.checks) if (!refused.has(i)) refused.set(i, rule);
  }
  const end = read.textAt(html.length, text.length);
  const endCtx = end === null ? undefined : read.contextOf(end);
  const endsInContent = endCtx !== undefined && isPlain(endCtx) && html.length < read.selectFrom;
  return { refused, outside, endsInContent };
}

/** Whether `ctx` is plain HTML element content: no SVG, MathML or `<select>` around, no raw text. */
function isPlain(ctx: NodeContext): boolean {
  return textPlaceKind({ at: "text", ...ctx, chain: null }) === "content";
}

/** Whether what starts at `at` (an element, a comment or text) stands in plain HTML content. */
function startsInContent(read: RenderedReading, at: number): boolean {
  if (read.insideTag(at)) return false;
  const node = read.startTagStartingAt(at) ?? read.commentStartingAt(at) ?? read.textAt(at, at + 1);
  const ctx = node === null ? undefined : read.contextOf(node);
  return ctx !== undefined && isPlain(ctx);
}

/** The context of a value at a place of the rendered HTML, by the reading's own rules. */
type ActualContext =
  | { readonly kind: "text"; readonly markup: boolean }
  | { readonly kind: "attribute" | "url" | "form-target"; readonly quoted: boolean }
  | { readonly kind: "refused"; readonly rule: string };

/** A value check's place in a reading, or why it has none. */
type Located =
  | { readonly at: "place"; readonly place: Place; readonly quoted?: boolean }
  | { readonly at: "repeated"; readonly name: string }
  | { readonly at: "tag" }
  | { readonly at: "missing" };

type ValueCheck = Extract<RenderedCheck, { readonly kind: "value" }>;

/** Where the bytes `[start, end)` of a value stand in `read`. */
function locate(read: RenderedReading, check: ValueCheck): Located {
  const { start, end } = check;
  // A zero-length range is read as the character it stands before.
  const until = end === start ? start + 1 : end;
  const element = read.startTagAt(start, until);
  if (element !== undefined) {
    for (const attribute of element.attrs) {
      const loc = attributeLocation(element, attribute);
      const span = loc ? attributeValueSpan(read.text, loc.startOffset, loc.endOffset) : null;
      if (!span) continue;
      if (start >= span.valueStart && end <= span.valueEnd) {
        return { at: "place", place: { at: "attr-value", element, attribute } };
      }
      // An empty unquoted value is written `""`: those two quotes are the
      // value, so it is that attribute's, unquoted as the template has it.
      if (
        check.emptyUnquoted &&
        span.quoted &&
        span.valueStart === start + 1 &&
        span.valueEnd === start + 1 &&
        end === start + 2
      ) {
        return { at: "place", place: { at: "attr-value", element, attribute }, quoted: false };
      }
    }
    // Inside the tag but in no attribute's value: a name, or a repeated
    // attribute, which the tree drops (it keeps the first of a name).
    const loc = element.sourceCodeLocation?.startTag;
    if (loc) {
      const scanned = scanAttributes(read.text.slice(loc.startOffset, loc.endOffset));
      const at = scanned.findIndex(
        (a) => start - loc.startOffset >= a.valueStart && end - loc.startOffset <= a.valueEnd,
      );
      const name = scanned[at]?.name;
      if (name !== undefined && scanned.slice(0, at).some((a) => a.name === name)) {
        return { at: "repeated", name };
      }
    }
    return { at: "tag" };
  }
  const comment = read.commentAt(start, until);
  if (comment !== undefined) {
    return comment.node === null
      ? { at: "place", place: { at: "doctype" } }
      : { at: "place", place: { at: "comment", node: comment.node } };
  }
  if (end > start) {
    const node = read.textAt(start, end);
    const ctx = node === null ? undefined : read.contextOf(node);
    if (ctx !== undefined) return { at: "place", place: { at: "text", ...ctx, chain: null } };
  }
  return { at: "missing" };
}

/** The context a value at `place` of the rendered HTML has, by the reading's own rules. */
function actualContext(
  read: RenderedReading,
  place: Place,
  check: ValueCheck,
  quoted?: boolean,
): ActualContext {
  const refused = (rule: string): ActualContext => ({ kind: "refused", rule });
  switch (place.at) {
    case "text": {
      const c = textContext(place);
      return c.kind === "text" ? c : refused(c.kind === "refused" ? c.rule : "context-markup");
    }
    case "comment":
      return { kind: "text", markup: false };
    case "doctype":
      return refused("context-markup");
    case "tag-name":
    case "attr-name":
      return refused("context-tag");
    case "attr-value": {
      const name = attributeName(place.attribute);
      const loc = attributeLocation(place.element, place.attribute);
      const span = loc ? attributeValueSpan(read.text, loc.startOffset, loc.endOffset) : null;
      if (!span) return refused("context-markup");
      const q = quoted ?? span.quoted;
      const cls = attributeClass(place.element, name);
      switch (cls.kind) {
        case "refused":
          return refused(cls.rule);
        case "attribute":
          return { kind: "attribute", quoted: q };
        case "url":
          return { kind: "url", quoted: q };
        case "form-target":
          // Only as the whole value: text around it could make it a host.
          return check.start === span.valueStart && check.end === span.valueEnd
            ? { kind: "form-target", quoted: q }
            : refused("context-form-target");
      }
    }
  }
}

/**
 * The rule one value check breaks where it stands in `read`, or null; and
 * its URL attribute, when it stands in one, for {@link wholeUrlRule}.
 */
function valueRule(
  read: RenderedReading,
  check: ValueCheck,
  scripting: boolean,
): {
  readonly rule: string | null;
  readonly url?: { readonly element: Element; readonly attribute: Attribute };
} {
  if (check.markup) {
    // A richtext standing as markup: its own elements start it.
    return {
      rule: startsInContent(read, check.start) ? null : `${RENDERED_RULE_PREFIX}markup`,
    };
  }
  const found = locate(read, check);
  if (check.end === check.start) {
    // An empty value adds no characters, but in an attribute it still joins
    // the template's text around it into the value: `/{{a}}/x` with an
    // empty `a` is `//x`. So the attribute's own rule holds it, as it holds
    // any value there: a code URL, `<base>`, `<meta>` or `on*` refuses it, a
    // form's target takes it only as the whole value, and a URL is held as a
    // whole (wholeUrlRule). Outside an attribute it changes nothing.
    if (found.at !== "place" || found.place.at !== "attr-value") return { rule: null };
    const place = found.place;
    const actual = actualContext(read, place, check, found.quoted);
    if (actual.kind === "refused") return { rule: renderedRule(actual) };
    return actual.kind === "url"
      ? { rule: null, url: { element: place.element, attribute: place.attribute } }
      : { rule: null };
  }
  if (found.at === "missing") return { rule: `${RENDERED_RULE_PREFIX}missing` };
  if (found.at === "tag") return { rule: `${RENDERED_RULE_PREFIX}tag` };
  if (found.at === "repeated") {
    return {
      rule: `${RENDERED_REPEATED_RULE_PREFIX}${found.name.replace(/[^a-z0-9-]/g, "-").slice(0, 40)}`,
    };
  }
  const actual = actualContext(read, found.place, check, found.quoted);
  const url =
    found.place.at === "attr-value" && actual.kind === "url"
      ? { element: found.place.element, attribute: found.place.attribute }
      : undefined;
  if (check.emptyUnquoted && !/^[\t\n\f\r >]/.test(read.text.slice(check.end, check.end + 1))) {
    // `""` before anything but whitespace or `>`: the next character starts
    // an attribute (`class=""onclick=…`) or, with `/>`, closes an SVG or
    // MathML element (`width=""/>`), so markup after it reads otherwise.
    return { rule: `${RENDERED_RULE_PREFIX}unquoted-empty`, ...(url ? { url } : {}) };
  }
  if (!scripting) {
    // Scripting off: a `<noscript>`'s content is markup to the visitor, a
    // place the reading (scripting on) never saw. The value is judged where
    // it lands, by the rules a value there is held to anyway.
    return { rule: scriptingOffRule(read, check, actual, found.place), ...(url ? { url } : {}) };
  }
  const where = valuePlaceOf(found.place, read.text);
  const holds =
    contextHolds(check.context, actual) &&
    where !== null &&
    check.expected !== undefined &&
    samePlace(check.expected, found.quoted === false ? unquoted(where) : where);
  return { rule: holds ? null : renderedRule(actual), ...(url ? { url } : {}) };
}

/**
 * The rule a value breaks where the scripting-off reading puts it, or null.
 * A value the reading placed outside a `<noscript>` stands where it stood
 * (its context must hold). One the reading saw as the `<noscript>`'s text
 * was escaped as text, and may stand wherever escaped text is safe: in any
 * text, in a plain attribute (its bytes lie inside the value, so it ended
 * nothing), in a URL attribute when the URL characters hold (the whole URL's
 * scheme and host are held by {@link wholeUrlRule}), and as a form's whole
 * target when it is a path of this site. Code URLs, `on*`, `style`,
 * `srcdoc`, `<meta>`, `<base>` stay refused, as anywhere.
 */
function scriptingOffRule(
  read: RenderedReading,
  check: ValueCheck,
  actual: ActualContext,
  place: Place,
): string | null {
  if (actual.kind === "refused") return renderedRule(actual);
  if (check.context.kind !== "text") {
    return contextHolds(check.context, actual) ? null : renderedRule(actual);
  }
  switch (actual.kind) {
    case "text":
    case "attribute":
      return null;
    case "url":
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
      return /[\u0000- \u007f"'<>`\\]/.test(attributeValueText(read, check, place))
        ? `${RENDERED_RULE_PREFIX}url-characters`
        : null;
    case "form-target":
      return formTargetProblem(attributeValueText(read, check, place)) === null
        ? null
        : `${RENDERED_RULE_PREFIX}form-target`;
  }
}

/** A value's bytes inside an attribute value, decoded as the attribute decodes them. */
function attributeValueText(read: RenderedReading, check: ValueCheck, place: Place): string {
  if (place.at !== "attr-value") return "";
  const loc = attributeLocation(place.element, place.attribute);
  const span = loc ? attributeValueSpan(read.text, loc.startOffset, loc.endOffset) : null;
  const quote = span?.quoted ? (read.text[span.valueStart - 1] ?? '"') : "";
  return decodedAttribute(read.text.slice(check.start, check.end), quote);
}

/** `place` read as unquoted (an empty unquoted value is written `""`). */
function unquoted(place: ValuePlace): ValuePlace {
  return place.at === "attribute" ? { ...place, quoted: false } : place;
}

/**
 * The rule the whole rendered value of URL attribute `attribute` breaks
 * with the plugin values `checks` in it, or null. The value is held where
 * it ends up: template text and a value may form what neither holds, a
 * script scheme or a `//host` (`/{{lang}}/kontakt/` with an empty `lang` is
 * `//kontakt/`). A `//host` the template's own text has, with each value
 * left out, is the template's.
 */
function wholeUrlRule(
  read: RenderedReading,
  element: Element,
  attribute: Attribute,
  checks: readonly RenderedCheck[],
): string | null {
  const name = attributeName(attribute);
  const srcset = name === "srcset" || name === "imagesrcset";
  const urlsOf = (value: string) => (srcset ? srcsetUrls(value) : [value]);
  const problems = urlsOf(attribute.value).map(urlStartProblem);
  if (problems.includes("scheme")) return `${RENDERED_RULE_PREFIX}url-scheme`;
  if (!problems.includes("host")) return null;
  // The template's own value: each plugin value left out (a path character).
  const loc = attributeLocation(element, attribute);
  const span = loc ? attributeValueSpan(read.text, loc.startOffset, loc.endOffset) : null;
  if (!loc || !span) return `${RENDERED_RULE_PREFIX}url-protocol-relative`;
  let source = read.text.slice(span.valueStart, span.valueEnd);
  const ranges = checks
    .map((c) => [c.start - span.valueStart, c.end - span.valueStart] as const)
    .sort((a, b) => b[0] - a[0]);
  for (const [s, e] of ranges) source = `${source.slice(0, Math.max(0, s))}x${source.slice(e)}`;
  const quote = span.quoted ? (read.text[span.valueStart - 1] ?? '"') : "";
  const own = urlsOf(decodedAttribute(source, quote)).map(urlStartProblem);
  return own.includes("host") ? null : `${RENDERED_RULE_PREFIX}url-protocol-relative`;
}

/**
 * What the start of URL `url` (decoded, as an attribute holds it) makes of
 * it, as a URL parser reads it (leading controls and spaces stripped, tabs
 * and newlines removed): a scheme that is no link scheme, a host (`//`, `\\`
 * in any mix), or nothing to say.
 */
function urlStartProblem(url: string): "scheme" | "host" | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the URL parser strips them.
  const v = url.replace(/^[\u0000- ]+/, "").replace(/[\t\n\r]/g, "");
  if (/^[/\\]{2}/.test(v)) return "host";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(v)?.[1];
  return scheme !== undefined && !isLinkScheme(scheme) ? "scheme" : null;
}

/** The candidate URLs of a `srcset` value, as the image candidate parser splits it. */
function srcsetUrls(value: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\t\n\f\r ,]/.test(value[i] as string)) i += 1;
    if (i >= value.length) break;
    let j = i;
    while (j < value.length && !/[\t\n\f\r ]/.test(value[j] as string)) j += 1;
    const url = value.slice(i, j);
    if (url.endsWith(",")) {
      out.push(url.replace(/,+$/, ""));
      i = j;
      continue;
    }
    out.push(url);
    // Its descriptors, up to the next comma.
    const comma = value.indexOf(",", j);
    i = comma === -1 ? value.length : comma + 1;
  }
  return out;
}

/** An attribute value's source, decoded as a browser decodes it there. */
function decodedAttribute(source: string, quote: string): string {
  const read = readRendered(`<a href=${quote}${source}${quote}>`, true);
  const a = read.root.childNodes[0];
  return a && "attrs" in a ? (a.attrs.find((x) => x.name === "href")?.value ?? source) : source;
}

/** Whether a value escaped for `assumed` was escaped for `actual`: the same kind, quoted alike. */
function contextHolds(assumed: PlaceholderContext, actual: ActualContext): boolean {
  if (actual.kind === "refused" || assumed.kind === "refused") return false;
  if (assumed.kind !== actual.kind) return false;
  if (actual.kind === "text") return assumed.kind === "text" && assumed.markup === actual.markup;
  return "quoted" in assumed && assumed.quoted === actual.quoted;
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
function renderedRule(actual: ActualContext): string {
  if (actual.kind === "refused") {
    const rule = actual.rule.startsWith("context-")
      ? actual.rule.slice("context-".length)
      : actual.rule;
    return `${RENDERED_RULE_PREFIX}${rule}`;
  }
  return `${RENDERED_RULE_PREFIX}${actual.kind}`;
}

// ─── The engine's side ─────────────────────────────────────────────────

/**
 * A plugin's value the section pass placed (`template-sections.ts`): the
 * sentinel `key` it returned for it, the offset of its tag, the context it
 * was escaped for, the tag's source (what a refusal keeps), whether it
 * stands as markup and whether it is an empty unquoted value (`""`).
 */
export interface PlacedPluginValue {
  readonly key: string;
  readonly start: number;
  readonly context: PlaceholderContext;
  readonly origin: PluginValueOrigin;
  readonly source: string;
  readonly markup: boolean;
  readonly emptyUnquoted: boolean;
}

/** A nested module carrying plugin values that a render placed in content. */
export interface PlacedPartial {
  /** The sentinel its HTML stands behind in the rendered text. */
  readonly sentinel: string;
  readonly key: string;
  readonly ref?: { readonly moduleId: string; readonly contentInstanceId: string };
}

/** A render's HTML with where each listed sentinel's text stands in it ({@link verifyPlacedValues}). */
export interface TrackedRestore {
  readonly html: string;
  /** Per sentinel, the `[start, end)` of each place its text was pasted. */
  readonly ranges: ReadonlyMap<string, readonly (readonly [number, number])[]>;
}

/**
 * The engine's side of the check (`template-engine.ts`, step 5b): verify
 * where the plugin values and the nested modules carrying them landed in the
 * rendered HTML, refusing the ones that landed elsewhere. A value's
 * sentinel then restores to its tag's source and its refusal is recorded; a
 * nested module renders again with every plugin value in it refused
 * (`renderOutside`). Repeats on what is left until nothing more is refused,
 * each round refusing at least one, so it ends.
 *
 * @param env.sentinels the render's sentinels (updated in place); `restore`
 *   pastes them into the rendered text and says where it put `keys`.
 */
export function verifyPlacedValues(env: {
  readonly sourceHtml: string;
  readonly values: readonly PlacedPluginValue[];
  readonly partials: readonly PlacedPartial[];
  readonly sentinels: Map<string, string>;
  readonly restore: (keys: ReadonlySet<string>) => TrackedRestore;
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
  let changed = false;
  for (;;) {
    const restored = env.restore(
      new Set([...values.map((v) => v.key), ...partials.map((p) => p.sentinel)]),
    );
    // One check per place a sentinel's text stands; none for a value the
    // render dropped (Mustache rendered nothing around it), which then
    // stands nowhere and is refused.
    const checks: RenderedCheck[] = [];
    const owner: ({ readonly value: number } | { readonly partial: number })[] = [];
    const nowhere = new Set<number>();
    for (const [i, v] of values.entries()) {
      const ranges = restored.ranges.get(v.key) ?? [];
      if (ranges.length === 0) nowhere.add(i);
      for (const [start, end] of ranges) {
        checks.push({
          kind: "value",
          start,
          end,
          context: v.context,
          expected: expected.get(v.start),
          markup: v.markup,
          emptyUnquoted: v.emptyUnquoted,
        });
        owner.push({ value: i });
      }
    }
    for (const [k, p] of partials.entries()) {
      for (const [start, end] of restored.ranges.get(p.sentinel) ?? []) {
        checks.push({ kind: "partial", start, end });
        owner.push({ partial: k });
      }
    }
    const result = verifyRenderedPlaces(restored.html, checks);
    const refusedValues = new Map<number, string>();
    for (const i of nowhere) refusedValues.set(i, `${RENDERED_RULE_PREFIX}missing`);
    for (const [c, rule] of result.refused) {
      const o = owner[c];
      if (o && "value" in o && !refusedValues.has(o.value)) refusedValues.set(o.value, rule);
    }
    const outside = new Set<number>();
    for (const c of result.outside) {
      const o = owner[c];
      if (o && "partial" in o) outside.add(o.partial);
    }
    if (refusedValues.size === 0 && outside.size === 0) {
      return {
        changed,
        pluginValues: values.length > 0 || partials.length > 0,
        endsInContent: result.endsInContent,
      };
    }
    changed = true;
    const keptValues: PlacedPluginValue[] = [];
    for (const [i, v] of values.entries()) {
      const rule = refusedValues.get(i);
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
      if (!outside.has(k)) {
        keptPartials.push(p);
        continue;
      }
      env.sentinels.set(p.sentinel, env.renderOutside(p));
    }
    values = keptValues;
    partials = keptPartials;
  }
}

// ─── A part's end ──────────────────────────────────────────────────────

/** How many rendered parts' ends {@link renderedEndsInContent} keeps: the chrome every page repeats. */
const RENDERED_END_CACHE_SIZE = 256;
const renderedEnds = new Map<string, boolean>();
forgetOnNewStore(() => renderedEnds.clear());

/**
 * #1822 — whether a part's rendered HTML (a placed module's render) ends in
 * plain HTML content, read as a browser reads it (scripting on and, with a
 * `<noscript>`, off): the render-time check of what `templateEndsInContent`
 * reads from a template. A page that carries plugin values holds every part
 * to it, whether the part has plugin values of its own or not: a part that
 * leaves raw text, SVG, MathML, a `<select>` or a comment open moves every
 * value after it. Kept for the most recent renders (a page's chrome renders
 * the same on every page of a language); a parse that fails reads as
 * outside content.
 */
export function renderedEndsInContent(html: string): boolean {
  const hit = renderedEnds.get(html);
  if (hit !== undefined) {
    renderedEnds.delete(html);
    renderedEnds.set(html, hit);
    return hit;
  }
  // #1875 D2 — a render the build's stored verdicts know ends in content
  // (`verdict-store.ts`): the verdict reads nothing but the HTML.
  const store = verdictStore();
  const known = store?.knownClean("rendered-end", html) === true;
  const ends = known || verifyRenderedPlaces(html, []).endsInContent;
  if (!known && ends && store !== null) store.clean("rendered-end", html);
  renderedEnds.set(html, ends);
  if (renderedEnds.size > RENDERED_END_CACHE_SIZE) {
    const oldest = renderedEnds.keys().next().value;
    if (oldest !== undefined) renderedEnds.delete(oldest);
  }
  return ends;
}
