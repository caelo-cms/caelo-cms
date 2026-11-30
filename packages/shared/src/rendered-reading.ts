// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 — a rendered module's HTML read as a browser reads it, so the
 * render-time verification (`template-verification.ts`) can say where each
 * byte range of it landed: in a start tag (which attribute's value), a
 * comment, or which text node, and what is open around that node.
 *
 * parse5 (an implementation of the HTML standard's tokenizer and tree
 * construction, foreign content included) parses the text as a `<body>`'s
 * content with source locations. Tags, attributes and comments carry their
 * source spans. Character data does not, per character: parse5 merges the
 * characters of several tokens into one text node, and the tree builder may
 * insert them away from where they stand (foster parenting out of a table).
 * So the parser's `_insertCharacters` is observed per token: every inserted
 * character token is recorded with its source span and the text node it
 * went into. A node the tree builder moves later (the adoption agency) keeps
 * its identity, so its final place is read from the finished tree.
 *
 * `_insertCharacters` is parse5's own (exported `Parser`, marked internal);
 * parse5 is pinned to one version for this. Were it renamed, nothing would
 * be recorded and every value in text would read as placed nowhere and be
 * refused: the verification fails closed, and its tests fail loudly.
 */

import {
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  html as H,
  Parser,
  type Token,
  type TreeAdapter,
} from "parse5";
import { selectDivergence } from "./template-contexts.js";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type TextNode = DefaultTreeAdapterTypes.TextNode;
type CommentNode = DefaultTreeAdapterTypes.CommentNode;

/** What is open around a node: its parent element, and the nearest SVG/MathML and `<select>` around it. */
export interface NodeContext {
  readonly parent: Element | null;
  /** The nearest SVG or MathML element among the parent and its ancestors, or null. */
  readonly foreign: Element | null;
  /** The nearest HTML `<select>` among the parent and its ancestors, or null. */
  readonly select: Element | null;
}

/** A source span `[start, end)` of the parsed text. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** A rendered text read as a browser reads it ({@link readRendered}). */
export interface RenderedReading {
  readonly text: string;
  readonly root: DefaultTreeAdapterTypes.DocumentFragment;
  /** Where markup inside a `<select>` starts that browsers and parse5 read differently, or Infinity. */
  readonly selectFrom: number;
  /** The context of a node of the tree (its parent's, for an element). */
  contextOf(node: Node): NodeContext | undefined;
  /** The element whose start tag's source holds `[start, end)`, if one does. */
  startTagAt(start: number, end: number): Element | undefined;
  /** The element whose start tag's source starts at `at`, if one does. */
  startTagStartingAt(at: number): Element | undefined;
  /** Whether `at` lies inside a start or end tag's source, past its first character. */
  insideTag(at: number): boolean;
  /** The comment (or doctype, `null` node) whose source holds `[start, end)`, if one does. */
  commentAt(start: number, end: number): { readonly node: CommentNode | null } | undefined;
  /** The comment whose source starts at `at`, if one does. */
  commentStartingAt(at: number): CommentNode | undefined;
  /**
   * The text node the characters of `[start, end)` went into: every
   * character of it not whitespace was inserted, all into one node. Null
   * when they went into several, or (some of them) into none.
   */
  textAt(start: number, end: number): TextNode | null;
}

/**
 * Parse `text` as a `<body>`'s content (scripting on or off: a browser with
 * JavaScript off reads `<noscript>`'s content as markup), recording where
 * every character token went.
 */
export function readRendered(text: string, scripting: boolean): RenderedReading {
  let inserted: TextNode | null = null;
  const lastChild = (parent: DefaultTreeAdapterTypes.ParentNode, before?: Node) => {
    const kids = parent.childNodes;
    const at = before === undefined ? kids.length : kids.indexOf(before as never);
    const node = kids[at - 1];
    return node && node.nodeName === "#text" ? (node as TextNode) : null;
  };
  const adapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    insertText(parent, chars) {
      defaultTreeAdapter.insertText(parent, chars);
      inserted = lastChild(parent);
    },
    insertTextBefore(parent, chars, reference) {
      defaultTreeAdapter.insertTextBefore(parent, chars, reference);
      inserted = lastChild(parent, reference);
    },
    // A text node's location is recorded per token below; parse5 would copy
    // the node's location object for every token it appends (a third of the
    // parse), so text nodes keep none.
    setNodeSourceCodeLocation(node, location) {
      if (node.nodeName !== "#text") defaultTreeAdapter.setNodeSourceCodeLocation(node, location);
    },
    updateNodeSourceCodeLocation(node, location) {
      if (node.nodeName !== "#text")
        defaultTreeAdapter.updateNodeSourceCodeLocation(node, location);
    },
  };
  const chars: { readonly start: number; readonly end: number; readonly node: TextNode }[] = [];
  const body = defaultTreeAdapter.createElement("body", H.NS.HTML, []);
  const parser = Parser.getFragmentParser<DefaultTreeAdapterMap>(body, {
    treeAdapter: adapter,
    sourceCodeLocationInfo: true,
    scriptingEnabled: scripting,
  });
  const insertCharacters = parser._insertCharacters.bind(parser);
  parser._insertCharacters = (token: Token.CharacterToken) => {
    inserted = null;
    insertCharacters(token);
    const node: TextNode | null = inserted;
    if (node !== null && token.location) {
      chars.push({ start: token.location.startOffset, end: token.location.endOffset, node });
    }
  };
  parser.tokenizer.write(text, true);
  const root = parser.getFragment();
  chars.sort((a, b) => a.start - b.start);

  // One walk of the finished tree: every node's context, every start tag's
  // and comment's source span. A stack of its own, never recursion.
  const contexts = new Map<Node, NodeContext>();
  const starts: (Span & { readonly element: Element })[] = [];
  const tags: Span[] = [];
  const comments: (Span & { readonly node: CommentNode | null })[] = [];
  type Frame = { readonly node: Node; readonly ctx: NodeContext };
  const stack: Frame[] = [{ node: root, ctx: { parent: null, foreign: null, select: null } }];
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const { node, ctx } = frame;
    const kids: readonly Node[] =
      "content" in node && node.content
        ? (node.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : "childNodes" in node
          ? node.childNodes
          : [];
    for (const child of kids) {
      contexts.set(child, ctx);
      const loc = (
        child as {
          sourceCodeLocation?: {
            readonly startOffset: number;
            readonly endOffset: number;
            readonly startTag?: { readonly startOffset: number; readonly endOffset: number };
            readonly endTag?: { readonly startOffset: number; readonly endOffset: number };
          } | null;
        }
      ).sourceCodeLocation;
      if (child.nodeName === "#comment" || child.nodeName === "#documentType") {
        if (loc) {
          comments.push({
            start: loc.startOffset,
            end: loc.endOffset,
            node: child.nodeName === "#comment" ? (child as CommentNode) : null,
          });
        }
        continue;
      }
      if (!("tagName" in child)) continue;
      const element = child as Element;
      if (loc?.startTag) {
        starts.push({ start: loc.startTag.startOffset, end: loc.startTag.endOffset, element });
        tags.push({ start: loc.startTag.startOffset, end: loc.startTag.endOffset });
      }
      if (loc?.endTag) tags.push({ start: loc.endTag.startOffset, end: loc.endTag.endOffset });
      const html = element.namespaceURI === H.NS.HTML;
      stack.push({
        node: element,
        ctx: {
          parent: element,
          foreign: html ? ctx.foreign : element,
          select: html && element.tagName === "select" ? element : ctx.select,
        },
      });
    }
  }
  // A formatting element the parser reopens is a second element with the
  // first one's start tag: the first stands for both.
  starts.sort((a, b) => a.start - b.start);
  tags.sort((a, b) => a.start - b.start);
  comments.sort((a, b) => a.start - b.start);

  /**
   * The span of `spans` (sorted by start) with the greatest start at or
   * before `at`; the first of several with that start (a reopened element
   * repeats its start tag).
   */
  const lastAtOrBefore = <S extends Span>(spans: readonly S[], at: number): S | undefined => {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((spans[mid] as S).start <= at) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return undefined;
    const start = (spans[lo - 1] as S).start;
    let first = lo - 1;
    lo = 0;
    hi = first;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((spans[mid] as S).start < start) lo = mid + 1;
      else hi = mid;
    }
    first = lo;
    return spans[first];
  };

  return {
    text,
    root,
    selectFrom: selectDivergence(root, text),
    contextOf: (node) => contexts.get(node),
    startTagAt(start, end) {
      const s = lastAtOrBefore(starts, start);
      return s !== undefined && start >= s.start && end <= s.end && start < s.end
        ? s.element
        : undefined;
    },
    startTagStartingAt(at) {
      const s = lastAtOrBefore(starts, at);
      return s?.start === at ? s.element : undefined;
    },
    insideTag(at) {
      const t = lastAtOrBefore(tags, at);
      return t !== undefined && at > t.start && at < t.end;
    },
    commentAt(start, end) {
      const c = lastAtOrBefore(comments, start);
      return c !== undefined && start >= c.start && end <= c.end && start < c.end
        ? { node: c.node }
        : undefined;
    },
    commentStartingAt(at) {
      const c = lastAtOrBefore(comments, at);
      return c?.start === at && c.node !== null ? c.node : undefined;
    },
    textAt(start, end) {
      let node: TextNode | null = null;
      let covered = start;
      // The tokens overlapping the range, in source order: tokens do not
      // overlap, so their ends are sorted too.
      let lo = 0;
      let hi = chars.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((chars[mid] as (typeof chars)[number]).end <= start) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo; k < chars.length; k += 1) {
        const c = chars[k] as (typeof chars)[number];
        if (c.start >= end && end > start) break;
        if (c.start > covered && /[^\t\n\f\r ]/.test(text.slice(covered, c.start))) return null;
        if (node !== null && c.node !== node) return null;
        node = c.node;
        covered = Math.max(covered, c.end);
        if (end === start || covered >= end) break;
      }
      if (node === null) return null;
      if (covered < end && /[^\t\n\f\r ]/.test(text.slice(covered, end))) return null;
      return node;
    },
  };
}

