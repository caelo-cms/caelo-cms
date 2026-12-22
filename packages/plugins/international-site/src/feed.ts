// SPDX-License-Identifier: MPL-2.0

/**
 * international-site on the content feed (#1843): its Stage-audit page
 * checks, answered from what Caelo hands it. Pure: no handle, no read.
 *
 * A call carries whole language groups (`ownRows` of `page_variants` with
 * `group: "group_id"`): each page with its audit and output facts, its
 * variant row and the rows of its group, and the other pages of the group
 * the build ships. So the rules that compare a page with its language
 * versions (hreflang, canonical, page language, untranslated text) are
 * judged from the call alone, and replaced for the whole group whenever
 * one of its pages changes.
 *
 * What a page's group cannot answer is left to the whole-site check
 * (./site-audit.ts), which runs once per Stage audit with every page and
 * every variant row. This handler hands it what it needs of each page, in
 * the page's `page_audit` row (every page has one, with the language it
 * was judged in; `noted` marks the rows that carry any of these):
 *
 * - `links`: the page's links into another language (by the link's
 *   `hreflang`, or by the language of the page it leads to, which comes as
 *   `linkedRows`). Where such a link should lead, and whether the page
 *   reaches its other versions at all, depends on pages anywhere on the
 *   site;
 * - `alternates`: hreflang alternates that name no page of the group;
 * - `shared`: findings about shared markup (a header module showing the
 *   source language), which name no page and are filed once.
 *
 * The locales, the glossary, the neutral terms and the settings are run
 * inputs, read once per run; the texts of other plugins that a translation
 * keeps as they are (./kept-texts.ts) are judged by the operation on every
 * call that judges pages, from the run input `pluginTexts` and the plugin's
 * own translation rows. When any of them changed since the pages were last
 * judged, a Stage's last call asks for a full pass: every page's findings
 * depend on them, and a page whose HTML did not change would not come
 * again.
 */

import {
  type ContentFeedAnswer,
  type ContentFeedArgs,
  type ContentFeedPage,
  type ContentFeedRow,
  canonicalSitePath,
  type ListResolveSource,
  type PluginAdminQuery,
  type PluginAuditFinding,
  type PluginAuditPageFacts,
} from "@caelo-cms/plugin-sdk";
import {
  type AlternateRef,
  BuildModel,
  groupFindings,
  linkLocaleOf,
  type PageRuleState,
} from "./audit-rules.js";
import type { LocaleRow, PageVariantRow } from "./index.js";
import { type KeptTexts, pluginTextsKeptAsIs } from "./kept-texts.js";
import type { NeutralTermRow } from "./neutral-terms.js";
import type { GlossaryRow } from "./page-translation.js";

/** The plugin's per-page notes for its whole-site check. */
export const PAGE_AUDIT_TABLE = "page_audit";

/** `settings` key: the digest of the run inputs the pages were last judged by. */
export const FEED_INPUTS_KEY = "feed_inputs_mark";

/**
 * The glossary's allowance as a run input: 16 MB, about 80,000 terms with
 * a line of context each (a row takes about 200 bytes).
 */
export const GLOSSARY_RUN_BYTES = 16 * 1024 * 1024;

/** Most links into another language kept per page (a page's facts carry at most 2,000 links). */
const MAX_LINKS = 200;

/** A link into another language, as the whole-site check reads it. */
export interface LinkNote {
  readonly href: string;
  readonly path: string;
  readonly text: string;
  readonly hreflang: string | null;
  readonly moduleId: string | null;
  readonly pluginSlug: string | null;
}

/** A page's `page_audit` row: every staged page has one. */
export interface PageAuditRow {
  readonly id?: string;
  readonly page_id: string;
  /**
   * The language the page was judged in. A page that comes with another
   * one makes every page come again: links on other pages that name it
   * were judged by the language it had, and a page keeps its address
   * through a change of language until the Owner approves the move.
   */
  readonly locale: string;
  /** Whether the row carries anything the whole-site check reads. */
  readonly noted: boolean;
  readonly links: readonly LinkNote[];
  readonly alternates: readonly AlternateRef[];
  readonly shared: readonly PluginAuditFinding[];
}

