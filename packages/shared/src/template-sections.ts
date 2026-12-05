// SPDX-License-Identifier: MPL-2.0

/**
 * Section pass of the template engine (`template-engine.ts`): every
 * `{{#name}}…{{/name}}` and `{{^name}}…{{/name}}`, list iteration with
 * entry scopes, `{{>recurse}}`, `{{>f}}` for an entry's embedded module,
 * dot access, a module `link` field's `{{f.href}}`, `{{page.*}}`
 * (epic #1107, `docs/lists.md` §8) and windows over a list
 * (`{{#L.first_N}}`, `{{#L.after_N}}`, epic #1893, `lists/windows.ts`).
 *
 * The template is tokenized ONCE and sections are matched with one stack
 * per name, so a children loop may repeat inside itself
 * (`{{#children}}…{{#children}}…{{/children}}…{{/children}}`) and the cost
 * stays linear in the number of tags — no regex backtracks over a section
 * body (CodeQL js/polynomial-redos).
 *
 * Output contract with the later passes: text outside list entries and
 * every tag this pass does not own (a module field's `{{name}}`, a
 * top-level `{{>name}}`, `{{&x}}`, comments) comes out verbatim, so the
 * partial and primitive passes treat it exactly as before. Everything
 * this pass pastes — entry values, rendered nested modules, the original
 * source of a tag that must stay raw — is wrapped in a sentinel (#1053),
 * so content that happens to contain `{{…}}` is never parsed again.
 */

import { PAGE_KEY_TYPES, pageKeyUnknownMarker, pagePathUnknownMarker } from "./lists/page-paths.js";
import {
  contextualPluginValue,
  type PlaceholderContext,
  type PluginValueOrigin,
  pluginValueOf,
  pluginValueRefusedMarker,
} from "./lists/plugin-values.js";
import type { ListFieldSpec, ListHolder, ListPageContext } from "./lists/resolve.js";
import {
  LINK_VALUE_KEYS,
  linkValue,
  parseLinkFieldValue,
  plainValue,
} from "./lists/resolve-values.js";
import type { ScopeEntry, ScopeValue } from "./lists/scope.js";
import { type ListWindow, listWindowOf, windowEntries } from "./lists/windows.js";
import { pairSections } from "./section-pairs.js";
import { placeholderContextAt, sectionTagsInMarkup } from "./template-contexts.js";
import type { PlacedPluginValue } from "./template-verification.js";

/** A field as the section pass needs it (subset of `TemplateField`). */
export interface SectionField extends Partial<Omit<ListFieldSpec, "name" | "default">> {
  readonly name: string;
  readonly kind: string;
  readonly default?: unknown;
}

/**
 * Renders the nested-module partial for `key`; `ref` is set for an entry's
 * module field. Returns the partial's HTML already wrapped in a sentinel
 * (`SectionEnv.mkSentinel`), so the engine can verify where it lands (#1822).
 */
export type SectionPartialResolver = (
  key: string,
  ref?: { readonly moduleId: string; readonly contentInstanceId: string },
) => string | undefined;

/** What the section pass works with — one per `renderTemplate` call. */
export interface SectionEnv {
  readonly fields: ReadonlyMap<string, SectionField>;
  readonly values: Readonly<Record<string, unknown>>;
  readonly partials: SectionPartialResolver;
  readonly missing: string[];
  readonly mkSentinel: (original: string) => string;
  readonly lists: ListPageContext | undefined;
  readonly holder: ListHolder;
  /** Theme-asset placeholder names, which are module-level keys too. */
  readonly moduleLevelKeys: ReadonlySet<string>;
  /** #1729 — refuse every plugin value with this rule (a nested module placed outside element content). */
  readonly refusePluginValues?: string;
  /**
   * #1748 — called with every core value this pass substitutes (a list
   * entry's, a `{{page.*}}` / `{{site_text.*}}` / link path's, a
   * conditional's `{{.}}`, a module field an entry does not answer), at
   * the offset of its tag's `{{` in the module HTML: the engine records it
   * when it changes the markup around it (`core-value-structure.ts`).
   * Module fields Mustache substitutes are checked at the tags this pass
   * reaches ({@link SectionEnv.moduleText}): a tag in a section that
   * renders nothing is no place of the value.
   */
  readonly coreValue?: (start: number, value: string, field: string) => void;
  /**
   * #1748 — the string Mustache substitutes for module field `name`
   * (lowercased): its value or default, a link field's href; null for
   * anything else (a plugin's value, a list, nothing).
   */
  readonly moduleText?: (name: string) => string | null;
  /** Renders a `module-list` field (inner block ignored), shared with the old engine path. */
  readonly renderModuleList: (name: string, field: SectionField) => string;
  /** #1822 — told of every plugin value this pass placed (not of a refused or empty one). */
  readonly placed?: (value: PlacedPluginValue) => void;
}

/** One `{{…}}` tag of the template. */
interface Token {
  readonly start: number;
  readonly end: number;
  /** `#`, `^`, `/`, `>` or "" for a plain tag. */
  readonly sigil: string;
  readonly name: string;
}

