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
 * Plain text fields go through unchanged under their own path.
 */

import {
  type MarkupSegment,
  rebuildMarkup,
  type SegmentedMarkup,
  segmentAnswerProblem,
  segmentMarkup,
} from "@caelo-cms/plugin-sdk";

/** Between a rich text's path and a segment id in an offered path (`body#t2`). */
export const SEGMENT_SEPARATOR = "#";

/** One string a translation call covers, before segmenting. */
export interface StringToTranslate {
  readonly path: string;
  readonly text: string;
  /** A rich text: offered by its segments, rebuilt on its markup. */
  readonly richtext: boolean;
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
  /** The rich texts by path, segmented (read-only; the decoder uses them). */
  readonly rich: ReadonlyMap<string, SegmentedMarkup>;
  /**
   * Rich texts without a readable text (a purely graphic SVG): never
   * offered; their language version is the source's markup, so every
   * decoded answer carries them as they are.
   */
  readonly passthrough: ReadonlyMap<string, string>;
}

/**
 * Offer `strings` to the translator: plain texts as they are, rich texts
 * by their segments. A rich text without a single human-readable text (a
 * purely graphic SVG) is not offered at all: its language version is the
 * source's markup ({@link SegmentedStrings.passthrough}).
 */
export function segmentStrings(strings: readonly StringToTranslate[]): SegmentedStrings {
  const offered: OfferedString[] = [];
  const rich = new Map<string, SegmentedMarkup>();
  const passthrough = new Map<string, string>();
  for (const s of strings) {
    if (!s.richtext) {
      offered.push({ path: s.path, text: s.text });
      continue;
    }
    const seg = segmentMarkup(s.text);
    if (seg.segments.length === 0) {
      passthrough.set(s.path, s.text);
      continue;
    }
    rich.set(s.path, seg);
    for (const g of seg.segments) offered.push(offeredSegment(s.path, g));
  }
  return { offered, rich, passthrough };
}

function offeredSegment(path: string, g: MarkupSegment): OfferedString {
  return { path: `${path}${SEGMENT_SEPARATOR}${g.id}`, text: g.text, context: g.context };
}

/**
 * The translator's answers (by offered path) as values by the original
 * path: plain texts unchanged, each answered rich text rebuilt on its
 * source's markup, and every text-free rich text as the source has it.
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
        `${label}: "${path}" is rich text; it is answered by its segments (${path}${SEGMENT_SEPARATOR}t1, …) as plain text, never as markup`,
      );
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

/** The prompt lines of one offered string: where a segment sits, then the fenced text. */
export function offeredStringLines(s: OfferedString): string {
  const where = s.context === undefined ? "" : `(${s.context})\n`;
  return `${where}${s.path}:\n\`\`\`\n${s.text}\n\`\`\``;
}

/** What the prompts say about segments (one sentence, shared by every translation call). */
export const SEGMENTS_RULE =
  "Every string is plain text. A rich text's markup stays as the site stores it: only its readable texts are offered, one per path (<field>#t1, <field>#t2, …), each with the element or attribute it sits in, and each is answered as plain text — never add, close or repeat markup.";
