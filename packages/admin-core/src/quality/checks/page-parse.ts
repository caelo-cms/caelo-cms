// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — one parse of a page for the facts steps that read it alike.
 *
 * Three of the facts steps parse the whole page with the same parser
 * options: the structure check's markup tree (`parseMarkup`), the links
 * check's URL attributes (`extractLinks`) and the structured-data check's
 * JSON-LD (the page facts plugins read, `extractPageFacts`). Each is a
 * reader over the parser's callbacks, so one parse can feed all three: a
 * bare parse of a 65 KB page is a seventh of what all the facts of the
 * page cost, and it was made three times.
 *
 * The readers are the ones each function runs alone, fed the same
 * callbacks in the same order, so what each reads is what it read with a
 * parser of its own (`page-parse.test.ts` holds them to each other). A
 * reader that throws is cut off and its error kept for the step that asks
 * for it: the other readers of the page go on, as their steps did when
 * each parsed alone.
 *
 * The page weight (`measurePage`) parses with another option
 * (`recognizeSelfClosing`) and keeps its own pass.
 */

import {
  auditPageFactsSink,
  type extractPageFacts,
  PAGE_PARSE_OPTIONS,
} from "@caelo-cms/plugin-host";
import { type MarkupNode, markupReader } from "@caelo-cms/shared";
import { Parser } from "htmlparser2";
import type { StagedPage } from "./check.js";
import { type ExtractedPage, linkReader } from "./links-analysis.js";

/** The page facts plugins read of a page: the structured-data check takes its JSON-LD from them. */
type PageFacts = ReturnType<typeof extractPageFacts>;

/** What one reader of a shared parse answered: its result, or the error it threw. */
type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

/** What the three readers answered of one page. */
interface Readings {
  readonly markup: Read<MarkupNode[]>;
  readonly links: Read<ExtractedPage>;
  readonly pageFacts: Read<PageFacts>;
}

/** The three readers of one page, each over the parser's callbacks. */
interface Readers {
  readonly markup: ReturnType<typeof markupReader>;
  readonly links: ReturnType<typeof linkReader>;
  readonly pageFacts: ReturnType<typeof auditPageFactsSink>;
}

/** The readers each function runs alone, over one cursor. */
function readersOf(page: StagedPage, cursor: () => Parser): Readers {
  return {
    markup: markupReader(),
    links: linkReader(page.html, cursor),
    pageFacts: auditPageFactsSink(page, new Set(), "no-sitemap", cursor),
  };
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

  /** The page facts without site hosts or a sitemap (`extractPageFacts(page, new Set(), "no-sitemap")`). */
  pageFacts(): PageFacts {
    return readingOf(this.#read().pageFacts);
  }

  #read(): Readings {
    if (this.#done !== null) return this.#done;
    const page = this.#page;
    let parser: Parser | null = null;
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
    const { markup, links, pageFacts: facts } = this.#readers(page, cursor);
    parser = new Parser(
      {
        onopentag(name, attrs) {
          feed("markup", () => markup.onopentag(name, attrs));
          feed("links", () => links.onopentag(name, attrs));
          feed("pageFacts", () => facts.onopentag(name, attrs));
        },
        ontext(raw) {
          feed("pageFacts", () => facts.ontext(raw));
        },
        onclosetag(name) {
          feed("markup", () => markup.onclosetag());
          feed("links", () => links.onclosetag());
          feed("pageFacts", () => facts.onclosetag(name));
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
      pageFacts: result("pageFacts", () => facts.facts()),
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
