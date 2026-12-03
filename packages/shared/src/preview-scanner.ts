// SPDX-License-Identifier: MPL-2.0

/**
 * `<caelo-slot name="…">…</caelo-slot>` scanner backed by `htmlparser2`'s
 * Parser. Replaces the inner HTML of each named slot with caller-supplied
 * content, leaving every byte outside the slots unchanged.
 *
 * Why a real parser: the previous regex-based version mishandled comments
 * (`<!-- <caelo-slot> -->`), CDATA, and attributes containing `<`, and
 * required hand-rolled "no nested slots" detection. htmlparser2 is MIT,
 * tiny, and dependency-free — same parser the larger Cheerio/Jsdom-style
 * tools use under the hood.
 *
 * Invariants preserved from the regex version:
 *   - Bytes outside `<caelo-slot>` ranges are byte-stable in the output.
 *   - The `<caelo-slot ...>` opening + closing tags themselves are
 *     preserved (only inner HTML is replaced) so CSS selectors keep matching.
 *   - Nested `<caelo-slot>` inside another `<caelo-slot>` is rejected.
 *   - Unterminated openers are rejected.
 */

import { Parser } from "htmlparser2";

const SLOT_TAG = "caelo-slot";

/**
 * P6.7.6 review pass — return the list of `<caelo-slot name="…">` slot
 * names declared in `html`, in source order. Used by the layout-aware
 * composer to validate that a layout declares the required `content`
 * slot before rendering, so misconfigurations error loudly per the
 * no-fallbacks invariant. Walks the same htmlparser2 Parser as
 * `applySlotReplacements` so attribute quoting / ordering / whitespace
 * are handled uniformly.
 */
export function listSlotNames(html: string): readonly string[] {
  const names: string[] = [];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name !== SLOT_TAG) return;
        names.push(attrs.name ?? "");
      },
    },
    { lowerCaseTags: true, recognizeSelfClosing: false },
  );
  parser.write(html);
  parser.end();
  return names;
}

/**
 * P6.7.6 review pass — when a rendered template body is exactly one
 * top-level `<caelo-slot name="content">…</caelo-slot>` element
 * (typical of legacy templates whose body wraps the slot directly),
 * peel the wrapper and return just its inner HTML. Returns `null` when
 * the body has multiple top-level elements, no top-level content slot,
 * or any other shape — so the caller can fall back to using the body
 * as-is.
 *
 * Replaces the previous regex-based peel which silently failed on
 * single-quote attributes, attribute reordering, or whitespace
 * variations.
 */
export function extractInnerOfTopLevelContentSlot(html: string): string | null {
  let depth = 0;
  let topLevelOpens = 0;
  let topLevelTextBetween = false;
  let contentSlotInnerStart = -1;
  let contentSlotInnerEnd = -1;
  let foundContentSlot = false;
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (depth === 0) {
          topLevelOpens += 1;
          if (name === SLOT_TAG && attrs.name === "content" && topLevelOpens === 1) {
            foundContentSlot = true;
            contentSlotInnerStart = parser.endIndex + 1;
          } else {
            // #1875 — a first top-level element that is no content slot, or a
            // second one: the answer is null whatever follows, so the rest
            // of the page (every module of it) is not read.
            parser.pause();
          }
        }
        depth += 1;
      },
      onclosetag(name) {
        depth -= 1;
        if (depth === 0 && name === SLOT_TAG && foundContentSlot && contentSlotInnerEnd === -1) {
          contentSlotInnerEnd = parser.startIndex;
        }
      },
      ontext(text) {
        if (depth === 0 && text.trim().length > 0) {
          topLevelTextBetween = true;
          // #1875 — text beside the slot: null whatever follows.
          parser.pause();
        }
      },
    },
    { lowerCaseTags: true, recognizeSelfClosing: false },
  );
  parser.write(html);
  parser.end();
  if (
    !foundContentSlot ||
    topLevelOpens !== 1 ||
    topLevelTextBetween ||
    contentSlotInnerStart === -1 ||
    contentSlotInnerEnd === -1
  ) {
    return null;
  }
  return html.slice(contentSlotInnerStart, contentSlotInnerEnd);
}

