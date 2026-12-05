// SPDX-License-Identifier: MPL-2.0

/**
 * The seo plugin's content-feed handler (#1843): what core hands it of each
 * staged page, answered in one go, and stored by core in bulk.
 *
 * - its page index (topics/page-index.ts): the rows that changed;
 * - its Stage-audit findings of each page: every audit family's `page`
 *   part (checks/index.ts), from the page's audit and output facts and the
 *   run's inputs; core keeps them per page and the audit reads them;
 * - the author pages each article names (`author_refs`), for the
 *   whole-site `author-page-noindex` rule;
 * - the pages gone (`removed`, on the last calls of a Stage or a pass):
 *   their index rows and author pages;
 * - on a Stage's last call, a full pass when the vocabularies' topic pages
 *   or the schema mappings changed: every page's topic-backlink findings
 *   depend on the topic pages, its data findings on its type's mapping, and
 *   a page whose HTML did not change would not come again (a mapping can
 *   change the findings and not the JSON-LD: a role mapped to a property
 *   the page leaves empty).
 *
 * It reads no core content (a feed handler may not): the mappings and the
 * vocabularies come as run inputs, once per run; its own page index once
 * per call for the topic pages' paths the findings name.
 */

import type {
  ContentFeedAnswer,
  ContentFeedArgs,
  ContentFeedRow,
  PluginAuditFinding,
  PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { withWholePages } from "@caelo-cms/plugin-sdk";
import { type FeedRunContext, pageAuditFindings, type TopicLink } from "./checks/index.js";
import { AUDIT_RULES } from "./rule-sets.js";
import { AUTHOR_REFS_TABLE, authorPathsOf } from "./schema/data-rules.js";
import {
  MAPPINGS_TABLE,
  type MappingRow,
  mappingOfRow,
  type SchemaMapping,
} from "./schema/mapping.js";
import { topicsOfVocabularies } from "./topics/operations.js";
import { feedPageIndex, PAGE_INDEX_TABLE } from "./topics/page-index.js";

type Ctx = PluginContextTier1;

/** What the handler remembers between runs (`key` → `value`): the digests of {@link runMarks}. */
export const FEED_MARKS_TABLE = "feed_marks";

/** The list role whose lists are the site's vocabularies. */
export const VOCABULARY_ROLE = "vocabulary";

const TOPICS_MARK = "topics";
const MAPPINGS_MARK = "mappings";

/** A short digest of a text (FNV-1a, two seeds): a change of the topic pages, not a secret. */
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

/**
 * What every page's findings depend on besides the page itself, per mark
 * key: the vocabularies' topic pages and the schema mappings.
 */
function runMarks(
  args: ContentFeedArgs,
  mappings: ReadonlyMap<string, SchemaMapping>,
): Record<string, string> {
  const topics = topicsOfVocabularies(args.run.listsByRole[VOCABULARY_ROLE] ?? []);
  const byKey = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  return {
    [TOPICS_MARK]: digest(
      [...topics.entries()]
        .map(([k, t]) => `${k}=${t.pageId ?? t.path ?? ""}`)
        .sort()
        .join("\n"),
    ),
    [MAPPINGS_MARK]: digest(
      [...mappings.values()]
        .map((m) => JSON.stringify([m.pageType, m.schemaType, Object.entries(m.roles).sort(byKey)]))
        .sort()
        .join("\n"),
    ),
  };
}

/** The run's context: the mappings, and the topic pages of the terms this call's pages carry. */
async function runContext(ctx: Ctx, args: ContentFeedArgs): Promise<FeedRunContext> {
  const mappings = new Map(
    (args.run.ownTables[MAPPINGS_TABLE] ?? []).map((r) => {
      const row = r as unknown as MappingRow;
      return [row.page_type, mappingOfRow(row)] as const;
    }),
  );
  const all = topicsOfVocabularies(args.run.listsByRole[VOCABULARY_ROLE] ?? []);
  const used = new Map<string, TopicLink>();
  for (const page of args.pages)
    for (const [vocab, ids] of Object.entries(page.output?.terms ?? {}))
      for (const id of ids) {
        const t = all.get(`${vocab}/${id}`);
        if (t) used.set(`${vocab}/${id}`, t);
      }
  // The topic pages' paths, for the findings' messages: the plugin's own index.
  const ids = [...new Set([...used.values()].flatMap((t) => (t.pageId ? [t.pageId] : [])))];
  if (ids.length > 0 && ctx.adminQuery) {
    const rows = await ctx.adminQuery.readByKeys(PAGE_INDEX_TABLE, "page_id", ids);
    const pathOf = new Map(rows.map((r) => [String(r.page_id), String(r.path)] as const));
    for (const [key, t] of used)
      if (t.pageId && pathOf.has(t.pageId))
        used.set(key, { ...t, path: pathOf.get(t.pageId) ?? null });
  }
  return { mappings, topics: used };
}

/** The rows of one own table an answer writes, merged with another answer's. */
function mergeRows(
  a: ContentFeedAnswer["rows"],
  b: ContentFeedAnswer["rows"],
): ContentFeedAnswer["rows"] {
  const out: NonNullable<ContentFeedAnswer["rows"]> = { ...(a ?? {}) };
  for (const [table, w] of Object.entries(b ?? {})) out[table] = w;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The content-feed handler (`contentFeed.operation`). */
export async function seoFeed(ctx: Ctx, raw: unknown): Promise<ContentFeedAnswer> {
  // S3 (#1876): the rules judge each page as a whole (one H1, the heading
  // order, a few findings per rule and page), its layout's parts included.
  const args = withWholePages(raw as ContentFeedArgs);
  const index = feedPageIndex(args);
  const run = await runContext(ctx, args);
  const findings: (PluginAuditFinding & { pageId: string })[] = [];
  const upsert: { key: Record<string, string>; values: Record<string, unknown> }[] = [];
  const remove: Record<string, string>[] = [];
  for (const page of args.pages) {
    if (!page.audit || !page.output) continue;
    for (const f of pageAuditFindings({ audit: page.audit, output: page.output }, run, AUDIT_RULES))
      findings.push({ ...f, pageId: page.pageId });
    const want = authorPathsOf(page.audit, page.output, run.mappings);
    const have = (page.ownRows[AUTHOR_REFS_TABLE] ?? [])
      .map((r: ContentFeedRow) => String(r.author_path))
      .sort();
    if (want.join("\n") === have.join("\n")) continue;
    if (have.length > 0) remove.push({ page_id: page.pageId });
    for (const path of want)
      upsert.push({ key: { page_id: page.pageId, author_path: path }, values: {} });
  }
  for (const pageId of args.removed) remove.push({ page_id: pageId });
  let rows = mergeRows(
    index.rows,
    upsert.length > 0 || remove.length > 0
      ? {
          [AUTHOR_REFS_TABLE]: {
            ...(upsert.length > 0 ? { upsert } : {}),
            ...(remove.length > 0 ? { delete: remove } : {}),
          },
        }
      : undefined,
  );
  let requestFullPass = false;
  if (args.final) {
    const stored = new Map(
      (args.run.ownTables[FEED_MARKS_TABLE] ?? []).map((r) => [String(r.key), r.value] as const),
    );
    const changed = Object.entries(runMarks(args, run.mappings)).filter(
      ([key, mark]) => stored.get(key) !== mark,
    );
    if (changed.length > 0) {
      rows = mergeRows(rows, {
        [FEED_MARKS_TABLE]: {
          upsert: changed.map(([key, mark]) => ({ key: { key }, values: { value: mark } })),
        },
      });
      // A Stage after a change of the topic pages or the mappings: every
      // page's findings depend on them. A pass (and the first run) delivers
      // every page anyway; a mark not stored yet has nothing to compare.
      requestFullPass =
        changed.some(([key]) => stored.has(key)) && args.pass === null && args.runId !== null;
    }
  }
  return {
    ...(rows ? { rows } : {}),
    ...(findings.length > 0 ? { findings } : {}),
    ...(requestFullPass ? { requestFullPass: true as const } : {}),
  };
}