// `\s*` around the sigil is split by the mandatory sigil character, and
// the name ends on a word character, so no two quantifiers compete for
// the same input (linear matching).
const TAG_RE = /\{\{\s*([#^/>&]\s*)?([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)*)\s*\}\}/g;
const SECTION_NAME_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/;
const DOT_RE = /\{\{\s*\.\s*\}\}/g;

/** Dotted heads the list context answers, not an entry: `{{page.*}}`, `{{site_text.*}}`. */
const CONTEXT_HEADS = new Set(["page", "site_text"]);

function contextHead(name: string): string {
  return (name.split(".")[0] ?? "").toLowerCase();
}

function isContextHead(name: string): boolean {
  return CONTEXT_HEADS.has(contextHead(name));
}

function tokenize(html: string): Token[] {
  const out: Token[] = [];
  TAG_RE.lastIndex = 0;
  for (let m = TAG_RE.exec(html); m !== null; m = TAG_RE.exec(html)) {
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      sigil: (m[1] ?? "").trim(),
      name: m[2] as string,
    });
  }
  return out;
}

/**
 * Pair every section open with its close: one stack per name, so a name
 * nests inside itself and an unclosed open simply stays unpaired (the
 * later Mustache pass reports it, as before). The pairing is
 * `section-pairs.ts`'s, which the reading of a plugin's values uses too
 * (#1818 review): both must pair a template the same way.
 */
function matchSections(tokens: readonly Token[]): Map<number, number> {
  return pairSections(
    tokens.map((t) => ({
      role: !SECTION_NAME_RE.test(t.name)
        ? "other"
        : t.sigil === "#" || t.sigil === "^"
          ? "open"
          : t.sigil === "/"
            ? "close"
            : "other",
      name: t.name,
    })),
  ).pairs;
}

/** One list entry being rendered, with the block its section iterates. */
interface Frame {
  readonly entry: ScopeEntry;
  /** Token range of the iterating section's body: [first token, close token). */
  readonly block: {
    readonly from: number;
    readonly to: number;
    readonly textFrom: number;
    readonly textTo: number;
  };
  readonly name: string;
}

/**
 * A dotted name whose head exists and whose rest does not. `resolved`
 * counts the parts that were found (the head included) and `last` is the
 * value of the last of them; both are unset when the head itself is
 * unavailable (no page outside a page render, a module `link` field).
 * `entry` is the list entry that answered the head, if one did.
 */
interface Miss {
  readonly missing: true;
  readonly resolved?: number;
  readonly last?: ScopeValue;
  readonly entry?: ScopeEntry;
}

interface RenderState {
  readonly chain: readonly Frame[];
  /** `{{.}}` / `{{item}}` value inside a scalar conditional; null elsewhere. */
  readonly dot: string | null;
  /** Set when a plugin supplied {@link dot} (#1729): it is checked where it lands. */
  readonly dotPlugin?: PluginValueOrigin;
  /** The field the conditional over {@link dot} reads (#1748, named in a failure). */
  readonly dotField?: string;
  /**
   * Epic #1893 — the windows open around this point (`{{#L.after_N}}`):
   * list name → the window's entries, and the depth of the entry chain the
   * window opened at. Inside it `{{#L}}` iterates those entries.
   */
  readonly windows?: ReadonlyMap<string, WindowBinding>;
}

/** One open window ({@link RenderState.windows}). */
interface WindowBinding {
  readonly entries: readonly ScopeEntry[];
  readonly depth: number;
}

/**
 * Run the section pass over `html`. Returns the HTML with every matched
 * section rendered and every tag inside list entries resolved.
 */
export function renderSections(html: string, env: SectionEnv): string {
  const { tokens, pairs, corePass } = compiledSections(html);
  if (tokens.length === 0) return html;
  const pluginOwned = Object.values(env.values).some((v) => pluginValueOf(v) !== null);
  const r = new SectionRenderer(html, tokens, pairs, env, !corePass);
  // #1748 — without a section every tag renders, and Mustache substitutes
  // each module field there: this pass leaves them, so check them here.
  if (!corePass) {
    for (const t of tokens) if (t.sigil === "" || t.sigil === "&") r.coreModuleValue(t);
  }
  if (!corePass && !pluginOwned) return html;
  return r.range(0, tokens.length, 0, html.length, { chain: [], dot: null });
}

/** A template's tags and section pairs, as the section pass reads them ({@link compiledSections}). */
interface CompiledSections {
  readonly tokens: readonly Token[];
  readonly pairs: ReadonlyMap<number, number>;
  /**
   * The template has a section or a dotted name (`{{&…}}` tags aside, which
   * only a plugin's value makes this pass's). Without one the template is
   * Mustache's, as it always was: a plugin's value is then the only thing
   * placed here.
   */
  readonly corePass: boolean;
}

/** How many characters of template text the compiled-sections cache holds, at most. */
export const SECTION_CACHE_CHARS = 1024 * 1024;
/** Compiled templates, least recently used first. */
const compiled = new Map<string, CompiledSections>();
let compiledChars = 0;
/** How many templates were compiled (not taken from the cache), for tests. */
let compilations = 0;

/**
 * #1875 — a template's tags and section pairs, worked out once per
 * distinct template text (bounded, least recently used out): every
 * placement of a module renders from the same reading instead of
 * tokenizing its text again. Pure in the text, so a cached reading is the
 * reading.
 */
function compiledSections(html: string): CompiledSections {
  const hit = compiled.get(html);
  if (hit !== undefined) {
    compiled.delete(html);
    compiled.set(html, hit);
    return hit;
  }
  compilations += 1;
  const tokens = tokenize(html);
  const pairs = tokens.length === 0 ? new Map<number, number>() : matchSections(tokens);
  const out: CompiledSections = {
    tokens,
    pairs,
    corePass: pairs.size > 0 || tokens.some((t) => t.sigil !== "&" && t.name.includes(".")),
  };
  if (html.length <= SECTION_CACHE_CHARS / 8) {
    compiled.set(html, out);
    compiledChars += html.length;
    for (const [oldest] of compiled) {
      if (compiledChars <= SECTION_CACHE_CHARS) break;
      compiled.delete(oldest);
      compiledChars -= oldest.length;
    }
  }
  return out;
}

/** Test hook: how many templates the section pass compiled, and how many it holds. */
export function sectionCompileStats(): { readonly compilations: number; readonly held: number } {
  return { compilations, held: compiled.size };
}

class SectionRenderer {
  constructor(
    private readonly html: string,
    private readonly tokens: readonly Token[],
    private readonly pairs: ReadonlyMap<number, number>,
    private readonly env: SectionEnv,
    /** Place only plugins' values: every core tag stays for Mustache, as without this pass. */
    private readonly pluginOnly = false,
  ) {}

  /** Render tokens [from, to) covering text [textFrom, textTo). */
  range(from: number, to: number, textFrom: number, textTo: number, st: RenderState): string {
    let out = "";
    let cursor = textFrom;
    let i = from;
    while (i < to) {
      const t = this.tokens[i] as Token;
      out += this.text(cursor, t.start, st);
      const close = this.pairs.get(i);
      if ((t.sigil === "#" || t.sigil === "^") && close !== undefined && close < to) {
        const c = this.tokens[close] as Token;
        const block = { from: i + 1, to: close, textFrom: t.end, textTo: c.start };
        out += this.section(t, block, this.html.slice(t.start, c.end), st);
        cursor = c.end;
        i = close + 1;
        continue;
      }
      this.pluginTag = false;
      const rendered = this.tag(t, st);
      // A plugin's value in a `{{{f}}}` replaces the whole tag, braces
      // included; a core value keeps the output it always had.
      const triple = this.html[t.start - 1] === "{" && this.html[t.end] === "}";
      if (this.pluginTag && triple && out.endsWith("{")) {
        out = out.slice(0, -1) + rendered;
        cursor = t.end + 1;
      } else {
        out += rendered;
        cursor = t.end;
      }
      i += 1;
    }
    return out + this.text(cursor, textTo, st);
  }

  /** Set by {@link pluginText}: the tag just rendered was a plugin's value. */
  private pluginTag = false;

  /**
   * #1729 (§4.5) — a plugin's value at the tag starting at `start`,
   * escaped or refused by where the module places it
   * (`template-contexts.ts`, `contextualPluginValue`). A refused value
   * keeps the tag raw and records `plugin-value-refused:…:<rule>`.
   */
  private pluginText(
    start: number,
    origin: PluginValueOrigin,
    value: string,
    source: string,
    field?: string,
  ): string {
    this.pluginTag = true;
    const context = this.env.refusePluginValues
      ? ({ kind: "refused", rule: this.env.refusePluginValues } as const)
      : placeholderContextAt(this.html, start);
    const result = contextualPluginValue(context, origin, value);
    if (!result.ok) {
      return this.raw(
        source,
        pluginValueRefusedMarker(origin.plugin, origin.point, origin.address, result.rule),
      );
    }
    // #1819 / #1821 review — a value the host rebuilt on the core value's
    // own markup stands as that core value would, so it meets the same
    // structure check (#1748): a core value that breaks the markup around
    // it is flagged in every language, not only in its own.
    if (origin.markup === "source" && result.html === value) {
      this.coreValue(start, value, field ?? origin.address);
    }
    // Empty, it adds nothing to the page; only in a URL does its place
    // count, where the template's text around it makes the URL (#1822): an
    // attribute the reading calls a URL, or the text of a `<noscript>` (or
    // another text-only place), which is markup with scripting off.
    const urlLike = context.kind === "url" || (context.kind === "text" && !context.markup);
    if (result.html.length === 0 && !urlLike) return "";
    const key = this.env.mkSentinel(result.html);
    this.env.placed?.({
      key,
      start,
      context,
      origin,
      source,
      markup: result.html === value && context.kind === "text" && origin.type === "richtext",
      emptyUnquoted: result.html === '""' && "quoted" in context && !context.quoted,
    });
    return key;
  }

  private text(from: number, to: number, st: RenderState): string {
    const s = this.html.slice(from, to);
    if (st.dot === null || s.length === 0) return s;
    const dot = st.dot;
    const plugin = st.dotPlugin;
    return s.replace(DOT_RE, (match: string, offset: number) => {
      if (plugin) return this.pluginText(from + offset, plugin, dot, match);
      this.coreValue(from + offset, dot, st.dotField ?? ".");
      return this.env.mkSentinel(dot);
    });
  }

  /**
   * #1748 — hand a core value this pass substitutes to the engine's
   * structure check. An empty one too: it can join halves of an end the
   * template splits around it (`</text{{x}}area>`).
   */
  private coreValue(start: number, value: string, field: string): void {
    this.env.coreValue?.(start, value, field);
  }

  /**
   * #1748 — the name a failure gives the value of tag `t`: `<list
   * field>[<entry id>].<key>` for a list entry's, the tag's name for a
   * `page.*`, `site_text.*` or module link path.
   */
  private coreFieldName(t: Token, st: RenderState): string {
    if (isContextHead(t.name) || st.chain.length === 0) return t.name.toLowerCase();
    const head = (t.name.split(".")[0] as string).toLowerCase();
    const entry = this.entryOf(head, st);
    return entry === undefined
      ? t.name.toLowerCase()
      : `${this.listField(st)}[${entry.id}].${t.name.toLowerCase()}`;
  }

  /**
   * #1748 — the core value Mustache substitutes for the module field of
   * tag `t` (outside entries, or in an entry that does not answer it).
   */
  coreModuleValue(t: Token): void {
    if (this.env.coreValue === undefined || t.name.includes(".")) return;
    if (this.modulePluginValue(t.name) !== null) return;
    const name = t.name.toLowerCase();
    const value = this.env.moduleText?.(name);
    if (value !== null && value !== undefined) this.coreValue(t.start, value, name);
  }

  /** {@link moduleValue}, and a core value's check where it is no plugin's. */
  private moduleTag(t: Token, source: string): string {
    const owned = this.moduleValue(t, source);
    if (owned !== null) return owned;
    this.coreModuleValue(t);
    return source;
  }

  private raw(source: string, marker: string | null): string {
    if (marker !== null) this.env.missing.push(marker);
    return this.env.mkSentinel(source);
  }

  /** The module field a list entry's markers name: the outermost iterated field. */
  private listField(st: RenderState): string {
    return st.chain[0]?.name ?? "";
  }

  // ── Lookups ──

  /**
   * Look `name` (possibly dotted) up in the entry chain, innermost
   * first, then `page`. `undefined` = not an entry key (a module-level
   * name, or unknown); `{ missing }` = the head exists but a dotted part
   * does not. A part that resolves to a failure ends the path with that
   * failure, so `{{page.props.typo.href}}` names the unknown property, not
   * the `href` after it (#1561).
   */
  private lookup(name: string, st: RenderState): ScopeValue | Miss | undefined {
    const parts = name.split(".");
    const head = (parts[0] as string).toLowerCase();
    let v: ScopeValue | undefined;
    let entry: ScopeEntry | undefined;
    if (head === "page") {
      v = this.env.lists?.pageScope() ?? undefined;
      if (v === undefined)
        return parts.length > 1 || st.chain.length > 0 ? { missing: true } : undefined;
    } else if (head === "site_text") {
      v = this.env.lists?.siteTextScope();
      if (v === undefined) return { missing: true };
    } else {
      entry = this.entryOf(head, st);
      v = entry?.get(head);
      if (v === undefined) return undefined;
    }
    let resolved = 1;
    for (const p of parts.slice(1)) {
      if (v.kind === "failed") return v;
      if (v.kind !== "record") return { missing: true, resolved, last: v, entry };
      const next: ScopeValue | undefined = v.get(p.toLowerCase());
      if (next === undefined) return { missing: true, resolved, last: v, entry };
      v = next;
      resolved += 1;
    }
    return v;
  }

  /**
   * A module field of kind `link` as a scope value, the shape a link in a
   * list entry has (#1433): `undefined` when `head` is no such field, a
   * `failed` value when its stored value is no link.
   */
  private moduleLink(head: string): ScopeValue | undefined {
    const field = this.env.fields.get(head);
    if (field?.kind !== "link") return undefined;
    const stored = Object.hasOwn(this.env.values, head) ? this.env.values[head] : field.default;
    const owned = pluginValueOf(stored);
    const link = parseLinkFieldValue(owned ? owned.value : stored);
    if (link === null) return { kind: "failed", marker: `field-value-malformed:${head}` };
    return this.env.lists?.linkScope(link, owned?.origin) ?? linkValue(link, null, owned?.origin);
  }

  /** `name` (`f` or `f.key`) read from a module `link` field; `undefined` when it is none. */
  private linkPath(name: string): ScopeValue | Miss | undefined {
    const [head, ...path] = name.toLowerCase().split(".");
    const root = this.moduleLink(head as string);
    if (root === undefined || root.kind !== "record" || path.length === 0) return root;
    const key = path.length === 1 ? (path[0] as string) : "";
    return root.get(key) ?? { missing: true };
  }

  /** True when `name`'s head is a module `link` field with no value. */
  private linkUnset(name: string): boolean {
    const v = this.moduleLink((name.split(".")[0] as string).toLowerCase());
    return v?.kind === "record" && !v.present;
  }

  /**
   * #1729 — a module field a plugin filled (a content variant), placed by
   * its tag's context; null for a core value or a link field (a link reads
   * through {@link moduleLink}), which keep their path.
   */
  private moduleValue(t: Token, source: string): string | null {
    if (t.name.includes(".") || this.fieldKind(t.name) === "link") return null;
    const owned = this.modulePluginValue(t.name);
    if (owned === null) return null;
    return this.pluginText(t.start, owned.origin, scalarSectionString(owned.value), source);
  }

  /** Whether the module field `name` (or the head of `name.path`) holds a plugin's value. */
  private pluginOwnedHead(name: string): boolean {
    return this.modulePluginValue(name.split(".")[0] as string) !== null;
  }

  /** The plugin's value of module field `name`, if a plugin filled it. */
  private modulePluginValue(name: string): ReturnType<typeof pluginValueOf> {
    const key = Object.hasOwn(this.env.values, name) ? name : name.toLowerCase();
    return Object.hasOwn(this.env.values, key) ? pluginValueOf(this.env.values[key]) : null;
  }

  private fieldKind(name: string): string | undefined {
    return (this.env.fields.get(name) ?? this.env.fields.get(name.toLowerCase()))?.kind;
  }

  private isModuleLevel(name: string): boolean {
    const lower = name.toLowerCase();
    return (
      this.env.fields.has(name) || this.env.fields.has(lower) || this.env.moduleLevelKeys.has(lower)
    );
  }

  private notDeclared(name: string, st: RenderState): string {
    const field = this.listField(st);
    return field.length > 0 ? `field-not-declared:${field}.${name}` : `field-not-declared:${name}`;
  }

  /**
   * The marker of a dotted path whose head exists and whose rest does not.
   * Unlike an unknown `{{name}}`, which can be literal copy, this is a
   * broken placeholder, so its marker stops a Stage (#1433). `page.*` gets
   * a marker of its own (#1717, `lists/page-paths.ts`); `site_text.*`
   * keeps `field-not-declared`.
   */
  private unknownPath(name: string, st: RenderState, miss?: Miss): string {
    if (isContextHead(name)) {
      if (this.env.lists === undefined) return `list-context-unavailable:${contextHead(name)}`;
      const page =
        miss?.resolved !== undefined && miss.last !== undefined
          ? this.pageMarker(name, miss.resolved, miss.last)
          : null;
      return page ?? this.notDeclared(name, st);
    }
    const props =
      miss?.entry !== undefined && miss.resolved !== undefined && miss.last !== undefined
        ? this.entryPropsMarker(name, miss.entry, miss.resolved, miss.last)
        : null;
    if (props !== null) return props;
    const field = this.listField(st);
    return `field-path-unknown:${field.length > 0 ? `${field}.` : ""}${name}`;
  }

  /** The innermost list entry of the chain that answers `head`, if any. */
  private entryOf(head: string, st: RenderState): ScopeEntry | undefined {
    for (let k = st.chain.length - 1; k >= 0; k -= 1) {
      const entry = st.chain[k]?.entry;
      if (entry?.get(head) !== undefined) return entry;
    }
    return undefined;
  }

  /**
   * #1727 — `{{props.<name>…}}` on a page-shaped list entry (a query, the
   * breadcrumbs, the children) that its value cannot answer: the same
   * `page-path-unknown` marker, and so the same type-aware repair, as
   * `{{page.props.<name>…}}` on the rendering page. Null for any other
   * name or entry, which keeps `field-path-unknown` (a list entry's link
   * field, `{{link.label}}`).
   */
  private entryPropsMarker(
    name: string,
    entry: ScopeEntry,
    resolved: number,
    value: ScopeValue,
  ): string | null {
    const parts = name.toLowerCase().split(".");
    if (parts[0] !== "props" || entry.propertyType === undefined || resolved < 1) return null;
    const base = parts.slice(0, resolved);
    return pagePathUnknownMarker(base.join("."), propsValueType(base, value, entry.propertyType));
  }

  /**
   * #1717 — the marker of a `{{page.*}}` name the page cannot answer, when
   * its first `resolved` parts were found and `value` is the last of them:
   * an unknown key of the page, or a path (or a tag) the value at the
   * found part cannot answer. Null for any other name.
   */
  private pageMarker(name: string, resolved: number, value: ScopeValue): string | null {
    const parts = name.toLowerCase().split(".");
    if (parts[0] !== "page" || parts.length < 2 || resolved < 1) return null;
    if (resolved === 1) return pageKeyUnknownMarker(parts[1] as string);
    const base = parts.slice(1, resolved);
    return pagePathUnknownMarker(base.join("."), this.pageValueType(base, value));
  }

  /** What the value at `page.<base>` is, as {@link pageMarker} names it. */
  private pageValueType(base: readonly string[], value: ScopeValue): string {
    const key = base[0] as string;
    const lists = this.env.lists;
    if (key === "props" && lists !== undefined) {
      return propsValueType(base, value, (n) => lists.pagePropertyType(n));
    }
    if (base.length === 1) return PAGE_KEY_TYPES[key] ?? scopeKindName(value);
    if (base.length === 2 && key === "terms") return "term";
    return scopeKindName(value);
  }

  /**
   * The marker of a found value that cannot render as a tag (`{{page.props}}`,
   * a list), and of `{{props}}` / a term property on a page-shaped entry.
   */
  private unrenderable(name: string, st: RenderState, v: ScopeValue): string {
    const parts = name.split(".").length;
    const page = this.env.lists === undefined ? null : this.pageMarker(name, parts, v);
    if (page !== null) return page;
    const head = (name.split(".")[0] as string).toLowerCase();
    const entry = head === "props" ? this.entryOf(head, st) : undefined;
    const props = entry === undefined ? null : this.entryPropsMarker(name, entry, parts, v);
    return props ?? this.notDeclared(name, st);
  }

  // ── Plain tags ──

  private tag(t: Token, st: RenderState): string {
    const source = this.html.slice(t.start, t.end);
    if (this.pluginOnly && (t.sigil === ">" || !this.pluginOwnedHead(t.name))) return source;
    if (t.sigil === ">") return this.partial(t, source, st);
    // `{{&f}}` never reads a list entry: a module field, Mustache's unless a
    // plugin filled it.
    if (t.sigil === "&") return this.moduleTag(t, source);
    if (t.sigil !== "") return source;
    if (st.dot !== null && t.name === "item" && st.chain.length === 0) {
      if (st.dotPlugin) return this.pluginText(t.start, st.dotPlugin, st.dot, source);
      this.coreValue(t.start, st.dot, st.dotField ?? "item");
      return this.env.mkSentinel(st.dot);
    }
    const dotted = t.name.includes(".");
    const linkField = this.env.fields.get(t.name.toLowerCase())?.kind === "link";
    if (st.chain.length === 0 && !dotted && !linkField) return this.moduleTag(t, source);
    const entryValue = this.lookup(t.name, st);
    const v = entryValue ?? this.linkPath(t.name);
    if (v === undefined) {
      if (dotted) {
        const head = t.name.slice(0, t.name.indexOf("."));
        if (this.isModuleLevel(head)) return this.raw(source, this.unknownPath(t.name, st));
        if (st.chain.length === 0) return source;
        return this.raw(source, this.notDeclared(t.name, st));
      }
      // No entry answers it: the module field's value, as Mustache would read it.
      if (this.isModuleLevel(t.name)) return this.moduleTag(t, source);
      return this.raw(source, this.notDeclared(t.name, st));
    }
    if ("missing" in v) return this.raw(source, this.unknownPath(t.name, st, v));
    if (entryValue === undefined && this.linkUnset(t.name)) {
      // A bare `{{f}}` with no value stays raw like any declared field; a
      // path into it is a broken link in the page, so it stops a Stage.
      return dotted ? this.raw(source, `field-value-empty:${t.name}`) : source;
    }
    return this.valueText(v, source, t, st);
  }

  private valueText(v: ScopeValue, source: string, t: Token, st: RenderState): string {
    const name = t.name;
    switch (v.kind) {
      case "text":
        if (v.plugin) {
          return this.pluginText(t.start, v.plugin, v.text, source, this.coreFieldName(t, st));
        }
        this.coreValue(t.start, v.text, this.coreFieldName(t, st));
        return v.text.length === 0 ? "" : this.env.mkSentinel(v.text);
      case "bool":
        if (v.plugin) return this.pluginText(t.start, v.plugin, String(v.value), source);
        return String(v.value);
      case "record":
        if (v.text === null) return this.raw(source, this.unrenderable(name, st, v));
        if (v.plugin) {
          return this.pluginText(t.start, v.plugin, v.text, source, this.coreFieldName(t, st));
        }
        this.coreValue(t.start, v.text, this.coreFieldName(t, st));
        return v.text.length === 0 ? "" : this.env.mkSentinel(v.text);
      case "failed":
        return this.raw(source, v.marker);
      default:
        return this.raw(source, this.unrenderable(name, st, v));
    }
  }

  // ── Partials ──

  private partial(t: Token, source: string, st: RenderState): string {
    if (st.chain.length === 0) return source;
    if (t.name === "recurse") return this.recurse(st);
    const v = this.lookup(t.name, st);
    if (v === undefined) {
      return this.isModuleLevel(t.name) ? source : this.raw(source, this.notDeclared(t.name, st));
    }
    if ("missing" in v) return this.raw(source, this.notDeclared(t.name, st));
    if (v.kind === "module") {
      const frame = st.chain[st.chain.length - 1] as Frame;
      const field = this.listField(st);
      const key = `list:${field}/${frame.entry.id}/${t.name}`;
      // Already wrapped in its sentinel (SectionPartialResolver).
      const wrapped = this.env.partials(key, v.ref);
      if (wrapped === undefined) {
        this.env.missing.push(`nested-renderer-unavailable:${field}[${frame.entry.id}].${t.name}`);
        return `<!-- caelo:module ${field}[${frame.entry.id}].${t.name} needs recursive renderer (compose path) -->`;
      }
      return wrapped;
    }
    if (v.kind === "text" && v.text.length === 0) return "";
    if (v.kind === "failed") return this.raw(source, v.marker);
    const reason = `kind-mismatch:${this.listField(st)}.${t.name} expected=module actual=${v.kind}`;
    this.env.missing.push(reason);
    return `<!-- caelo:missing reason=${reason} -->`;
  }

  /** `{{>recurse}}`: the current entry's children with the enclosing section's block. */
  private recurse(st: RenderState): string {
    const frame = st.chain[st.chain.length - 1] as Frame;
    const key = frame.entry.childrenKey;
    if (key === null) return "";
    const kids = frame.entry.get(key);
    if (kids?.kind !== "list") return "";
    return this.iterate(kids.entries, frame.name, frame.block, st);
  }

  // ── Sections ──

  private section(t: Token, block: Frame["block"], source: string, st: RenderState): string {
    const inverted = t.sigil === "^";
    // Inside a window over this list, the list is the window's entries.
    const windowed = this.windowed(t.name, st);
    if (windowed !== null) {
      if (inverted) return windowed.length === 0 ? this.body(block, st, null) : "";
      return this.iterate(windowed, t.name, block, st);
    }
    const window = listWindowOf(t.name);
    if (window !== null) {
      const rendered = this.windowSection(window, inverted, block, source, st, t.start);
      if (rendered !== null) return rendered;
    }
    const v = this.lookup(t.name, st) ?? (t.name.includes(".") ? this.linkPath(t.name) : undefined);
    if (v !== undefined) {
      if ("missing" in v) return this.raw(source, this.unknownPath(t.name, st, v));
      return this.scopeSection(v, t.name, inverted, block, source, st);
    }
    if (t.name.includes(".")) return this.raw(source, this.notDeclared(t.name, st));
    return this.moduleSection(t.name, inverted, block, source, st, t.start);
  }

  /** A section over a value found in the entry chain or `page`. */
  private scopeSection(
    v: ScopeValue,
    name: string,
    inverted: boolean,
    block: Frame["block"],
    source: string,
    st: RenderState,
  ): string {
    if (v.kind === "failed") return this.raw(source, v.marker);
    if (v.kind === "list") {
      if (inverted) return v.entries.length === 0 ? this.body(block, st, null) : "";
      return this.iterate(v.entries, name, block, st);
    }
    const present =
      v.kind === "bool"
        ? v.value
        : v.kind === "text"
          ? v.text.trim().length > 0
          : v.kind === "record"
            ? v.present
            : true;
    return present !== inverted ? this.body(block, st, st.dot, st.dotPlugin, st.dotField) : "";
  }

  /** A section over a module field (or an undeclared plugin source name). */
  private moduleSection(
    name: string,
    inverted: boolean,
    block: Frame["block"],
    source: string,
    st: RenderState,
    openStart: number,
  ): string {
    const env = this.env;
    const field = env.fields.get(name);
    if (!field) {
      // No declared field — a plugin may still offer this name as a list
      // source. Module fields are looked up FIRST, so a plugin can never
      // shadow something the module's author declared.
      const plugin = env.lists?.pluginSource(name) ?? null;
      if (plugin !== null) {
        if (!plugin.ok) return this.raw(source, plugin.marker);
        const region = this.regionSection(name, block, source, st, openStart);
        if (region !== null) return region;
        if (inverted) return plugin.entries.length === 0 ? this.body(block, st, null) : "";
        return this.iterate(plugin.entries, name, block, st);
      }
      return this.raw(source, this.notDeclared(name, st));
    }
    const raw = Object.hasOwn(env.values, name) ? env.values[name] : field.default;
    if (field.kind === "module-list") {
      if (inverted) return Array.isArray(raw) && raw.length > 0 ? "" : this.body(block, st, null);
      return env.renderModuleList(name, field);
    }
    if (field.kind === "list") {
      const res = this.resolveListField(name, field);
      if (!res.ok) return this.raw(source, res.marker);
      if (inverted) return res.entries.length === 0 ? this.body(block, st, null) : "";
      return this.iterate(res.entries, name, block, st);
    }
    // Any other field used as a section is a CONDITIONAL (Mustache
    // semantics): the block once when the field has a present, non-empty
    // value, dropped when empty — never a kind-mismatch, which used to
    // silently drop real scalar content. `{{.}}` / `{{item}}` inside it
    // read the scalar. An empty conditional is intentional, not missing.
    const link = field.kind === "link" ? this.moduleLink(name) : undefined;
    if (link?.kind === "failed") return this.raw(source, link.marker);
    const plain = plainValue(raw);
    const present = link?.kind === "record" ? link.present : isPresentSectionValue(plain);
    if (present === inverted) return "";
    const dot = !present
      ? ""
      : link?.kind === "record"
        ? (link.text ?? "")
        : scalarSectionString(plain);
    // `{{.}}` of a plugin's value is checked where it lands, like the field.
    const dotPlugin =
      link?.kind === "record" ? link.plugin : (pluginValueOf(raw)?.origin ?? undefined);
    if (dot.length === 0) return this.body(block, st, st.dot, st.dotPlugin, st.dotField);
    return this.body(block, st, dot, dotPlugin, name.toLowerCase());
  }

  /** The entries of the module's `list` field `name`, resolved with its placement value. */
  private resolveListField(
    name: string,
    field: SectionField,
  ): { ok: true; entries: readonly ScopeEntry[] } | { ok: false; marker: string } {
    const env = this.env;
    if (!env.lists) return { ok: false, marker: `list-context-unavailable:${name}` };
    const spec: ListFieldSpec = {
      name: field.name,
      listType: field.listType ?? "",
      ...(field.bind !== undefined ? { bind: field.bind } : {}),
      ...(field.list !== undefined ? { list: field.list } : {}),
      ...(field.source !== undefined ? { source: field.source } : {}),
      ...(field.default !== undefined ? { default: field.default } : {}),
      ...(field.paginate !== undefined ? { paginate: field.paginate } : {}),
    };
    const value = Object.hasOwn(env.values, name) ? env.values[name] : undefined;
    return env.lists.resolveField(spec, value, env.holder);
  }

  // ── Windows ──

  /**
   * The entries a window open around this point gives list `name`, or
   * null when none does. An entry entered after the window opened answers
   * its own keys first (a children list of the same name).
   */
  private windowed(name: string, st: RenderState): readonly ScopeEntry[] | null {
    const w = st.windows?.get(name);
    if (w === undefined) return null;
    const head = (name.split(".")[0] as string).toLowerCase();
    for (let k = st.chain.length - 1; k >= w.depth; k -= 1) {
      if (st.chain[k]?.entry.get(head) !== undefined) return null;
    }
    return w.entries;
  }

  /**
   * The whole list a window section `{{#L.after_N}}` cuts, as the section
   * `{{#L}}` would iterate it here: an open window's, a list in the entry
   * chain or `page`, a module `list` field, a plugin's list source. Null
   * when `L` is no list (the name is then read as any dotted section is),
   * a marker when the list fails.
   */
  private windowBase(
    list: string,
    st: RenderState,
  ):
    | { readonly entries: readonly ScopeEntry[]; readonly pluginSource: boolean }
    | { readonly marker: string }
    | null {
    const bound = this.windowed(list, st);
    if (bound !== null) return { entries: bound, pluginSource: false };
    const v = this.lookup(list, st);
    if (v !== undefined) {
      if ("missing" in v) return null;
      if (v.kind === "list") return { entries: v.entries, pluginSource: false };
      return v.kind === "failed" ? { marker: v.marker } : null;
    }
    if (list.includes(".")) return null;
    const field = this.env.fields.get(list);
    if (field !== undefined) {
      if (field.kind !== "list") return null;
      const res = this.resolveListField(list, field);
      return res.ok ? { entries: res.entries, pluginSource: false } : { marker: res.marker };
    }
    const plugin = this.env.lists?.pluginSource(list) ?? null;
    if (plugin === null) return null;
    return plugin.ok ? { entries: plugin.entries, pluginSource: true } : { marker: plugin.marker };
  }

  /**
   * Epic #1893 — `{{#L.first_N}}` / `{{#L.after_N}}` (`lists/windows.ts`):
   * the body once when the window holds entries (`{{^…}}`: when it holds
   * none), with `{{#L}}` iterating the window inside. A window over a
   * plugin's declared source at the top of the module becomes a page-data
   * region like the source's own section. Null when `L` is no list.
   */
  private windowSection(
    window: ListWindow,
    inverted: boolean,
    block: Frame["block"],
    source: string,
    st: RenderState,
    openStart: number,
  ): string | null {
    const base = this.windowBase(window.list, st);
    if (base === null) return null;
    if ("marker" in base) return this.raw(source, base.marker);
    if (base.pluginSource) {
      const region = this.regionSection(window.list, block, source, st, openStart);
      if (region !== null) return region;
    }
    const entries = windowEntries(base.entries, window);
    if (entries.length > 0 === inverted) return "";
    const windows = new Map(st.windows ?? []);
    windows.set(window.list, { entries, depth: st.chain.length });
    return this.range(block.from, block.to, block.textFrom, block.textTo, { ...st, windows });
  }

  /**
   * Epic #1893 — a declared source's section as a page-data region
   * (docs/plugin-page-data.md "Regions"): only at the top of the module
   * (not inside another list's entry), only in element content, and only
   * when everything in it that is not the source's own data can be frozen
   * to its value now — a page property or site text, a module field's
   * text. The recorder renders that frozen section on its own, as the
   * plugin-data build renders it again later; null renders the section in
   * place, as without regions.
   */
  private regionSection(
    name: string,
    block: Frame["block"],
    source: string,
    st: RenderState,
    openStart: number,
  ): string | null {
    if (st.chain.length > 0 || st.dot !== null || this.pluginOnly) return null;
    // Inside a window the section is part of the window's region, if any.
    if (st.windows !== undefined && st.windows.size > 0) return null;
    if (this.env.refusePluginValues !== undefined) return null;
    const recorder = this.env.lists?.sourceRegion(name) ?? null;
    if (recorder === null) return null;
    const context = sectionContextAt(this.html, openStart, block.textTo);
    if (context.kind !== "text" || !context.markup) return null;
    const frozen = this.frozenSection(block, source, openStart, name, recorder.entryKeys, st);
    if (frozen === null) return null;
    const out = recorder.render(frozen.template);
    if (out === null) return null;
    for (const v of frozen.coreValues) this.coreValue(v.start, v.value, v.field);
    this.env.missing.push(...out.missing);
    return this.env.mkSentinel(out.key);
  }

  /**
   * The section `source` with every tag that is not an entry key replaced
   * by its value, or null when one cannot be frozen (a section or partial
   * over something else, a plugin's value, a list, a value that holds
   * template syntax or an internal reference). A section over the region's
   * own source `name` (or a window of it) stays: the region's render reads
   * the same entries.
   */
  private frozenSection(
    block: Frame["block"],
    source: string,
    openStart: number,
    name: string,
    entryKeys: ReadonlySet<string>,
    st: RenderState,
  ): {
    readonly template: string;
    readonly coreValues: readonly { start: number; value: string; field: string }[];
  } | null {
    let template = this.html.slice(openStart, block.textFrom);
    let cursor = block.textFrom;
    let kept = 0;
    const coreValues: { start: number; value: string; field: string }[] = [];
    for (let i = block.from; i < block.to; i++) {
      const t = this.tokens[i] as Token;
      template += this.html.slice(cursor, t.start);
      cursor = t.end;
      const head = (t.name.split(".")[0] as string).toLowerCase();
      const ownSection =
        (t.sigil === "#" || t.sigil === "^" || t.sigil === "/") &&
        (listWindowOf(t.name)?.list ?? t.name) === name;
      if (entryKeys.has(head) || ownSection) {
        template += this.html.slice(t.start, t.end);
        kept += 1;
        continue;
      }
      if (t.sigil !== "" && t.sigil !== "&") return null;
      let value: string | null = null;
      if (isContextHead(t.name)) {
        const v = this.lookup(t.name, st);
        if (v !== undefined && !("missing" in v) && v.kind === "text" && v.plugin === undefined) {
          value = v.text;
        }
      } else if (!t.name.includes(".") && this.modulePluginValue(t.name) === null) {
        value = this.env.moduleText?.(t.name.toLowerCase()) ?? null;
      }
      if (value === null || !freezable(value)) return null;
      coreValues.push({ start: t.start, value, field: t.name.toLowerCase() });
      template += value;
    }
    template += this.html.slice(cursor, openStart + source.length);
    // Every `{{` left is the section's own or an entry key's: nothing else
    // (a `{{.}}`, a stray tag) may reach the standalone render.
    if ((template.match(/\{\{/g) ?? []).length !== kept + 2) return null;
    if (/caelo(?::|-src)/.test(template)) return null;
    return { template, coreValues };
  }

  private body(
    block: Frame["block"],
    st: RenderState,
    dot: string | null,
    dotPlugin?: PluginValueOrigin,
    dotField?: string,
  ): string {
    return this.range(block.from, block.to, block.textFrom, block.textTo, {
      chain: st.chain,
      dot,
      ...(dot !== null && dotPlugin ? { dotPlugin } : {}),
      ...(dot !== null && dotField !== undefined ? { dotField } : {}),
      ...(st.windows !== undefined ? { windows: st.windows } : {}),
    });
  }

  private iterate(
    entries: readonly ScopeEntry[],
    name: string,
    block: Frame["block"],
    st: RenderState,
  ): string {
    // The empty-restoring sentinel in front claims the iteration's first
    // element for its own entries: an enclosing entry whose block starts
    // with this iteration (`{{#items}}<p>…`) must not stamp a GENERATED
    // entry's element as its own root.
    let out = entries.length > 0 ? this.env.mkSentinel("") : "";
    for (const entry of entries) {
      const chain = [...st.chain, { entry, block, name }];
      const rendered = this.range(block.from, block.to, block.textFrom, block.textTo, {
        chain,
        dot: null,
        ...(st.windows !== undefined ? { windows: st.windows } : {}),
      });
      out += entry.itemAttr === null ? rendered : stampListItem(rendered, entry.itemAttr);
    }
    return out;
  }
}

/**
 * Epic #1893 — where a section stands: the context a value tag would have
 * at its open tag. The contexts are worked out for value tags only, so the
 * section's two tags are read as value tags of the same length (their
 * sigil replaced by a letter).
 */
function sectionContextAt(html: string, openStart: number, closeStart: number): PlaceholderContext {
  const sigilAt = (at: number): number => {
    let i = at + 2;
    while (html[i] === " " || html[i] === "\t" || html[i] === "\n") i += 1;
    return i;
  };
  const a = sigilAt(openStart);
  const b = sigilAt(closeStart);
  const probe = `${html.slice(0, a)}x${html.slice(a + 1, b)}x${html.slice(b + 1)}`;
  return placeholderContextAt(probe, openStart);
}

/**
 * Epic #1893 — whether text can stand frozen in a region's stored
 * template: no template syntax (it would be read as tags later), no
 * internal reference (the re-render has no link resolver) and nothing
 * shaped like a region marker.
 */
function freezable(text: string): boolean {
  return !text.includes("{{") && !text.includes("}}") && !/caelo(?::|-src)/.test(text);
}

/**
 * What the value at `props[.<name>[.…]]` (`base`) is: `props` itself, the
 * property's declared type (`propertyType`), or the kind of a value
 * further down.
 */
function propsValueType(
  base: readonly string[],
  value: ScopeValue,
  propertyType: (name: string) => string | null,
): string {
  if (base.length === 1) return "props";
  if (base.length === 2) return propertyType(base[1] as string) ?? scopeKindName(value);
  return scopeKindName(value);
}

/** A scope value's kind as a marker names it (`page-path-unknown:<path>:<kind>`). */
function scopeKindName(v: ScopeValue): string {
  return v.kind === "bool" ? "boolean" : v.kind;
}

/**
 * Mustache-style truthiness for a conditional section value. Empty string,
 * null/undefined, `false`, and an empty array/object are absent; everything
 * else (incl. a numeric 0 — a real content value, not a control flag) is
 * present.
 */
export function isPresentSectionValue(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === false) return false;
  if (typeof raw === "string") return raw.trim().length > 0;
  if (typeof raw === "number") return !Number.isNaN(raw);
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === "object") return Object.keys(raw as object).length > 0;
  return true;
}

/** String form for `{{.}}`/`{{item}}` inside a scalar conditional; objects stringify to "". */
function scalarSectionString(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

/** A dotted placeholder a module's fields cannot answer ({@link fieldPathProblems}). */
export interface FieldPathProblem {
  /** The tag as written, e.g. `{{primary_cta.label}}`. */
  readonly tag: string;
  readonly field: string;
  readonly kind: string;
}

/**
 * The dotted placeholders in `html` whose head is a field of this module
 * and whose path that field cannot answer: every path into a field other
 * than `link`, and a `link` path past {@link LINK_VALUE_KEYS}. The inside of
 * a list section is skipped: its keys belong to the entries, which only the
 * render knows. Read at write time so a broken placeholder is refused where
 * it is authored, instead of surfacing at the Stage.
 */
export function fieldPathProblems(
  html: string,
  fields: readonly { readonly name: string; readonly kind?: string }[],
): FieldPathProblem[] {
  const byName = new Map(fields.map((f) => [f.name, f.kind ?? "text"]));
  // `{{&…}}` reads a module field as Mustache does, never a list entry: no path to check.
  const tokens = tokenize(html).filter((t) => t.sigil !== "&");
  const pairs = matchSections(tokens);
  const out: FieldPathProblem[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i] as Token;
    const close = pairs.get(i);
    // A window over a list renders its body once, at the module's level:
    // its tags read the module, and its `{{#L}}` opens the entries.
    if (close !== undefined && windowOverList(t.name, byName)) continue;
    if (close !== undefined) {
      // A section over no field of this module (a plugin list source,
      // `page.terms.*`) opens entries too.
      const kind = byName.get((t.name.split(".")[0] as string).toLowerCase());
      if (kind === undefined || (ENTRY_SCOPE_KINDS.has(kind) && !t.name.includes("."))) {
        i = close;
        continue;
      }
    }
    if (t.sigil === "/" || t.sigil === ">" || !t.name.includes(".") || isContextHead(t.name)) {
      continue;
    }
    const [head, ...path] = t.name.toLowerCase().split(".") as [string, ...string[]];
    const kind = byName.get(head);
    if (kind === undefined) continue;
    const linkPath =
      path.length === 1 && (LINK_VALUE_KEYS as readonly string[]).includes(path[0] as string);
    if (kind === "link" && linkPath) continue;
    out.push({ tag: html.slice(t.start, t.end), field: head, kind });
  }
  return out;
}

/** The field kinds whose section opens entries, with keys of their own. */
const ENTRY_SCOPE_KINDS: ReadonlySet<string> = new Set(["list", "module-list"]);

/**
 * Epic #1893 — whether section `name` is a window (`{{#L.after_N}}`) over
 * something that may be a list: a `list` field, a name no field declares
 * (a plugin's list source) or `page.*`. A window over any other field is
 * a path that field cannot answer.
 */
function windowOverList(name: string, kinds: ReadonlyMap<string, string>): boolean {
  const window = listWindowOf(name.toLowerCase());
  if (window === null) return false;
  if (isContextHead(window.list)) return true;
  if (window.list.includes(".")) return false;
  const kind = kinds.get(window.list);
  return kind === undefined || kind === "list";
}

/** A value tag inside a list's section, at the depth of entries it reads ({@link sectionEntryTags}). */
export interface EntryValueTag extends ModuleValueTag {
  /** 0 for the list's own entries, 1 inside a children section of theirs, … */
  readonly level: number;
}

/**
 * #1748 — the value tags inside every `{{#name}}` section of `html`, where a
 * list's entries render (dotted link paths included; `page.*`,
 * `site_text.*` and `{{&f}}`, which reads the module field, left out), with
 * the depth of entries each reads: a nested `{{#c}}` section opens the next
 * depth of entries unless `scalar`
 * says `c` is a value of an entry (a conditional such as `{{#link}}`,
 * `{{#is_current}}`). `recurse`: the section renders children with its own
 * block (`{{>recurse}}`), so every depth reads the depth-0 tags too.
 */
export function sectionEntryTags(
  html: string,
  name: string,
  scalar: (key: string) => boolean,
): { readonly tags: readonly EntryValueTag[]; readonly recurse: boolean } {
  const tokens = tokenize(html);
  const pairs = matchSections(tokens);
  const lower = name.toLowerCase();
  const seen = new Set<number>();
  const tags: EntryValueTag[] = [];
  let recurse = false;
  for (const [i, t] of tokens.entries()) {
    const close = pairs.get(i);
    if (close === undefined || t.sigil !== "#" || t.name.toLowerCase() !== lower) continue;
    // The close token of every nested section inside, with whether it opens entries.
    const nested: { close: number; entries: boolean }[] = [];
    for (let k = i + 1; k < close; k += 1) {
      while (nested.length > 0 && k > (nested[nested.length - 1] as { close: number }).close) {
        nested.pop();
      }
      const inner = tokens[k] as Token;
      const innerClose = pairs.get(k);
      if (innerClose !== undefined) {
        const key = inner.name.toLowerCase();
        nested.push({ close: innerClose, entries: inner.sigil === "#" && !scalar(key) });
        continue;
      }
      if (inner.sigil === ">" && inner.name === "recurse") recurse = true;
      // `{{&f}}` reads the module field, never the entry (moduleValueTags has it).
      if (inner.sigil !== "" || isContextHead(inner.name) || seen.has(inner.start)) continue;
      seen.add(inner.start);
      const level = nested.filter((n) => n.entries).length;
      tags.push({ start: inner.start, name: inner.name.toLowerCase(), level });
    }
  }
  return { tags, recurse };
}

/**
 * Epic #1893 — how many times `html` writes an entry of list `name`, at
 * most: a `{{#name}}` loop writes every entry, one inside a window
 * (`{{#name.after_N}}`, `lists/windows.ts`) only the window's, so a
 * `first_10` and an `after_10` together write each entry once. The write
 * hint for a list rendered twice reads it (the Stage counts the page).
 */
export function listRenderCount(html: string, name: string): number {
  const tokens = tokenize(html);
  const pairs = matchSections(tokens);
  const lower = name.toLowerCase();
  // The windows the walk is inside, each with the entries it covers: [from, to).
  const open: { readonly close: number; readonly from: number; readonly to: number }[] = [];
  const ranges: (readonly [number, number])[] = [];
  for (const [i, t] of tokens.entries()) {
    while (open.length > 0 && i > (open[open.length - 1] as { close: number }).close) open.pop();
    const close = pairs.get(i);
    if (close === undefined || t.sigil !== "#") continue;
    const outer = open[open.length - 1] ?? { from: 0, to: Number.POSITIVE_INFINITY };
    const window = listWindowOf(t.name.toLowerCase());
    if (window !== null && window.list === lower) {
      const from = window.part === "first" ? outer.from : outer.from + window.count;
      const to = window.part === "first" ? Math.min(outer.to, outer.from + window.count) : outer.to;
      open.push({ close, from, to: Math.max(from, to) });
    } else if (t.name.toLowerCase() === lower) {
      ranges.push([outer.from, outer.to]);
    }
  }
  const points = new Set(ranges.map(([from]) => from));
  let most = 0;
  for (const p of points) {
    most = Math.max(most, ranges.filter(([from, to]) => from <= p && p < to).length);
  }
  return most;
}

/** #1748 — every `{{<head>.…}}` value tag of `html` (`site_text`, `page`), wherever it stands. */
export function contextValueTags(html: string, head: "page" | "site_text"): ModuleValueTag[] {
  return tokenize(html)
    .filter((t) => (t.sigil === "" || t.sigil === "&") && contextHead(t.name) === head)
    .map((t) => ({ start: t.start, name: t.name.toLowerCase() }));
}

/** A module field's value tag Mustache substitutes ({@link moduleValueTags}). */
export interface ModuleValueTag {
  /** Offset of the tag's `{{` in the template (the inner one of `{{{…}}}`). */
  readonly start: number;
  /** The field name, lowercased. */
  readonly name: string;
}

/**
 * #1748 — the tags where Mustache substitutes a module field's value (or
 * its default), for a write's check: the plain `{{name}}` / `{{{name}}}`
 * tags outside list entries and every `{{&name}}`. Inside a `{{#…}}`
 * section that opens entries (a list, a module list, a plugin source,
 * `page.*`) a plain tag reads the entries first, which only the render
 * knows; the render checks what it substitutes there.
 */
export function moduleValueTags(
  html: string,
  fields: ReadonlyMap<string, { readonly kind: string }>,
  /** Also a link field's paths (`{{cta.href}}`, `{{cta.title}}`), which the section pass substitutes. */
  withPaths = false,
): ModuleValueTag[] {
  const tokens = tokenize(html);
  if (tokens.length === 0) return [];
  const pairs = matchSections(tokens);
  const kindOf = (name: string) => (fields.get(name) ?? fields.get(name.toLowerCase()))?.kind;
  const kindsByName = new Map([...fields].map(([n, f]) => [n.toLowerCase(), f.kind]));
  const out: ModuleValueTag[] = [];
  // The close token of every entry section the walk is inside, and of the
  // scalar conditionals (`{{#body}}…{{/body}}`), whose `{{.}}` and
  // `{{item}}` read their field.
  const inEntries: number[] = [];
  const conditionals: { readonly close: number; readonly field: string }[] = [];
  const bodies: { readonly from: number; readonly to: number; readonly field: string }[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i] as Token;
    while (inEntries.length > 0 && i >= (inEntries[inEntries.length - 1] as number)) {
      inEntries.pop();
    }
    while (conditionals.length > 0 && i >= (conditionals[conditionals.length - 1]?.close ?? 0)) {
      conditionals.pop();
    }
    const close = pairs.get(i);
    // A window renders its body once with the module's fields; its `{{#L}}` opens the entries.
    if (close !== undefined && windowOverList(t.name, kindsByName)) continue;
    if (close !== undefined) {
      // An inverted section renders its body without entries: module fields.
      const kind = kindOf((t.name.split(".")[0] as string).toLowerCase());
      const entries = kind === undefined || (ENTRY_SCOPE_KINDS.has(kind) && !t.name.includes("."));
      if (t.sigil === "#" && entries) inEntries.push(close);
      if (t.sigil === "#" && !entries && inEntries.length === 0 && !t.name.includes(".")) {
        const field = t.name.toLowerCase();
        conditionals.push({ close, field });
        bodies.push({ from: t.end, to: (tokens[close] as Token).start, field });
      }
      continue;
    }
    // Inside entries only `{{&f}}` surely reads the module field.
    const reads = t.sigil === "&" || (t.sigil === "" && inEntries.length === 0);
    if (!reads) continue;
    if (t.name.includes(".") && (!withPaths || isContextHead(t.name))) continue;
    const alias = t.sigil === "" && t.name === "item" ? conditionals.at(-1)?.field : undefined;
    out.push({ start: t.start, name: alias ?? t.name.toLowerCase() });
  }
  // `{{.}}` in a conditional's body reads the conditional's field.
  for (const m of html.matchAll(DOT_RE)) {
    const at = m.index ?? -1;
    let field: string | undefined;
    for (const b of bodies) if (at >= b.from && at < b.to) field = b.field;
    if (field !== undefined) out.push({ start: at, name: field });
  }
  return out;
}

/** A section over no field of the module that stands inside a tag ({@link undeclaredSectionsInMarkup}). */
export interface UndeclaredSection {
  /** The open tag as written, e.g. `{{#cls}}`. */
  readonly tag: string;
  readonly name: string;
  /** Where its tags stand: in a tag's name or attribute list, or only in an attribute's value. */
  readonly where: "tag" | "value";
}

/**
 * #1822 (C) — the sections of `html` over a name that is neither a field of
 * the module nor a plugin's list source (`listSources`), outside list
 * entries (whose keys only the render knows), whose open or close tag stands
 * inside a tag ({@link sectionTagsInMarkup}). The engine renders such a
 * section's tags as literal text (`field-not-declared`), so
 * `<noscript{{#cls}} class="x"{{/cls}}>` becomes an element a browser does
 * not read as `<noscript>`, and the markup after it, plugin values included,
 * lands elsewhere than the module's reading says. Read at write time, so it
 * is refused where it is authored; a section like that in text content (a
 * code sample) is text and stays allowed.
 */
export function undeclaredSectionsInMarkup(
  html: string,
  fields: readonly { readonly name: string; readonly kind?: string }[],
  listSources: ReadonlySet<string>,
): UndeclaredSection[] {
  const byName = new Map(fields.map((f) => [f.name.toLowerCase(), f.kind ?? "text"]));
  const tokens = tokenize(html);
  const pairs = matchSections(tokens);
  if (pairs.size === 0) return [];
  let inMarkup: ReadonlyMap<number, "tag" | "value"> | null = null;
  const out: UndeclaredSection[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i] as Token;
    const close = pairs.get(i);
    if (close === undefined) continue;
    const name = t.name.toLowerCase();
    // A window over a list field or a source is declared with its list;
    // its body is the module's (its `{{#L}}` is checked as the list's).
    const window = listWindowOf(name);
    if (window !== null && (byName.get(window.list) === "list" || listSources.has(window.list))) {
      continue;
    }
    const head = name.split(".")[0] as string;
    const kind = byName.get(head);
    const source = kind === undefined && !name.includes(".") && listSources.has(name);
    // A list, a module list, a plugin source or `page.*` opens entries:
    // their keys are the entries', which only the render knows.
    if (source || isContextHead(name) || (kind !== undefined && ENTRY_SCOPE_KINDS.has(kind))) {
      i = close;
      continue;
    }
    if (kind !== undefined) continue;
    inMarkup ??= sectionTagsInMarkup(html);
    const closing = tokens[close] as Token;
    const at = [inMarkup.get(t.start), inMarkup.get(closing.start)];
    if (at.includes("tag")) out.push({ tag: html.slice(t.start, t.end), name, where: "tag" });
    else if (at.includes("value")) {
      out.push({ tag: html.slice(t.start, t.end), name, where: "value" });
    }
  }
  return out;
}

