// SPDX-License-Identifier: MPL-2.0

/**
 * v0.2.69 — `inspect_page_render` AI tool.
 *
 * Returns a SLIM SUMMARY by default — the module list (moduleId, slug,
 * byte sizes), the layout/template/theme sizes, and slot status. The full
 * composed HTML and each CSS layer (layout / template / theme / one module)
 * are pulled ON DEMAND via `target` / `search`, so the ~50-200KB dump is
 * opt-in. The AI reaches for `screenshot_page` first for the visual
 * impression, and drills into a layer here only when it needs the actual
 * rule behind a CSS/layout issue instead of guessing.
 *
 * Closes the gap that surfaced in today's homepage build: operator
 * asked the AI to remove white padding around header/footer; the AI
 * couldn't see the layout / template wrapper CSS, guessed twice
 * (body reset, then `!important`), neither worked, ended with
 * "could you do me a favour, open DevTools and tell me what's
 * showing the padding?". With this tool the AI can find the
 * culprit in a single read-only call.
 *
 * No new infrastructure: wraps the existing `pages.render_preview`
 * op (which already returns the composed HTML) and pulls
 * layout/template/theme/modules from their respective ops so the AI
 * sees each CSS layer in isolation. The slim default keeps the payload
 * small; a `target` pulls only the one part's bodies.
 *
 * Phase 2 (v0.3.0+): once the Vercel AI SDK migration lands and the
 * provider abstraction supports multimodal, a sibling
 * `screenshot_page` tool ships for visual feedback (operator's own
 * browser captures via html2canvas). HTML-inspection covers the
 * 80% CSS-debug case until then.
 */

import {
  pluginNotRunningSlug,
  pluginRenderFailedSlug,
  pluginsNotRunningHere,
} from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import {
  isTemplateUnparseableMarker,
  type MarkupLeftOpen,
  markupLeavingContent,
  parseNestedModuleWithheldMarker,
  TEMPLATE_UNPARSEABLE,
  VALUE_BREAKS_MARKUP,
  valueBreaksMarkupRepair,
} from "@caelo-cms/shared";
import { z } from "zod";
import {
  nestedModuleWithheldHint,
  pageMarkerHint,
  pluginValueRefusedHint,
} from "../../deploy/render-failures.js";
import { describeError, toolError } from "./_describe-error.js";
import type { ToolDefinitionWithHandler } from "./dispatch.js";

const inspectInput = z
  .object({
    pageId: z.string().uuid(),
    chatBranchId: z.string().uuid().optional(),
    /**
     * What to return. Omit for a SLIM SUMMARY (structure + byte sizes, no
     * bodies). Pass `"composed"` | `"layout"` | `"template"` | `"theme"`, or a
     * `moduleId` from the summary, to get that ONE part's full HTML+CSS.
     */
    target: z.string().max(200).optional(),
    /**
     * Substring to grep in the composed HTML — returns only the matching
     * slices (± context) instead of the whole document. Implies the composed
     * HTML; combine with `target:"composed"` or use alone.
     */
    search: z.string().max(200).optional(),
  })
  .strict();

export type InspectPageRenderInput = z.infer<typeof inspectInput>;

