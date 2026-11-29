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
 * - after a `/`, the same, and on an SVG or MathML element not the tag's
 *   `>`: `/>` closes such an element, so what follows it would land outside
 *   (`<foreignObject/{{#r}} a{{/r}}>` empty is `<foreignObject/>`, and a
 *   `<textarea>`'s link inside becomes the page's), while the reading,
 *   with a marker between the two, never closes it (#1818 review);
 * - after a tag name, only whitespace, `/` or `>` (else another element);
 * - after a name without a value, whitespace, `/`, `>`, or another name
 *   without a value on an HTML element (the join is one more attribute
 *   without a value, which moves nothing).
 *
 * Kinds are sets of bits, so a template with thousands of tags in one start
 * tag is still linear per pass; the passes repeat only until no set grows,
 * which takes about as many passes as sections are nested.
 */

/** Text that ends in whitespace or a closing quote: whatever follows starts a new attribute. */
export const END_FRESH = 1;
/** Text that ends with the name of an attribute that has no value (`required`). */
export const END_ATTRIBUTE_NAME = 2;
/** Text that ends with the element's name (`<input`). */
export const END_TAG_NAME = 4;
/** Text whose end the reading cannot tell (a value tag right before). */
export const END_UNKNOWN = 8;
/** Text that ends in `/`: like whitespace, but `/>` closes an SVG or MathML element. */
export const END_SLASH = 16;

/** Text that starts with whitespace or `/`: it continues no name. */
export const START_FRESH = 1;
/** Text that starts the name of an attribute without a value, on an HTML element (`checked`). */
export const START_BARE_NAME = 2;
/** Text that starts any other name (`placeholder="…"`). */
export const START_NAME = 4;
/** Text that starts with an `=`, after whitespace or not. */
export const START_EQUALS = 8;
/** Text whose start the reading cannot tell (a value tag right after). */
export const START_UNKNOWN = 16;
/** Text that starts with the tag's `>`. */
export const START_GREATER_THAN = 32;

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
  /** The tag's `[start, end)` in the template: the text after the run starts at the last one's end. */
  readonly start: number;
  readonly end: number;
}

/** The `START_*` kinds, by bit. */
const START_KINDS = [
  START_FRESH,
  START_BARE_NAME,
  START_NAME,
  START_EQUALS,
  START_UNKNOWN,
  START_GREATER_THAN,
] as const;

/**
 * What can start after a place: per `START_*` kind (by its index in
 * {@link START_KINDS}) the earliest template offset a text of that kind
 * starts at, Infinity when none. A join that fails changes the reading from
 * where the text after it starts (what precedes it keeps its tokens, a name
 * at most continued), so that offset is where the values stop being trusted.
 */
type Starts = number[];

const noStarts = (): Starts => START_KINDS.map(() => Number.POSITIVE_INFINITY);

/** `kind` (a `START_*` bit) starting at `at`. */
function startsOf(kind: number, at: number): Starts {
  return START_KINDS.map((k) => (k === kind ? at : Number.POSITIVE_INFINITY));
}

/** `into` with `from` merged in, kind by kind; whether that changed it. */
function mergeStarts(into: Starts, from: Starts | undefined): boolean {
  if (from === undefined) return false;
  let changed = false;
  for (let k = 0; k < into.length; k += 1) {
    if ((from[k] as number) < (into[k] as number)) {
      into[k] = from[k] as number;
      changed = true;
    }
  }
  return changed;
}

/**
 * Whether a text ending in `end` (one `END_*` bit) may be followed by one
 * starting in `start` (one `START_*` bit); `foreign`: on an SVG or MathML
 * element.
 */
function joinHolds(end: number, start: number, foreign: boolean): boolean {
  if (end === END_UNKNOWN || start === START_UNKNOWN || start === START_EQUALS) return false;
  if (end === END_TAG_NAME) return start === START_FRESH || start === START_GREATER_THAN;
  if (end === END_ATTRIBUTE_NAME) return start !== START_NAME;
  if (end === END_SLASH) return !(foreign && start === START_GREATER_THAN);
  return true;
}

