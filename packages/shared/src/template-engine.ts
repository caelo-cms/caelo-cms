// SPDX-License-Identifier: MPL-2.0

/**
 * Shared template engine for AI-authored module HTML. Consolidates the
 * no-DB `applyFieldSubstitution` in `preview-compose.ts` and the
 * DB-aware `substituteWithRecursion` in `nested-module-render.ts` into a
 * single engine built on `mustache.js` (Plan B per issue #71).
 *
 * Grammar (a Mustache subset — see CMS_REQUIREMENTS §3.1 / §5, and
 * `docs/lists.md` §8 for lists):
 *   {{name}}                  — primitive substitution
 *   {{#name}}…inner…{{/name}}  — section: ITERATES over a `list` field
 *                                 (any binding — local, shared, query,
 *                                 system, plugin source) or a
 *                                 `module-list`; for a SCALAR or single
 *                                 `module` field it is a CONDITIONAL —
 *                                 the block renders once when the field
 *                                 has a value, and is dropped when empty
 *                                 (never a kind-mismatch — that used to
 *                                 silently drop real scalar content)
 *   {{^name}}…inner…{{/name}}  — inverted section: renders when the list
 *                                 is empty or the value absent / false
 *   {{>name}}                 — single nested module reference
 *                                 (module field kind)
 *   {{page.title}}, {{a.b}}   — dot access (`page.*`, compound entry
 *                                 values, a `link` field's `href`,
 *                                 `target`, `title`); inside a list entry the
 *                                 entry's keys, `{{>recurse}}`,
 *                                 `{{>f}}` (embedded module) and the
 *                                 system keys — see template-sections.ts
 *
 * Substitution priority for {{name}}:
 *   1. contentValues[name]    — per-placement value
 *   2. fields[name].default   — module-level default
 *   3. raw `{{name}}` left in place  (CLAUDE.md §2 — no fallbacks pre-1.0,
 *                                     so broken templates stay visible)
 *
 * Loud-raw invariant: an unknown `{{name}}` / `{{#name}}` / `{{>name}}`
 * (no matching declared field) is left as raw text in the output, not
 * silenced. Mustache's "unknown → empty string" default is overridden
 * by a sentinel pre-scan + post-substitute pass that re-injects the
 * original Mustache source after rendering. See plan §2 risk #2.
 *
 * Failure markers preserved verbatim from the legacy preview-render
 * for `missingSlots`: `field-not-declared:<name>`,
 * `kind-mismatch:<name> expected=<…> actual=<kind>`,
 * `module-list-malformed:<name>[<i>]`, `module-ref-malformed:<name>`,
 * `nested-renderer-unavailable:<name>` / `…:<name>[<i>]` (a nested ref
 * rendered without the recursive renderer's partial).
 * v0.11.1 (issue #76): `theme-asset-unbound:<slot>` for the four
 * `{{theme_<slot>_url}}` placeholders when the active theme's asset
 * slot isn't bound.
 * Epic #1107 (lists): `list-unbound:<field>`, `list-missing:<listId>`,
 * `list-type-missing:<slug>`, `list-source-unavailable:<name> plugin=<slug>`,
 * `list-malformed:<field>[<path>]`, `field-not-declared:<field>.<key>`
 * for a key no entry, enclosing entry or module field has, and
 * `list-context-unavailable:<field>` / `…:page` for a list rendered by a
 * caller that gave the engine no list context (never legitimate output).
 * #1433: `field-path-unknown:<path>` for a dotted placeholder whose head
 * exists and whose rest does not (`{{cta.label}}` on a link field),
 * `field-value-empty:<path>` for a path into a `link` field with no value,
 * `field-value-malformed:<field>` for a `link` value of no link shape.
 * #1561: `page-prop-unknown:<name>` for `{{page.props.<name>}}` (or
 * `{{props.<name>}}` on a page entry) when no page type of the site
 * declares `<name>`; a property only another page type declares reads as
 * absent instead (`lists/page-props.ts`).
 * #1717: `page-key-unknown:<key>` for `{{page.<key>}}` with no such page
 * key, `page-path-unknown:<path>:<type>` for a path (or a tag) the value
 * at `page.<path>` cannot answer (`lists/page-paths.ts`).
 * Unlike `field-not-declared` these block Publish live: an unknown
 * `{{name}}` can be literal copy, a broken path cannot. A Stage reports
 * them instead of stopping (#1604).
 * #1729: `plugin-value-refused:<plugin>.<source>.<field>:<rule>` for a
 * plugin's value refused where its placeholder stands (§4.5 of
 * docs/dev/external-plugin-brokers.md); #1822: `…:context-rendered-<where>`
 * for one the render-time verification found elsewhere in the rendered HTML
 * than the reading of the template put it (`template-verification.ts`).
 * #1748: `value-breaks-markup:<field>:<rule>` for a core value that
 * changes the markup around its placeholder (a `<?xml` in element content,
 * a `</div>`, a quote in its attribute; `core-value-structure.ts`). The
 * value still renders as written; a Stage reports it, Publish live
 * refuses it.
 * Epic #724: `link-target-missing:page/<id>` / `…:media/<id>` for an
 * internal reference (`caelo:page/<id>`, `caelo:media/<id>`) whose
 * target does not exist, `link-resolver-unavailable:<kind>/<id>` for
 * one rendered without a resolver, and `link-ref-malformed:<text>` for
 * text that starts like a reference but breaks the grammar (see
 * `link-refs.ts`).
 * The chat-runner diag pass + editor missing-content surface read
 * these literal strings; any rename is a silent regression for them.
 *
 * No HTML escaping. Module HTML substitutes raw — modules are the
 * place raw HTML lives (CMS_REQUIREMENTS §3.1). Auto-escape would
 * silently break every <a href="{{url}}"> in the catalog. The
 * `Mustache.escape` override at module load is the public Mustache
 * configuration knob; the engine module is the sole workspace
 * importer of mustache so the singleton mutation is scoped in
 * effect.
 *
 * Partials are caller-supplied (sync `Record<string, string>`). The
 * recursive renderer (`nested-module-render.ts` — used by the editor
 * preview and, through the composer's `nestedModules` resolver, by the
 * static generator) pre-resolves each nested ref (depth-limit +
 * cycle-detection live there) and supplies the rendered HTML as a
 * partial. A caller without it gets loud HTML comments plus a
 * `nested-renderer-unavailable` marker instead of silent-empty output.
 */

