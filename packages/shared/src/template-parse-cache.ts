// SPDX-License-Identifier: MPL-2.0

/**
 * #1873 — the template engine's Mustache step, with each distinct template
 * text parsed once (`template-engine.ts`, step 4).
 *
 * The engine hands Mustache a text that carries per-render keys: the
 * sentinels (`__CAELO_TPL_<render id>_<n>__`) that carry data and loud-raw
 * tags through the render (#1053), and the keys of the literal runs it
 * shields from the parser (`__CAELO_TXT_<render id>_<n>__`). The render id
 * is a fresh UUID per render, so that nothing outside the render — a
 * module's HTML, a content value, a plugin's value — can write a key the
 * restore would take for one of its own. That made every render's text
 * unique, so Mustache's cache never hit and was switched off (#1301), and
 * every placement of every page parsed its template again.
 *
 * Here the key is taken out of the parse instead of out of the render:
 *   1. the render's keys are rewritten to a fixed form of the same length
 *      (render id `00000000-0000-0000-0000-000000000000`, which no
 *      `randomUUID()` mints: its version digit is always 4), so two renders
 *      of the same module text read the same text;
 *   2. that text is parsed once and its tokens are kept in a bounded cache;
 *   3. a copy of the tokens gets the render's own keys back in its text
 *      tokens, and Mustache renders that copy with the render's view.
 *
 * The render is exactly the render of the text it was given, because the
 * rewrite is a one-to-one swap of equal-length runs of non-blank, non-brace
 * characters: with Mustache's default `{{ }}` delimiters the parser reads
 * the same tags, lines and positions in both texts, and the swap back
 * restores every text token byte for byte. The values Mustache substitutes
 * are never touched, so they still cannot carry a key the restore would
 * take: the keys in the output remain the render's own, minted with its
 * own UUID.
 *
 * Two texts are rendered as given instead, parsed anew and never cached:
 * - one that already contains the fixed form (an author pasted it): the
 *   swap back would turn that text into a key;
 * - one that sets other delimiters (`{{=<% %>=}}`, #1875 review): a
 *   delimiter made of key characters (`{{=-4 x=}}`, hex digits) makes the
 *   real key and the fixed form read differently, so the fixed form's
 *   parse would not be the parse of the text.
 *
 * Every parse goes through this module's own writer with its cache off, so
 * the bound below holds whatever Mustache's global cache is set to (a
 * writer with a cache keeps the tokens of every text it ever parsed).
 */

import Mustache from "mustache";

/** The head of a sentinel key (`<head><render id>_<n>__`). */
const SENTINEL_HEAD = "__CAELO_TPL_";
/** The head of a shielded literal run's key. */
const LITERAL_HEAD = "__CAELO_TXT_";

/**
 * The render id of the fixed form. Same length and hyphens as a UUID, and
 * never one `crypto.randomUUID()` returns (version 4: index 14 is "4").
 */
const FIXED_RENDER_ID = "00000000-0000-0000-0000-000000000000";

/** A render's own key prefixes, minted from a fresh id ({@link newRenderKeys}). */
export interface RenderKeys {
  /** Prefix of the render's sentinel keys. */
  readonly sentinel: string;
  /** Prefix of the render's shielded-literal keys. */
  readonly literal: string;
}

/** Fresh, unguessable key prefixes for one render. */
export function newRenderKeys(): RenderKeys {
  const id = globalThis.crypto.randomUUID();
  return { sentinel: `${SENTINEL_HEAD}${id}_`, literal: `${LITERAL_HEAD}${id}_` };
}

const FIXED: RenderKeys = {
  sentinel: `${SENTINEL_HEAD}${FIXED_RENDER_ID}_`,
  literal: `${LITERAL_HEAD}${FIXED_RENDER_ID}_`,
};

/**
 * The parse cache's bound, in characters of template text. The tokens of a
 * text, with the text itself, retain about 12 bytes per character
 * (measured, #1875 review: 1 MiB of 3 KB texts held about 12 MiB), so a
 * full cache is about 12 MiB. A module's text, its long literal runs
 * shielded, is a few KB, so this holds every module of a large site.
 */
export const PARSE_CACHE_CHARS = 1024 * 1024;
/** Longest text worth keeping: a larger one would push out many modules. */
export const PARSE_CACHE_ENTRY_CHARS = PARSE_CACHE_CHARS / 8;

type Tokens = Mustache.TemplateSpans;

/**
 * The writer every parse and render of this module goes through. Its own
 * cache is off: it would keep the tokens of every text it parsed, keyed by
 * the whole text, for the life of the process (#1301).
 */
const writer = new Mustache.Writer();
(writer as unknown as { templateCache: unknown }).templateCache = undefined;

/** Parsed texts, least recently used first (Map keeps insertion order). */
const parsedTexts = new Map<string, Tokens>();
let parsedChars = 0;
/** How many texts this module parsed (cached or not), for tests. */
let parses = 0;

/** Parse `text` with this module's writer (no cache of its own). */
function parseAnew(text: string): Tokens {
  parses += 1;
  return writer.parse(text);
}