/** The `END_*` bits. */
const END_KINDS = [END_FRESH, END_ATTRIBUTE_NAME, END_TAG_NAME, END_UNKNOWN, END_SLASH] as const;

/** A tag of the list at which some render makes a join that fails, and from where it changes the reading. */
export interface FailingJoin {
  /** The tag's index in the list. */
  readonly index: number;
  /** The earliest template offset the text after such a join starts at. */
  readonly from: number;
}

/**
 * The tags of one start tag's attribute list at which some render makes a
 * join that does not keep its attributes as the reading has them (see the
 * file note); none when every join holds. `tags` are that list's tags in
 * order; a tag whose partner is outside it, or that is neither a section
 * tag nor a comment, makes the joins through it unknown.
 *
 * @param options.foreign the tag is an SVG or MathML element's.
 */
export function failingJoins(
  tags: readonly JoinTag[],
  options: { readonly foreign: boolean },
): FailingJoin[] {
  const n = tags.length;
  // Before and after each tag: the kinds of text that end there, and that start there.
  const endBefore = new Array<number>(n).fill(0);
  const endAfter = new Array<number>(n).fill(0);
  const startBefore: Starts[] = tags.map(noStarts);
  const startAfter: Starts[] = tags.map(noStarts);
  const unknown = (t: JoinTag) => t.kind === "other" || (t.kind !== "comment" && t.partner < 0);
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = 0; k < n; k += 1) {
      const t = tags[k] as JoinTag;
      const before = t.endsBefore ?? endAfter[k - 1] ?? END_UNKNOWN;
      let after = before;
      if (unknown(t)) after |= END_UNKNOWN;
      // Repeated, a block's start follows its own end; skipped, the close follows what preceded the open.
      else if (t.kind === "open" && !t.inverted) after |= endBefore[t.partner] as number;
      else if (t.kind === "close") after |= endBefore[t.partner] as number;
      if (before !== endBefore[k] || after !== endAfter[k]) changed = true;
      endBefore[k] = before;
      endAfter[k] = after;
    }
    for (let k = n - 1; k >= 0; k -= 1) {
      const t = tags[k] as JoinTag;
      const after = startAfter[k] as Starts;
      if (t.startsAfter !== null)
        changed = mergeStarts(after, startsOf(t.startsAfter, t.end)) || changed;
      else
        changed =
          mergeStarts(after, startBefore[k + 1] ?? startsOf(START_UNKNOWN, t.end)) || changed;
      const before = startBefore[k] as Starts;
      changed = mergeStarts(before, after) || changed;
      // What a section elsewhere renders is unknown from its tag on.
      if (unknown(t)) changed = mergeStarts(before, startsOf(START_UNKNOWN, t.start)) || changed;
      // Skipped, an open is followed by what follows its close; repeated, a close by its block's start.
      else if (t.kind === "open") changed = mergeStarts(before, startAfter[t.partner]) || changed;
      else if (t.kind === "close" && !t.inverted) {
        changed = mergeStarts(before, startAfter[t.partner]) || changed;
      }
    }
  }
  const failing: FailingJoin[] = [];
  for (let k = 0; k < n; k += 1) {
    let from = Number.POSITIVE_INFINITY;
    for (const [ends, starts] of [
      [endBefore[k] as number, startBefore[k] as Starts],
      [endAfter[k] as number, startAfter[k] as Starts],
    ] as const) {
      for (const end of END_KINDS) {
        if (!(ends & end)) continue;
        START_KINDS.forEach((start, s) => {
          const at = starts[s] as number;
          if (at !== Number.POSITIVE_INFINITY && !joinHolds(end, start, options.foreign)) {
            from = Math.min(from, at);
          }
        });
      }
    }
    if (from !== Number.POSITIVE_INFINITY) failing.push({ index: k, from });
  }
  return failing;
}