import Mustache from "mustache";
import { MODULE_FIELD_SECTION_KINDS, type ModuleFieldKind } from "./content.js";
import { valueBreaksMarkupMarker } from "./core-value-messages.js";
import { coreValueProblemAt } from "./core-value-structure.js";
import { type LinkResolver, resolveLinkRefsInHtml } from "./link-refs.js";
import { type SourceDef, sourceDefSchema } from "./lists/list-type.js";
import { PAGE_KEY_UNKNOWN, PAGE_PATH_UNKNOWN } from "./lists/page-paths.js";
import { PAGE_PROP_UNKNOWN } from "./lists/page-props.js";
import type { ListPaginationSettings } from "./lists/pagination.js";
import {
  pluginValueOf,
  pluginValueRefusedMarker,
  refusedPluginValueMarker,
} from "./lists/plugin-values.js";
import type { ListHolder, ListPageContext } from "./lists/resolve.js";
import { parseLinkFieldValue } from "./lists/resolve-values.js";
import { stripCdataGuards } from "./strip-cdata.js";
import { placeholderContexts } from "./template-contexts.js";
import {
  type PlacedPluginValue,
  renderSections,
  type SectionPartialResolver,
} from "./template-sections.js";
import {
  type RenderedCheck,
  renderedMarks,
  verifyRenderedPlaces,
} from "./template-verification.js";

export {
  describeFieldPathProblems,
  describeUndeclaredSections,
  type FieldPathProblem,
  fieldPathProblems,
  type UndeclaredSection,
  undeclaredSectionsInMarkup,
} from "./template-sections.js";
export { RENDERED_NESTED_RULE, RENDERED_RULE_PREFIX } from "./template-verification.js";

// Override Mustache's default HTML escape — module HTML substitutes
// raw. The engine module is the only workspace importer of mustache,
// so the singleton mutation is scoped in effect. Plan §2 risk #1: the
// {{href}} test pins this; any leak of the default escape fails.
Mustache.escape = (s: unknown): string => (s === null || s === undefined ? "" : String(s));

// No parse cache. Mustache keeps the parsed tokens of every template it
// renders, keyed by the full template text, for the life of the process,
// and never evicts. The text this engine hands Mustache is different on
// every call — the sentinels carry a per-call UUID, and list entries,
// nested modules and link references are pasted in before Mustache runs —
// so the cache never hits and only grows: every module of every page
// stayed in memory for good, ~30x its own size (a 280 KB page ~2-5 MB).
// The searchVIU admin and its Stage's generator were OOM-killed on a 2 GiB
// container by it (2026-11-01). Parsing anew is what every call did anyway.
Mustache.templateCache = undefined;

/**
 * Subset of `modules.fields[]` the engine cares about. The full
 * schema lives in `content.ts`; the engine needs `name`, `kind`, the
 * optional `default` and, for a `list` field, its binding
 * (`listType`, `bind`, `list`, `source` — `docs/lists.md` §7).
 * Importers pass the full row through.
 */
export interface TemplateField {
  readonly name: string;
  readonly kind: ModuleFieldKind;
  readonly default?: unknown;
  readonly listType?: string;
  readonly bind?: "local" | "shared" | "source";
  readonly list?: string;
  readonly source?: SourceDef;
  /** #1257 — a paginated source field. */
  readonly paginate?: ListPaginationSettings;
}

/**
 * Parse a stored `modules.fields` jsonb (the parsed array) into the
 * fields the engine renders with: name, kind (absent = `text`), default,
 * and a `list` field's binding. A typo'd kind passes through as is — the
 * engine reports it loudly (kind-mismatch) instead of the parser hiding
 * it. Entries without a string name are skipped; they cannot be rendered.
 */
