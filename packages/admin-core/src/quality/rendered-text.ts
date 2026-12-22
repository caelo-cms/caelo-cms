// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1886 — does a module's text in the browser match its text in the
 * HTML source?
 *
 * CLAUDE.md §1A: module JS never builds content, because crawlers and LLMs
 * read the HTML source, and Google indexes what the page renders. The
 * static analysis of module JS (checks/module-js-analysis.ts) can only
 * guess from how a script is written: a split-flap board that reads each
 * cell's text and rewrites it letter by letter, a header built from
 * `"a|b".split("|")` or rows built from a `fetch` all passed it. This file
 * measures the outcome instead. The Stage's audit browser loads the page,
 * lets its scripts run, and the words of every module are compared with
 * the words of the same module in the source.
 *
 * Both sides go through the browser's own HTML parser (the session parses
 * the source with `DOMParser`, which runs no script, and serialises both
 * documents), so a parser difference cannot read as a change. Then both
 * serialisations are read here with one extraction:
 *
 * - Text belongs to the innermost module root around it
 *   (`data-caelo-module-id`); text outside any module is not module JS's
 *   doing and is not compared.
 * - Inline elements join their text (`<span>A</span><span>B</span>` reads
 *   "AB", as a crawler reads it); every other element separates words.
 *   Text hidden with `hidden` or CSS still counts on both sides, so a
 *   script that only shows, hides or reorders changes nothing.
 * - Words are compared as sets, lower-cased, so reordering, cloned slides
 *   and `text-transform` or `toUpperCase` change nothing. Tokens without a
 *   letter (a counter, a year) and single characters are not words.
 * - Skipped: script, style, template, noscript, svg and the head; Web
 *   Components (a tag with a hyphen) and `data-caelo-plugin` regions, whose
 *   live data from the plugin's own public operation is the declared path
 *   for data that changes between builds; and `data-caelo-deferred`
 *   wrappers, which the consent runtime swaps.
 */

import { MODULE_ID_ATTRIBUTE, truncateKeepingIds } from "@caelo-cms/shared";
import { Parser } from "htmlparser2";
import { z } from "zod";
import type { Finding } from "./checks/findings.js";

/** The rule a measured difference is reported under (page-scoped, blocking). */
export const RENDERED_TEXT_RULE_ID = "structure/rendered-text-differs";

/**
 * Check rules whose findings come from the audit browser, not from reading
 * the staged HTML. They are measured only on the pages Lighthouse audits,
 * so a problem of one needs the browser again (ops/quality/lifecycle.ts)
 * and an acceptance of one moves only where the browser measured
 * (ops/quality/record-checks.ts).
 */
export const BROWSER_MEASURED_RULE_IDS: readonly string[] = [RENDERED_TEXT_RULE_ID];

/** Words a difference lists per side; the counts say how many there were. */
export const MAX_LISTED_WORDS = 12;
/** Modules one page reports at most (one finding each). */
const MAX_MODULES = 50;
/** Longest word kept in a listing. */
const MAX_WORD_CHARS = 40;

/** One module whose rendered words differ from its source words. */
export const moduleTextDifferenceSchema = z
  .object({
    moduleId: z.string().uuid(),
    /** Words the rendered page has and the source lacks (first {@link MAX_LISTED_WORDS}). */
    added: z.array(z.string().min(1).max(MAX_WORD_CHARS)).max(MAX_LISTED_WORDS),
    addedCount: z.number().int().min(0),
    /** Words the source has and the rendered page no longer has. */
    lost: z.array(z.string().min(1).max(MAX_WORD_CHARS)).max(MAX_LISTED_WORDS),
    lostCount: z.number().int().min(0),
  })
  .strict();

export type ModuleTextDifference = z.infer<typeof moduleTextDifferenceSchema>;

/**
 * What the audit browser measured on one page: the modules whose text
 * differs (empty when none does), or why it could not measure. A failed
 * capture is reported, never read as "no difference".
 */
export const renderedTextCaptureSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      differences: z.array(moduleTextDifferenceSchema).max(MAX_MODULES),
    })
    .strict(),
  z.object({ ok: z.literal(false), message: z.string().min(1).max(1000) }).strict(),
]);

export type RenderedTextCapture = z.infer<typeof renderedTextCaptureSchema>;

/** Elements whose content is never visible text. */
const SKIPPED = new Set(["script", "style", "template", "noscript", "svg", "head", "title"]);

/** Elements that run on inside a line: their text joins its neighbours'. */
const INLINE = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
]);

const WORD = /[\p{L}\p{N}]+/gu;
const LETTER = /\p{L}/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Scope {
  readonly moduleId: string | null;
  readonly skipped: boolean;
  readonly inline: boolean;
}

/**
 * Every module's words in one HTML document, keyed by module id.
 * Pure; exported for tests.
 */
