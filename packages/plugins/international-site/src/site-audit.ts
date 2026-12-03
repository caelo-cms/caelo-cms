// SPDX-License-Identifier: MPL-2.0

/**
 * The plugin's whole-site check of a staged build (`siteAuditOperation`,
 * #1843): one call per Stage audit. Its page checks are content-feed
 * findings (./feed.ts), stored per page and read by the audit without a
 * call; this answers what no single language group can.
 *
 * It reads each site-wide source once, whatever the number of pages:
 * every variant row, the shared content and the plugin's notes of the
 * pages that have any (`page_audit` rows with `noted`, written by the feed
 * handler). From them:
 *
 * - the site rules (stale translations, empty languages, broken groups,
 *   coverage) and the list-translation findings, as before the feed;
 * - the language-link rules, from each page's links into another language:
 *   where such a link should lead depends on the page it reaches, that
 *   page's versions and every language's home;
 * - `hreflang-target-broken` for alternates outside a page's group that no
 *   page of the build answers;
 * - findings about shared markup, each once.
 *
 * Read-only (#1845): core calls it as a render, which writes nothing. The
 * texts of other plugins that a translation keeps as they are are judged
 * where they are used, by the feed handler on each of its calls
 * (./kept-texts.ts).
 */

import { type PluginAuditFinding, type PluginSiteAuditArgs, z } from "@caelo-cms/plugin-sdk";
import {
  BuildModel,
  type BuildState,
  hreflangTargetBroken,
  languageLinks,
  type SiteRuleState,
  siteFindings,
} from "./audit-rules.js";
import {
  type ChromeDeps,
  chromeTargetsOf,
  loadChromeVariants,
  type SharedContent,
} from "./chrome-ops.js";
import { PAGE_AUDIT_TABLE, type PageAuditRow } from "./feed.js";
import type { PageVariantRow } from "./index.js";
import { listFindings, loadListTranslationState } from "./list-translation-ops.js";
import { pendingPropertyMoves } from "./page-prop-move.js";
import { LANGUAGE_SWITCHER_TEMPLATE } from "./switcher.js";
import { variantLabelFindings } from "./variant-labels.js";

/** Most findings one answer may carry (the SDK contract). */
const MAX_FINDINGS_PER_ANSWER = 499;

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/**
 * What core sends, key for key (`PluginSiteAuditArgs`). Strict, so a key
 * core adds must be listed here: `satisfies` stops the build when the SDK
 * gains one this list lacks (#1651).
 */
const siteAuditArgShape = {
  pages: z.array(z.object({ pageId: z.string(), path: z.string() }).strict()),
  // The Stage's deploy run. Unread: the check reads the main line the
  // staged build was rendered from, and the notes of its pages.
  runId: z.string(),
  pageUrlStyle: z.enum(["directory", "no-extension"]),
} satisfies Record<keyof PluginSiteAuditArgs, z.ZodType>;

const siteAuditArgs = z.object(siteAuditArgShape).strict();

/**
 * At most {@link MAX_FINDINGS_PER_ANSWER}: the most severe first, and a
 * note saying what was left out, so a huge site never fails the audit or
 * loses findings without a word.
 */
export function capFindings(found: readonly PluginAuditFinding[]): PluginAuditFinding[] {
  if (found.length <= MAX_FINDINGS_PER_ANSWER) return [...found];
  const kept = [...found]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_FINDINGS_PER_ANSWER - 1);
  kept.push({
    rule: "limit-reached",
    severity: "info",
    message: `Findings limit reached: ${found.length} language findings across the site; the ${MAX_FINDINGS_PER_ANSWER - 1} most severe are shown. Fix those and Stage again to see the rest.`,
  });
  return kept;
}

/** The list-translation findings (epic #1107), site-wide. */
function listTranslationFindings(found: ReturnType<typeof listFindings>): PluginAuditFinding[] {
  return found.map((f) => ({
    rule:
      f.code === "list-link-variant-missing"
        ? "list-link-target-missing"
        : "list-translation-missing",
    severity: "warning" as const,
    message:
      `${f.code === "list-link-variant-missing" ? "Link target has no version" : "Translation missing"}: ${f.message}`.slice(
        0,
        1000,
      ),
    fix: {
      tool: f.code === "list-link-variant-missing" ? "create_variant" : "translate_chrome",
      hint: f.nextStep.slice(0, 500),
    },
  }));
}

/**
 * #1819 — page property translations stored by this plugin before they
 * became the pages' own fields: they no longer render until they are
 * moved into their pages (one draft change, ./page-prop-move.ts).
 */
async function unmovedPropertyTranslationsFinding(deps: ChromeDeps): Promise<PluginAuditFinding[]> {
  const pending = await pendingPropertyMoves(deps);
  if (pending === 0) return [];
  return [
    {
      rule: "page-property-translations-not-moved",
      severity: "warning",
      message: `${pending} page property translation${pending === 1 ? " is" : "s are"} still kept by the language plugin from before page properties became each language page's own fields, so the language pages show their own stored values instead.`,
      fix: {
        tool: "translate_all_stale",
        hint: "translate_all_stale writes them into their language pages first (one change per page; a value someone set on a language page on purpose is kept), then translates what is out of date. Then Stage.",
      },
    },
  ];
}