/** One attribute of a start tag's source, as the tokenizer reads it ({@link scanAttributes}). */
export interface ScannedAttribute {
  readonly name: string;
  /** Offsets in the tag's source of its value (without quotes); equal when it has none. */
  readonly valueStart: number;
  readonly valueEnd: number;
}

/**
 * The attributes of a start tag's source (`<name …>`), repeated ones
 * included, as the HTML tokenizer's attribute states read them; the tree
 * keeps only the first of a repeated name, so this is how the verification
 * names one. Linear: one pass over the source.
 */
export function scanAttributes(tag: string): ScannedAttribute[] {
  const ws = (c: string | undefined) =>
    c === "\t" || c === "\n" || c === "\f" || c === "\r" || c === " ";
  let i = 1;
  while (i < tag.length && !ws(tag[i]) && tag[i] !== "/" && tag[i] !== ">") i += 1;
  const out: ScannedAttribute[] = [];
  for (;;) {
    while (i < tag.length && (ws(tag[i]) || tag[i] === "/")) i += 1;
    if (i >= tag.length || tag[i] === ">") return out;
    const nameStart = i;
    i += 1; // The first character always belongs to the name (an `=` too).
    while (i < tag.length && !ws(tag[i]) && tag[i] !== "/" && tag[i] !== ">" && tag[i] !== "=") {
      i += 1;
    }
    const name = tag.slice(nameStart, i).toLowerCase();
    let j = i;
    while (j < tag.length && ws(tag[j])) j += 1;
    if (tag[j] !== "=") {
      out.push({ name, valueStart: i, valueEnd: i });
      i = j;
      continue;
    }
    j += 1;
    while (j < tag.length && ws(tag[j])) j += 1;
    const q = tag[j];
    if (q === '"' || q === "'") {
      const close = tag.indexOf(q, j + 1);
      const end = close === -1 ? tag.length : close;
      out.push({ name, valueStart: j + 1, valueEnd: end });
      i = close === -1 ? tag.length : close + 1;
    } else {
      let k = j;
      while (k < tag.length && !ws(tag[k]) && tag[k] !== ">") k += 1;
      out.push({ name, valueStart: j, valueEnd: k });
      i = k;
    }
  }
}