export function templateFieldsFromJson(raw: unknown): TemplateField[] {
  if (!Array.isArray(raw)) return [];
  const out: TemplateField[] = [];
  for (const f of raw) {
    if (!f || typeof f !== "object") continue;
    const o = f as Record<string, unknown>;
    if (typeof o.name !== "string") continue;
    // The parsed source, not the stored one: parsing fills defaults
    // (`editable: []` when the source omits it, #1304).
    const source = sourceDefSchema.safeParse(o.source);
    out.push({
      name: o.name,
      kind: (typeof o.kind === "string" ? o.kind : "text") as ModuleFieldKind,
      ...(o.default !== undefined ? { default: o.default } : {}),
      ...(typeof o.listType === "string" ? { listType: o.listType } : {}),
      ...(o.bind === "local" || o.bind === "shared" || o.bind === "source" ? { bind: o.bind } : {}),
      ...(typeof o.list === "string" ? { list: o.list } : {}),
      // A source that fails its schema stays absent: the resolver then
      // reports `list-malformed:<field>[source]` instead of guessing.
      ...(source.success ? { source: source.data } : {}),
      // Passed as stored: the resolver validates it and reports a
      // malformed one as `list-malformed:<field>[paginate]`.
      ...(o.paginate !== undefined ? { paginate: o.paginate as ListPaginationSettings } : {}),
    });
  }
  return out;
}

/**
 * Renders the nested-module partial for `key` (see
 * {@link RenderTemplateInput.partials}) on demand, or `undefined` when
 * the caller has no renderer for it. `ref` is passed for the module
 * field of a list entry (key `list:<field>/<itemId>/<entryField>`),
 * whose value the caller cannot look up by field name. A
 * {@link NestedPartial} also says whether a plugin's value renders in it,
 * so the parent verifies where it lands (#1822); a plain string is taken
 * as carrying none.
 */
export type PartialResolver = (
  key: string,
  ref?: { readonly moduleId: string; readonly contentInstanceId: string },
  placement?: NestedPlacement,
) => string | NestedPartial | undefined;

/** #1822 — a nested module's rendered HTML, and whether a plugin's value renders in it (at any depth). */
export interface NestedPartial {
  readonly html: string;
  readonly pluginValues: boolean;
}

/**
 * #1729 — where a nested module renders in its parent: `content` (plain
 * HTML element content, where its own template's reading holds) or
 * `outside` (anywhere else: render it with `refusePluginValues`).
 * #1822: `rendered-outside` — the reading put it in plain content, but the
 * rendered parent does not (`template-verification.ts`): render it
 * refusing its plugins' values with `context-rendered-nested`.
 */
export type NestedPlacement = "content" | "outside" | "rendered-outside";

/** The rule a nested module placed outside plain element content refuses its plugins' values with. */
export const NESTED_PLACEMENT_RULE = "context-nested-placement";

export interface RenderTemplateInput {
  readonly html: string;
  readonly fields: readonly TemplateField[];
  /** Per-placement values from `content_instances.values`. */
  readonly contentValues?: Readonly<Record<string, unknown>>;
  /**
   * Nested-module HTML keyed by:
   *   - `<name>`            for single `{{>name}}` (module field kind)
   *   - `<name>__<index>`   for each `{{#name}}` element (module-list)
   *   - `list:<field>/<itemId>/<entryField>` for `{{>entryField}}`
   *     inside an entry of list field `<field>` (resolver gets the ref)
   * Either pre-rendered, or a {@link PartialResolver} the engine calls
   * only for the refs the template actually dispatches — the recursive
   * renderer (nested-module-render.ts) passes a resolver so a declared
   * but unreferenced field is never rendered. Absent / `undefined` for
   * a key → loud HTML comments + `nested-renderer-unavailable` markers.
   */
  readonly partials?: Readonly<Record<string, string>> | PartialResolver;
  /**
   * The list view of THIS page (`lists/resolve.ts`): resolves `list`
   * fields, `{{page.*}}` and plugin list sources. Without it a `list`
   * field renders raw with `list-context-unavailable:<field>`.
   */
  readonly lists?: ListPageContext;
  /**
   * The content instance whose values are rendered — the address of
   * local list entries for overlays and `data-caelo-list-item`. Absent
   * for field defaults (site chrome).
   */
  readonly listHolder?: ListHolder;
  /**
   * v0.11.1 (issue #76) — active theme's resolved asset URLs. When
   * present, `{{theme_logo_url}}` / `{{theme_logo_dark_url}}` /
   * `{{theme_favicon_url}}` / `{{theme_social_share_url}}` substitute
   * to the asset URL string. Unbound slots (null/absent) follow the
   * existing loud-raw invariant (CLAUDE.md §2): the `{{…}}` stays in
   * the output verbatim AND `theme-asset-unbound:<slot>` lands in
   * `missingSlots`. Per-placement `contentValues` still take
   * precedence so an operator can override on a single module.
   */
  readonly themeAssets?: {
    readonly logo: string | null;
    readonly logoDark: string | null;
    readonly favicon: string | null;
    readonly socialShare: string | null;
  };
  /**
   * Epic #724 — turns internal references (`caelo:page/<id>`,
   * `caelo:media/<id>`) into URLs for the page being rendered. Applied
   * to the fully substituted output, so a reference resolves wherever it
   * came from: module HTML attributes, a field value, a field default, a
   * list entry, rich text. A missing target stays raw and pushes
   * `link-target-missing:<kind>/<id>`; with no resolver every reference
   * pushes `link-resolver-unavailable:<kind>/<id>` (loud, never empty).
   */
  readonly linkResolver?: LinkResolver;
  /**
   * #1729 — refuse every plugin value in this render with this rule: the
   * module renders where its own template's reading does not hold (a
   * nested module its parent puts in an attribute, raw text, SVG, …).
   */
  readonly refusePluginValues?: string;
}

