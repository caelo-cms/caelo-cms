// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — markup never goes through the translator.
 *
 * A rich text (a module's richtext field, a list entry's, a page
 * property) can hold markup the model does not need to see: an inline
 * SVG's paths, a table's structure, classes and links. Sending it whole
 * cost tokens for every path coordinate and let the model drop or break
 * it (an unclosed tag, a lost attribute), and a translated overlay that
 * kept markup the host's prose rule refuses never reached a page.
 *
 * So every rich text is split by core's segment helper
 * (`segmentMarkup`, shared `markup-segments.ts`): the model gets only the
 * human-readable texts, each under `<path>#<segment id>` with the element
 * or attribute it sits in, answers them as plain text, and the value is
 * rebuilt on the SOURCE's markup (`rebuildMarkup`). The answer is checked
 * before anything is written: every segment of an answered rich text
 * exactly once, nothing unknown, nothing empty. A text answer is never
 * parsed as markup: the rebuild escapes it.
 *
 * Three kinds of string (#1821 review):
 *   - `rich`: by its segments, as above;
 *   - `core-text`: a plain text the translation writes into a core field
 *     (module content, a page property), which core substitutes raw. It is
 *     read as markup too, so an answer can never put markup there: a value
 *     that is one text is offered whole under its own path and its answer
 *     escaped on the way back; one that holds markup is offered by its
 *     segments like a rich text;
 *   - `verbatim`: a value the host checks itself where it renders (a list
 *     text's overlay, a chrome variant: plugin values, escaped by their
 *     placeholder), or one with its own rule (an external link address, a
 *     term's slug): offered and answered as it is.
 */

import {
  carriesActiveMarkup,
  type MarkupSegment,
  rebuildMarkup,
  type SegmentedMarkup,
  segmentAnswerProblem,
  segmentMarkup,
} from "@caelo-cms/plugin-sdk";

/** Between a rich text's path and a segment id in an offered path (`body#t2`). */
export const SEGMENT_SEPARATOR = "#";

/** How a string goes to the translator and comes back (see the file header). */
export type StringKind = "rich" | "core-text" | "verbatim";

/** One string a translation call covers, before segmenting. */
export interface StringToTranslate {
  readonly path: string;
  readonly text: string;
  readonly kind: StringKind;
}

/** One string as the translator sees it. */
export interface OfferedString {
  readonly path: string;
  readonly text: string;
  /** Where a rich text's segment sits (`text in svg > text`, `alt of img`). */
  readonly context?: string;
}

/** The offered strings of one group (a slot, a target) and how its answers become values. */
export interface SegmentedStrings {
  readonly offered: readonly OfferedString[];
  /** Values offered by their segments (`<path>#t1`, …), by path. */
  readonly rich: ReadonlyMap<string, SegmentedMarkup>;
  /** Core texts offered whole under their own path, by path: one segment, escaped back. */
  readonly whole: ReadonlyMap<string, SegmentedMarkup>;
  /**
   * Values without a readable text (a purely graphic SVG): never offered;
   * their language version is the source's markup, so every decoded
   * answer carries them as they are.
   */
  readonly passthrough: ReadonlyMap<string, string>;
}

/** Whether `seg` is one text and nothing else (whitespace around it aside). */
function isOneText(seg: SegmentedMarkup): boolean {
  return (
    seg.segments.length === 1 &&
    seg.parts.every((p) => p.kind === "segment" || p.source.trim() === "")
  );
}

/**
 * Offer `strings` to the translator (see the file header). A rich or core
 * text without a single readable text is not offered at all: its
 * language version is the source's ({@link SegmentedStrings.passthrough}).
 * One with markup that runs or styles anything is neither offered nor
 * written: the language page keeps its own value of it.
 */
export function segmentStrings(strings: readonly StringToTranslate[]): SegmentedStrings {
  const offered: OfferedString[] = [];
  const rich = new Map<string, SegmentedMarkup>();
  const whole = new Map<string, SegmentedMarkup>();
  const passthrough = new Map<string, string>();
  for (const s of strings) {
    if (s.kind === "verbatim") {
      offered.push({ path: s.path, text: s.text });
      continue;
    }
    // #1821 review — markup that runs or styles anything (a <script>, a
    // <style>, an on* handler) is never segmented: browsers and the
    // segment reading may disagree inside it. The value is left as it is.
    if (carriesActiveMarkup(s.text)) continue;
    const seg = segmentMarkup(s.text);
    if (seg.segments.length === 0) {
      passthrough.set(s.path, s.text);
    } else if (s.kind === "core-text" && isOneText(seg)) {
      whole.set(s.path, seg);
      offered.push({ path: s.path, text: (seg.segments[0] as MarkupSegment).text });
    } else {
      rich.set(s.path, seg);
      for (const g of seg.segments) offered.push(offeredSegment(s.path, g));
    }
  }
  return { offered, rich, whole, passthrough };
}

function offeredSegment(path: string, g: MarkupSegment): OfferedString {
  return { path: `${path}${SEGMENT_SEPARATOR}${g.id}`, text: g.text, context: g.context };
}

/**
 * The translator's answers (by offered path) as values by the original
 * path: verbatim texts unchanged, a whole core text escaped on its own
 * bytes, each answered rich text rebuilt on its source's markup, and every
 * text-free value as the source has it.
 *
 * @param label names the call in an error (`slot s2`, `target c0`).
 * @throws when a rich text is answered as a whole instead of by its
 *   segments, or its segments are incomplete, unknown or empty — the
 *   message names the ids, so a re-run can fix it.
 */
export function decodeAnswers(
  segmented: SegmentedStrings,
  answers: Readonly<Record<string, string>>,
  label: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = new Map<string, Record<string, string>>();
  for (const [path, text] of Object.entries(answers)) {
    const at = path.lastIndexOf(SEGMENT_SEPARATOR);
    const base = at === -1 ? path : path.slice(0, at);
    if (at !== -1 && segmented.rich.has(base)) {
      const own = parts.get(base) ?? {};
      own[path.slice(at + 1)] = text;
      parts.set(base, own);
      continue;
    }
    if (segmented.rich.has(path) || segmented.passthrough.has(path)) {
      throw new Error(
        `${label}: "${path}" holds markup; it is answered by its texts (${path}${SEGMENT_SEPARATOR}t1, …) as plain text, never as markup`,
      );
    }
    const one = segmented.whole.get(path);
    if (one) {
      const problem = segmentAnswerProblem(one, { t1: text });
      if (problem !== null) throw new Error(`${label}: ${path}: ${problem}`);
      out[path] = rebuildMarkup(one, { t1: text });
      continue;
    }
    out[path] = text;
  }
  for (const [base, texts] of parts) {
    const seg = segmented.rich.get(base) as SegmentedMarkup;
    const problem = segmentAnswerProblem(seg, texts);
    if (problem !== null) throw new Error(`${label}: ${base}: ${problem}`);
    out[base] = rebuildMarkup(seg, texts);
  }
  for (const [path, text] of segmented.passthrough) out[path] = text;
  return out;
}

/**
 * #1821 review — the current translation of each offered string, under
 * the SOURCE's offered path, for an update prompt: one numbering for the
 * translator, the source's. A rich text's existing translation is listed
 * only when it has as many texts as the source; otherwise it is left out
 * and translated anew.
 *
 * @param current the language page's current value of each original path.
 */
export function existingTranslation(
  segmented: SegmentedStrings,
  current: Readonly<Record<string, unknown>>,
): OfferedString[] {
  const out: OfferedString[] = [];
  for (const o of segmented.offered) {
    const at = o.path.lastIndexOf(SEGMENT_SEPARATOR);
    const base = at === -1 ? o.path : o.path.slice(0, at);
    const seg = segmented.rich.get(base);
    if (seg && at !== -1) {
      const value = current[base];
      if (typeof value !== "string") continue;
      const own = segmentMarkup(value);
      if (own.segments.length !== seg.segments.length) continue;
      const i = seg.segments.findIndex((g) => g.id === o.path.slice(at + 1));
      const text = own.segments[i]?.text;
      if (text !== undefined) out.push({ ...o, text });
      continue;
    }
    const value = current[o.path];
    if (typeof value !== "string") continue;
    if (segmented.whole.has(o.path)) {
      const own = segmentMarkup(value);
      const text = isOneText(own) ? own.segments[0]?.text : undefined;
      if (text !== undefined) out.push({ path: o.path, text });
      continue;
    }
    out.push({ path: o.path, text: value });
  }
  return out;
}

/** The prompt lines of one offered string: where a segment sits, then the fenced text. */
export function offeredStringLines(s: OfferedString): string {
  const where = s.context === undefined ? "" : `(${s.context})\n`;
  return `${where}${s.path}:\n\`\`\`\n${s.text}\n\`\`\``;
}

/** What the prompts say about segments (one sentence, shared by every translation call). */
export const SEGMENTS_RULE =
  "Every string is plain text. A rich text's markup stays as the site stores it: only its readable texts are offered, one per path (<field>#t1, <field>#t2, …), each with the element or attribute it sits in, and each is answered as plain text — never add, close or repeat markup.";