export const inspectPageRenderTool: ToolDefinitionWithHandler<InspectPageRenderInput> = {
  name: "inspect_page_render",
  description:
    "Inspect a rendered page's HTML/CSS cascade; default = slim summary (modules with moduleId/slug/block/position/sizes, layer sizes, slot status).\n" +
    "USE FOR: the actual rule behind a layout/CSS issue a screenshot can't explain.\n" +
    "DO NOT USE FOR: the visual impression -> `screenshot_page`.\n" +
    "Renders this chat's branch preview (pending edits included); outside a chat -> published version.",
  schema: inspectInput,
  // #1260 — the re-read a draft conflict on a page names: the page's
  // modules and placements as this chat's draft has them. A look at
  // another branch shows this chat nothing of its own draft, and a `target`
  // or `search` shows one layer or slice, not the page.
  draftReads: (input, _value, ctx) =>
    input.target === undefined &&
    input.search === undefined &&
    (input.chatBranchId === undefined || input.chatBranchId === ctx.chatBranchId)
      ? [{ kind: "page", ids: [input.pageId] }]
      : [],
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["pageId"],
    properties: {
      pageId: { type: "string", format: "uuid" },
      chatBranchId: {
        type: "string",
        format: "uuid",
        description:
          "Omit (= this chat's branch). Only for another branch the operator may see: shared draft or their own chats; other editors' experiments -> 'branch not found'.",
      },
      target: {
        type: "string",
        description:
          "Omit = summary. `composed` (final HTML) | `layout` | `template` | `theme` (that layer's html+css / tokens) | a moduleId from the summary (its html+css).",
      },
      search: {
        type: "string",
        description:
          "Grep the composed HTML: returns only matching slices with context (cheaper than the whole document).",
      },
    },
  },
  handler: async (ctx, input, toolCtx) => {
    // Run #8 R3 — default to the CURRENT chat's branch. The AI edits on
    // its chat branch (write ops carry ctx.chatBranchId), but pre-run-#8
    // this tool only used the branch when the model remembered to pass
    // `chatBranchId` explicitly — so mid-rebuild inspections showed the
    // PUBLISHED page, and the AI "fixed" things it had already fixed.
    const chatBranchId = input.chatBranchId ?? toolCtx.chatBranchId;
    // 1. Composed HTML — the final string the visitor's browser would
    //    parse. Same path the /edit preview iframe uses.
    const renderR = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.render_preview", {
      pageId: input.pageId,
      ...(chatBranchId ? { chatBranchId } : {}),
    });
    if (!renderR.ok) {
      return toolError(renderR.error, `render_preview failed: ${describeError(renderR.error)}`);
    }
    const rendered = renderR.value as {
      html: string;
      pageSlug: string;
      replacedSlots: string[];
      missingSlots: string[];
      pluginFailures: { slug: string; reason: string }[];
      markupLeftOpen: MarkupLeftOpen[];
    };

    // 2. Per-layer view: page → template → layout, plus modules. We
    //    use pages.get_with_modules (which already groups modules by
    //    block + reports template_blocks per the v0.2.65 fix), then
    //    fan out to template + layout + theme.
    const pageR = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.get_with_modules", {
      pageId: input.pageId,
    });
    if (!pageR.ok) {
      return toolError(pageR.error, `pages.get_with_modules failed: ${describeError(pageR.error)}`);
    }
    const page = (
      pageR.value as {
        page: {
          id: string;
          slug: string;
          locale: string;
          title: string;
          templateId: string;
          blocks: {
            blockName: string;
            modules: {
              moduleId: string;
              slug: string;
              displayName: string;
              html: string;
              css: string;
              js: string;
            }[];
          }[];
        };
      }
    ).page;

    // 3. Template detail (slug, html, css). We don't have a single op
    //    that returns html+css; templates.list returns metadata, so
    //    we read directly. Same for layouts — they're metadata-only
    //    in templates.list. Use raw select via a helper op.
    //
    //    Pragmatic shortcut: re-use pages.render_preview's first
    //    SELECT (which already reads template.html + layout.html);
    //    here we issue a small targeted read since the render_preview
    //    output projects the composed HTML, not the layered ones.
    const templateR = await execute(toolCtx.registry, toolCtx.adapter, ctx, "templates.list", {});
    const template = templateR.ok
      ? ((
          templateR.value as {
            templates: {
              id: string;
              slug: string;
              displayName: string;
              html: string;
              css: string;
              layoutId: string;
            }[];
          }
        ).templates.find((t) => t.id === page.templateId) ?? null)
      : null;

    interface LayoutRow {
      id: string;
      slug: string;
      displayName: string;
      html: string;
      css: string;
    }
    let layout: LayoutRow | null = null;
    if (template) {
      const layoutR = await execute(toolCtx.registry, toolCtx.adapter, ctx, "layouts.list", {});
      if (layoutR.ok) {
        const layouts = (layoutR.value as { layouts: LayoutRow[] }).layouts;
        layout = layouts.find((l) => l.id === template.layoutId) ?? null;
      }
    }

    // 4. Theme tokens (v0.11.0, #45): the active `themes` row's DTCG
    //    document, flattened into a `{[canonicalPath]: string}` map for
    //    the inspector output.
    let themeTokens: Record<string, string> = {};
    const themeR = await execute(toolCtx.registry, toolCtx.adapter, ctx, "themes.get_active", {});
    if (themeR.ok) {
      const theme = (themeR.value as { theme: { tokens: unknown } | null }).theme;
      if (theme?.tokens) {
        themeTokens = flattenThemeTokensForInspector(theme.tokens);
      }
    }

    // 5. Build the structured response. The AI reads each layer
    //    separately to apply the cascade in its head: layout (ground)
    //    → template (override) → modules → theme (CSS-var injection).
    // Flatten modules to one list (with moduleId + block) so the summary can
    // expose byte sizes and the `target:<moduleId>` path can pull one body.
    const modules = page.blocks.flatMap((b) =>
      b.modules.map((m, position) => ({
        moduleId: m.moduleId,
        slug: m.slug,
        displayName: m.displayName,
        blockName: b.blockName,
        // #1663 — with the block, the address of ONE placement (what
        // remove_module_from / move_module / set_placement_content take).
        position,
        html: m.html,
        css: m.css,
        js: m.js,
      })),
    );

    const target = input.target?.trim();
    const search = input.search?.trim();
    const themeTokenCount = Object.keys(themeTokens).length;

    // ── Targeted retrieval — return ONE part's full bodies, not the dump. ──
    if (target === "composed" || (search && !target)) {
      const html = search ? sliceMatches(rendered.html, search) : rendered.html;
      return okJson({
        target: "composed",
        ...(search ? { search } : {}),
        composedHtml: html,
        composedHtmlBytes: rendered.html.length,
      });
    }
    if (target === "layout") {
      return okJson({ target: "layout", layout });
    }
    if (target === "template") {
      return okJson({ target: "template", template });
    }
    if (target === "theme") {
      return okJson({
        target: "theme",
        theme: { tokens: themeTokens, tokenCount: themeTokenCount },
      });
    }
    if (target) {
      // Anything else is treated as a moduleId. Look among the page's own
      // block modules first.
      const mod = modules.find((m) => m.moduleId === target);
      if (mod) return okJson({ target: "module", module: mod });
      // Not a page-block module — but the composed render ALSO includes chrome
      // (header/footer) bound to the LAYOUT and modules on the TEMPLATE, plus
      // the AI may hold a reusable module's id. Fetch it directly so inspecting
      // a chrome/reusable module by id returns its body instead of a dead end.
      const got = await execute(toolCtx.registry, toolCtx.adapter, ctx, "modules.get", {
        moduleId: target,
      });
      if (got.ok) {
        const m = (
          got.value as {
            module: {
              id: string;
              slug: string;
              displayName: string;
              html: string;
              css: string;
              js: string;
            };
          }
        ).module;
        return okJson({
          target: "module",
          // Loud: this id is not one of the page's block modules — it was
          // fetched by id, so it is layout/template chrome or a reusable module.
          note: "not among this page's block modules — fetched by id (layout/template chrome, or a reusable module). Use target:'layout' or target:'template' for the chrome shell.",
          module: {
            moduleId: m.id,
            slug: m.slug,
            displayName: m.displayName,
            html: m.html,
            css: m.css,
            js: m.js,
          },
        });
      }
      return {
        ok: false,
        content:
          `No module "${target}" exists (not on this page, and modules.get found no such id). ` +
          `Call inspect_page_render with NO target for this page's module list, or ` +
          `target: "composed" | "layout" | "template" | "theme".`,
      };
    }

    // ── Default — the SLIM SUMMARY (structure + sizes, no bodies). ──
    const summary = {
      page: { id: page.id, slug: page.slug, locale: page.locale, title: page.title },
      composedHtmlBytes: rendered.html.length,
      layout: layout
        ? {
            id: layout.id,
            slug: layout.slug,
            displayName: layout.displayName,
            htmlBytes: layout.html.length,
            cssBytes: layout.css.length,
          }
        : null,
      template: template
        ? {
            id: template.id,
            slug: template.slug,
            displayName: template.displayName,
            htmlBytes: template.html.length,
            cssBytes: template.css.length,
            ...endsOutsideContent(template.html),
          }
        : null,
      theme: { tokenCount: themeTokenCount },
      modules: modules.map((m) => ({
        moduleId: m.moduleId,
        slug: m.slug,
        displayName: m.displayName,
        block: m.blockName,
        position: m.position,
        htmlBytes: m.html.length,
        cssBytes: m.css.length,
        ...endsOutsideContent(m.html),
      })),
      // #1818 — what makes the page leave every plugin value raw, nested modules included.
      ...markupLeftOpenSummary(rendered.markupLeftOpen),
      slots: {
        replaced: rendered.replacedSlots,
        missing: rendered.missingSlots,
        ...siteSettingNextSteps(
          rendered.missingSlots,
          rendered.pluginFailures,
          rendered.markupLeftOpen,
        ),
      },
      hint:
        "SUMMARY only. For the visual impression call `screenshot_page`. For full bodies call inspect_page_render " +
        'again with target: "composed" | "layout" | "template" | "theme" | "<moduleId>", or pass `search` to grep the composed HTML.',
    };
    return okJson(summary);
  },
};