export interface RenderTemplateOutput {
  readonly html: string;
  /** Structured failure channel — see file-level comment for the markers. */
  readonly missingSlots: readonly string[];
  /** #1822 — a plugin's value renders in the HTML, in this module or a nested one. */
  readonly pluginValues: boolean;
  /**
   * #1822 — whether the rendered HTML ends in plain HTML content, as the
   * render-time verification read it; set only when the render verified
   * plugin values (see `template-verification.ts`).
   */
  readonly endsInContent?: boolean;
}

interface NestedRef {
  readonly moduleId: string;
  readonly contentInstanceId: string;
}

// Field names per the v0.4.0 + v0.12.0 grammar: lowercase ASCII +
// digits + underscores. Case-insensitive primitive matching (the AI
// sometimes camelCases the placeholder when extracting from existing
// HTML) is handled below via lowercased view lookup. Whitespace
// between `{{` and the sigil (#, >, /) is permitted to match the
// Mustache spec — an extractor that pretty-prints AI-authored HTML
// shouldn't silently break section / partial dispatch.
const PARTIAL_RE = /\{\{\s*>\s*([a-z][a-z0-9_]*)\s*\}\}/g;
const PRIMITIVE_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;
// A plain tag (no Mustache sigil) of any name, and the identifier test
// that tells a field placeholder from literal text such as `{{Page URL}}`.
// No `\s*` before the close: it would overlap `[^{}]*` (polynomial
// backtracking); the callback trims instead.
const NON_IDENTIFIER_TAG_RE = /\{\{\s*([^#^/>!&={}\s][^{}]*)\}\}/g;
const IDENTIFIER_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;

// Section-dispatch kinds (the engine's `{{#name}}` operand). Imported
// from content.ts so new list-shaped kinds wire through automatically
// when the canonical declaration is extended.
const SECTION_KINDS: ReadonlySet<string> = new Set(MODULE_FIELD_SECTION_KINDS);

// v0.11.1 (issue #76) — the four theme-asset substitutions the engine
// resolves from `RenderTemplateInput.themeAssets`. Keys are the
// `{{name}}` placeholders module authors write; the table maps them
// back to the asset slot on the ComposeTheme.assets aggregate.
const THEME_ASSET_KEY_TO_SLOT = {
  theme_logo_url: "logo",
  theme_logo_dark_url: "logoDark",
  theme_favicon_url: "favicon",
  theme_social_share_url: "socialShare",
} as const;
const THEME_ASSET_KEYS = Object.keys(THEME_ASSET_KEY_TO_SLOT) as ReadonlyArray<
  keyof typeof THEME_ASSET_KEY_TO_SLOT
>;

function isNestedRef(v: unknown): v is NestedRef {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { moduleId?: unknown }).moduleId === "string" &&
    typeof (v as { contentInstanceId?: unknown }).contentInstanceId === "string"
  );
}

/**
 * Render a `caelo:missing` HTML comment carrying a failure reason.
 * The shape (`<!-- caelo:missing reason=<…> -->`) is part of the
 * public failure-marker contract — the chat-runner diag pass reads
 * the comment text out of rendered HTML, and the editor's missing-
 * content surface highlights it for the operator. Exported so the
 * recursive nested-module renderer (`nested-module-render.ts`) emits
 * the exact same shape without redeclaring.
 */
export function caeloMissingComment(reason: string): string {
  return `<!-- caelo:missing reason=${reason} -->`;
}

const comment = caeloMissingComment;

/**
 * `missingSlots` marker prefix for a `module` / `module-list` ref the
 * caller gave the engine no partial for — it rendered without the
 * recursive nested-module renderer. Never legitimate in deployed HTML.
 */
const NESTED_RENDERER_UNAVAILABLE = "nested-renderer-unavailable";

/**
 * Render `html` against `contentValues` + `fields` + `partials`,
 * returning the substituted HTML plus a structured `missingSlots`
 * channel. Pure / sync / no IO.
 *
 * @example
 * // A local list of the shipped `links` type; `lists` comes from
 * // createListRenderContext(data).forPage(pageId, { linkResolver }).
 * renderTemplate({
 *   html: '<nav>{{#nav}}<a href="{{link}}">{{label}}</a>{{/nav}}</nav>',
 *   fields: [{ name: 'nav', kind: 'list', listType: 'links' }],
 *   contentValues: {
 *     nav: [{ id: '<uuid>', node: 'link', values: { label: 'Docs', link: { href: '/docs' } } }],
 *   },
 *   lists,
 * });
 * // → html: '<nav><a href="/docs" data-caelo-list-item="local/nav/<uuid>">Docs</a></nav>'
 *
 * @see {@link TemplateField} for the field shape (name + kind + optional default).
 * @see {@link ./content.js#MODULE_FIELD_KINDS} for the canonical kind union.
 * @see {@link ./content.js#MODULE_FIELD_SECTION_KINDS} for the kinds the engine
 *      iterates via `{{#name}}` (list / module-list).
 */
export function renderTemplate(input: RenderTemplateInput): RenderTemplateOutput {
  const missing: string[] = [];
  const fieldByName = new Map<string, TemplateField>();
  for (const f of input.fields) fieldByName.set(f.name, f);
  // #1729 — a value a plugin handed the placement that the host refused
  // (`plugin-value-refused`, §4.5): recorded as a render failure, which
  // blocks Publish live, whether the HTML shows the field or not. Its spot
  // stays raw — never the field's default, which would be a silent
  // fallback — and a list renders no entries.
  const refusedFields = new Set<string>();
  const cvs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.contentValues ?? {})) {
    const marker = refusedPluginValueMarker(v);
    if (marker === null) {
      cvs[k] = v;
      continue;
    }
    missing.push(marker);
    refusedFields.add(k.toLowerCase());
    if (SECTION_KINDS.has(fieldByName.get(k)?.kind ?? "text")) cvs[k] = [];
  }
  const partialSource = input.partials ?? {};
  const resolve: PartialResolver =
    typeof partialSource === "function"
      ? partialSource
      : (key: string) => (Object.hasOwn(partialSource, key) ? partialSource[key] : undefined);

  // Sentinels survive Mustache.render untouched (they contain no
  // `{{` `}}`), then get restored to the original Mustache source
  // after render — the loud-raw invariant. The prefix carries a
  // per-call UUID so the sentinel string is unguessable from the
  // outside: a module author who pastes the literal `__CAELO_TPL_…__`
  // pattern into their HTML can't break loud-raw restore by
  // intercepting the sentinel for a known-key sentinel — they would
  // have to guess the UUID minted at render time.
  //
  // The same sentinels also carry DATA through the render (#1053): every
  // value the engine pastes into the template before Mustache runs — a
  // list item, a link label/href, a conditional's `{{.}}`, a plugin list
  // value, a rendered nested module — is wrapped, so literal `{{…}}` in
  // content (a GTM `{{Page URL}}` in a code example) is never parsed as a
  // tag a second time. Values Mustache substitutes itself are never
  // re-parsed, so only these pre-pasted ones need it.
  const sentinels = new Map<string, string>();
  const sentinelPrefix = `__CAELO_TPL_${globalThis.crypto.randomUUID()}_`;
  const mkSentinel = (original: string): string => {
    const key = `${sentinelPrefix}${sentinels.size}__`;
    sentinels.set(key, original);
    return key;
  };
  // #1822 — the plugin values and the nested modules carrying them that
  // this render placed, verified where they land once it rendered.
  const placedValues: PlacedPluginValue[] = [];
  const placedPartials: PlacedPartial[] = [];

  // 0. Defensively unwrap XHTML-style CDATA guards the model sometimes
  //    emits around inline <style>/<script> — they otherwise survive the
  //    byte-preserving compose path and leak a stray `]]>` into the page.
  //    Store-time normalization (modules.create/update) cleans new
  //    modules; this covers any already-stored HTML + the deploy render.
  const sourceHtml = stripCdataGuards(input.html);

  // #1729 — a nested module learns where its parent puts it. The partial
  // comes back wrapped in its sentinel; one placed in content that carries
  // plugin values is verified where it lands (#1822).
  let outside: ReadonlySet<string> | null = null;
  const partials: SectionPartialResolver = (key, ref) => {
    outside ??= new Set(
      [...placeholderContexts(sourceHtml).nestedOutsideContent].map((n) => n.toLowerCase()),
    );
    const placement: NestedPlacement =
      input.refusePluginValues !== undefined || outside.has(partialName(key))
        ? "outside"
        : "content";
    const nested = resolve(key, ref, placement);
    if (nested === undefined) return undefined;
    const html = typeof nested === "string" ? nested : nested.html;
    const sentinel = mkSentinel(html);
    if (placement === "content" && typeof nested !== "string" && nested.pluginValues) {
      placedPartials.push({ sentinel, key, ...(ref ? { ref } : {}) });
    }
    return sentinel;
  };

  // The view Mustache renders the {{name}} primitives with (step 3).
  // Pre-rewritten to canonical lowercase form so it picks them up
  // regardless of source casing. Unknowns become sentinels for loud-raw.
  const declaredFieldNames = new Set<string>();
  for (const f of input.fields) {
    declaredFieldNames.add(f.name);
    declaredFieldNames.add(f.name.toLowerCase());
  }
  const view: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cvs)) {
    view[k.toLowerCase()] = v === null || v === undefined ? "" : v;
  }
  for (const f of input.fields) {
    const lower = f.name.toLowerCase();
    if (lower in view || refusedFields.has(lower)) continue;
    if (SECTION_KINDS.has(f.kind) || f.kind === "module") continue;
    if (f.default !== undefined && f.default !== null) view[lower] = f.default;
  }
  // A `{{{cta}}}` of a link field: the section pass answers `{{cta}}`, and
  // a triple tag must not stringify the object either.
  for (const f of input.fields) {
    if (f.kind !== "link") continue;
    const lower = f.name.toLowerCase();
    const value = view[lower];
    if (typeof value !== "object" || value === null) continue;
    const link = parseLinkFieldValue(value);
    if (link === null) continue;
    // An object with no href is no value: it stays raw like any empty field.
    if (link.href.length > 0) view[lower] = link.href;
    else delete view[lower];
  }
  // #1748 — a core value that changes the markup around its placeholder
  // (core-value-structure.ts: a `<?xml` in element content, a `</div>`, a
  // quote in its attribute) renders as it always has and fails as
  // `value-breaks-markup:<field>:<rule>`: the preview lists it, a Stage
  // records it, Publish live refuses it. Once per field and rule.
  const breaking = new Set<string>();
  const coreValue = (start: number, value: string, field: string): void => {
    const problem = coreValueProblemAt(sourceHtml, start, value);
    if (problem === null) return;
    const marker = valueBreaksMarkupMarker(field, problem.rule);
    if (breaking.has(marker)) return;
    breaking.add(marker);
    missing.push(marker);
  };

  // 1. {{#name}}…{{/name}} and {{^name}}…{{/name}} sections, list
  //    entries and dot access (template-sections.ts).
  let html = renderSections(sourceHtml, {
    coreValue,
    moduleText: (name) => {
      const value = view[name];
      return typeof value === "string" ? value : null;
    },
    fields: fieldByName,
    values: cvs,
    partials,
    missing,
    mkSentinel,
    lists: input.lists,
    holder: input.listHolder ?? { contentInstanceId: null },
    moduleLevelKeys: new Set(THEME_ASSET_KEYS),
    ...(input.refusePluginValues !== undefined
      ? { refusePluginValues: input.refusePluginValues }
      : {}),
    renderModuleList: (name, field) =>
      renderModuleList(name, field as TemplateField, cvs, partials, missing),
    placed: (value) => placedValues.push(value),
  });

  // 2. {{>name}} single partials.
  html = html.replace(PARTIAL_RE, (match, name: string) =>
    renderPartialRef(match, name, fieldByName, cvs, partials, missing, mkSentinel),
  );

  // 3. {{name}} primitives (the view is built above, before the section
  //    pass, which checks what Mustache substitutes from it).
  // #1729 — the section pass substitutes every tag of a plugin's value by
  // its context (template-contexts.ts). One it did not reach must never
  // render as an object or unchecked: it fails loudly where Mustache would
  // have used it.
  for (const [key, value] of Object.entries(view)) {
    const owned = pluginValueOf(value);
    if (owned === null) continue;
    const { plugin, point, address } = owned.origin;
    const marker = pluginValueRefusedMarker(plugin, point, address, "context-unknown");
    view[key] = () => {
      missing.push(marker);
      return mkSentinel(`{{${key}}}`);
    };
  }

  // v0.11.1 (issue #76) — pre-populate four theme-asset substitutions
  // when the caller supplied `themeAssets`. `contentValues` already
  // populated `view` above so any per-placement override wins (per
  // §S19's "contentValues take precedence" invariant). Unbound slots
  // (null) DON'T land in the view — they fall through to the loud-raw
  // path below, but mark themselves with `theme-asset-unbound:<slot>`
  // so the failure marker disambiguates from `field-not-declared`.
  const themeAssetKeys = THEME_ASSET_KEYS;
  const themeAssetSlotByKey = THEME_ASSET_KEY_TO_SLOT;
  const themeAssets = input.themeAssets;
  if (themeAssets) {
    for (const key of themeAssetKeys) {
      const slot = themeAssetSlotByKey[key];
      const url = themeAssets[slot];
      if (typeof url === "string" && url.length > 0 && !(key in view)) {
        view[key] = url;
      }
    }
  }

  html = html.replace(PRIMITIVE_RE, (match, name: string) => {
    const lower = name.toLowerCase();
    if (lower in view) return `{{${lower}}}`;
    // v0.11.1 (issue #76) — theme-asset placeholder with no bound URL.
    // Use a dedicated marker so the failure surface disambiguates from
    // the generic field-not-declared marker.
    if (lower in themeAssetSlotByKey) {
      const slot = themeAssetSlotByKey[lower as keyof typeof THEME_ASSET_KEY_TO_SLOT];
      missing.push(`theme-asset-unbound:${slot}`);
      return mkSentinel(match);
    }
    // No value + no default: leave raw (CLAUDE.md §2). Track in
    // missingSlots only when the field isn't declared at all —
    // declared-but-empty is the operator's responsibility (still
    // authoring), not a system-side gap callers should warn about.
    if (!declaredFieldNames.has(name) && !declaredFieldNames.has(lower)) {
      missing.push(`field-not-declared:${name}`);
    }
    return mkSentinel(match);
  });

  // 3b. A tag whose name is not a field identifier (`{{Page URL}}`, a
  //     Google Tag Manager variable in a snippet) can never be a
  //     placeholder — field names are snake_case. Mustache would look it
  //     up and silently render "", so it stays literal (#1053).
  html = html.replace(NON_IDENTIFIER_TAG_RE, (match, name: string) =>
    IDENTIFIER_RE.test(name.trim()) ? match : mkSentinel(match),
  );

  // 4. Render. The view holds only lowercase keys; sentinels survive
  //    untouched; sections + partials are already substituted. Long runs
  //    of literal text are shielded from Mustache's parser first (see
  //    shieldLiteralText) and put back right after, BEFORE the sentinels:
  //    a shielded run may hold sentinels, which step 5 then restores.
  const literals: string[] = [];
  const literalPrefix = `__CAELO_TXT_${globalThis.crypto.randomUUID()}_`;
  const shielded = shieldLiteralText(html, (text) => {
    literals.push(text);
    return `${literalPrefix}${literals.length - 1}__`;
  });
  let rendered = Mustache.render(shielded, view);
  if (literals.length > 0) {
    rendered = rendered.replace(
      new RegExp(`${literalPrefix}(\\d+)__`, "g"),
      (key, i: string) => literals[Number(i)] ?? key,
    );
  }

  // 5. Restore sentinels in one pass. A single replace never re-scans
  //    the text it inserts, so restored content cannot be mistaken for a
  //    sentinel (and a list of N items costs one scan, not N).
  const sentinelRe = new RegExp(`${sentinelPrefix}\\d+__`, "g");
  const restore = (over?: ReadonlyMap<string, string>): string =>
    sentinels.size === 0
      ? rendered
      : rendered.replace(sentinelRe, (key) => over?.get(key) ?? sentinels.get(key) ?? key);
  let final = restore();

  // 5b. #1822 — check every plugin value where it landed (see
  //     template-verification.ts): the same restore with a mark for each
  //     value, parsed as a browser parses it. A value that landed anywhere
  //     but where its escaping assumed is refused like any other: its tag
  //     stays raw. A refusal changes the page around it, so the check runs
  //     again on what is left until nothing more is refused.
  const verified = verifyPlacedValues({
    sourceHtml,
    values: placedValues,
    partials: placedPartials,
    sentinels,
    restore,
    missing,
    renderOutside: (p) => {
      const nested = resolve(p.key, p.ref, "rendered-outside");
      return typeof nested === "string" ? nested : nested?.html;
    },
  });
  if (verified.changed) final = restore();

  // 6. Resolve internal references (epic #724). Last, so values,
  //    defaults and list items substituted above are covered; nested
  //    partials arrive already resolved by their own render, and a
  //    resolved URL never matches the reference grammar again.
  final = resolveLinkRefsInHtml(final, input.linkResolver, missing);

  return {
    html: final,
    missingSlots: missing,
    pluginValues: verified.pluginValues,
    ...(verified.endsInContent !== undefined ? { endsInContent: verified.endsInContent } : {}),
  };
}

