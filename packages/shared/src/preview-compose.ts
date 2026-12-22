// SPDX-License-Identifier: MPL-2.0

/**
 * Compose a page's HTML from its template + module references.
 *
 * The composed output is what the admin preview iframe renders. Production
 * static-gen (P6) will reuse this same composer once Astro is wired up, so the
 * function is pure and dependency-free — no DB calls, no IO. The Query API op
 * does the loads and hands the data here.
 *
 * Output shape:
 *   1. `<caelo-slot name="X">` blocks have their inner HTML replaced by the
 *      concatenated module HTML for block X (in `position` order).
 *   2. All module CSS is concatenated into a single
 *      `<style data-source="modules">` injected before `</head>` — template
 *      stays the source of truth for `<head>`; we just append.
 *   3. All module JS is concatenated into a single
 *      `<script defer data-source="modules">` injected before `</body>`.
 *   4. Template CSS is injected ahead of module CSS so module rules can
 *      override template defaults via specificity.
 *
 * The composer never escapes module HTML — modules ARE the place where raw
 * HTML lives (CMS_REQUIREMENTS §3.1). Templates ARE the place where the
 * `<head>` skeleton lives. Sandboxing happens one layer up (preview iframe in
 * the admin; in P11, plugin Web Components inside Shadow DOM).
 */

import { BASE_TECHNICAL_CSS } from "./base-css.js";
import type { RenderReads } from "./build-record/reads.js";
import type { ChromeRender, ChromeRenderInputs, ChromeRenders } from "./chrome-renders.js";
import type { ModuleFieldKind } from "./content.js";
import { findInteractionIds, interactionAssets } from "./interactions.js";
import { type LinkResolver, resolveLinkRefsInHtml } from "./link-refs.js";
import { PLUGIN_VALUE_REFUSED } from "./lists/plugin-values.js";
import type { ListPageContext } from "./lists/resolve.js";
import {
  MODULE_ID_ATTRIBUTE,
  markNosnippet,
  tagContentInstance,
  tagModuleId,
} from "./module-id-tag.js";
import {
  type NestedModuleResource,
  type NestedRenderFailure,
  type NestedRenderResolver,
  renderPlacedModule,
} from "./nested-module-render.js";
import { PAGE_BODY_START, PAGE_BODY_STOP, PAGE_PART_CUT } from "./page-parts.js";
import {
  anyPartEndsOutsideContent,
  type MarkupLeftOpen,
  type OpenRefusal,
  type OpenUnits,
  type PageFrame,
  type PagePosition,
  pageFrame,
  partsLeftOpen,
  type RenderedPart,
  readOpenUnits,
  readRenderedParts,
  refusesMore,
  templateEndsInContent,
} from "./page-reading.js";
import {
  applySlotReplacements,
  extractInnerOfTopLevelContentSlot,
  frameCloses,
  listSlotNames,
  templateBodyRegion,
} from "./preview-scanner.js";
import { escapeStyleText, scriptNeedsEncoding, utf8ToBase64 } from "./raw-text-escape.js";
import { stripCdataGuards } from "./strip-cdata.js";
import { balanceTemplateCloses } from "./template-balance.js";
import { renderTemplate, type TemplateField } from "./template-engine.js";
import { renderThemeCss as renderThemeCssFromTokens } from "./theme-render.js";
import type { ThemeDocument } from "./themes.js";

// Re-exported so existing callers keep importing it from the composer.
export { tagModuleId };

export interface ComposeModule {
  readonly moduleId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly html: string;
  /**
   * #1729 — `html` is the module's rendered output, not its template: the
   * caller (the editor preview) rendered and placed it, and passes its
   * placement verdict as `refusePluginValues`. The composer leaves such a
   * module out of the page's placement reading, which reads templates.
   */
  readonly rendered?: boolean;
  /**
   * #1875 D1 — for a module its caller rendered (`rendered`): what the
   * open-markup rule reads of the placement (`page-reading.ts` `PageUnit`):
   * its own part with its render (`end`), the modules nested in it
   * (`within`), whether a plugin's value renders in it, and whether one was
   * refused there. With it the composer reads
   * the placement in the page's order and says where the caller must refuse
   * (`ComposeWithLayoutOutput.openRefusal`); without it the caller places
   * the module itself and it is left out of the reading.
   */
  readonly callerReading?: {
    readonly end: readonly RenderedPart[];
    readonly within: readonly RenderedPart[];
    readonly pluginValues: boolean;
    readonly refusedValues: boolean;
  };
  readonly css: string;
  readonly js: string;
  /**
   * v0.4.0 module-field schema, extended in #71 to carry `kind` so
   * the shared template engine can dispatch list / module-list /
   * module sections (a `list` field carries its binding too). `kind` is optional for back-compat
   * with callers that haven't been updated; the engine treats absent
   * kinds as primitives (the legacy compose-path behaviour).
   *
   * When present, the composer substitutes `{{name}}` placeholders
   * in `html` with each field's `default` value before slot
   * replacement — without this, modules created via the AI-authored
   * extractor path (which mints `{{spantext}}` / `{{ctahref}}` etc.
   * with declared defaults) ship raw placeholders to the browser,
   * visible to visitors as literal `{{name}}` text.
   *
   * Per-placement overrides (content_instances.values) are applied
   * here via the `contentValues` field below. Nested-module refs
   * render through `ComposeInput.nestedModules`.
   */
  readonly fields?: readonly ComposeField[];
  /**
   * PR #61 follow-up — per-placement content values from the bound
   * `content_instances.values` jsonb. When present, the composer
   * substitutes `{{name}}` placeholders with `contentValues[name]`
   * BEFORE falling back to `fields[].default`. Without this, AI-
   * authored modules that declare explicit fields (without a `default`)
   * but rely on per-placement values shipped raw `{{name}}` text to
   * visitors — the bug e2e-livedit's second Stage caught.
   */
  readonly contentValues?: Readonly<Record<string, unknown>>;
  /**
   * The stored content instance `contentValues` come from — the address
   * of the module's local list entries (overlays, `data-caelo-list-item`).
   * Absent for site chrome rendered from field defaults and for content
   * variants, which are no stored instance.
   */
  readonly contentInstanceId?: string;
  /**
   * Review of #1927 — the stored instance a content variant replaced: no
   * value of it renders, but the Stage's build record keeps it as a read
   * (`instance:<id>`), so the variant's page follows its source.
   */
  readonly sourceInstanceId?: string;
  /**
   * #1752 — the page keeps this placement's content out of search snippets
   * (`pages_seo.nosnippet_content`): its root carries `data-nosnippet`
   * ({@link markNosnippet}). The build and the preview set it the same way.
   */
  readonly nosnippet?: boolean;
}

/** A module field as the composer passes it to the engine; `kind` absent = primitive. */
export type ComposeField = Omit<TemplateField, "kind"> & { readonly kind?: ModuleFieldKind };

export interface ComposeBlock {
  readonly blockName: string;
  readonly modules: readonly ComposeModule[];
}

/**
 * v0.11.0 — Theme context resolved by the preview op + static generator
 * (#45 Phase 3). Carries the active theme's DTCG tokens jsonb plus the
 * four asset URL resolutions (logo / logo-dark / favicon / social-share).
 *
 * The composer reads `tokens` to emit `<style data-source="theme">`;
 * `assets` are surfaced for modules that want to reference theme-bound
 * images (the dedicated `{{theme_logo_url}}` template binding lands in
 * v0.11.x — see #45's "Out of scope"; v0.11.0 only surfaces the URLs).
 */