/**
 * #1787 — `{ endsOutsideContent }` with the markup that keeps a module's or
 * the template's HTML from ending in plain content, which makes the page
 * leave every plugin value raw (`context-open-markup`); `{}` when it ends
 * in content, so the summary stays as small as before.
 */
function endsOutsideContent(html: string): { endsOutsideContent?: string } {
  const markup = markupLeavingContent(html);
  return markup === null ? {} : { endsOutsideContent: markup };
}

/**
 * #1818 — `{ markupLeftOpen }`: the parts of the page (a module, a module
 * nested in another one's field, the template) that do not end in plain
 * content, with the markup to rewrite; `{}` when none does. The per-module
 * `endsOutsideContent` covers only the modules placed on the page.
 */
function markupLeftOpenSummary(parts: readonly MarkupLeftOpen[]): {
  markupLeftOpen?: {
    part: MarkupLeftOpen["part"];
    moduleId: string | null;
    slug: string | null;
    nestedIn?: string;
    endsOutsideContent?: string;
  }[];
} {
  if (parts.length === 0) return {};
  return {
    markupLeftOpen: parts.map((p) => ({
      part: p.part,
      moduleId: p.moduleId,
      slug: p.moduleSlug,
      ...(p.nestedIn !== null ? { nestedIn: p.nestedIn } : {}),
      // A placeholder's markup carries the plugin's values: left out.
      ...(p.markup !== null ? { endsOutsideContent: p.markup } : {}),
    })),
  };
}

