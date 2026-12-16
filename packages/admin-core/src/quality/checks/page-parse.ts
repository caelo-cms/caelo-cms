// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — one parse of a page for the facts steps that read it.
 *
 * Four readers take what the facts steps need of the whole page: the
 * structure check's markup tree (`parseMarkup`), the links check's URL
 * attributes (`extractLinks`), the structured-data check's JSON-LD blocks
 * (`extractJsonLd`) and the structure check's page weight and rendered
 * classes (`measurePage`). Each is a reader over the parser's callbacks,
 * so one parse feeds all four: a bare parse of a 65 KB page is a seventh
 * of what all the facts of the page cost, and it was made four times.
 *
 * The readers are the ones each function runs alone, fed the same
 * callbacks in the same order, so what each reads is what it read with a
 * parser of its own (`page-parse.test.ts` holds them to each other). A
 * reader that throws is cut off and its error kept for the step that asks
 * for it: the other readers of the page go on, as their steps did when
 * each parsed alone.
 *
 * The page weight's own parse recognises a self-closing tag (`<div/>`) as
 * closed; this one, like the other three readers', does so only inside
 * SVG and MathML, which is the one way the two parses can differ. So the
 * parse notes whether the page has such a tag anywhere else, and the
 * weight of a page that has one is measured with a parse of its own.
 */

import { jsonLdSink, PAGE_PARSE_OPTIONS } from "@caelo-cms/plugin-host";
import type { PluginAuditPageFacts } from "@caelo-cms/plugin-sdk";
import { type MarkupNode, markupReader } from "@caelo-cms/shared";
import { type Handler, Parser, type ParserOptions } from "htmlparser2";
import type { StagedPage } from "./check.js";
import { type ExtractedPage, linkReader } from "./links-analysis.js";
import { measurePage, weightReader } from "./structure-weight-analysis.js";

/** A page's JSON-LD blocks, as the page facts plugins read carry them. */
type JsonLdBlocks = PluginAuditPageFacts["jsonLd"];

/** A page's weight and rendered classes (`measurePage`). */
type PageMeasure = ReturnType<typeof measurePage>;

/** What one reader of a shared parse answered: its result, or the error it threw. */
type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

/** What the readers answered of one page. */
interface Readings {
  readonly markup: Read<MarkupNode[]>;
  readonly links: Read<ExtractedPage>;
  readonly jsonLd: Read<JsonLdBlocks>;
  /** Null: the page has a self-closing tag the weight's own parse reads otherwise. */
  readonly weight: Read<PageMeasure> | null;
}

/** The readers of one page, each over the parser's callbacks. */
interface Readers {
  readonly markup: ReturnType<typeof markupReader>;
  readonly links: ReturnType<typeof linkReader>;
  readonly jsonLd: ReturnType<typeof jsonLdSink>;
  readonly weight: ReturnType<typeof weightReader>;
}

/** The readers each function runs alone, over one cursor. */
function readersOf(page: StagedPage, cursor: () => Parser): Readers {
  return {
    markup: markupReader(),
    links: linkReader(page.html, cursor),
    jsonLd: jsonLdSink(page, cursor),
    weight: weightReader(page.pageId, page.path, page.html),
  };
}

/**
 * The page parser, noting a self-closing tag of an element that has
 * content, outside SVG and MathML: the one tag a parse that recognises
 * self-closing tags reads otherwise (htmlparser2 `onselfclosingtag`; a
 * void element closes at once either way, `endOpenTag`).
 */
class NotingParser extends Parser {
  selfClosedContent = false;
  #openName = "";

  constructor(cbs: Partial<Handler>, options: ParserOptions) {
    let self: NotingParser | null = null;
    super(
      {
        ...cbs,
        // The tag a self-closing slash ends is the last one opened.
        onopentagname: (name) => {
          if (self !== null) self.#openName = name;
        },
      },
      options,
    );
    self = this;
  }

