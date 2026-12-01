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
 * It also keeps the texts of other plugins that a translation leaves as
 * they are (`kept_plugin_texts` in `settings`): the feed handler judges
 * untranslated text by them, and cannot read another plugin's texts. A
 * change of them is picked up by the next Stage (the feed handler's run
 * inputs changed, so it asks for every page again).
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
import { KEPT_TEXTS_KEY, PAGE_AUDIT_TABLE, type PageAuditRow } from "./feed.js";
import type { PageVariantRow } from "./index.js";
import { collectSources } from "./list-translation.js";
import {
  listFindings,
  loadListTranslationState,
  loadPluginSources,
  type ValueTranslationRow,
} from "./list-translation-ops.js";
import { pendingPropertyMoves } from "./page-prop-move.js";
import { listWhereAnyOf } from "./store-reads.js";
import { onePerValueAddress } from "./translation-rows.js";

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

/**
 * Per language, the plugin texts whose current translation reads the same
 * as the source ("Marketing" is that in German and English). A translator
 * decided that; comparing the page with its source cannot tell (#1323).
 *
 * Read per language: the table's index leads with `locale_code`
 * (`["locale_code", "address"]`), so a read by address alone is one no
 * index can drive, and the host refuses it (#1292, #1536). A language
 * version only ever holds translations of its non-default languages.
 * Once per Stage audit (it ran once per fact batch before #1843).
 *
 * @param pageId any page of the site.
 */
export async function pluginTextsKeptAsIs(
  deps: ChromeDeps,
  pageId: string | undefined,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const pluginSources = await loadPluginSources(deps.cms, pageId);
  const { units } = collectSources({
    listTypes: new Map(),
    lists: [],
    instances: [],
    pluginSources,
  });
  const addresses = units.map((u) => u.address);
  const translated = [...deps.locales.values()].filter((l) => !l.is_default);
  const rows: ValueTranslationRow[] = [];
  for (const l of translated) {
    rows.push(
      ...((await listWhereAnyOf(deps.q, "list_value_translations", "address", addresses, {
        locale_code: l.code,
      })) as unknown as ValueTranslationRow[]),
    );
  }
  const unitByAddress = new Map(units.map((u) => [u.address, u]));
  const out = new Map<string, Set<string>>();
  // #1659 — rows that share a key read as the one every reader takes.
  for (const r of onePerValueAddress(rows).rows) {
    const u = unitByAddress.get(r.address);
    if (!u || r.source_hash !== u.hash || r.value?.trim() !== u.text.trim()) continue;
    const kept = out.get(r.locale_code) ?? new Set<string>();
    kept.add(u.text.trim().toLowerCase());
    out.set(r.locale_code, kept);
  }
  return out;
}

/**
 * Stores the kept texts for the feed handler when they changed. Derived
 * state: this is its rebuild, run with every Stage audit.
 */
async function keepPluginTexts(
  deps: ChromeDeps,
  kept: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  const value = Object.fromEntries(
    [...kept]
      .map(([code, texts]) => [code, [...texts].sort()] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const rows = (await deps.q.list("settings", { key: KEPT_TEXTS_KEY, limit: 1 })) as {
    value?: unknown;
  }[];
  const stored = rows[0]?.value;
  if (stored === undefined && Object.keys(value).length === 0) return;
  if (JSON.stringify(stored) === JSON.stringify(value)) return;
  await deps.q.upsert("settings", { key: KEPT_TEXTS_KEY }, { value });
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
  const [variants, shared, defaults, chromeRows, notes, kept] = await Promise.all([
    deps.q.readAll("page_variants") as Promise<unknown> as Promise<PageVariantRow[]>,
    deps.cms.call<SharedContent>("pages.list_shared_content", {}),
    deps.cms.call<{
      defaults: { rootPageId: string | null; notFoundPageId: string | null } | null;
    }>("site_defaults.get", {}),
    loadChromeVariants(deps.q),
    deps.q.readAll(PAGE_AUDIT_TABLE, { noted: true }) as Promise<unknown> as Promise<
      PageAuditRow[]
    >,
    pluginTextsKeptAsIs(deps, parsed.pages[0]?.pageId),
  ]);
  await keepPluginTexts(deps, kept);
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
      ...unmoved,
      ...listed,
      ...siteFindings(model),
      ...noteFindings(model, notes),
    ]),
  };
}
