// SPDX-License-Identifier: MPL-2.0

/**
 * A line diff for reviewing code (#2047): what a plugin update changes in
 * the source the Owner approved.
 *
 * Myers' algorithm (shortest edit script), so an inserted line shifts
 * nothing after it; the chat's diffs compare line by position, which is
 * enough for a field value but marks the rest of a file changed after one
 * inserted line. The common start and end are taken off first, so a small
 * change to a long file costs little. Bounded: a diff needing more than
 * `maxEdits` insertions and deletions is reported as too large to show
 * instead of being computed (its trace grows with the square of the edits).
 */

/** One line of a hunk, with its numbers in the old and new file (1-based). */
export interface DiffLine {
  readonly kind: "ctx" | "del" | "add";
  readonly text: string;
  readonly oldNo: number | null;
  readonly newNo: number | null;
}

/** A run of changes with the unchanged lines around it. */
export interface DiffHunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly DiffLine[];
}

/** What {@link diffLines} found. */
export type LineDiff =
  | { readonly kind: "same" }
  | {
      readonly kind: "changed";
      readonly added: number;
      readonly removed: number;
      readonly hunks: readonly DiffHunk[];
    }
  | { readonly kind: "too_large"; readonly maxEdits: number };

/** Options of {@link diffLines}. */
export interface LineDiffOptions {
  /** Unchanged lines shown around each change. */
  readonly context?: number;
  /** More insertions and deletions than this are not computed. */
  readonly maxEdits?: number;
}

type Edit = "eq" | "del" | "add";

/**
 * The shortest edit script turning `a` into `b`, or null when it needs more
 * than `maxEdits` edits.
 */
function editScript(a: readonly string[], b: readonly string[], maxEdits: number): Edit[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v[-d..d] as it was after step d.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (found < 0) return null;
  const at = (d: number, k: number): number => trace[d]?.[k + d] ?? 0;
  const out: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const k = x - y;
    const down = k === -d || (k !== d && at(d - 1, k - 1) < at(d - 1, k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(d - 1, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push("eq");
      x--;
      y--;
    }
    if (down) {
      out.push("add");
      y--;
    } else {
      out.push("del");
      x--;
    }
  }
  while (x > 0 && y > 0) {
    out.push("eq");
    x--;
    y--;
  }
  return out.reverse();
}

/** Lines of `text`; a final newline ends the last line, it does not start one. */
function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The changes from `before` to `after`, by line, grouped into hunks with
 * `context` unchanged lines around each change.
 */
export function diffLines(before: string, after: string, opts: LineDiffOptions = {}): LineDiff {
  const context = opts.context ?? 3;
  const maxEdits = opts.maxEdits ?? 1000;
  if (before === after) return { kind: "same" };
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const middle = editScript(a.slice(start, endA), b.slice(start, endB), maxEdits);
  if (middle === null) return { kind: "too_large", maxEdits };
  const edits: Edit[] = [
    ...Array<Edit>(start).fill("eq"),
    ...middle,
    ...Array<Edit>(a.length - endA).fill("eq"),
  ];

  const lines: DiffLine[] = [];
  let ai = 0;
  let bi = 0;
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    if (edit === "eq") {
      lines.push({ kind: "ctx", text: a[ai] ?? "", oldNo: ai + 1, newNo: bi + 1 });
      ai++;
      bi++;
    } else if (edit === "del") {
      lines.push({ kind: "del", text: a[ai] ?? "", oldNo: ai + 1, newNo: null });
      ai++;
      removed++;
    } else {
      lines.push({ kind: "add", text: b[bi] ?? "", oldNo: null, newNo: bi + 1 });
      bi++;
      added++;
    }
  }
  // A line diff of two texts that differ only in a final newline has no
  // changed line; say so rather than show an empty diff.
  if (added === 0 && removed === 0) return { kind: "same" };

  const hunks: DiffHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.kind === "ctx") {
      i++;
      continue;
    }
    const from = Math.max(0, i - context);
    let to = i;
    // Extend over changes closer together than two contexts.
    for (;;) {
      while (to < lines.length && lines[to]?.kind !== "ctx") to++;
      let next = to;
      while (next < lines.length && lines[next]?.kind === "ctx") next++;
      if (next < lines.length && next - to <= 2 * context) to = next;
      else break;
    }
    const end = Math.min(lines.length, to + context);
    const slice = lines.slice(from, end);
    const first = slice[0];
    hunks.push({
      oldStart: first?.oldNo ?? slice.find((l) => l.oldNo !== null)?.oldNo ?? 1,
      newStart: first?.newNo ?? slice.find((l) => l.newNo !== null)?.newNo ?? 1,
      lines: slice,
    });
    i = end;
  }
  return { kind: "changed", added, removed, hunks };
}