export interface ComposeThemeAsset {
  readonly mediaId: string;
  readonly url: string;
  /**
   * Content type of the bytes the URL serves: `media_assets.mime` for the
   * `orig` URL, `image/png` for a raster favicon's rendition (see
   * `themeFaviconRendition`). Carried so `<head>` metadata that declares
   * a type (`<link rel="icon" type=…>`) states the real one.
   */
  readonly mime: string;
}

export interface ComposeTheme {
  readonly tokens: ThemeDocument;
  readonly assets: {
    readonly logo: ComposeThemeAsset | null;
    readonly logoDark: ComposeThemeAsset | null;
    readonly favicon: ComposeThemeAsset | null;
    readonly socialShare: ComposeThemeAsset | null;
  };
}

/**
 * The placement's stamps: its content instance on its root when an
 * observer reads the page (the same element as its module id), then
 * `data-nosnippet` when the page keeps its content out of snippets (#1752),
 * which may wrap the root and so comes last.
 */
function stampPlacement(
  html: string,
  m: { readonly contentInstanceId?: string; readonly nosnippet?: boolean },
  input: { readonly stampContentInstances?: boolean },
): string {
  const stamped =
    input.stampContentInstances && m.contentInstanceId
      ? tagContentInstance(html, m.contentInstanceId)
      : html;
  return m.nosnippet === true ? markNosnippet(stamped) : stamped;
}

/**
 * issue #150 — self-hosted web fonts resolved by the caller (font
 * resolver in admin-core; static generator + preview op thread the
 * same shape so both surfaces load identical fonts). `css` is the
 * @font-face block; `preloads` are woff2 URLs worth a
 * `<link rel="preload">` (body/heading faces, capped upstream).
 */
export interface ComposeFonts {
  readonly css: string;
  readonly preloads: readonly string[];
}

export interface ComposeInput {
  /**
   * Epic #1644 — stamp each placement's content instance on its root
   * (module-id-tag.ts CONTENT_INSTANCE_ATTRIBUTE) for page-output
   * observers; the generator strips it before the file is written.
   */
  readonly stampContentInstances?: boolean;
  readonly templateHtml: string;
  readonly templateCss: string;
  readonly blocks: readonly ComposeBlock[];
  /**
   * v0.11.0 — active theme threaded through from the preview op + static
   * generator. Undefined when no theme row exists OR when the caller
   * hasn't been migrated to the new primitive yet (renderer no-ops in
   * both cases, preserving legacy parity).
   */
  readonly theme?: ComposeTheme;
  /** issue #150 — resolved web fonts; undefined = system stacks only. */
  readonly fonts?: ComposeFonts;
  /**
   * The list view of the page being composed (`lists/resolve.ts`
   * `createListRenderContext(data).forPage(pageId, …)`): resolves `list`
   * fields — local, shared, query, system and plugin sources — and
   * `{{page.*}}` in every placed, nested and chrome module alike, so a
   * menu renders the same in the editor and on deploy, including the
   * loud marker when its plugin source is off.
   */
  readonly lists?: ListPageContext;
  /**
   * #450 — modules withheld by a plugin, keyed by module id. Resolved
   * by the host before composing; absent means the module renders
   * normally, which is the case for every module on a site with no
   * gating plugin active.
   */
  readonly deferredModules?: Readonly<Record<string, ComposeDeferral>>;
  /**
   * Every module and content instance a `module` / `module-list` field
   * can reference, batch-loaded by the caller (the static generator).
   * With it, nested modules render through the same recursive renderer
   * the editor preview uses, and their CSS/JS joins the page bundles.
   * Without it, a nested ref renders as a loud comment and a
   * `nested-renderer-unavailable` failure.
   */
  readonly nestedModules?: NestedRenderResolver;
  /**
   * Epic #724 — resolves internal references (`caelo:page/<id>`,
   * `caelo:media/<id>`) for THIS page: in every placed and nested
   * module and in list entries. A broken reference becomes a
   * `link-target-missing:<kind>/<id>` module failure; without a resolver
   * every reference fails with `link-resolver-unavailable` (loud — a
   * deploy refuses it).
   */
  readonly linkResolver?: LinkResolver;
}

/**
 * A failure marker raised while rendering one placed module (or a
 * module nested inside it) — the structured twin of the
 * `<!-- caelo:missing … -->` comments in the HTML. Deploy builds refuse
 * pages that carry any; see the static generator.
 */
export interface ComposeModuleFailure {
  readonly blockName: string;
  readonly moduleId: string;
  readonly moduleSlug: string;
  /** Field trail inside the module; empty when the marker names the field. */
  readonly field: string;
  readonly reason: string;
}

export interface ComposeOutput {
  readonly html: string;
  readonly replacedSlots: readonly string[];
  readonly missingSlots: readonly string[];
  /** Per-module failure markers, in render order. */
  readonly moduleFailures: readonly ComposeModuleFailure[];
  /**
   * #1818 — the parts of the page that do not end in plain content, which
   * make it refuse every plugin value on it (`context-open-markup`): the
   * module (nested ones too), the template or a placeholder, and the markup
   * to rewrite. Empty when none does. A part its caller rendered itself
   * (`ComposeModule.rendered`) is the caller's to name.
   */
  readonly markupLeftOpen: readonly MarkupLeftOpen[];
}

const HEAD_CLOSE_RE = /<\/head\s*>/i;
const BODY_CLOSE_RE = /<\/body\s*>/i;

function injectBefore(source: string, marker: RegExp, fragment: string): string {
  const m = marker.exec(source);
  if (!m) return source + fragment; // template lacks the tag — append as fallback
  const idx = m.index;
  return source.slice(0, idx) + fragment + source.slice(idx);
}

/**
 * `fragment` inserted at `at` (the layout's own end tag), or appended when
 * the layout has none, as the regex insertion did when it found none.
 */
function insertAt(source: string, at: number | null, fragment: string): string {
  if (fragment.length === 0) return source;
  return at === null ? source + fragment : source.slice(0, at) + fragment + source.slice(at);
}

/** The head fragments every page of a theme and font set carries, per theme and fonts object. */
const siteHeads = new WeakMap<object, WeakMap<object, readonly string[]>>();
/** Key for an absent theme or fonts. */
const NONE = {};

/**
 * #1875 — the site-wide head fragments, in order: the favicon link, the
 * fonts (preloads and `@font-face`), the theme's CSS variables and the
 * technical baseline. Worked out once per theme and fonts object (a build
 * passes the same two for every page) instead of once per page.
 */
function siteHeadFragments(
  theme: ComposeTheme | undefined,
  fonts: ComposeFonts | undefined,
): readonly string[] {
  const byFonts = siteHeads.get(theme ?? NONE) ?? new WeakMap<object, readonly string[]>();
  siteHeads.set(theme ?? NONE, byFonts);
  const hit = byFonts.get(fonts ?? NONE);
  if (hit !== undefined) return hit;
  const out: string[] = [];
  const themeHeadLinks = themeHeadFragment(theme);
  if (themeHeadLinks !== null) out.push(themeHeadLinks);
  const fontsFragment = fontsHeadFragment(fonts);
  if (fontsFragment !== null) out.push(fontsFragment);
  const themeCss = renderThemeCss(theme);
  if (themeCss !== null) out.push(`<style data-source="theme">${themeCss}</style>`);
  out.push(`<style data-source="base">${BASE_TECHNICAL_CSS}</style>`);
  byFonts.set(fonts ?? NONE, out);
  return out;
}

/**
 * issue #150 — head fragment for resolved web fonts: preload links (the
 * `crossorigin` attribute is REQUIRED for font preloads even same-origin,
 * per the fetch spec's font-destination CORS rule) + the @font-face
 * block. Empty css with no preloads → null (system-stack-only theme).
 * Exported for the design-draft theme shell (#375) so draft previews
 * load the identical fonts as the page preview.
 */