/** What the author does about `undeclared` (non-empty), for a write's refusal. */
export function describeUndeclaredSections(undeclared: readonly UndeclaredSection[]): string {
  const lines = undeclared.map(({ tag, name, where }) => {
    const effect =
      where === "tag"
        ? "Caelo would write its tags into the tag as text, which changes how a browser reads the tag and everything after it"
        : "Caelo would write its tags into the attribute's value as text, which visitors then see";
    return `${tag}…{{/${name}}} stands inside a tag, and no field of this module is called \`${name}\`: ${effect}. Declare a field \`${name}\` in fields (kind boolean for a condition, list for entries), or remove the section tags.`;
  });
  return `Section(s) over no field of this module inside a tag, nothing was saved. ${lines.join(" ")}`;
}

/** What the author does about `problems` (non-empty): names the forms that work. */
export function describeFieldPathProblems(problems: readonly FieldPathProblem[]): string {
  const lines = problems.map(({ tag, field, kind }) => {
    if (kind === "link") {
      return `${tag}: \`${field}\` is a link field with the paths href, target and title. Use {{${field}}} or {{${field}.href}} for the URL; text beside the link, like its label, is a text field of its own (\`${field}_label\`).`;
    }
    if (ENTRY_SCOPE_KINDS.has(kind)) {
      return `${tag}: \`${field}\` is a ${kind} field. Iterate it with {{#${field}}}…{{/${field}}} and use the entry's keys inside.`;
    }
    return `${tag}: \`${field}\` is a ${kind} field and has no paths. Use {{${field}}}.`;
  });
  return `Placeholder(s) this module's fields cannot answer, nothing was saved. ${lines.join(" ")}`;
}