/**
 * Does the address of a NEW page tell its language? It does while every
 * language but the default is on the `subdirectory` strategy: a page
 * published at `/de/…` is German, one at an address without a prefix the
 * default language's. On a host of its own, or with no marker at all, an
 * address says nothing. (An existing page may keep its address through a
 * change of language: that is followed by the language kept with each
 * page, {@link PageAuditRow.locale}.)
 */
export function pathTellsLanguage(locales: ReadonlyMap<string, LocaleRow>): boolean {
  return [...locales.values()].every((l) => l.is_default || l.url_strategy === "subdirectory");
}

/** A short digest of a text (FNV-1a, two seeds): a change of the inputs, not a secret. */
function digest(text: string): string {
  const fnv = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  };
  return `${fnv(0x811c9dc5)}${fnv(0x01000193)}`;
}

/** JSON with sorted keys: equal notes, equal text. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The run's inputs as the rules read them. */
interface RunState {
  readonly locales: Map<string, LocaleRow>;
  readonly glossary: GlossaryRow[];
  readonly neutralTerms: NeutralTermRow[];
  readonly sameOnPurpose: KeptTexts;
  readonly storedMark: string | undefined;
  /** The digest of what every page is judged by (computed when asked: the last call). */
  readonly mark: () => string;
}

/**
 * Reads the run inputs (`runInputs.ownTables`) of a call.
 *
 * @param kept the plugin texts a translation keeps as they are, as the
 *   operation judged them for this call (./kept-texts.ts).
 */