/**
 * Site-wide settings the preview flags on every page (pages.render_preview's
 * `seoMarkers`). They are not slots the AI fills on the page, and each blocks
 * publishing, so the summary names the tool that clears it.
 */
const SITE_SETTING_NEXT_STEPS: Readonly<Record<string, string>> = {
  "site-base-url-unset":
    "The site's public URL is not configured; publishing fails until it is. Call propose_set_site_seo({siteBaseUrl: 'https://<public domain>'}) — the Owner approves.",
  "site-language-unset":
    "The site language is not set; publishing fails until it is. Call set_site_identity({siteLanguage: '<BCP 47 tag, e.g. de>'}).",
  "seo-title-variable-unset:site_name":
    "The page's title template uses {site_name}, and the site has no name: the <title> shows it raw and Publish live refuses the build. Call set_site_identity({siteName}), or drop {site_name} from the template (set_page_type_seo_many).",
};

/**
 * Epic #724 — next step for a broken internal link
 * (`link-target-missing:page/<id>` / `…:media/<id>`): the page or image
 * it pointed at was deleted. Reads show such a link as the raw
 * `caelo:page/<id>` reference (there is no path to show), which is what
 * the AI searches for.
 */
function brokenLinkNextStep(marker: string): string | undefined {
  if (marker.startsWith("link-ref-malformed:")) {
    const raw = marker.slice("link-ref-malformed:".length);
    return (
      `A link on this page is written as "${raw}", which is not a valid link to a page or file. ` +
      `Find it with grep_content("${raw}") or get_content_instance, then set it to the path of an existing page (list_pages) ` +
      "or an existing image (find_media), or remove it. Publishing is blocked until it is fixed."
    );
  }
  const m = /^link-target-missing:(page|media)\/([0-9a-f-]{36})$/.exec(marker);
  if (!m) return undefined;
  const what = m[1] === "page" ? "a page" : "an image or file";
  const fix =
    m[1] === "page"
      ? "set it to the path of an existing page (list_pages), or remove the link"
      : "set it to an existing image (find_media), or remove it";
  return (
    `A link on this page points to ${what} that no longer exists (shown as caelo:${m[1]}/${m[2]} ` +
    `in content reads). Find it with grep_content("caelo:${m[1]}/${m[2]}") or get_content_instance, then ${fix}. ` +
    "Publishing is blocked until it is fixed."
  );
}

