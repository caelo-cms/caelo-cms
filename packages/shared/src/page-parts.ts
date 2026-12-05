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
   * The page's own body as `[start, stop)` offsets into {@link html}, or
   * null when the page carries no body marks, or more than one body (a
   * layout that places its `content` slot twice): then nothing is told
   * apart and the whole page is the page's own.
   */
  readonly body: { readonly start: number; readonly stop: number } | null;
}

/**
 * The page without its part marks, and where they stood. Linear: one
 * `indexOf` scan for the marks' common head.
 *
 * @example
 *   splitPageParts(`<body>${PAGE_PART_CUT}<nav>…</nav>${PAGE_PART_CUT}${PAGE_BODY_START}<main>…</main>${PAGE_BODY_STOP}</body>`)
 *   // → { html: "<body><nav>…</nav><main>…</main></body>", boundaries: [6, 18, 18, 32], body: { start: 18, stop: 32 } }
 */
export function splitPageParts(html: string): PageParts {
  let at = html.indexOf(MARK_HEAD);
  if (at === -1) return { html, boundaries: [], body: null };
  let out = "";
  let from = 0;
  const boundaries: number[] = [];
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
    if (mark === PAGE_BODY_START) starts.push(offset);
    else if (mark === PAGE_BODY_STOP) stops.push(offset);
    from = at + mark.length;
    at = html.indexOf(MARK_HEAD, from);
  }
  out += html.slice(from);
  const start = starts[0];
  const stop = stops[0];
  const body =
    starts.length === 1 && stops.length === 1 && start !== undefined && stop !== undefined
      ? start <= stop
        ? { start, stop }
        : null
      : null;
  return { html: out, boundaries, body };
}

/** The page as it ships: {@link splitPageParts} without the offsets. */
export function stripPageParts(html: string): string {
  return html.includes(MARK_HEAD) ? splitPageParts(html).html : html;
}