/** Tokens of `text`, parsed at most once while it stays in the cache. */
function parsed(text: string): Tokens {
  const hit = parsedTexts.get(text);
  if (hit !== undefined) {
    parsedTexts.delete(text);
    parsedTexts.set(text, hit);
    return hit;
  }
  const tokens = parseAnew(text);
  if (text.length <= PARSE_CACHE_ENTRY_CHARS) {
    parsedTexts.set(text, tokens);
    parsedChars += text.length;
    for (const [oldest] of parsedTexts) {
      if (parsedChars <= PARSE_CACHE_CHARS) break;
      parsedTexts.delete(oldest);
      parsedChars -= oldest.length;
    }
  }
  return tokens;
}

/** Test hook: forget every parsed text. */
export function clearTemplateParseCache(): void {
  parsedTexts.clear();
  parsedChars = 0;
}

/** Test hook: the cache's size, and how many texts were parsed so far. */
export function templateParseCacheStats(): {
  readonly entries: number;
  readonly chars: number;
  readonly parses: number;
} {
  return { entries: parsedTexts.size, chars: parsedChars, parses };
}

/** Test hook: whether `text` (its keys in the fixed form) is in the cache. */
export function templateParseCached(text: string, keys: RenderKeys): boolean {
  return parsedTexts.has(toFixed(text, keys));
}

/**
 * `tokens` with `from[i]` replaced by `to[i]` in every text token, nested
 * sections included; the parsed tokens themselves are never changed.
 */
function swapInTextTokens(tokens: Tokens, from: readonly string[], to: readonly string[]): Tokens {
  let out: Tokens | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as Tokens[number];
    let next = token;
    if (token[0] === "text") {
      let text = token[1];
      for (let k = 0; k < from.length; k += 1) {
        const f = from[k] as string;
        if (text.includes(f)) text = text.replaceAll(f, to[k] as string);
      }
      if (text !== token[1]) next = [token[0], text, token[2], token[3]];
    } else if (Array.isArray(token[4])) {
      const inner = swapInTextTokens(token[4], from, to);
      if (inner !== token[4]) {
        const copy = token.slice() as typeof token;
        (copy as unknown[])[4] = inner;
        next = copy;
      }
    }
    if (next !== token && out === null) out = tokens.slice(0, i);
    if (out !== null) out.push(next);
  }
  return out ?? tokens;
}

/** A set-delimiters tag, with the whitespace Mustache allows after `{{`. */
const SET_DELIMITERS_RE = /\{\{\s*=/;

/** `text` with `keys`' prefixes in the fixed form. */
function toFixed(text: string, keys: RenderKeys): string {
  let fixed = text;
  if (fixed.includes(keys.sentinel)) fixed = fixed.replaceAll(keys.sentinel, FIXED.sentinel);
  if (fixed.includes(keys.literal)) fixed = fixed.replaceAll(keys.literal, FIXED.literal);
  return fixed;
}

/**
 * Render `text` (which carries `keys`' sentinels and literal keys) with
 * `view`, exactly as `Mustache.render(text, view)` does, parsing each
 * distinct text once (see the file header).
 *
 * @throws as `Mustache.render` does on a text it cannot parse (an unclosed
 *   section or tag); the engine reports that as a render failure.
 */
export function renderMustache(text: string, view: object, keys: RenderKeys): string {
  if (
    text.includes(FIXED.sentinel) ||
    text.includes(FIXED.literal) ||
    SET_DELIMITERS_RE.test(text)
  ) {
    return writer.renderTokens(
      parseAnew(text) as unknown as string[][],
      new Mustache.Context(view),
      undefined,
      text,
    );
  }
  const fixed = toFixed(text, keys);
  const tokens = swapInTextTokens(
    parsed(fixed),
    [FIXED.sentinel, FIXED.literal],
    [keys.sentinel, keys.literal],
  );
  // `text` for a higher-order section's slice: same positions as `fixed`.
  return writer.renderTokens(
    tokens as unknown as string[][],
    new Mustache.Context(view),
    undefined,
    text,
  );
}

/**
 * Calls `fn` for every `<prefix><digits>__` in `text`, left to right and
 * without overlap: what `/<prefix>\d+__/g` matches, found with `indexOf`
 * (a regex per render would be compiled per render).
 */
export function forEachKey(
  text: string,
  prefix: string,
  fn: (key: string, n: number, start: number) => void,
): void {
  let at = text.indexOf(prefix);
  while (at !== -1) {
    const digits = at + prefix.length;
    let end = digits;
    while (end < text.length) {
      const c = text.charCodeAt(end);
      if (c < 48 || c > 57) break;
      end += 1;
    }
    if (end > digits && text.startsWith("__", end)) {
      fn(text.slice(at, end + 2), Number(text.slice(digits, end)), at);
      at = text.indexOf(prefix, end + 2);
    } else {
      at = text.indexOf(prefix, at + 1);
    }
  }
}

/** `text` with every key of `prefix` that `lookup` knows replaced; the others stay. */
export function replaceKeys(
  text: string,
  prefix: string,
  lookup: (key: string, n: number) => string | undefined,
): string {
  let out = "";
  let at = 0;
  forEachKey(text, prefix, (key, n, start) => {
    out += text.slice(at, start) + (lookup(key, n) ?? key);
    at = start + key.length;
  });
  return at === 0 ? text : out + text.slice(at);
}
