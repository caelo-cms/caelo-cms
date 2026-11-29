// SPDX-License-Identifier: MPL-2.0

/**
 * #1818 (docs/dev/external-plugin-brokers.md §4.5, "Sections") — the joins a
 * render can make between the attributes of one start tag when sections
 * stand right next to each other there:
 *
 *   <input id="{{a}}"{{#required}} required{{/required}}{{#placeholder}} placeholder="{{p}}"{{/placeholder}}>
 *
 * A single section is held to the boundary its two tags stand at
 * (`template-contexts.ts`, `sectionKeeps`): what precedes its open tag and
 * what follows its close tag are template text, so one look at each side
 * says how they join. Where a close tag and the next open tag touch, what
 * precedes the second section is the first one's block or, when the first
 * renders nothing, whatever preceded it; what follows the first is the
 * second's block or whatever follows the second. So every place of such a
 * run of tags can see several texts before it and several after it, from
 * different combinations of the sections being rendered, skipped or
 * repeated, and each pair is a join the browser reads.
 *
 * Each place gets the set of kinds of text that can end right before it
 * and the set that can start right after it, worked out over every way the
 * sections can render (enter, skip, repeat; an inverted section renders at
 * most once). Every pair must be a join that keeps the attributes as the
 * reading has them:
 *
 * - after whitespace or a closing quote, anything but an `=` (which would
 *   start a name with it and read a quoted value's words as attributes);
 * - after a tag name, only whitespace, `/` or `>` (else another element);
 * - after a name without a value, whitespace, `/`, `>`, or another name
 *   without a value on an HTML element (the join is one more attribute
 *   without a value, which moves nothing).
 *
 * Kinds are sets of bits, so a template with thousands of tags in one start
 * tag is still linear per pass; the passes repeat only until no set grows,
 * which takes about as many passes as sections are nested.
 */

/** Text that ends in whitespace, a closing quote, or `/`: whatever follows starts a new attribute. */
export const END_FRESH = 1;
/** Text that ends with the name of an attribute that has no value (`required`). */
export const END_ATTRIBUTE_NAME = 2;
/** Text that ends with the element's name (`<input`). */
export const END_TAG_NAME = 4;
/** Text whose end the reading cannot tell (a value tag right before). */
export const END_UNKNOWN = 8;

/** Text that starts with whitespace, `/` or `>`: it continues no name. */
export const START_FRESH = 1;
/** Text that starts the name of an attribute without a value, on an HTML element (`checked`). */
export const START_BARE_NAME = 2;
/** Text that starts any other name (`placeholder="…"`). */
export const START_NAME = 4;
/** Text that starts with an `=`, after whitespace or not. */
export const START_EQUALS = 8;
/** Text whose start the reading cannot tell (a value tag right after). */
export const START_UNKNOWN = 16;

/** One section, comment or other `{{…}}` tag of a start tag's attribute list, in order. */
export interface JoinTag {
  readonly kind: "open" | "close" | "comment" | "other";
  /** An open tag of an inverted section (`{{^a}}`), or the close tag of one: the block renders at most once. */
  readonly inverted: boolean;
  /** The index (in the same list) of the section's other tag; -1 for a comment, or a partner elsewhere. */
  readonly partner: number;
  /** For the first tag of a run of touching tags: what the template text before the run ends with (`END_*`). */
  readonly endsBefore: number | null;
  /** For the last tag of a run: what the template text after the run starts with (`START_*`). */
  readonly startsAfter: number | null;
}

/** Whether every text ending in `ends` may be followed by every text starting in `starts`. */
function joinsHold(ends: number, starts: number): boolean {
  if (ends & END_UNKNOWN || starts & (START_UNKNOWN | START_EQUALS)) return false;
  if (ends & END_TAG_NAME && starts & ~START_FRESH) return false;
  if (ends & END_ATTRIBUTE_NAME && starts & START_NAME) return false;
  return true;
}

/**
 * Whether every join any render makes at the tags of one start tag's
 * attribute list keeps its attributes as the reading has them (see the
 * file note). `tags` are that list's tags in order; a tag whose partner is
 * outside it, or that is neither a section tag nor a comment, makes it fail.
 */
export function attributeJoinsHold(tags: readonly JoinTag[]): boolean {
  const n = tags.length;
  // Before and after each tag: the kinds of text that end there, and that start there.
  const endBefore = new Array<number>(n).fill(0);
  const endAfter = new Array<number>(n).fill(0);
  const startBefore = new Array<number>(n).fill(0);
  const startAfter = new Array<number>(n).fill(0);
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < n; k += 1) {
      const t = tags[k] as JoinTag;
      const before = t.endsBefore ?? endAfter[k - 1] ?? END_UNKNOWN;
      let after = before;
      if (t.kind === "other" || (t.kind !== "comment" && t.partner < 0)) after |= END_UNKNOWN;
      // Repeated, a block's start follows its own end; skipped, the close follows what preceded the open.
      else if (t.kind === "open" && !t.inverted) after |= endBefore[t.partner] as number;
      else if (t.kind === "close") after |= endBefore[t.partner] as number;
      if (before !== endBefore[k] || after !== endAfter[k]) changed = true;
      endBefore[k] = before;
      endAfter[k] = after;
    }
    for (let k = n - 1; k >= 0; k -= 1) {
      const t = tags[k] as JoinTag;
      const after = t.startsAfter ?? startBefore[k + 1] ?? START_UNKNOWN;
      let before = after;
      if (t.kind === "other" || (t.kind !== "comment" && t.partner < 0)) before |= START_UNKNOWN;
      // Skipped, an open is followed by what follows its close; repeated, a close by its block's start.
      else if (t.kind === "open") before |= startAfter[t.partner] as number;
      else if (t.kind === "close" && !t.inverted) before |= startAfter[t.partner] as number;
      if (before !== startBefore[k] || after !== startAfter[k]) changed = true;
      startBefore[k] = before;
      startAfter[k] = after;
    }
  }
  for (let k = 0; k < n; k += 1) {
    if (!joinsHold(endBefore[k] as number, startBefore[k] as number)) return false;
    if (!joinsHold(endAfter[k] as number, startAfter[k] as number)) return false;
  }
  return true;
}