export function runStateOf(run: ContentFeedArgs["run"], kept: KeptTexts): RunState {
  const rows = (table: string) => run.ownTables[table] ?? [];
  const locales = new Map(
    (rows("locales") as unknown as LocaleRow[]).map((l) => [l.code, l] as const),
  );
  // In id order, as a paged read of the table gives them: a message that
  // names several glossary terms names them in that order.
  const byId = <T extends { id: string }>(list: T[]) =>
    [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const glossary = byId(rows("glossary") as unknown as GlossaryRow[]);
  const neutralTerms = byId(rows("neutral_terms") as unknown as NeutralTermRow[]);
  const settings = new Map(rows("settings").map((r) => [String(r.key), r.value] as const));
  const sameOnPurpose = kept;
  const stored = settings.get(FEED_INPUTS_KEY) as { mark?: unknown } | undefined;
  // What every page is judged by: a change of any of it asks for a pass.
  const mark = () =>
    digest(
      stable({
        locales: [...locales.values()]
          .map((l) => [l.code, l.display_name, l.is_default, l.url_strategy])
          .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
        glossary: glossary.map((g) => [g.locale_code, g.term, g.translation]).sort(),
        neutral: neutralTerms.map((n) => [n.locale_code, n.term]).sort(),
        kept: [...sameOnPurpose].map(([code, texts]) => [code, [...texts].sort()]).sort(),
      }),
    );
  return {
    locales,
    glossary,
    neutralTerms,
    sameOnPurpose,
    storedMark: typeof stored?.mark === "string" ? stored.mark : undefined,
    mark,
  };
}

/**
 * The plugin texts a translation keeps as they are, for one stage-feed
 * call (./kept-texts.ts): from the call's run input `pluginTexts` and the
 * plugin's translation rows of those texts, a read per language. Nothing
 * to judge without a language.
 *
 * @throws when the call carries no `pluginTexts` (the manifest declares it
 *   for the stage feed's calls; a call without it is a host fault).
 */
export async function keptTextsOfCall(
  q: PluginAdminQuery,
  args: ContentFeedArgs,
): Promise<KeptTexts> {
  const locales = new Map(
    ((args.run.ownTables.locales ?? []) as unknown as LocaleRow[]).map((l) => [l.code, l] as const),
  );
  if (locales.size === 0) return new Map();
  const texts = args.run.pluginTexts;
  if (!texts)
    throw new Error(
      "international-site: the stage feed's call carries no pluginTexts run input, which its manifest declares — the untranslated-text check cannot tell which plugin texts a translation keeps as they are",
    );
  return pluginTextsKeptAsIs(q, locales, texts.sources as unknown as ListResolveSource[]);
}

/** The rule state of one call: its pages, their groups, and the shared markup on each page. */
function ruleStateOf(run: RunState, pages: readonly ContentFeedPage[]): PageRuleState {
  const variants = new Map<string, PageVariantRow>();
  const chromeModuleIds = new Set<string>();
  const sharedModulesOn = new Map<string, Set<string>>();
  let siteHomePageId: string | null = null;
  let notFoundPageId: string | null = null;
  for (const p of pages) {
    for (const r of (p.ownRows.page_variants ?? []) as unknown as PageVariantRow[]) {
      variants.set(r.id, r);
    }
    if (p.audit?.path === "/") siteHomePageId = p.pageId;
    if (p.output?.notFoundPage) notFoundPageId = p.pageId;
    const shared = new Set<string>();
    for (const m of p.output?.modules ?? []) {
      // Layout chrome, and content the page shares with other pages: a
      // content instance more than one page shows, or (no instance on a
      // page's own placement) a language's version of such shared content,
      // which the build ships in the instance's place.
      if (m.zone === "layout") chromeModuleIds.add(m.moduleId);
      else if (m.zone === "page" && (m.contentInstanceId === null || m.contentPlacementCount > 1))
        shared.add(m.moduleId);
    }
    sharedModulesOn.set(p.pageId, shared);
  }
  return {
    locales: run.locales,
    variants: [...variants.values()],
    stagedPages: pages.flatMap((p) => (p.audit ? [{ pageId: p.pageId, path: p.audit.path }] : [])),
    siteHomePageId,
    notFoundPageId,
    glossary: run.glossary,
    neutralTerms: run.neutralTerms,
    sameOnPurpose: run.sameOnPurpose,
    chromeModuleIds,
    sharedModulesOn,
  };
}

/**
 * The page's links the whole-site check has to judge: those into another
 * language, and those whose language can still turn out another one. The
 * language of a link is its `hreflang`, else the language of the page it
 * leads to: a page of this call, a page whose variant row came as
 * `linkedRows`, or a page in no group (the default language).
 *
 * The whole-site check judges every noted link against the build as it is
 * then, so what must not happen is a link that is NOT noted and becomes one
 * into another language later, while its page does not come again:
 *
 * - where no page answers at the link's address, one may be published
 *   there later. Where an address tells its language
 *   ({@link pathTellsLanguage}) the link counts by its locale prefix, and
 *   without one as the default language's; elsewhere it is noted always;
 * - the page it leads to may change its language (and keep its address
 *   until the Owner approves the move): that page then comes with another
 *   language than it was judged in, and asks for every page again
 *   (`judgeStagedPages`).
 */
function linkNotesOf(
  model: BuildModel<PageRuleState>,
  page: ContentFeedPage,
  audit: PluginAuditPageFacts,
  linked: ReadonlyMap<string, PageVariantRow>,
  byPath: boolean,
): LinkNote[] {
  const locale = model.localeOf(page.pageId);
  const targetOf = new Map<string, string>();
  for (const l of page.output?.links ?? []) {
    if (l.path !== null && l.targetPageId !== null) targetOf.set(l.path, l.targetPageId);
  }
  /** The link's language, or `"unknown"` for an address that may get any. */
  const localeOfPath = (path: string): string | "unknown" => {
    const here = model.pageAt.get(path);
    if (here) return model.localeOf(here);
    const target = targetOf.get(canonicalSitePath(path));
    if (target) {
      const row = linked.get(target);
      return row && model.state.locales.has(row.locale_code)
        ? row.locale_code
        : model.defaultLocale.code;
    }
    if (!byPath) return "unknown";
    return model.localeOfPath(path) ?? model.defaultLocale.code;
  };
  const out: LinkNote[] = [];
  const seen = new Set<string>();
  for (const l of audit.links) {
    const path = l.path;
    if (path === null) continue;
    const linkLocale = linkLocaleOf(model.state.locales, l, () => localeOfPath(path));
    if (linkLocale === locale) continue;
    const note: LinkNote = {
      href: l.href,
      path,
      text: l.text,
      hreflang: l.hreflang,
      moduleId: l.moduleId,
      pluginSlug: l.pluginSlug,
    };
    const key = stable(note);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(note);
    if (out.length === MAX_LINKS) break;
  }
  return out;
}

type RowWrite = NonNullable<NonNullable<ContentFeedAnswer["rows"]>[string]>;

/**
 * The content-feed handler's answer to a call of the staged pages.
 *
 * @param kept the plugin texts a translation keeps as they are, judged for
 *   this call (./kept-texts.ts); part of what every page is judged by.
 */
export function judgeStagedPages(args: ContentFeedArgs, kept: KeptTexts): ContentFeedAnswer {
  const run = runStateOf(args.run, kept);
  const upsert: NonNullable<RowWrite["upsert"]> = [];
  const remove: NonNullable<RowWrite["delete"]> = [];
  const findings: (PluginAuditFinding & { pageId: string })[] = [];
  const settingsUpsert: NonNullable<RowWrite["upsert"]> = [];
  let requestFullPass = false;

  // No language registered: the plugin has no opinion about any page.
  const pages = run.locales.size === 0 ? [] : args.pages.filter((p) => p.audit !== undefined);
  if (pages.length > 0) {
    const model = new BuildModel(ruleStateOf(run, pages));
    const linked = new Map(
      ((args.linkedRows.page_variants ?? []) as unknown as PageVariantRow[]).map(
        (r) => [r.page_id, r] as const,
      ),
    );
    const found = groupFindings(
      model,
      pages.map((p) => p.audit as PluginAuditPageFacts),
    );
    const byPath = pathTellsLanguage(run.locales);
    for (const p of pages) {
      for (const f of found.byPage.get(p.pageId) ?? []) findings.push({ ...f, pageId: p.pageId });
      const locale = model.localeOf(p.pageId);
      const links = linkNotesOf(model, p, p.audit as PluginAuditPageFacts, linked, byPath);
      const alternates = found.alternates.get(p.pageId) ?? [];
      const shared = found.shared.get(p.pageId) ?? [];
      const note = {
        locale,
        noted: links.length > 0 || alternates.length > 0 || shared.length > 0,
        links,
        alternates,
        shared,
      };
      const stored = (p.ownRows[PAGE_AUDIT_TABLE] ?? []) as readonly ContentFeedRow[];
      const [row] = stored;
      // A page that changed its language: links on other pages that name
      // it were judged by the language it had, and those pages do not come
      // again by themselves. A pass delivers every page anyway.
      if (
        typeof row?.locale === "string" &&
        row.locale !== locale &&
        args.pass === null &&
        args.runId !== null
      ) {
        requestFullPass = true;
      }
      const same =
        stored.length === 1 &&
        row !== undefined &&
        stable({
          locale: row.locale,
          noted: row.noted,
          links: row.links,
          alternates: row.alternates,
          shared: row.shared,
        }) === stable(note);
      if (!same) upsert.push({ key: { page_id: p.pageId }, values: note });
    }
  }

  // Pages gone come on the last calls of a Stage or a pass, the final one
  // included (at most FEED_REMOVED_PER_CALL a call).
  for (const pageId of args.removed) remove.push({ page_id: pageId });
  if (args.final) {
    const mark = run.mark();
    if (run.storedMark !== mark) {
      settingsUpsert.push({ key: { key: FEED_INPUTS_KEY }, values: { value: { mark } } });
      // A Stage after the glossary, the neutral terms or the languages
      // changed: every page's findings depend on them. A pass (and the
      // first run) delivers every page anyway.
      if (run.storedMark !== undefined && args.pass === null && args.runId !== null) {
        requestFullPass = true;
      }
    }
  }

  const rows: NonNullable<ContentFeedAnswer["rows"]> = {};
  if (upsert.length > 0 || remove.length > 0) {
    rows[PAGE_AUDIT_TABLE] = {
      ...(upsert.length > 0 ? { upsert } : {}),
      ...(remove.length > 0 ? { delete: remove } : {}),
    };
  }
  if (settingsUpsert.length > 0) rows.settings = { upsert: settingsUpsert };
  return {
    ...(Object.keys(rows).length > 0 ? { rows } : {}),
    ...(findings.length > 0 ? { findings } : {}),
    ...(requestFullPass ? { requestFullPass: true as const } : {}),
  };
}