/** #1822 — a nested module carrying plugin values that a render placed in content. */
interface PlacedPartial {
  /** The sentinel its HTML stands behind in the rendered text. */
  readonly sentinel: string;
  readonly key: string;
  readonly ref?: { readonly moduleId: string; readonly contentInstanceId: string };
}

/**
 * #1822 — verify where the plugin values and the nested modules carrying
 * them landed (`template-verification.ts`), refusing the ones that landed
 * elsewhere: a value's sentinel then restores to its tag's source and its
 * refusal is recorded; a nested module renders again with every plugin
 * value in it refused. Repeats on what is left until nothing more is
 * refused, each round refusing at least one, so it ends.
 */
function verifyPlacedValues(env: {
  readonly sourceHtml: string;
  readonly values: readonly PlacedPluginValue[];
  readonly partials: readonly PlacedPartial[];
  readonly sentinels: Map<string, string>;
  readonly restore: (over?: ReadonlyMap<string, string>) => string;
  readonly missing: string[];
  readonly renderOutside: (p: PlacedPartial) => string | undefined;
}): {
  readonly changed: boolean;
  readonly pluginValues: boolean;
  readonly endsInContent?: boolean;
} {
  let values = env.values;
  let partials = env.partials;
  if (values.length === 0 && partials.length === 0) return { changed: false, pluginValues: false };
  const expected = placeholderContexts(env.sourceHtml).expected;
  const marks = renderedMarks();
  let changed = false;
  for (;;) {
    const over = new Map<string, string>();
    const checks: RenderedCheck[] = [];
    for (const v of values) {
      over.set(v.key, marks.mark(checks.length));
      checks.push({ kind: "value", context: v.context, expected: expected.get(v.start) });
    }
    for (const p of partials) {
      over.set(p.sentinel, `${marks.mark(checks.length)}${env.sentinels.get(p.sentinel) ?? ""}`);
      checks.push({ kind: "partial" });
    }
    const result = verifyRenderedPlaces(env.restore(over), checks, marks);
    if (result.refused.size === 0 && result.outside.size === 0) {
      return {
        changed,
        pluginValues: values.length > 0 || partials.length > 0,
        endsInContent: result.endsInContent,
      };
    }
    changed = true;
    const keptValues: PlacedPluginValue[] = [];
    for (const [i, v] of values.entries()) {
      const rule = result.refused.get(i);
      if (rule === undefined) {
        keptValues.push(v);
        continue;
      }
      const { plugin, point, address } = v.origin;
      env.missing.push(pluginValueRefusedMarker(plugin, point, address, rule));
      env.sentinels.set(v.key, v.source);
    }
    const keptPartials: PlacedPartial[] = [];
    for (const [k, p] of partials.entries()) {
      if (!result.outside.has(values.length + k)) {
        keptPartials.push(p);
        continue;
      }
      const html = env.renderOutside(p);
      // A renderer that cannot render it again leaves no partial at all:
      // the module with values it no longer vouches for never ships.
      env.sentinels.set(
        p.sentinel,
        html ?? caeloMissingComment(`${NESTED_RENDERER_UNAVAILABLE} ${p.key}`),
      );
      if (html === undefined) env.missing.push(`${NESTED_RENDERER_UNAVAILABLE}:${p.key}`);
    }
    values = keptValues;
    partials = keptPartials;
  }
}