export interface SlotReplacement {
  /** Inner HTML for each `<caelo-slot name="…">`. */
  readonly contentByName: ReadonlyMap<string, string>;
  /**
   * #1929 review — offsets in the template's own text (outside any slot's
   * inner HTML) whose place in the output is wanted (`ScanResult.anchorsAt`).
   */
  readonly anchors?: readonly number[];
}

export interface ScanResult {
  readonly html: string;
  /** Where each of `SlotReplacement.anchors` stands in `html`, in the same order. */
  readonly anchorsAt: readonly number[];
  readonly replacedSlots: readonly string[];
  readonly missingSlots: readonly string[];
}

interface SlotRange {
  readonly name: string;
  /** Byte offset just after the opening `>`. */
  readonly innerStart: number;
  /** Byte offset of the opening `<` of the closing tag. */
  readonly innerEnd: number;
}

/**
 * Returns a copy of `templateHtml` where each `<caelo-slot name="X">…</caelo-slot>`
 * has its inner HTML replaced by `replacement.contentByName.get(X)`. Slots
 * with no entry render EMPTY and are reported in `missingSlots`: whatever
 * the template author typed between the tags (a `_`, "…", sample markup)
 * is authoring scaffolding, never page content, and this output is what
 * visitors get (#1085). The editor learns about an empty block from
 * `missingSlots`, not from a glyph on the page.
 *
 * Throws on nested or unbalanced slot markers — those are template-author
 * bugs and silently smoothing them over would just defer the discovery.
 */
export function applySlotReplacements(
  templateHtml: string,
  replacement: SlotReplacement,
): ScanResult {
  const ranges: SlotRange[] = [];
  let openName: string | null = null;
  let openInnerStart = 0;
  let openOpenStart = 0;

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name !== SLOT_TAG) return;
        if (openName !== null) {
          throw new Error(`nested <caelo-slot> not allowed (at offset ${parser.startIndex})`);
        }
        openName = attrs.name ?? "";
        // `endIndex` of the opening tag points at the closing `>`; the inner
        // HTML therefore starts one byte later.
        openOpenStart = parser.startIndex;
        openInnerStart = parser.endIndex + 1;
      },
      onclosetag(name) {
        if (name !== SLOT_TAG) return;
        if (openName === null) {
          throw new Error(`closing </caelo-slot> with no opener (at offset ${parser.startIndex})`);
        }
        // htmlparser2 auto-closes unterminated tags at EOF — detect that case
        // by verifying the source actually contains `</caelo-slot>` at the
        // reported offset. Auto-closed tags fire onclosetag at EOF without a
        // matching `</` in the input.
        const hasExplicitClose = templateHtml
          .slice(parser.startIndex, parser.startIndex + SLOT_TAG.length + 3)
          .toLowerCase()
          .startsWith(`</${SLOT_TAG}`);
        if (!hasExplicitClose) {
          throw new Error(
            `unterminated <caelo-slot name="${openName}"> at offset ${openOpenStart}`,
          );
        }
        ranges.push({
          name: openName,
          innerStart: openInnerStart,
          innerEnd: parser.startIndex,
        });
        openName = null;
      },
    },
    // recognizeSelfClosing handles `<caelo-slot name="x" />` style; we still
    // require an explicit close tag so that case skips replacement (matches
    // the documented "self-close passes through" limitation).
    { lowerCaseTags: true, recognizeSelfClosing: false },
  );
  parser.write(templateHtml);
  parser.end();

  if (openName !== null) {
    throw new Error(`unterminated <caelo-slot name="${openName}"> at offset ${openOpenStart}`);
  }

  const parts: string[] = [];
  const replaced: string[] = [];
  const missing: string[] = [];
  const anchors = replacement.anchors ?? [];
  const anchorsAt = [...anchors];
  let cursor = 0;
  for (const range of ranges) {
    parts.push(templateHtml.slice(cursor, range.innerStart));
    // A filled slot's inner HTML becomes its content; a missing one's goes.
    let grew = -(range.innerEnd - range.innerStart);
    if (replacement.contentByName.has(range.name)) {
      const content = replacement.contentByName.get(range.name) ?? "";
      parts.push(content);
      replaced.push(range.name);
      grew += content.length;
    } else {
      missing.push(range.name);
    }
    // An anchor after this slot moves by what the slot's content added.
    for (const [k, a] of anchors.entries()) {
      if (a >= range.innerEnd) anchorsAt[k] = (anchorsAt[k] as number) + grew;
    }
    cursor = range.innerEnd;
  }
  parts.push(templateHtml.slice(cursor));
  return { html: parts.join(""), anchorsAt, replacedSlots: replaced, missingSlots: missing };
}