/**
 * Epic #724 (rollout D) — next step for a link whose target has no
 * version in this page's variant (`link-variant-missing:page/<id>:<variant>`;
 * on a multilingual site the variant is the page's language): the link
 * would lead into another language, so it is not rendered.
 */
function missingVariantLinkNextStep(marker: string): string | undefined {
  const m = /^link-variant-missing:page\/([0-9a-f-]{36}):(.+)$/.exec(marker);
  if (!m) return undefined;
  return (
    `A link on this page goes to a page that has no "${m[2]}" version (this page's language), so it ` +
    `cannot be shown without sending visitors to another language. Either give that page a "${m[2]}" ` +
    "version (multilingual sites: create_variant + translate_variant on the linked page), or change the " +
    `link to a page that has one (find it with grep_content("caelo:page/${m[1]}") or in the page's content). ` +
    "Publishing is blocked until it is fixed."
  );
}

/** #1008 — what to do about an active plugin this server could not load. */
function pluginNotRunningNextStep(marker: string): string | undefined {
  const slug = pluginNotRunningSlug(marker);
  if (!slug) return undefined;
  const reason = pluginsNotRunningHere().find((p) => p.slug === slug)?.reason;
  return (
    `The plugin "${slug}" is active but could not be loaded on this server${reason ? ` (${reason})` : ""}, ` +
    "so this preview shows the page WITHOUT its contribution. It is not switched off. Tell the operator; " +
    "get_plugin shows its health and errors, and reload_plugin retries it on every server once the cause is addressed. " +
    "Publish live is refused while it is not running."
  );
}

/** #1087 — what to do about a plugin whose call failed while this page rendered. */
function pluginRenderFailedNextStep(
  marker: string,
  failures: ReadonlyArray<{ slug: string; reason: string }>,
): string | undefined {
  const slug = pluginRenderFailedSlug(marker);
  if (!slug) return undefined;
  const reasons = failures.filter((f) => f.slug === slug).map((f) => f.reason);
  return (
    `The plugin "${slug}" runs on this server but its call failed while this page rendered` +
    `${reasons.length > 0 ? ` (${reasons.join("; ")})` : ""}, so this preview shows the page WITHOUT its ` +
    "contribution. It is not switched off and this is not something your edits caused. Tell the operator; " +
    "get_plugin shows its health and recent errors, and reload_plugin retries it on every server once the cause " +
    "is addressed. Publish live fails while the plugin keeps failing."
  );
}

/**
 * #1561 / #1717 — next step for a `{{page.*}}` the page cannot answer: a
 * property no page type declares (`page-prop-unknown`), a key the page
 * does not have (`page-key-unknown`), a path its value cannot answer
 * (`page-path-unknown`). Same text as the Stage's report.
 */
function pageMarkerNextStep(marker: string): string | undefined {
  const hint = pageMarkerHint(marker, "a module on this page");
  return hint === undefined ? undefined : `${hint} Publishing is blocked until it is fixed.`;
}

/**
 * #1729 — next step for a value a plugin handed the page that core refused
 * (`plugin-value-refused:<plugin>.<source>.<field>:<rule>`): a list-source
 * value, a head or sitemap entry, a default share image. Same text as the
 * Stage's report.
 */
function pluginValueRefusedNextStep(
  marker: string,
  leftOpen: readonly MarkupLeftOpen[],
): string | undefined {
  const prefix = "plugin-value-refused:";
  if (!marker.startsWith(prefix)) return undefined;
  return `${pluginValueRefusedHint(marker.slice(prefix.length), undefined, leftOpen)} Publishing is blocked until it is fixed.`;
}

/**
 * #1748 — next step for a core value that changes the markup around its
 * placeholder (`value-breaks-markup:<field>:<rule>`). Same text as the
 * Stage's report.
 */
function valueBreaksMarkupNextStep(marker: string): string | undefined {
  const prefix = `${VALUE_BREAKS_MARKUP}:`;
  if (!marker.startsWith(prefix)) return undefined;
  const { hint } = valueBreaksMarkupRepair(marker.slice(prefix.length), "a module on this page");
  return `${hint} Publishing is blocked until it is fixed.`;
}