export function moduleWords(html: string): Map<string, Set<string>> {
  const text = new Map<string, string[]>();
  const root: Scope = { moduleId: null, skipped: false, inline: false };
  const stack: Scope[] = [];
  const top = () => stack[stack.length - 1] ?? root;
  const append = (moduleId: string | null, piece: string) => {
    if (moduleId === null) return;
    const parts = text.get(moduleId) ?? [];
    parts.push(piece);
    text.set(moduleId, parts);
  };
  // A block boundary ends the word on both sides of it: in the module the
  // element belongs to and, for a module root, in the module around it.
  const boundary = (scope: Scope, parent: Scope) => {
    if (scope.inline || scope.skipped) return;
    append(scope.moduleId, " ");
    if (parent.moduleId !== scope.moduleId) append(parent.moduleId, " ");
  };
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        const parent = top();
        const scope: Scope = {
          moduleId: attrs[MODULE_ID_ATTRIBUTE] ?? parent.moduleId,
          skipped:
            parent.skipped ||
            SKIPPED.has(name) ||
            name.includes("-") ||
            attrs["data-caelo-plugin"] !== undefined ||
            attrs["data-caelo-deferred"] !== undefined,
          inline: INLINE.has(name),
        };
        stack.push(scope);
        boundary(scope, parent);
      },
      ontext(data) {
        const scope = top();
        if (!scope.skipped) append(scope.moduleId, data);
      },
      onclosetag() {
        const scope = stack.pop() ?? root;
        boundary(scope, top());
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();

  const words = new Map<string, Set<string>>();
  for (const [moduleId, parts] of text) {
    const set = new Set<string>();
    for (const token of parts.join("").match(WORD) ?? []) {
      if (token.length < 2 || !LETTER.test(token)) continue;
      set.add(token.toLowerCase());
    }
    words.set(moduleId, set);
  }
  return words;
}

/**
 * The modules whose words differ between the source and the rendered
 * document, in source order (modules only the rendered page has last).
 *
 * @param sourceHtml - the page's HTML source, parsed by the browser without
 *   running scripts and serialised.
 * @param renderedHtml - the live document after its scripts ran, serialised.
 */
export function moduleTextDifferences(
  sourceHtml: string,
  renderedHtml: string,
): ModuleTextDifference[] {
  const source = moduleWords(sourceHtml);
  const rendered = moduleWords(renderedHtml);
  const ids = [...new Set([...source.keys(), ...rendered.keys()])];
  const out: ModuleTextDifference[] = [];
  for (const moduleId of ids) {
    if (!UUID.test(moduleId)) continue;
    const before = source.get(moduleId) ?? new Set<string>();
    const after = rendered.get(moduleId) ?? new Set<string>();
    const added = [...after].filter((w) => !before.has(w));
    const lost = [...before].filter((w) => !after.has(w));
    if (added.length === 0 && lost.length === 0) continue;
    out.push({
      moduleId,
      added: listed(added),
      addedCount: added.length,
      lost: listed(lost),
      lostCount: lost.length,
    });
    if (out.length === MAX_MODULES) break;
  }
  return out;
}

function listed(words: readonly string[]): string[] {
  return words
    .slice(0, MAX_LISTED_WORDS)
    .map((w) => (w.length > MAX_WORD_CHARS ? `${w.slice(0, MAX_WORD_CHARS - 1)}…` : w));
}

/**
 * The findings for one page's differences: one blocking error per module.
 * Page-scoped, so the page is audited again until the module is fixed
 * (ops/quality/lifecycle.ts counts this rule as a browser problem).
 *
 * @param moduleName - the module's display name, when the audit knows it.
 */
export function renderedTextFindings(
  pageId: string,
  differences: readonly ModuleTextDifference[],
  moduleName: (moduleId: string) => string | undefined = () => undefined,
): Finding[] {
  return differences.map((d) => {
    const name = moduleName(d.moduleId);
    const module = name ? `"${name}" (${d.moduleId})` : `module ${d.moduleId}`;
    const sides = [
      d.addedCount > 0
        ? `the browser shows ${quoted(d.added, d.addedCount)}, which its HTML source does not have`
        : null,
      d.lostCount > 0
        ? `the source's ${quoted(d.lost, d.lostCount)} no longer reads that way once the JS ran`
        : null,
    ].filter((s): s is string => s !== null);
    return {
      ruleId: RENDERED_TEXT_RULE_ID,
      severity: "error" as const,
      pageId,
      // Within the finding schema's 1,000 characters whatever the words
      // and the module's name: an over-long message would make
      // record_result refuse the whole audit (Codex on #1914).
      message: truncateKeepingIds(
        `Text changed by JavaScript: in ${module}, ${sides.join("; ")}. Google indexes the rendered text and AI crawlers read the source, so both must say the same.`,
        MAX_MESSAGE_CHARS,
      ),
      fix: {
        tool: "update_modules_many",
        hint: "put every text the module shows into its html (repeated entries as a `list` field) and let the JS only show, hide or reorder it; letters an animation draws (split-flap, typewriter) go into data-* attributes shown with CSS `content: attr(...)`, which leaves no text in the page",
      },
    };
  });
}

/** The finding schema's limit (checks/findings.ts `findingText(1000)`). */
const MAX_MESSAGE_CHARS = 1000;
/** Words a message quotes per side; the rest are counted. */
const QUOTED_WORDS = 6;

function quoted(words: readonly string[], count: number): string {
  const shown = words.slice(0, QUOTED_WORDS);
  const list = shown.map((w) => `"${w}"`).join(", ");
  return count > shown.length ? `${list} (+${count - shown.length} more words)` : list;
}