/** The attribute a rendered list entry's root element carries (`docs/lists.md` §13). */
export const LIST_ITEM_ATTRIBUTE = "data-caelo-list-item";

/**
 * Stamp `data-caelo-list-item` on a rendered entry's root element: the
 * first opening tag, when the entry's markup STARTS with one (leading
 * whitespace and comments allowed). An entry that starts with text
 * (`{{name}}, `) has no root element and stays unstamped, rather than
 * attributing the entry to some inner `<b>`. Idempotent.
 */
export function stampListItem(html: string, attr: string): string {
  let i = 0;
  for (;;) {
    while (i < html.length && /\s/.test(html[i] as string)) i += 1;
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) return html;
      i = end + 3;
      continue;
    }
    break;
  }
  if (html[i] !== "<" || !/[a-zA-Z]/.test(html[i + 1] ?? "")) return html;
  let quote: string | null = null;
  let j = i + 1;
  for (; j < html.length; j += 1) {
    const c = html[j];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") break;
  }
  if (j >= html.length) return html;
  const tag = html.slice(i, j);
  if (tag.includes(`${LIST_ITEM_ATTRIBUTE}=`)) return html;
  const insertAt = tag.endsWith("/") ? j - 1 : j;
  return `${html.slice(0, insertAt)} ${LIST_ITEM_ATTRIBUTE}="${attr.replace(/"/g, "&quot;")}"${html.slice(insertAt)}`;
}