/** Where a template's own body content stands ({@link templateBodyRegion}). */
export interface TemplateBodyRegion {
  /** Offset right after its `<body …>` start tag. */
  readonly start: number;
  /** Offset of its `</body>` end tag. */
  readonly end: number;
}

const BODY_REGIONS = new Map<string, TemplateBodyRegion | null>();
const BODY_REGION_CACHE_SIZE = 256;

/**
 * #1875 review — the region of a template's own markup between its `<body …>`
 * start tag and its `</body>` end tag, found by the HTML tokenizer in the
 * template itself (never by a regex over a rendered page, where a module's
 * `<script>` string or comment could hold `</body>` text); null when the
 * template has no explicit pair, and the whole text is its body. The layout
 * takes this region of the rendered template, its slots filled, as the
 * page's body. Worked out once per template text (the recent ones kept).
 */
export function templateBodyRegion(html: string): TemplateBodyRegion | null {
  const hit = BODY_REGIONS.get(html);
  if (hit !== undefined) return hit;
  let start = -1;
  let end = -1;
  const parser = new Parser(
    {
      onopentag(name) {
        if (name === "body" && start === -1) start = parser.endIndex + 1;
      },
      onclosetag(name) {
        if (name !== "body" || start === -1 || end !== -1) return;
        // An implied close at the end of the text is no `</body>` in it.
        if (html.slice(parser.startIndex, parser.startIndex + 6).toLowerCase() === "</body") {
          end = parser.startIndex;
        }
      },
    },
    { lowerCaseTags: true, recognizeSelfClosing: false },
  );
  parser.write(html);
  parser.end();
  const region = start !== -1 && end >= start ? { start, end } : null;
  BODY_REGIONS.set(html, region);
  if (BODY_REGIONS.size > BODY_REGION_CACHE_SIZE) {
    const oldest = BODY_REGIONS.keys().next().value;
    if (oldest !== undefined) BODY_REGIONS.delete(oldest);
  }
  return region;
}

/** Where a frame's own `</head>` and `</body>` end tags stand ({@link frameCloses}). */
export interface FrameCloses {
  readonly head: number | null;
  readonly body: number | null;
}

const FRAME_CLOSES = new Map<string, FrameCloses>();

/**
 * #1929 review — the offsets of a layout's own `</head>` and `</body>` end
 * tags, found by the tokenizer in the layout itself (never in a rendered
 * page, where a module's `<script>` string may hold either as text). The
 * composer injects the head fragments and the module script there. Null
 * where the layout has no such tag. Worked out once per layout text.
 */
export function frameCloses(html: string): FrameCloses {
  const hit = FRAME_CLOSES.get(html);
  if (hit !== undefined) return hit;
  let head: number | null = null;
  let body: number | null = null;
  const parser = new Parser(
    {
      onclosetag(name) {
        if (name !== "head" && name !== "body") return;
        // An implied close (at the end of the text, or the head's before
        // the body) is no end tag in the layout.
        if (
          html.slice(parser.startIndex, parser.startIndex + 2 + name.length).toLowerCase() !==
          `</${name}`
        ) {
          return;
        }
        if (name === "head" && head === null) head = parser.startIndex;
        if (name === "body" && body === null) body = parser.startIndex;
      },
    },
    { lowerCaseTags: true, recognizeSelfClosing: false },
  );
  parser.write(html);
  parser.end();
  const closes = { head, body };
  FRAME_CLOSES.set(html, closes);
  if (FRAME_CLOSES.size > BODY_REGION_CACHE_SIZE) {
    const oldest = FRAME_CLOSES.keys().next().value;
    if (oldest !== undefined) FRAME_CLOSES.delete(oldest);
  }
  return closes;
}