export function fontsHeadFragment(fonts: ComposeFonts | undefined): string | null {
  if (fonts === undefined) return null;
  const links = fonts.preloads
    .map((href) => {
      const format = /\.(woff2?|ttf|otf)(?:[?#]|$)/.exec(href)?.[1];
      return `<link rel="preload" as="font"${format ? ` type="font/${format}"` : ""} crossorigin href="${escapeAttr(href)}">`;
    })
    .join("");
  const safeCss = escapeStyleText(fonts.css);
  const style = safeCss.trim().length > 0 ? `<style data-source="fonts">${safeCss}</style>` : "";
  const fragment = links + style;
  return fragment.length > 0 ? fragment : null;
}

/**
 * Head fragment for the active theme's document-level brand metadata:
 * `<link rel="icon">` when a favicon is bound. The favicon is page
 * METADATA, not body content — it must sit in `<head>` on every page
 * regardless of which layout or chrome modules the page uses, so the
 * composer emits it from the theme binding instead of relying on a
 * module to carry the tag. The href is the media URL as composed
 * (`/_caelo/media/<slug>/icon-64` for a raster favicon, the `orig` URL
 * for ICO/SVG — see `themeFaviconRendition`); the static generator's media pass rewrites
 * it to the published `/_assets/<slug>.<hash>.<ext>` and copies the bytes, the
 * same as any other media reference. Returns null when no theme is
 * threaded or no favicon is bound (nothing to declare; browsers fall
 * back to their own `/favicon.ico` probe exactly as before).
 */
function themeHeadFragment(theme: ComposeTheme | undefined): string | null {
  const favicon = theme?.assets.favicon;
  if (!favicon) return null;
  return `<link rel="icon" href="${escapeAttr(favicon.url)}" type="${escapeAttr(favicon.mime)}">`;
}

export function composePagePreview(input: ComposeInput): ComposeOutput {
  // No withholding path here; rendering a withheld module would ship it
  // ungated, so refuse instead of degrading silently (CLAUDE.md §2).
  if (input.deferredModules && Object.keys(input.deferredModules).length > 0) {
    throw new Error(
      "composePagePreview cannot withhold modules; compose pages with deferrals through composePageWithLayout",
    );
  }
  // #1729 — where the page's modules stand, for their plugins' values. A
  // module the render embeds is known only once it rendered: when one of
  // them ends outside content, the page renders again refusing them all.
  const frame = pageFrame({ templateHtml: input.templateHtml });
  const first = composePagePreviewOnce(input, frame, frame.open);
  return first.open && !frame.open
    ? composePagePreviewOnce(input, frame, true).output
    : first.output;
}

function composePagePreviewOnce(
  input: ComposeInput,
  frame: PageFrame,
  open: boolean,
): { readonly output: ComposeOutput; readonly open: boolean } {
  const contentByName = new Map<string, string>();
  const allCss: string[] = [];
  const allJs: string[] = [];
  // issue #158 — same per-module dedup as composePageWithLayout.
  const seenAssetModules = new Set<string>();
  const moduleFailures: ComposeModuleFailure[] = [];
  const nestedAssetIds: string[] = [];
  // Template CSS first so module CSS can override it via source-order specificity.
  if (input.templateCss.trim().length > 0) allCss.push(input.templateCss);
  const used = new RenderedTemplates(input.nestedModules, open);

  for (const block of input.blocks) {
    // P6.7 — tag every module's outermost element with
    // `data-caelo-module-id="<uuid>"` so the live-edit overlay's iframe
    // hover affordances can identify the clicked module.
    const renderedModuleHtml = block.modules.map((m) => {
      const rendered = renderModuleFields(m, input, frame.refusalFor(block.blockName, false, open));
      used.add(m, rendered);
      recordFailures(moduleFailures, block.blockName, m, rendered.failures);
      nestedAssetIds.push(...rendered.nestedModuleIds);
      return stampPlacement(tagModuleId(rendered.html, m.moduleId), m, input);
    });
    const html = renderedModuleHtml.join("\n");
    contentByName.set(block.blockName, html);
    for (const m of block.modules) {
      if (seenAssetModules.has(m.moduleId)) continue;
      seenAssetModules.add(m.moduleId);
      if (m.css.trim().length > 0) allCss.push(m.css);
      if (m.js.trim().length > 0) allJs.push(m.js);
    }
    for (const id of nestedAssetIds.splice(0)) {
      if (seenAssetModules.has(id)) continue;
      seenAssetModules.add(id);
      const nested = input.nestedModules?.getModule(id);
      if (!nested) continue;
      if (nested.css.trim().length > 0) allCss.push(nested.css);
      if (nested.js.trim().length > 0) allJs.push(nested.js);
    }
  }

  const replaced = applySlotReplacements(input.templateHtml, { contentByName });
  let html = replaced.html;
  // issue #160 — see composePageWithLayout.
  const interactions = interactionAssets(new Set(findInteractionIds(html).known));
  allCss.push(...interactions.css);
  allJs.push(...interactions.js);

  // Theme brand metadata (favicon) leads the injected head block — it
  // is document metadata, not styling, and is independent of the
  // cascade order the style tags below depend on.
  const themeHeadLinks = themeHeadFragment(input.theme);
  if (themeHeadLinks !== null) {
    html = injectBefore(html, HEAD_CLOSE_RE, themeHeadLinks);
  }

  // issue #150 — @font-face + preloads ahead of the style tags so the
  // browser discovers font URLs as early as possible.
  const fontsFragment = fontsHeadFragment(input.fonts);
  if (fontsFragment !== null) {
    html = injectBefore(html, HEAD_CLOSE_RE, fontsFragment);
  }

  // v0.11.0 — theme tokens become CSS custom properties on :root + (when
  // dark variants exist) :root.dark. Goes first so module CSS can
  // `var(--color-primary)` and override. Pre-v0.11 read from
  // structured_sets["theme/site"]; now reads the active themes row
  // threaded through ComposeInput.theme.
  const themeCss = renderThemeCss(input.theme);
  if (themeCss !== null) {
    const styleTag = `<style data-source="theme">${themeCss}</style>`;
    html = injectBefore(html, HEAD_CLOSE_RE, styleTag);
  }
  // issue #151 — invisible technical baseline (see composePageWithLayout).
  html = injectBefore(
    html,
    HEAD_CLOSE_RE,
    `<style data-source="base">${BASE_TECHNICAL_CSS}</style>`,
  );

  if (allCss.length > 0) {
    const styleTag = `<style data-source="modules">\n${escapeStyleText(allCss.join("\n"))}\n</style>`;
    html = injectBefore(html, HEAD_CLOSE_RE, styleTag);
  }
  if (allJs.length > 0) {
    const joinedJs = allJs.join("\n");
    const scriptTag = scriptNeedsEncoding(joinedJs)
      ? `<script defer data-source="modules" src="data:text/javascript;base64,${utf8ToBase64(joinedJs)}"></script>`
      : `<script defer data-source="modules">\n${joinedJs}\n</script>`;
    html = injectBefore(html, BODY_CLOSE_RE, scriptTag);
  }

  return {
    output: {
      html,
      replacedSlots: replaced.replacedSlots,
      missingSlots: replaced.missingSlots,
      moduleFailures,
      markupLeftOpen: used.anyEndsOutsideContent() ? used.leftOpen() : [],
    },
    open: open || used.anyEndsOutsideContent(),
  };
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
/**
 * v0.11.0 — Render the active theme's DTCG tokens as `:root { … }` (+
 * optional `:root.dark { … }`) CSS. Returns null when no active theme
 * is threaded through, so the composer skips injecting an empty
 * `<style>` tag. The renderer itself lives in `theme-render.ts`; this
 * wrapper exists so the composer's call site stays readable + the
 * empty-tokens case (active row, `tokens={}`) emits a deterministic
 * empty shell rather than skipping the tag (observable absence in
 * DevTools, per #45's test-strategy "empty-active-theme" assertion).
 */
function renderThemeCss(theme: ComposeTheme | undefined): string | null {
  if (!theme) return null;
  // Empty-tokens case: emit the shell so cascade ordering stays
  // consistent (legacy "no theme/site row" case still returns null
  // above so the tag is skipped entirely).
  if (Object.keys(theme.tokens).length === 0) return ":root{}";
  return renderThemeCssFromTokens(theme.tokens);
}

/** What rendering one placed module's fields produced. */
type RenderedModuleFields = ChromeRender;

/**
 * Substitute `{{name}}` placeholders and `{{#name}}…{{/name}}`
 * sections in a placed module's HTML. Thin wrapper around the shared
 * template engine (#71); see `template-engine.ts` for the full
 * substitution grammar and the loud-raw / failure-marker invariants.
 *
 * Nested-module field kinds (`module`, `module-list`) render through
 * the recursive renderer (`nested-module-render.ts`, the one the editor
 * preview uses) when the caller supplied `nestedModules`. Without it
 * the engine emits a loud comment plus a `nested-renderer-unavailable`
 * failure (CLAUDE.md §2) — visible-broken, never silent-empty. The
 * editor preview pre-renders its page modules through the same renderer
 * before they reach the composer, so their `html` arrives substituted
 * and with no `fields`.
 *
 * Both `fields` and `contentValues` are optional. Field `kind` is
 * optional for back-compat with callers that haven't been updated;
 * the engine treats absent kinds as primitives (the legacy
 * compose-path behaviour).
 */
function renderModuleFields(
  m: ComposeModule,
  input: {
    readonly theme?: ComposeTheme;
    readonly lists?: ListPageContext;
    readonly nestedModules?: NestedRenderResolver;
    readonly linkResolver?: LinkResolver;
    readonly deferredModules?: Readonly<Record<string, ComposeDeferral>>;
  },
  /** #1729 — refuse the module's plugin values with this rule (`page-reading.ts`). */
  refusePluginValues?: string,
): RenderedModuleFields {
  // The substitution engine (renderTemplate) already unwraps CDATA
  // guards; cover the no-op early-return path so a chrome module with no
  // fields/values/theme is cleaned too. A list context means the HTML
  // may iterate a plugin source or read `{{page.*}}` without any field.
  if (!m.fields && !m.contentValues && !input.theme && !input.lists) {
    // Still resolve references: pre-rendered (editor preview) and
    // field-less chrome modules carry links in their raw HTML too.
    const missing: string[] = [];
    const html = resolveLinkRefsInHtml(stripCdataGuards(m.html), input.linkResolver, missing);
    return {
      html,
      failures: missing.map((reason) => ({ field: "", reason })),
      nestedModuleIds: [],
      pluginValues: false,
    };
  }
  const fields: TemplateField[] = (m.fields ?? []).map((f) => ({ ...f, kind: f.kind ?? "text" }));
  // v0.11.1 (issue #76) — thread the active theme's asset URLs so
  // module HTML carrying `{{theme_logo_url}}` etc. resolves. Unbound
  // slots emit loud-raw + `theme-asset-unbound:<slot>` markers.
  const themeAssets = input.theme
    ? {
        logo: input.theme.assets.logo?.url ?? null,
        logoDark: input.theme.assets.logoDark?.url ?? null,
        favicon: input.theme.assets.favicon?.url ?? null,
        socialShare: input.theme.assets.socialShare?.url ?? null,
      }
    : undefined;
  if (input.nestedModules) {
    const deferred = input.deferredModules;
    const r = renderPlacedModule(
      {
        html: m.html,
        fields,
        values: m.contentValues ?? {},
      },
      input.nestedModules,
      {
        // #1708 — a withheld module nested in a field is left out and
        // reported: only a placed module can be wrapped in its gate.
        ...(deferred ? { withheld: (id: string) => deferred[id] } : {}),
        themeAssets,
        ...(input.lists ? { lists: input.lists } : {}),
        ...(m.contentInstanceId ? { contentInstanceId: m.contentInstanceId } : {}),
        ...(input.linkResolver ? { linkResolver: input.linkResolver } : {}),
        ...(refusePluginValues !== undefined ? { refusePluginValues } : {}),
      },
    );
    return {
      html: r.html,
      failures: r.failures,
      nestedModuleIds: [...r.touchedModuleIds],
      pluginValues: r.pluginValues,
      ...(r.endsInContent !== undefined ? { endsInContent: r.endsInContent } : {}),
    };
  }
  const r = renderTemplate({
    html: m.html,
    fields,
    contentValues: m.contentValues,
    ...(input.lists ? { lists: input.lists } : {}),
    listHolder: { contentInstanceId: m.contentInstanceId ?? null },
    themeAssets,
    linkResolver: input.linkResolver,
    ...(refusePluginValues !== undefined ? { refusePluginValues } : {}),
  });
  return {
    html: r.html,
    failures: r.missingSlots.map((reason) => ({ field: "", reason })),
    nestedModuleIds: [],
    pluginValues: r.pluginValues,
    ...(r.endsInContent !== undefined ? { endsInContent: r.endsInContent } : {}),
  };
}

/**
 * #1729 — the templates a compose rendered: each module's own (unless it
 * arrived `rendered`: its caller placed it and passes the verdict as
 * `refusePluginValues`; its per-page output is never read or kept here),
 * and the template of every module the renderer embedded in it, at any
 * depth and through any field or list entry, as the renderer reports them
 * (`nestedModuleIds`, resolved through the same resolver).
 */
class RenderedTemplates {
  /** #1875 D1 — the page's placements, each with its parts, in render order. */
  private readonly units: {
    readonly position: PagePosition | null;
    readonly end: RenderedPart[];
    readonly within: RenderedPart[];
    readonly pluginValues: boolean;
    readonly refusedValues: boolean;
  }[] = [];
  /** #1822 — the parts with their renders read ({@link readRenderedParts}), once all are added. */
  private read: RenderedPart[] | null = null;
  /** #1822 — a plugin's value renders somewhere on the page. */
  private pluginValues: boolean;
  /**
   * @param readRenders #1822 — read every part's render (a round that
   *   refuses the page's plugin values names the parts that made it).
   * @param pluginValues #1822 — the caller's own renders on this page
   *   carry plugin values (modules it passed `rendered`).
   */
  constructor(
    private readonly resolver: NestedRenderResolver | undefined,
    private readonly readRenders = false,
    pluginValues = false,
  ) {
    this.pluginValues = pluginValues;
  }

  /**
   * One placement: its own module's part (unless its caller rendered it:
   * then the parts the caller read of it, `callerReading`, when it passed
   * them), the parts of every module the render embedded, at `position`.
   */
  add(
    m: ComposeModule,
    rendered: RenderedModuleFields,
    position: PagePosition | null = null,
  ): void {
    this.read = null;
    const caller = m.rendered === true ? m.callerReading : undefined;
    const pluginValues = rendered.pluginValues || caller?.pluginValues === true;
    if (pluginValues) this.pluginValues = true;
    const end: RenderedPart[] = [];
    const within: RenderedPart[] = [];
    if (m.rendered !== true) {
      end.push({
        part: "module",
        html: m.html,
        moduleId: m.moduleId,
        moduleSlug: m.slug,
        nestedIn: null,
        rendered: rendered.html,
        // #1822 — what the verification of its plugin values read of its end.
        ...(rendered.endsInContent !== undefined ? { renderedOpen: !rendered.endsInContent } : {}),
      });
    } else if (caller !== undefined) {
      end.push(...caller.end);
      within.push(...caller.within);
    }
    for (const id of rendered.nestedModuleIds) {
      const nested = this.resolver?.getModule(id);
      if (!nested) continue;
      within.push({
        part: "module",
        html: nested.html,
        moduleId: id,
        moduleSlug: nested.slug,
        nestedIn: id === m.moduleId ? null : m.slug,
      });
    }
    this.units.push({
      position,
      end,
      within,
      pluginValues,
      refusedValues:
        caller?.refusedValues === true ||
        rendered.failures.some((f) => f.reason.startsWith(`${PLUGIN_VALUE_REFUSED}:`)),
    });
  }

  /**
   * Markup the composer puts on the page as it is: a withheld module's
   * placeholder (the site module the plugin names, rendered by the plugin
   * host, or the plugin's own) and an editor notice, for module `m`, the
   * placement added last. The same for every page that shows it, so
   * reading it costs one analysis per placeholder.
   */
  addInserted(html: string, m: ComposeModule): void {
    this.read = null;
    this.units[this.units.length - 1]?.within.push({
      part: "placeholder",
      html,
      moduleId: m.moduleId,
      moduleSlug: m.slug,
      nestedIn: null,
    });
  }

  anyEndsOutsideContent(): boolean {
    return anyPartEndsOutsideContent(this.readParts());
  }

  /** #1822 — whether a plugin's value renders on the page, in a part this composer rendered or the caller's. */
  carriesPluginValues(): boolean {
    return this.pluginValues;
  }

  /** #1818 — the parts that do not end in content, as the AI repairs them; `first` go before them. */
  leftOpen(first: readonly RenderedPart[] = []): MarkupLeftOpen[] {
    return partsLeftOpen([...first, ...this.readParts()]);
  }

  /** #1875 D1 — the open-markup rule in document order ({@link readOpenUnits}). */
  openUnits(): OpenUnits {
    return readOpenUnits(this.units);
  }

  /** #1929 review — every part's end, its render read, in plain content. */
  everyPartEndsInContent(): boolean {
    return !anyPartEndsOutsideContent(
      readRenderedParts(
        this.units.flatMap((u) => [...u.end, ...u.within]),
        true,
      ),
    );
  }

  /** The parts, their renders read where the page carries plugin values or refuses them. */
  private readParts(): RenderedPart[] {
    this.read ??= readRenderedParts(
      this.units.flatMap((u) => [...u.end, ...u.within]),
      this.readRenders || this.pluginValues,
    );
    return this.read;
  }
}

/**
 * #1875 — what a layout module's render reads besides the page's list view
 * and link resolver (`chrome-renders.ts`): the module (its id, template
 * text and fields), its content values, its block, the rule its plugin
 * values are refused with, and the page's variant.
 */
function chromeKey(
  renders: ChromeRenders,
  blockName: string,
  m: ComposeModule,
  refusal: string | undefined,
  variant: string,
): string {
  return JSON.stringify([
    blockName,
    m.moduleId,
    renders.moduleKey(m.html, m.fields),
    m.rendered === true,
    m.contentInstanceId ?? null,
    refusal ?? null,
    variant,
    m.contentValues ?? null,
  ]);
}

function recordFailures(
  out: ComposeModuleFailure[],
  blockName: string,
  m: ComposeModule,
  failures: readonly NestedRenderFailure[],
): void {
  for (const f of failures) {
    out.push({ blockName, moduleId: m.moduleId, moduleSlug: m.slug, ...f });
  }
}

/**
 * P6.7.6 — layout-aware composer. Runs the template composer first,
 * extracts the resulting body content, then renders the layout HTML
 * substituting:
 *   - `<caelo-slot name="content">` → the body of the rendered template
 *   - other layout blocks (header / footer / etc.) → concatenated HTML
 *     from `layoutBlocks` (per-block module attachments)
 *
 * Per CLAUDE.md §2 no-fallbacks: validates the layout has the required
 * `<caelo-slot name="content">` slot before rendering. Throws
 * `ComposeError` if the layout is malformed so callers (preview op +
 * static generator) surface it as a structured failure rather than
 * silently emitting broken HTML.
 */
/**
 * A module withheld from this render, as resolved by the plugin host
 * (#450). The composer never decides this — it only knows the verdict.
 */
export type ComposeDeferral = ComposeGateDeferral | ComposeOmitDeferral;

/** Withheld behind a placeholder until the plugin's runtime releases it. */
export interface ComposeGateDeferral {
  readonly pluginSlug: string;
  readonly reason: string;
  readonly placeholderModuleSlug: string;
  readonly placeholderHtml: string;
  readonly placeholderCss: string;
  readonly omit?: undefined;
}

/**
 * Left out entirely: nothing on the visitor's side can release it. The
 * plugin host passes the editor notice only to the editor preview; a
 * build gets `null` and the module's place stays empty.
 */
export interface ComposeOmitDeferral {
  readonly pluginSlug: string;
  readonly reason: string;
  readonly omit: true;
  readonly editorNotice: { readonly html: string; readonly css: string } | null;
}

/**
 * Emit a withheld module: the visible placeholder, plus the real markup
 * parked in an inert `<template>`.
 *
 * `<template>` is the whole point. Browsers parse its contents but
 * instantiate nothing — no image, iframe, script or stylesheet inside
 * one is ever fetched. So a video module behind a consent gate does not
 * touch YouTube until the plugin's runtime clones the content out,
 * which is a fact about the network rather than a promise about the
 * DOM. Hiding the module with CSS or stripping attributes in script
 * would both leave the request already sent.
 *
 * The module's CSS and JS go into the same `<template>` and NEVER into
 * the page-wide bundles: a `url(https://maps.gstatic.com/…)` in its CSS
 * or a `fetch()` in its JS reaches the vendor exactly as surely as an
 * `<iframe src>` does. The JS is parked as `type="text/plain"` (inert
 * even once cloned) and the plugin runtime executes it once per module,
 * after the markup it expects is in the DOM.
 *
 * The same holds for the modules nested inside it (its `module` /
 * `module-list` fields): their markup is already part of `moduleHtml`,
 * and their CSS/JS ride in the same `<template>`, each script under its
 * own module id, so the runtime runs every one of them once.
 */
function wrapDeferredModule(
  moduleHtml: string,
  module: Pick<ComposeModule, "moduleId" | "slug" | "css" | "js">,
  nestedModules: readonly Pick<NestedModuleResource, "moduleId" | "css" | "js">[],
  deferral: ComposeGateDeferral,
): string {
  // Inside the inert <template>, only an element's own end tag ends a
  // <style> / <script>; a `</template` there is text. So CSS needs just
  // its own close escaped, JS that could end its <script> ships base64
  // (the runtime decodes it, see consent-manager runtime.ts), and the
  // markup needs its unmatched `</template>` closes neutralized
  // (balanced nested templates stay).
  const safeHtml = balanceTemplateCloses(moduleHtml);
  const gated = [module, ...nestedModules];
  const css = gated
    .filter((g) => g.css.trim().length > 0)
    .map((g) => `<style data-source="module">${escapeStyleText(g.css)}</style>`)
    .join("");
  const js = gated
    .filter((g) => g.js.trim().length > 0)
    .map((g) =>
      scriptNeedsEncoding(g.js)
        ? `<script type="text/plain" data-caelo-deferred-script="${attr(g.moduleId)}" data-caelo-encoding="base64">${utf8ToBase64(g.js)}</script>`
        : `<script type="text/plain" data-caelo-deferred-script="${attr(g.moduleId)}">${g.js}</script>`,
    )
    .join("");
  return [
    `<div data-caelo-deferred="${attr(deferral.pluginSlug)}" data-reason="${attr(deferral.reason)}" data-module="${attr(module.slug)}">`,
    `<div data-caelo-deferred-placeholder>${deferral.placeholderHtml}</div>`,
    `<template data-caelo-deferred-content>${css}${safeHtml}${js}</template>`,
    `</div>`,
  ].join("");
}

/**
 * Emit an omitted module: nothing in a build, the editor notice in the
 * preview. The module's markup, CSS and JS never reach the page — not
 * even in a `<template>`, since nothing would ever clone it out. The
 * notice carries the module id (and its slug as the label) so the
 * editor's chat affordances reference the module it stands in for.
 */
function omittedModuleNotice(
  module: Pick<ComposeModule, "moduleId" | "slug">,
  deferral: ComposeOmitDeferral,
): string {
  if (deferral.editorNotice === null) return "";
  return `<div data-caelo-deferred="${attr(deferral.pluginSlug)}" data-reason="${attr(deferral.reason)}" data-module="${attr(module.slug)}" data-caelo-deferred-omitted ${MODULE_ID_ATTRIBUTE}="${attr(module.moduleId)}" aria-label="${attr(module.slug)}">${deferral.editorNotice.html}</div>`;
}

function attr(v: string): string {
  return v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

export interface ComposeLayoutBlock {
  readonly blockName: string;
  readonly modules: readonly ComposeModule[];
}

export interface ComposeWithLayoutInput extends ComposeInput {
  readonly layoutHtml: string;
  readonly layoutCss: string;
  readonly layoutBlocks: readonly ComposeLayoutBlock[];
  /** Optional layout slug carried into ComposeError messages. */
  readonly layoutSlug?: string;
  /**
   * #1929 review — mark where the layout's own body ends (after the module
   * script) with {@link PAGE_BODY_END}, for the plugin-asset pass that runs
   * after the page's other passes and removes the mark (plugin-host
   * `injectPluginAssets`). The build and the editor preview set it.
   */
  readonly markBodyEnd?: boolean;
  /**
   * S3 (#1876) — mark the page's own body (the `content` slot) and both
   * sides of every layout placement (page-parts.ts), for the content feed:
   * it stores and delivers each layout part by the hash of its facts. The
   * build sets it while the feed reads the page, and removes the marks
   * before the file is written (`splitPageParts`).
   */
  readonly markParts?: boolean;
  /**
   * #1729 / #1875 D1 — the refusal an earlier compose of this page said
   * (`ComposeWithLayoutOutput.openRefusal`), which the caller applied to
   * the modules it rendered itself: the composer applies it to its own.
   */
  readonly refuseOpen?: OpenRefusal;
  /**
   * #1875 — the layout modules' renders the caller keeps for its pages
   * (`chrome-renders.ts`), and the page's variant (its language, as the
   * list view and the link resolver read it). A page whose layout module
   * renders as on an earlier page of the same variant gets that render.
   * Absent: every layout module renders for this page (the editor preview).
   */
  readonly chrome?: { readonly renders: ChromeRenders; readonly variant: string };
  /**
   * Epic #1872 (#1878) — the page's build record. The page's list view and
   * resolvers write into it; a layout module render kept across pages
   * (`chrome`) hands its captured reads to every page that reuses it.
   */
  readonly reads?: RenderReads;
}

/**
 * Typed failure for the layout-aware composer. Use `kind` to dispatch:
 *   - `layout-missing-content`: the layout HTML lacks
 *     `<caelo-slot name="content">…</caelo-slot>` so the page body has
 *     nowhere to land.
 *
 * A plugin-withheld module nested inside another module's field is no
 * error (#1708): the renderer leaves it out and reports it as a
 * `nested-module-withheld` module failure, which a Stage records.
 */
export type ComposeErrorKind = "layout-missing-content";

export class ComposeError extends Error {
  readonly kind: ComposeErrorKind;
  readonly layoutSlug: string | undefined;
  constructor(kind: ComposeErrorKind, message: string, layoutSlug?: string) {
    super(message);
    this.name = "ComposeError";
    this.kind = kind;
    this.layoutSlug = layoutSlug;
  }
}

/**
 * The page's own body: the template's body region (`templateBodyRegion`,
 * read from the template itself) with its slots filled, and a redundant
 * top-level `<caelo-slot name="content">` peeled off (legacy templates wrap
 * their slot in it; the peel uses the same htmlparser2 Parser as
 * `applySlotReplacements`, so quoting and attribute order never matter).
 *
 * #1875 review — before, the body was cut out of the rendered template at
 * the first `</body>` a regex found, which could be inside a module's
 * `<script>` string: the rest of the page fell off, and a later part's
 * plugin value landed in the script's text while every reading said the
 * page ended in content.
 */
function bodyInner(
  templateHtml: string,
  contentByName: ReadonlyMap<string, string>,
): ReturnType<typeof applySlotReplacements> & { readonly inner: string } {
  const region = templateBodyRegion(templateHtml);
  // Every slot, for the accounting, and the template's own errors (an
  // unterminated or nested slot) wherever they stand.
  const whole = applySlotReplacements(templateHtml, { contentByName: new Map() });
  const body = applySlotReplacements(
    region === null ? templateHtml : templateHtml.slice(region.start, region.end),
    { contentByName },
  );
  const names = whole.missingSlots;
  return {
    html: body.html,
    anchorsAt: [],
    replacedSlots: names.filter((n) => contentByName.has(n)),
    missingSlots: names.filter((n) => !contentByName.has(n)),
    inner: extractInnerOfTopLevelContentSlot(body.html) ?? body.html,
  };
}

/** {@link composePageWithLayout}'s result. */
export interface ComposeWithLayoutOutput extends ComposeOutput {
  /**
   * The page's own body: the template with the page's modules, as it fills
   * the layout's `content` slot — without the layout's header, footer and
   * other blocks. The static generator fingerprints it to tell whether what
   * the page itself shows changed (docs/dev/search-engine-feed.md).
   */
  readonly contentHtml: string;
  /**
   * #1729 — part of the page ends outside plain content (the template in
   * the layout, a module, a module it embeds), so plugin values on it were
   * refused with `context-open-markup` ({@link openRefusal} says which).
   */
  readonly openMarkup: boolean;
  /**
   * #1875 D1 — which plugin values this compose refused for open markup:
   * none, every one, or those from a placement on (`page-reading.ts`). A
   * caller that rendered modules itself (`ComposeModule.callerReading`)
   * renders them again under it and passes it back as `refuseOpen`.
   */
  readonly openRefusal: OpenRefusal;
  /** #1822 — a plugin's value renders in a part this composer rendered, or the caller said its own do. */
  readonly pluginValues: boolean;
  /**
   * #1929 review — whether the page reads as plain HTML content where the
   * layout's own body ends (where `markBodyEnd` marks it): the template in
   * its layout, every part of the page (each module's render read, nested
   * modules and placeholders too) and the layout's own text up to its
   * `</body>` end in content. Where it does not, markup put there (the
   * plugin scripts and data) would land in what a part left open: raw text,
   * a script, a comment. Worked out when asked: every part's end is read.
   */
  readonly bodyEndInContent: () => boolean;
}

/**
 * #1929 review — the mark the composer puts where the layout's own body
 * ends (`markBodyEnd`). It holds U+0000, which no stored text can hold, and
 * a token drawn when this process started, which no plugin can know: no
 * content can forge it.
 */
export const PAGE_BODY_END = `\u0000caelo:body-end:${globalThis.crypto.randomUUID()}\u0000`;

/** Whether `frame`'s layout and every part `used` rendered leave plain content where the body ends. */
function bodyEndInContent(
  input: ComposeWithLayoutInput,
  frame: PageFrame,
  used: RenderedTemplates,
): () => boolean {
  let answer: boolean | null = null;
  return () => {
    if (answer !== null) return answer;
    const layoutHtml = input.layoutHtml;
    const body = frameCloses(layoutHtml).body;
    answer =
      !frame.open &&
      templateEndsInContent(body === null ? layoutHtml : layoutHtml.slice(0, body)) &&
      used.everyPartEndsInContent();
    return answer;
  };
}

export function composePageWithLayout(input: ComposeWithLayoutInput): ComposeWithLayoutOutput {
  // #1729 — where the page's modules stand, for their plugins' values: a
  // slot outside plain content, or a part of the page that ends outside
  // it, refuses them (page-reading.ts). A module the render embeds is known
  // only once it rendered: when one ends outside content, the page renders
  // again refusing them (rare: no real module does).
  const frame = pageFrame({ templateHtml: input.templateHtml, layoutHtml: input.layoutHtml });
  const given = input.refuseOpen ?? null;
  if (given === "all" || frame.open || !frame.ordered) {
    // The order is not known, or the template leaves content in its layout:
    // a part that ends outside content refuses every value on the page.
    const open = given === "all" || frame.open;
    const first = composePageWithLayoutOnce(input, frame, open ? "all" : null);
    const out =
      !open && first.used.anyEndsOutsideContent()
        ? composePageWithLayoutOnce(input, frame, "all")
        : first;
    const refused = open || out !== first;
    return {
      ...out.output,
      bodyEndInContent: bodyEndInContent(input, frame, out.used),
      openMarkup: refused || out.used.anyEndsOutsideContent(),
      openRefusal: refused || out.used.anyEndsOutsideContent() ? "all" : null,
      markupLeftOpen:
        frame.open || out.used.anyEndsOutsideContent()
          ? out.used.leftOpen(
              frame.open
                ? [
                    {
                      part: "template",
                      html: input.templateHtml,
                      moduleId: null,
                      moduleSlug: null,
                      nestedIn: null,
                    },
                  ]
                : [],
            )
          : [],
    };
  }
  // #1875 D1 — the order is known: a part that ends outside content refuses
  // the values after it, and only the parts before the last value are read.
  const first = composePageWithLayoutOnce(input, frame, given);
  const reading = first.used.openUnits();
  const refuse: OpenRefusal = refusesMore(reading.openFrom, given) ? reading.openFrom : given;
  const out = refuse === given ? first : composePageWithLayoutOnce(input, frame, refuse);
  return {
    ...out.output,
    bodyEndInContent: bodyEndInContent(input, frame, out.used),
    openMarkup: refuse !== null,
    openRefusal: refuse,
    markupLeftOpen: (out === first ? reading : out.used.openUnits()).leftOpen,
  };
}

/** One compose under `refuse`, with the parts it rendered for the open-markup rule. */
function composePageWithLayoutOnce(
  input: ComposeWithLayoutInput,
  frame: PageFrame,
  refuse: OpenRefusal,
): {
  readonly output: Omit<
    ComposeWithLayoutOutput,
    "openMarkup" | "openRefusal" | "markupLeftOpen" | "bodyEndInContent"
  >;
  readonly used: RenderedTemplates;
} {
  // No-fallbacks (CLAUDE.md §2): validate the layout declares a
  // `content` slot up-front, before rendering. The htmlparser2-based
  // walk handles attribute quoting / ordering uniformly; a layout
  // without the slot is a misconfiguration that must surface to the
  // caller, not silently emit a body-less page.
  if (!listSlotNames(input.layoutHtml).includes("content")) {
    const slug = input.layoutSlug ?? "(unknown)";
    throw new ComposeError(
      "layout-missing-content",
      `layout "${slug}" is missing the required \`<caelo-slot name="content">\` slot — fix via /settings/layouts`,
      input.layoutSlug,
    );
  }

  // CSS / JS aggregation order: layout (ground) → template (overrides
  // layout) → modules (highest specificity). The array's source order
  // drives cascade order in the emitted <style> tag, so we push in
  // priority sequence rather than mixing push + unshift (which is
  // brittle and reads as a bug).
  const cssParts: string[] = [];
  const jsParts: string[] = [];
  // issue #158 — a module placed N times contributes its CSS/JS ONCE
  // (first occurrence wins; source order is otherwise preserved).
  // Duplicate rule blocks made the cascade order-dependent and bloated
  // every page the same module appeared on twice.
  const seenAssetModules = new Set<string>();
  // Placeholder and notice CSS: one withheld module's placeholder used
  // on five placements is emitted once.
  const deferredCss = new Set<string>();
  const moduleFailures: ComposeModuleFailure[] = [];
  // Nested modules rendered since the last asset flush (see flushNestedAssets).
  const nestedAssetIds: string[] = [];
  if (input.layoutCss.trim().length > 0) cssParts.push(input.layoutCss);
  if (input.templateCss.trim().length > 0) cssParts.push(input.templateCss);

  const used = new RenderedTemplates(input.nestedModules, refuse === "all");

  // 1. Render the page modules into the template (slot replacement only;
  //    no head/body manipulation here — that belongs to the layout).
  const templateContentByName = new Map<string, string>();
  const renderPlaced = (
    blockName: string,
    m: ComposeModule,
    inLayout: boolean,
    index: number,
  ): string => {
    const deferral = input.deferredModules?.[m.moduleId];
    // Nested modules rendered inside THIS placement when it is withheld.
    const gatedNestedIds = new Set<string>();
    const refusal = frame.refusalAt(blockName, inLayout, index, refuse);
    const chrome = inLayout ? input.chrome : undefined;
    const rendered =
      chrome === undefined
        ? renderModuleFields(m, input, refusal)
        : chrome.renders.render(
            chromeKey(chrome.renders, blockName, m, refusal, chrome.variant),
            {
              lists: input.lists,
              linkResolver: input.linkResolver,
              ...(input.reads ? { reads: input.reads } : {}),
            },
            (reads: ChromeRenderInputs) =>
              renderModuleFields(
                m,
                { ...input, lists: reads.lists, linkResolver: reads.linkResolver },
                refusal,
              ),
          );
    used.add(m, rendered, frame.ordered ? frame.positionOf(blockName, inLayout, index) : null);
    const baseHtml = rendered.html;
    recordFailures(moduleFailures, blockName, m, rendered.failures);
    for (const id of rendered.nestedModuleIds) {
      // #1708 — the renderer leaves a withheld nested module out (a
      // `nested-module-withheld` failure in `rendered.failures`), so it
      // never reaches this list. One that did would put its CSS/JS in the
      // page-wide bundles, before consent: a renderer bug, never content.
      if (input.deferredModules?.[id]) {
        throw new Error(
          `compose: module ${id} is withheld by a plugin but was rendered nested inside module "${m.slug}" (block "${blockName}"): the nested renderer did not get the withheld modules`,
        );
      }
      // Inside a withheld parent the nested module is withheld too:
      // its CSS/JS go into the parent's <template>, never the page-wide
      // bundles, or its `fetch()` / `url(…)` would run before consent.
      if (deferral) {
        if (id !== m.moduleId) gatedNestedIds.add(id);
      } else {
        nestedAssetIds.push(id);
      }
    }
    const tagged = stampPlacement(tagModuleId(baseHtml, m.moduleId), m, input);
    if (!deferral) return tagged;
    if (deferral.omit) {
      if (deferral.editorNotice) {
        deferredCss.add(deferral.editorNotice.css);
        used.addInserted(deferral.editorNotice.html, m);
      }
      return omittedModuleNotice(m, deferral);
    }
    deferredCss.add(deferral.placeholderCss);
    used.addInserted(deferral.placeholderHtml, m);
    const gatedNested = [...gatedNestedIds].map((id) => {
      const nested = input.nestedModules?.getModule(id);
      // renderModuleFields resolved every id it reports through this
      // same resolver; an unresolvable one here is a broken resolver.
      if (!nested) throw new Error(`nested module ${id} rendered but not resolvable`);
      return nested;
    });
    return wrapDeferredModule(tagged, m, gatedNested, deferral);
  };
  // A withheld module's CSS/JS travel inside its <template> (see
  // wrapDeferredModule); only modules that render normally feed the
  // page-wide bundles.
  const collectAssets = (m: ComposeModule): void => {
    if (seenAssetModules.has(m.moduleId)) return;
    seenAssetModules.add(m.moduleId);
    if (input.deferredModules?.[m.moduleId]) return;
    if (m.css.trim().length > 0) cssParts.push(m.css);
    if (m.js.trim().length > 0) jsParts.push(m.js);
  };
  // Nested modules' CSS/JS join the bundles right after the block whose
  // modules contain them, deduped with the placed modules (#158).
  const flushNestedAssets = (): void => {
    for (const id of nestedAssetIds.splice(0)) {
      if (seenAssetModules.has(id)) continue;
      seenAssetModules.add(id);
      const nested = input.nestedModules?.getModule(id);
      if (!nested) continue;
      if (nested.css.trim().length > 0) cssParts.push(nested.css);
      if (nested.js.trim().length > 0) jsParts.push(nested.js);
    }
  };
  for (const block of input.blocks) {
    const renderedModuleHtml = block.modules.map((m, i) =>
      renderPlaced(block.blockName, m, false, i),
    );
    templateContentByName.set(block.blockName, renderedModuleHtml.join("\n"));
    for (const m of block.modules) collectAssets(m);
    flushNestedAssets();
  }
  const renderedTemplate = bodyInner(input.templateHtml, templateContentByName);
  const innerBody = renderedTemplate.inner;

  // 2. Build per-layout-block contents (header / footer / etc.) +
  //    aggregate their CSS/JS at module specificity (already higher
  //    than layout/template because the layout/template parts went
  //    in first above).
  const layoutContentByName = new Map<string, string>();
  layoutContentByName.set(
    "content",
    input.markParts === true ? `${PAGE_BODY_START}${innerBody}${PAGE_BODY_STOP}` : innerBody,
  );
  for (const block of input.layoutBlocks) {
    if (block.blockName === "content") continue; // reserved for the page body
    const renderedModuleHtml = block.modules.map((m, i) => {
      const html = renderPlaced(block.blockName, m, true, i);
      // S3 (#1876) — each layout placement is a part of its own.
      return input.markParts === true ? `${PAGE_PART_CUT}${html}${PAGE_PART_CUT}` : html;
    });
    layoutContentByName.set(block.blockName, renderedModuleHtml.join("\n"));
    for (const m of block.modules) collectAssets(m);
    flushNestedAssets();
  }

  for (const css of deferredCss) {
    if (css.trim().length > 0) cssParts.push(css);
  }

  // 3. Render the layout HTML, substituting all named slots. The
  //    layout's own markup (the page frame around the blocks) stores
  //    internal links as references too (#724 rollout C canonicalises
  //    layouts.create / .update), so they resolve here like module HTML
  //    — BEFORE the slots are filled, so already-resolved block HTML is
  //    not scanned twice. A failure lands in `missingSlots` (the
  //    preview's missing-content surface; the static build refuses it).
  const layoutLinkMarkers: string[] = [];
  const layoutHtml = resolveLinkRefsInHtml(input.layoutHtml, input.linkResolver, layoutLinkMarkers);
  // #1929 review — the layout's own `</head>` and `</body>`, read from its
  // structure and followed through the slot replacement: the head
  // fragments and the module script go there, never before the first
  // `</head>` or `</body>` a regex finds in the page, which may be inside a
  // module's `<script>` string (the rest of the page then ran as, or showed
  // as, that script's text).
  const closes = frameCloses(layoutHtml);
  const replaced = applySlotReplacements(layoutHtml, {
    contentByName: layoutContentByName,
    anchors: [closes.head ?? -1, closes.body ?? -1],
  });
  let html = replaced.html;
  const headAt = closes.head === null ? null : (replaced.anchorsAt[0] as number);
  let bodyAt = closes.body === null ? null : (replaced.anchorsAt[1] as number);

  // issue #160 — every vetted interaction the page's markup asks for
  // (`data-caelo-ui="…"`, from modules, the layout or the template,
  // withheld modules included) ships once, after module
  // CSS/JS so its functional rules win over a module's display rules.
  const interactions = interactionAssets(new Set(findInteractionIds(html).known));
  cssParts.push(...interactions.css);
  jsParts.push(...interactions.js);

  // Theme brand metadata (favicon) — see composePagePreview. issue #150 —
  // fonts first (URL discovery), then theme vars, then aggregated CSS;
  // source order in <head> mirrors this order. issue #151 — the invisible
  // technical baseline (reset only, zero design opinion) before the module
  // CSS, which overrides it trivially. #1875 — the site-wide fragments are
  // built once per theme and fonts, and all go in with one insertion.
  const site = siteHeadFragments(input.theme, input.fonts);
  const head = [
    ...site,
    ...(cssParts.length > 0
      ? [`<style data-source="modules">\n${escapeStyleText(cssParts.join("\n"))}\n</style>`]
      : []),
  ].join("");
  html = insertAt(html, headAt, head);
  if (bodyAt !== null && headAt !== null && headAt <= bodyAt) bodyAt += head.length;
  let scriptTag = "";
  if (jsParts.length > 0) {
    const joinedJs = jsParts.join("\n");
    scriptTag = scriptNeedsEncoding(joinedJs)
      ? `<script defer data-source="modules" src="data:text/javascript;base64,${utf8ToBase64(joinedJs)}"></script>`
      : `<script defer data-source="modules">\n${joinedJs}\n</script>`;
  }
  // The module script, then (#1929 review) the mark of the place the
  // plugin assets go, for the pass that adds them after the page's other
  // passes (`PAGE_BODY_END`): one insertion.
  html = insertAt(html, bodyAt, `${scriptTag}${input.markBodyEnd === true ? PAGE_BODY_END : ""}`);

  // De-duplicate slot accounting across both passes — the template's
  // `content` slot and the layout's `content` slot are conceptually the
  // same surface to a caller asking "did content get filled?".
  const replacedSet = new Set<string>([
    ...renderedTemplate.replacedSlots,
    ...replaced.replacedSlots,
  ]);
  const missingSet = new Set<string>([...renderedTemplate.missingSlots, ...replaced.missingSlots]);
  for (const name of replacedSet) missingSet.delete(name);
  for (const marker of layoutLinkMarkers) missingSet.add(marker);
  return {
    output: {
      html,
      replacedSlots: [...replacedSet],
      missingSlots: [...missingSet],
      moduleFailures,
      contentHtml: innerBody,
      pluginValues: used.carriesPluginValues(),
    },
    used,
  };
}