/** The placeholder manifest format 1 baked the switcher into; nothing fills it any more. */
const LEGACY_SWITCHER = 'data-caelo-plugin="international-site"';

/**
 * Epic #1893 — modules that still hold the switcher's format-1
 * placeholder (`add_plugin_to_page` wrote it). The plugin bakes nothing
 * into it now, so the pages that show those modules have no language
 * switch until the module is replaced by the `language-switcher`
 * template, which reads the declared `language_links` source.
 */
export function legacySwitcherFindings(
  modules: ReadonlyArray<{ readonly slug: string; readonly html: string }>,
): PluginAuditFinding[] {
  const stale = modules.filter((m) => m.html.includes(LEGACY_SWITCHER)).map((m) => m.slug);
  if (stale.length === 0) return [];
  const named = `${stale.slice(0, 5).join(", ")}${stale.length > 5 ? ` and ${stale.length - 5} more` : ""}`;
  return [
    {
      rule: "language-switcher-outdated",
      // Epic #1893 — pages that lost their language switch never ship
      // silently: the finding blocks Publish live like every error.
      severity: "error",
      message: `Language switcher outdated: module(s) ${named} still hold the old placeholder <div ${LEGACY_SWITCHER} …></div>, which nothing fills any more, so visitors on those pages get no language switch.`,
      fix: {
        tool: "insert_module_template",
        hint: `Insert the template "${LANGUAGE_SWITCHER_TEMPLATE}" where the old module sat (target layout covers every page), adapt its markup to the design, then remove the old module.`,
      },
    },
  ];
}

/**
 * The rules that need each page's notes and the whole build: the
 * language links, alternates outside a page's group, and findings about
 * shared markup. Pure.
 */
export function noteFindings(
  model: BuildModel<BuildState>,
  notes: readonly PageAuditRow[],
): PluginAuditFinding[] {
  const out: PluginAuditFinding[] = [];
  const noteOf = new Map(notes.map((n) => [n.page_id, n]));
  for (const page of model.state.stagedPages) {
    const note = noteOf.get(page.pageId);
    // A page without notes links into no other language: the rules still
    // ask whether it reaches its other versions.
    out.push(
      ...languageLinks(model, {
        pageId: page.pageId,
        links: (note?.links ?? []).map((l) => ({ ...l, listItem: null })),
      }),
    );
    if (!note) continue;
    out.push(...hreflangTargetBroken(model, page.pageId, note.alternates ?? []));
    out.push(...(note.shared ?? []));
  }
  // A finding about shared markup reads the same on every page that shows
  // it: once, before the answer's cap counts it per page.
  const seen = new Set<string>();
  return out.filter((f) => {
    const key = JSON.stringify([f.rule, f.severity, f.pageId ?? null, f.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The `site_audit` operation. */
export async function siteAudit(
  deps: ChromeDeps,
  args: unknown,
): Promise<{ findings: PluginAuditFinding[] }> {
  const parsed = siteAuditArgs.parse(args);
  // No language registered: the plugin has no opinion about any page.
  if (deps.locales.size === 0) return { findings: [] };
  const [variants, shared, defaults, chromeRows, notes, modules] = await Promise.all([
    deps.q.readAll("page_variants") as Promise<unknown> as Promise<PageVariantRow[]>,
    deps.cms.call<SharedContent>("pages.list_shared_content", {}),
    deps.cms.call<{
      defaults: { rootPageId: string | null; notFoundPageId: string | null } | null;
    }>("site_defaults.get", {}),
    loadChromeVariants(deps.q),
    deps.q.readAll(PAGE_AUDIT_TABLE, { noted: true }) as Promise<unknown> as Promise<
      PageAuditRow[]
    >,
    deps.cms.call<{ modules: { slug: string; html: string }[] }>("modules.list", {}),
  ]);
  const labels = new Map(chromeTargetsOf(shared).map((t) => [t.key, t.label]));
  const state: SiteRuleState = {
    locales: deps.locales,
    variants,
    stagedPages: parsed.pages,
    siteHomePageId: defaults.defaults?.rootPageId ?? null,
    notFoundPageId: defaults.defaults?.notFoundPageId ?? null,
    staleChrome: chromeRows
      .filter((r) => r.mode === "translated" && r.translation_status === "needs_update")
      .flatMap((r) => {
        const label = labels.get(r.target_key);
        // A variant whose target is gone renders nowhere: nothing to report.
        return label ? [{ label, localeCode: r.locale_code }] : [];
      }),
  };
  const model = new BuildModel(state);
  const listed = listTranslationFindings(
    listFindings(
      deps,
      await loadListTranslationState(deps, { variants, listInstances: shared.listInstances }),
    ),
  );
  const unmoved = await unmovedPropertyTranslationsFinding(deps);
  return {
    findings: capFindings([
      ...legacySwitcherFindings(modules.modules),
      ...unmoved,
      ...listed,
      ...variantLabelFindings(deps.locales, variants, new Set(parsed.pages.map((p) => p.pageId))),
      ...siteFindings(model),
      ...noteFindings(model, notes),
    ]),
  };
}
