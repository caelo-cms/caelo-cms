// SPDX-License-Identifier: MPL-2.0

/**
 * S3 (#1876, epic #1872) — where a composed page's own body ends and its
 * layout's chrome begins, for the content feed only.
 *
 * The final HTML does not say which of its runs are the page's own (the
 * template's body region with its blocks and the page's placements) and
 * which are the layout's (each header, breadcrumb or footer placement, and
 * the layout's own markup between them). The feed stores and delivers the
 * layout's parts by the hash of their facts, once however many pages show
 * them, so the composer marks the boundaries ({@link PAGE_BODY_START},
 * {@link PAGE_BODY_STOP} around the content slot, {@link PAGE_PART_CUT} on
 * both sides of every layout placement) when the build asks it to
 * (`ComposeWithLayoutInput.markParts`). The marks ride through the passes
 * after compose like the feed's placement stamps and the plugin-asset mark
 * do, and {@link splitPageParts} removes them before the file is written,
 * keeping where they stood as offsets into the HTML that ships.
 *
 * A mark holds U+0000, which no stored text can hold, and a token drawn
 * when this process started, which no content can know: nothing a module
 * or a plugin writes can forge one. Only the process that composed the page
 * reads its marks (the generator composes and extracts in one process).
 */

const TOKEN = globalThis.crypto.randomUUID();

/** The head every mark starts with: `splitPageParts` finds them by it. */
const MARK_HEAD = "\u0000caelo:part:";

/** Where the page's own body (the layout's `content` slot) begins. */
export const PAGE_BODY_START = `${MARK_HEAD}${TOKEN}:body-start\u0000`;
/** Where the page's own body ends. */
export const PAGE_BODY_STOP = `${MARK_HEAD}${TOKEN}:body-stop\u0000`;
/** A boundary between two parts of the layout's chrome (each side of a layout placement). */
export const PAGE_PART_CUT = `${MARK_HEAD}${TOKEN}:cut\u0000`;

/**
 * The most chrome parts a page has on either side of its body (each
 * layout placement is one or two, the layout's own markup between them
 * one more): what the content feed stores per page. Past it, the read that
 * cuts the parts joins the stretches beyond the last but one into the
 * side's last part, in their order (plugin-host `staged-page-facts.ts`).
 */
export const MAX_CHROME_PARTS_PER_SIDE = 200;

/** A page with its part marks removed, and where they stood. */
export interface PageParts {
  /** The HTML as it ships: every mark of this process removed. */
  readonly html: string;
  /**
   * The offsets into {@link html} of every boundary, ascending: the body's
   * start and stop and every cut. Text before an offset belongs to the part
   * before it.
   */
  readonly boundaries: readonly number[];
  /**
   * Each mark's kind and offset, without the process token (`c` a cut,
   * `s` the body's start, `e` its stop: `"c6,c18,s18,e32"`): what a hash of
   * the page's partition depends on, the same in every process. A layout or
   * template edit that moves markup across a boundary without changing the
   * HTML changes it (Codex on #1952).
   */
  readonly marks: string;
  /**
   * The page's own body as `[start, stop)` offsets into {@link html}, or
   * null when the page carries no body marks, or more than one body (a
   * layout that places its `content` slot twice): then nothing is told
   * apart and the whole page is the page's own.
   */
  readonly body: {
    readonly start: number;
    readonly stop: number;
    /**
     * The body-start mark's index in {@link boundaries}: the body is the
     * stretch after it, also when its stop mark shares its offset (an
     * empty body) or a cut does.
     */
    readonly index: number;
  } | null;
}

/**
 * The page without its part marks, and where they stood. Linear: one
 * `indexOf` scan for the marks' common head.
 *
 * @example
 *   splitPageParts(`<body>${PAGE_PART_CUT}<nav>…</nav>${PAGE_PART_CUT}${PAGE_BODY_START}<main>…</main>${PAGE_BODY_STOP}</body>`)
 *   // → { html: "<body><nav>…</nav><main>…</main></body>", boundaries: [6, 18, 18, 32],
 *   //     marks: "c6,c18,s18,e32", body: { start: 18, stop: 32, index: 2 } }
 */
export function splitPageParts(html: string): PageParts {
  let at = html.indexOf(MARK_HEAD);
  if (at === -1) return { html, boundaries: [], marks: "", body: null };
  let out = "";
  let from = 0;
  const boundaries: number[] = [];
  const kinds: string[] = [];
  /** Indexes into `boundaries`. */
  const starts: number[] = [];
  const stops: number[] = [];
  while (at !== -1) {
    const mark = html.startsWith(PAGE_PART_CUT, at)
      ? PAGE_PART_CUT
      : html.startsWith(PAGE_BODY_START, at)
        ? PAGE_BODY_START
        : html.startsWith(PAGE_BODY_STOP, at)
          ? PAGE_BODY_STOP
          : null;
    if (mark === null) {
      // Another process's mark, or text that only looks like one: kept.
      at = html.indexOf(MARK_HEAD, at + 1);
      continue;
    }
    out += html.slice(from, at);
    const offset = out.length;
    boundaries.push(offset);
    kinds.push(mark === PAGE_PART_CUT ? "c" : mark === PAGE_BODY_START ? "s" : "e");
    if (mark === PAGE_BODY_START) starts.push(boundaries.length - 1);
    else if (mark === PAGE_BODY_STOP) stops.push(boundaries.length - 1);
    from = at + mark.length;
    at = html.indexOf(MARK_HEAD, from);
  }
  out += html.slice(from);
  const index = starts[0];
  const stopIndex = stops[0];
  const body =
    starts.length === 1 &&
    stops.length === 1 &&
    index !== undefined &&
    stopIndex !== undefined &&
    index < stopIndex
      ? {
          start: boundaries[index] as number,
          stop: boundaries[stopIndex] as number,
          index,
        }
      : null;
  return {
    html: out,
    boundaries,
    marks: boundaries.map((b, i) => `${kinds[i]}${b}`).join(","),
    body,
  };
}

/** The page as it ships: {@link splitPageParts} without the offsets. */
export function stripPageParts(html: string): string {
  return html.includes(MARK_HEAD) ? splitPageParts(html).html : html;
}

/**
 * Review of #1952 (N5) — fails loudly when `html` still holds a mark's
 * head: a mark this process did not draw (it is kept by
 * {@link splitPageParts}) must never reach a file a visitor downloads.
 *
 * @param where - the file or page the HTML belongs to, for the message.
 */
export function assertNoPageParts(html: string, where: string): void {
  if (html.includes(MARK_HEAD))
    throw new Error(
      `${where}: the page still holds a content-feed part mark after the marks were removed (U+0000 + "caelo:part:") — a mark another process drew, or one the build moved out of place; a Caelo fault, report it with bug_report`,
    );
}