  override onselfclosingtag(endIndex: number): void {
    if (!this.isInForeignContext() && !this.isVoidElement(this.#openName)) {
      this.selfClosedContent = true;
    }
    super.onselfclosingtag(endIndex);
  }
}

/** One page's shared parse: made when a step first asks, kept for the others. */
export class PageParse {
  readonly #page: StagedPage;
  readonly #readers: typeof readersOf;
  #done: Readings | null = null;

  /** @param readers - the readers to feed (tests hand in one that throws). */
  constructor(page: StagedPage, readers: typeof readersOf = readersOf) {
    this.#page = page;
    this.#readers = readers;
  }

  /** Whether the page was parsed yet: a step asked for a reading. */
  get parsed(): boolean {
    return this.#done !== null;
  }

  /** The page's markup forest (`parseMarkup(page.html)`). */
  markup(): MarkupNode[] {
    return readingOf(this.#read().markup);
  }

  /** The page's URL attributes (`extractLinks(page.html)`). */
  links(): ExtractedPage {
    return readingOf(this.#read().links);
  }

  /** The page's JSON-LD blocks (`extractJsonLd(page)`). */
  jsonLd(): JsonLdBlocks {
    return readingOf(this.#read().jsonLd);
  }

  /** The page's weight and rendered classes (`measurePage(page.pageId, page.path, page.html)`). */
  weight(): PageMeasure {
    const read = this.#read();
    if (read.weight === null) {
      const page = this.#page;
      return measurePage(page.pageId, page.path, page.html);
    }
    return readingOf(read.weight);
  }

  #read(): Readings {
    if (this.#done !== null) return this.#done;
    const page = this.#page;
    let parser: NotingParser | null = null;
    const cursor = () => parser as Parser;
    const failed = new Map<string, unknown>();
    /** Run one reader's callback; a reader that threw before gets no more. */
    const feed = (reader: string, call: () => void): void => {
      if (failed.has(reader)) return;
      try {
        call();
      } catch (e) {
        failed.set(reader, e);
      }
    };
    const { markup, links, jsonLd, weight } = this.#readers(page, cursor);
    parser = new NotingParser(
      {
        onopentag(name, attrs) {
          feed("markup", () => markup.onopentag(name, attrs));
          feed("links", () => links.onopentag(name, attrs));
          feed("jsonLd", () => jsonLd.onopentag(name, attrs));
          feed("weight", () => weight.onopentag(name, attrs));
        },
        ontext(raw) {
          feed("jsonLd", () => jsonLd.ontext(raw));
        },
        onclosetag(name) {
          feed("markup", () => markup.onclosetag());
          feed("links", () => links.onclosetag());
          feed("jsonLd", () => jsonLd.onclosetag(name));
          feed("weight", () => weight.onclosetag(name));
        },
      },
      PAGE_PARSE_OPTIONS,
    );
    parser.write(page.html);
    parser.end();
    const result = <T>(reader: string, take: () => T): Read<T> => {
      if (failed.has(reader)) return { ok: false, error: failed.get(reader) };
      try {
        return { ok: true, value: take() };
      } catch (error) {
        return { ok: false, error };
      }
    };
    this.#done = {
      markup: result("markup", () => markup.roots),
      links: result("links", () => links.result()),
      jsonLd: result("jsonLd", () => jsonLd.jsonLd()),
      weight: parser.selfClosedContent ? null : result("weight", () => weight.result()),
    };
    return this.#done;
  }
}

/** What a reader read, or the error it threw, thrown again for the step that asked. */
function readingOf<T>(read: Read<T>): T {
  if (!read.ok) throw read.error;
  return read.value;
}

const shared = new WeakMap<StagedPage, PageParse>();

/**
 * Let the facts steps that are about to read `page` share one parse of it.
 * The parse is made when the first of them asks.
 */
export function sharePageParse(page: StagedPage): void {
  if (!shared.has(page)) shared.set(page, new PageParse(page));
}

/** The shared parse of `page`, when one was set up for it ({@link sharePageParse}). */
export function pageParseOf(page: StagedPage): PageParse | undefined {
  return shared.get(page);
}