/**
 * Shortest literal run worth shielding from Mustache: below this the key
 * that stands in for it is not much shorter than the text.
 */
const SHIELD_MIN_LENGTH = 256;
/** A set-delimiters tag, with the whitespace Mustache allows after `{{`. */
const SET_DELIMITERS_RE = /\{\{\s*=/;
const SHIELD_CANDIDATE_RE = new RegExp(`[^{}\\n]{${SHIELD_MIN_LENGTH},}`, "g");

/**
 * Replace long runs of literal text with opaque keys before Mustache
 * parses `html`. Mustache's parser allocates a token array per CHARACTER
 * of literal text (mustache.js `parseTemplate`) before it squashes them,
 * so a module's inline SVG or data-URI image cost the composer many times
 * its size in garbage; a key is one short token instead.
 *
 * What Mustache renders is unchanged, because a shielded run:
 * - holds no `{`, `}` or newline, so it never cuts a tag and every line
 *   stays where it was;
 * - holds a non-space character and so does the key, so no line's
 *   standalone-tag verdict changes (Mustache drops the whitespace of a
 *   line that holds only a section or comment tag);
 * - is never the inside of a tag (`{` right before it and `}` right after).
 *
 * A template that sets other delimiters (`{{=<% %>=}}`, or `{{ = … }}`:
 * Mustache allows whitespace after the `{{`) is left whole: there, text
 * without braces can be a tag.
 *
 * @param mkKey stores one run and returns the key standing in for it (no
 *   braces, no whitespace).
 */
export function shieldLiteralText(html: string, mkKey: (text: string) => string): string {
  if (html.length < SHIELD_MIN_LENGTH || SET_DELIMITERS_RE.test(html)) return html;
  return html.replace(SHIELD_CANDIDATE_RE, (run: string, offset: number) => {
    if (html[offset - 1] === "{" && html[offset + run.length] === "}") return run;
    if (run.trim().length === 0) return run;
    return mkKey(run);
  });
}

/**
 * A marker of a dotted path its field cannot answer (#1433), of a page
 * property no page type of the site declares (`{{page.props.typo}}`,
 * #1561), or of a `{{page.*}}` key or path the page cannot answer
 * (`{{page.titel}}`, #1717). The preview surfaces these, a Stage reports them and Publish
 * live refuses them (#1604): unlike an unknown `{{name}}`, they are never
 * literal copy.
 */
export function isFieldPathMarker(marker: string): boolean {
  return (
    marker.startsWith("field-path-unknown:") ||
    marker.startsWith("field-value-empty:") ||
    marker.startsWith("field-value-malformed:") ||
    marker.startsWith(`${PAGE_PROP_UNKNOWN}:`) ||
    marker.startsWith(`${PAGE_KEY_UNKNOWN}:`) ||
    marker.startsWith(`${PAGE_PATH_UNKNOWN}:`)
  );
}

/** The tag name behind a partial key: `name`, `name__<i>` (a module list), `list:<field>/<item>/<name>`. */
function partialName(key: string): string {
  if (key.startsWith("list:")) return (key.split("/").at(-1) ?? key).toLowerCase();
  const sep = key.lastIndexOf("__");
  return (sep > 0 && /^\d+$/.test(key.slice(sep + 2)) ? key.slice(0, sep) : key).toLowerCase();
}

function renderModuleList(
  name: string,
  field: TemplateField,
  cvs: Readonly<Record<string, unknown>>,
  partials: SectionPartialResolver,
  missing: string[],
): string {
  const raw = Object.hasOwn(cvs, name) ? cvs[name] : field.default;
  if (!Array.isArray(raw)) return "";
  const parts: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const el = raw[i];
    if (!isNestedRef(el)) {
      missing.push(`module-list-malformed:${name}[${i}]`);
      parts.push(comment(`module-list-malformed ${name}[${i}]`));
      continue;
    }
    const partialKey = `${name}__${i}`;
    // Already wrapped in its sentinel (SectionPartialResolver).
    const partialHtml = partials(partialKey);
    if (partialHtml === undefined) {
      // The caller rendered without a nested-module resolver (the
      // recursive renderer in nested-module-render.ts supplies a
      // partial — or a structured failure marker — for every
      // well-formed ref). Loud comment + structured marker, so the
      // editor flags it and the static generator refuses to ship it.
      missing.push(`${NESTED_RENDERER_UNAVAILABLE}:${name}[${i}]`);
      parts.push(`<!-- caelo:module-list ${name} needs recursive renderer (compose path) -->`);
      continue;
    }
    parts.push(partialHtml);
  }
  return parts.join("");
}

function renderPartialRef(
  match: string,
  name: string,
  fields: Map<string, TemplateField>,
  cvs: Readonly<Record<string, unknown>>,
  partials: SectionPartialResolver,
  missing: string[],
  mkSentinel: (original: string) => string,
): string {
  const field = fields.get(name);
  if (!field) {
    missing.push(`field-not-declared:${name}`);
    return mkSentinel(match);
  }
  if (field.kind !== "module") {
    const reason = `kind-mismatch:${name} expected=module actual=${field.kind}`;
    missing.push(reason);
    return comment(reason);
  }
  const ref = Object.hasOwn(cvs, name) ? cvs[name] : undefined;
  // An unset or explicitly null single `module` field is an EMPTY slot,
  // the same as an empty module-list / list: it renders nothing and
  // is not a failure (#1041). The static generator refuses a Stage on any
  // marker, so flagging "empty" here made an optional nested slot
  // impossible to leave blank. A present value that is not a ref is still
  // malformed and stays loud.
  if (ref === undefined || ref === null) return "";
  if (!isNestedRef(ref)) {
    missing.push(`module-ref-malformed:${name}`);
    return comment(`module-ref-malformed ${name}`);
  }
  // Already wrapped in its sentinel (SectionPartialResolver).
  const partialHtml = partials(name);
  if (partialHtml === undefined) {
    // See renderModuleList: rendered without a nested-module resolver.
    missing.push(`${NESTED_RENDERER_UNAVAILABLE}:${name}`);
    return `<!-- caelo:module ${name} needs recursive renderer (compose path) -->`;
  }
  return partialHtml;
}