/**
 * #1875 — next step for a module whose template Mustache cannot parse
 * (`template-unparseable:<what Mustache says>`): it renders as nothing on
 * the page, as on the Stage, which reports it; Publish live refuses it.
 */
function templateUnparseableNextStep(marker: string): string | undefined {
  if (!isTemplateUnparseableMarker(marker)) return undefined;
  const why = marker.slice(`${TEMPLATE_UNPARSEABLE}:`.length);
  return (
    `A module's HTML cannot be read as a template (${why}), so it shows nothing on this page. ` +
    'Find it with inspect_page_render search: "template-unparseable" (its spot is a caelo:missing comment), ' +
    "then close the section or tag in its HTML with update_modules_many. Publishing is blocked until it is fixed."
  );
}

/**
 * #1708 — next step for a module a plugin withholds that sits in another
 * module's field (`nested-module-withheld:<id>/<plugin>/<reason>`): the
 * preview leaves it out as the build does. Same text as the Stage's report.
 */
function withheldNestedNextStep(marker: string): string | undefined {
  const withheld = parseNestedModuleWithheldMarker(marker);
  return withheld === null
    ? undefined
    : `${nestedModuleWithheldHint(withheld, "another module on this page")} Publishing is blocked until it is fixed.`;
}

/** `{ nextSteps }` for the flagged site-wide settings, or `{}` when none is flagged. */
function siteSettingNextSteps(
  missing: readonly string[],
  pluginFailures: ReadonlyArray<{ slug: string; reason: string }> = [],
  leftOpen: readonly MarkupLeftOpen[] = [],
): { nextSteps?: Record<string, string> } {
  const steps = Object.fromEntries(
    missing.flatMap((m) => {
      const step =
        SITE_SETTING_NEXT_STEPS[m] ??
        brokenLinkNextStep(m) ??
        missingVariantLinkNextStep(m) ??
        pluginNotRunningNextStep(m) ??
        pluginRenderFailedNextStep(m, pluginFailures) ??
        pluginValueRefusedNextStep(m, leftOpen) ??
        valueBreaksMarkupNextStep(m) ??
        templateUnparseableNextStep(m) ??
        pageMarkerNextStep(m) ??
        withheldNestedNextStep(m);
      return step ? [[m, step]] : [];
    }),
  );
  return Object.keys(steps).length > 0 ? { nextSteps: steps } : {};
}

/** Serialize a value as the tool's pretty-printed JSON result. */
function okJson(value: unknown): { ok: true; content: string } {
  return { ok: true, content: JSON.stringify(value, null, 2) };
}

/**
 * Return only the slices of `html` around each occurrence of `search`
 * (case-insensitive, ± `window` chars, capped) — the grep mode that lets the
 * AI pull the one region it cares about instead of the whole composed HTML.
 */
function sliceMatches(html: string, search: string, window = 400, maxSlices = 20): string {
  const hay = html.toLowerCase();
  const needle = search.toLowerCase();
  const slices: string[] = [];
  let from = 0;
  while (slices.length < maxSlices) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    slices.push(
      html.slice(Math.max(0, idx - window), Math.min(html.length, idx + needle.length + window)),
    );
    from = idx + needle.length + window;
  }
  return slices.length > 0
    ? slices.join("\n\n…\n\n")
    : `(no occurrence of "${search}" in the composed HTML)`;
}

/**
 * v0.11.0 (#45) — flatten the active theme's DTCG tokens jsonb into a
 * `{[canonicalPath]: stringValue}` map for the inspector output: the
 * leaf-path → string-value form (e.g. `color.primary → "#ff6600"`). Composite
 * leaves (`$value: {fontFamily, fontSize, ...}`) JSON-stringify into one
 * entry so the inspector keeps a flat shape.
 */
function flattenThemeTokensForInspector(tokens: unknown): Record<string, string> {
  if (!tokens || typeof tokens !== "object") return {};
  const out: Record<string, string> = {};
  walk(tokens as Record<string, unknown>, []);
  return out;

  function walk(node: Record<string, unknown>, prefix: readonly string[]): void {
    if ("$value" in node) {
      const v = (node as { $value: unknown }).$value;
      out[prefix.join(".")] = typeof v === "string" ? v : JSON.stringify(v);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith("$")) continue;
      if (v && typeof v === "object") walk(v as Record<string, unknown>, [...prefix, k]);
    }
  }
}
