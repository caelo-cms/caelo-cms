// SPDX-License-Identifier: MPL-2.0

/**
 * #1271 — what the build loads per batch of pages instead of for the whole
 * site at once: the batch's placements (module code + content values),
 * their content variants, nested modules and plugin list sources. Before,
 * all of it was loaded for every page up front and held until the last
 * page was written — memory that grew with the site.
 */

import type { BuildPluginServices, PageDataCut } from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  type ComposeField,
  type NestedRefValue,
  type PageUrlStyle,
  type ReadKey,
  readKey,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { ContentTimes } from "./content-times.js";
import {
  applyContentVariants,
  resolveBuildContentVariants,
  type VariantComposeModule,
} from "./content-variants-pass.js";
import type { ModuleDefinition, ModuleDefinitions } from "./module-definitions.js";
import { type LoadedNestedModules, loadNestedModules } from "./nested-modules-pass.js";
import { type BuildPageData, readBatchPageData } from "./page-data-pass.js";

export { parseModuleFields } from "./module-definitions.js";

/** One page row of the build (its HTML lives in the template / layout maps). */
export interface PageRow {
  page_id: string;
  slug: string;
  /** The composed public path (pages.current_path, #390). */
  current_path: string;
  title: string;
  status: "draft" | "published";
  template_id: string;
  layout_id: string;
}

/** A page placement as the composer needs it. */
export interface ModuleRow {
  page_id: string;
  block_name: string;
  position: number;
  module_id: string;
  /** #1876 S3 — its module's definition, read and parsed once per build. */
  module: ModuleDefinition;
  content_values: string | null;
  content_instance_id: string;
  /** Review of #1972 — its content instance's `updated_at` (content-times.ts). */
  content_updated_at: string | Date;
  sync_mode: "synced" | "unsynced";
  /** #1752 — the page keeps this placement's content out of snippets (`data-nosnippet`). */
  nosnippet?: boolean;
  /** Set once content variants replaced the instance's values: no stored instance renders. */
  variant?: true;
}

/** A layout module as loaded once for the build. */
export interface LayoutModule {
  moduleId: string;
  slug: string;
  displayName: string;
  html: string;
  css: string;
  js: string;
  fields?: ComposeField[];
}

/** A composer block: its modules in order. */
export type ComposeBlock = {
  blockName: string;
  modules: {
    moduleId: string;
    slug: string;
    displayName: string;
    html: string;
    css: string;
    js: string;
    fields?: ComposeField[];
    contentValues?: Record<string, unknown>;
    contentInstanceId?: string;
    /** Review of #1927 — the instance a content variant replaced (a read, see preview-compose). */
    sourceInstanceId?: string;
    nosnippet?: boolean;
  }[];
};

/** A JSON value bound as one jsonb parameter. */
function jsonb(value: unknown): ReturnType<typeof sql> {
  return sql`(${JSON.stringify(value)}::text)::jsonb`;
}

/**
 * Parse the jsonb `content_instances.values` column. Per-placement
 * override map keyed by module field name — see
 * `renderModuleFields` in `@caelo-cms/shared/preview-compose` for
 * substitution semantics. Returns undefined on null / malformed /
 * non-object so compose falls back to field defaults.
 */
export function parseContentValues(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    return contentValuesOf(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * Parsed `content_instances.values` as the composer takes them: the object
 * when it has a key, else undefined (see {@link parseContentValues}).
 */
export function contentValuesOf(parsed: unknown): Record<string, unknown> | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  return Object.keys(obj).length > 0 ? obj : undefined;
}

/** Placements grouped into composer blocks. */
export function groupModulesByBlock(rows: readonly ModuleRow[]): ComposeBlock[] {
  return composeBlocksOf(rows.map((r) => ({ ...r, values: parseContentValues(r.content_values) })));
}

/**
 * Placements with their values parsed, grouped into composer blocks: the
 * Stage pipeline's shards (epic #1872) get the values parsed with their
 * chunk.
 */
export function composeBlocksOf(
  rows: readonly (Pick<
    ModuleRow,
    "block_name" | "module_id" | "module" | "content_instance_id" | "nosnippet" | "variant"
  > & { readonly values: Record<string, unknown> | undefined })[],
): ComposeBlock[] {
  const grouped = new Map<string, ComposeBlock["modules"]>();
  for (const r of rows) {
    const arr = grouped.get(r.block_name) ?? [];
    arr.push({
      moduleId: r.module_id,
      slug: r.module.slug,
      displayName: r.module.displayName,
      html: r.module.html,
      css: r.module.css,
      js: r.module.js,
      fields: r.module.fields,
      contentValues: r.values,
      ...(r.variant
        ? { sourceInstanceId: r.content_instance_id }
        : { contentInstanceId: r.content_instance_id }),
      ...(r.nosnippet ? { nosnippet: true } : {}),
    });
    grouped.set(r.block_name, arr);
  }
  return [...grouped.entries()].map(([blockName, modules]) => ({ blockName, modules }));
}

type Deferrals = Awaited<ReturnType<BuildPluginServices["resolveModuleDeferrals"]>>;
/** One module's verdict (withheld until consent, or why). */
type Deferral = Deferrals extends ReadonlyMap<string, infer V> ? V : never;
/** Plugin list sources per page id. */
type ListSources = Awaited<ReturnType<BuildPluginServices["resolveListSources"]>>;

/** Modules per deferral round-trip: bounds the content values one call carries. */
const DEFERRAL_BATCH = 200;

/**
 * #450 — the modules a plugin withholds (consent), resolved for the whole
 * build: per MODULE, judged on its code plus every main-line content
 * instance. Asked in batches of modules, so the content values in memory
 * at once are a batch's, not the site's.
 */
export async function resolveDeferredModules(
  tx: TransactionRunner,
  plugins: BuildPluginServices,
): Promise<Record<string, Deferral>> {
  // Nothing withholds modules: no candidates to load (and to send over the
  // plugin channel) at all.
  if (!(await plugins.hasDeferralContributors())) return {};
  const ids = (await tx.execute(sql`
    SELECT m.id::text AS id FROM modules m WHERE m.deleted_at IS NULL ORDER BY m.id
  `)) as unknown as { id: string }[];
  const out: Record<string, Deferral> = {};
  for (let at = 0; at < ids.length; at += DEFERRAL_BATCH) {
    const batch = ids.slice(at, at + DEFERRAL_BATCH).map((r) => r.id);
    const rows = (await tx.execute(sql`
      SELECT m.id::text AS id, m.html, m.css, m.js, m.fields::text AS fields,
             COALESCE(
               json_agg(ci.values) FILTER (WHERE ci.id IS NOT NULL),
               '[]'::json
             )::text AS content_values
      FROM modules m
        LEFT JOIN content_instances ci
          ON ci.module_id = m.id AND ci.chat_branch_id IS NULL
      WHERE m.id IN (SELECT jsonb_array_elements_text(${jsonb(batch)})::uuid)
        AND m.deleted_at IS NULL
      GROUP BY m.id
    `)) as unknown as {
      id: string;
      html: string;
      css: string;
      js: string;
      fields: string | null;
      content_values: string;
    }[];
    const verdicts = await plugins.resolveModuleDeferrals(
      rows.map((r) => ({
        moduleId: r.id,
        html: r.html,
        css: r.css,
        js: r.js,
        fields: r.fields ? JSON.parse(r.fields) : [],
        contentValues: JSON.parse(r.content_values) as unknown[],
      })),
    );
    for (const [moduleId, verdict] of verdicts) out[moduleId] = verdict;
  }
  return out;
}

/**
 * How often a batch reads its placements before it gives up on a module
 * that keeps changing between that read and the read of its code (two
 * statements apart). Each retry needs another commit to that module in
 * those milliseconds; a third in a row means something writes it without
 * pause, and the build says so instead of rendering code and values of
 * different moments.
 */
const PLACEMENT_READS = 3;

/**
 * #1876 S3 — a batch's placements with their modules' definitions, code
 * and values of one moment. The placement row carries its module's id and
 * version (`m.xmin`) in the statement that reads its content values; the
 * code comes from the build's definitions at that version
 * (module-definitions.ts). A module that changed between the two reads
 * (a chat merged meanwhile) makes the batch read its placements again, so
 * the values are those of the code that renders them. The join keeps the
 * filters: a placement of a deleted or chat-branch module renders nothing.
 */
export async function readPlacements(
  tx: TransactionRunner,
  pageIds: readonly string[],
  modules: ModuleDefinitions,
): Promise<ModuleRow[]> {
  for (let attempt = 1; ; attempt += 1) {
    // The placements are found by their pages (the primary key's index)
    // and put in order while a row is still narrow; the joins keep that
    // order, so the content values are never sorted. Asking for the pages
    // through a set-returning subquery made the planner scan every
    // placement of the site once per batch, and the order was taken over
    // rows that carried the values: together 60 % of the statement.
    const placed = (await tx.execute(sql`
      SELECT pm.page_id::text AS page_id, pm.block_name, pm.position,
             pm.module_id::text AS module_id,
             m.xmin::text AS module_version,
             ci.values::text AS content_values,
             ci.updated_at AS content_updated_at,
             pm.content_instance_id::text AS content_instance_id,
             pm.sync_mode
      FROM (
        SELECT pm.page_id, pm.block_name, pm.position, pm.module_id, pm.content_instance_id,
               pm.sync_mode
        FROM page_modules pm
        WHERE pm.page_id = ANY(${uuidArray(pageIds)})
        ORDER BY pm.page_id, pm.block_name ASC, pm.position ASC
        OFFSET 0
      ) pm
        JOIN modules m            ON m.id  = pm.module_id
        -- PR #61 follow-up — every placement carries a
        -- content_instance_id (page_modules schema, v0.12.0); join
        -- is INNER because the column is NOT NULL. ci.values fills
        -- the module's curly-brace placeholders.
        JOIN content_instances ci ON ci.id = pm.content_instance_id
      WHERE m.deleted_at IS NULL
        -- v0.9.0 — main-only.
        AND m.chat_branch_id IS NULL
      ORDER BY pm.page_id, pm.block_name ASC, pm.position ASC
    `)) as unknown as (Omit<ModuleRow, "module" | "nosnippet"> & { module_version: string })[];
    // #1752 — the contents a page keeps out of snippets, decided on the
    // stored content, before content variants: few pages name any, so they
    // are read per page, not looked up per placement.
    const withheld = new Map(
      (
        (await tx.execute(sql`
          SELECT s.page_id::text AS page_id, s.nosnippet_content::text AS contents
          FROM pages_seo s
          WHERE s.page_id = ANY(${uuidArray(pageIds)})
            AND s.nosnippet_content <> '[]'::jsonb
        `)) as unknown as { page_id: string; contents: string }[]
      ).map((r) => [r.page_id, new Set(JSON.parse(r.contents) as unknown[])]),
    );
    const { definitions, moved } = await modules.atVersions(
      tx,
      new Map(placed.map((r) => [r.module_id, r.module_version])),
    );
    if (moved.length === 0) {
      return placed.map(({ module_version: _version, ...r }) => {
        const module = definitions.get(r.module_id);
        if (module === undefined) {
          throw new Error(
            `static-generator: the definition of placed module ${r.module_id} was not taken (a Caelo bug)`,
          );
        }
        return {
          ...r,
          nosnippet: withheld.get(r.page_id)?.has(r.content_instance_id) === true,
          module,
        };
      });
    }
    if (attempt === PLACEMENT_READS) {
      throw new Error(
        `static-generator: module(s) ${moved.join(", ")} changed between two reads of the same pages ${PLACEMENT_READS} times in a row, so their code and their pages' content could not be read from one moment. Something is still writing them; Stage again once it has finished.`,
      );
    }
  }
}

/** What one batch of pages needs to compose. */
export interface LoadedBatch {
  /** Per page: its blocks and the layout's, content variants applied. */
  readonly composeInputs: ReadonlyMap<
    string,
    {
      blocks: ComposeBlock[];
      layoutBlocks: ReturnType<typeof applyContentVariants>["layoutBlocks"];
    }
  >;
  readonly nestedModules: LoadedNestedModules;
  /** Plugin list sources per page (answered and declared alike). */
  readonly sources: ListSources;
  /** Epic #1893 — declared sources a page shows cut at their `max`. */
  readonly pageDataCut: readonly PageDataCut[];
  /** Epic #1893 — per page and declared source: the key its rows were read by (regions). */
  readonly pageDataKeys: ReadonlyMap<string, Readonly<Record<string, string | null>>>;
  /** #1878 — per page, the read keys of the declared sources it shows (a Stage's record). */
  readonly pageDataReads: ReadonlyMap<string, readonly string[]>;
  /**
   * Review of #1972 — the dates of the placed, nested and override modules
   * and the content instances the batch renders, read with them
   * (content-times.ts).
   */
  readonly contentTimes: ContentTimes;
}

/**
 * Load one batch of pages: placements in one statement, the batch's
 * content variants in one plugin call (#592), nested modules (cards in a
 * grid, plans in a pricing table, modules in shared list entries) and the
 * plugin list sources.
 */
export async function loadBatch(args: {
  readonly tx: TransactionRunner;
  readonly plugins: BuildPluginServices;
  readonly batch: readonly PageRow[];
  readonly layoutModulesByLayout: ReadonlyMap<string, Map<string, LayoutModule[]>>;
  readonly noLayoutModules: ReadonlyMap<string, VariantComposeModule[]>;
  readonly listModuleRefs: readonly NestedRefValue[];
  readonly pageUrlStyle: PageUrlStyle;
  /** The origin the build renders for (#650): plugin list sources link on it. */
  readonly siteBaseUrl: string;
  /** Epic #1893 — how the build reads declared sources; null when no running plugin declares one. */
  readonly pageData: BuildPageData | null;
  /** #1876 S3 — the build's module definitions, each read once while it stays the same. */
  readonly modules: ModuleDefinitions;
}): Promise<LoadedBatch> {
  const { tx, plugins, batch } = args;
  const ids = batch.map((p) => p.page_id);
  const modRows = await readPlacements(tx, ids, args.modules);
  const modRowsByPage = new Map<string, ModuleRow[]>();
  for (const r of modRows) {
    const list = modRowsByPage.get(r.page_id);
    if (list) list.push(r);
    else modRowsByPage.set(r.page_id, [r]);
  }
  const layoutOf = (page: PageRow) =>
    args.layoutModulesByLayout.get(page.layout_id) ?? args.noLayoutModules;
  const variants = await resolveBuildContentVariants(
    tx,
    plugins,
    batch.map((page) => ({
      pageId: page.page_id,
      slug: page.slug,
      layoutId: page.layout_id,
      layoutBlocks: layoutOf(page),
      pageBlocks: (modRowsByPage.get(page.page_id) ?? []).map((r) => ({
        blockName: r.block_name,
        position: r.position,
        module: {
          moduleId: r.module_id,
          slug: r.module.slug,
          displayName: r.module.displayName,
          html: r.module.html,
          css: r.module.css,
          js: r.module.js,
          fields: r.module.fields,
          contentValues: parseContentValues(r.content_values),
        },
        contentInstanceId: r.content_instance_id,
        synced: r.sync_mode === "synced",
      })),
    })),
    args.modules,
  );
  // Every page's blocks as the composer will receive them (content
  // variants applied), so the nested-module load below sees exactly the
  // values that render.
  const composeInputs = new Map<
    string,
    {
      blocks: ComposeBlock[];
      layoutBlocks: ReturnType<typeof applyContentVariants>["layoutBlocks"];
    }
  >();
  for (const page of batch) {
    const rows = modRowsByPage.get(page.page_id) ?? [];
    const applied = applyContentVariants(
      page.page_id,
      layoutOf(page),
      rows,
      variants.resolutions,
      variants.overrideModules,
    );
    const blocks = groupModulesByBlock(
      rows.map((r) => {
        const values = applied.pageValues.get(r);
        // Variant content is no stored instance: its local list entries
        // carry no instance address (`docs/lists.md` §13).
        return values === undefined
          ? r
          : { ...r, content_values: JSON.stringify(values), variant: true as const };
      }),
    );
    composeInputs.set(page.page_id, { blocks, layoutBlocks: applied.layoutBlocks });
  }
  // Modules reached only through a module / module-list field have no
  // placement row of their own; load them so the composer renders them
  // recursively, exactly as the editor preview does.
  const nestedModules = await loadNestedModules(
    tx,
    args.modules,
    [...composeInputs.values()].flatMap((c) =>
      [...c.blocks, ...c.layoutBlocks].flatMap((b) => b.modules),
    ),
    args.listModuleRefs,
  );
  const contentTimes = new Map<ReadKey, number>(nestedModules.contentTimes);
  for (const [id, at] of variants.overrideTimes) contentTimes.set(readKey.module(id), at);
  for (const r of modRows) {
    contentTimes.set(readKey.module(r.module_id), r.module.updatedAt);
    contentTimes.set(
      readKey.instance(r.content_instance_id),
      new Date(r.content_updated_at).getTime(),
    );
  }
  const answered = await plugins.resolveListSources(ids, {
    siteBaseUrl: args.siteBaseUrl,
    pageUrlStyle: args.pageUrlStyle,
  });
  if (args.pageData === null) {
    return {
      composeInputs,
      nestedModules,
      sources: answered,
      pageDataCut: [],
      pageDataKeys: new Map(),
      pageDataReads: new Map(),
      contentTimes,
    };
  }
  // Epic #1893 — declared sources: read here, in the build's transaction.
  const declared = await readBatchPageData(
    tx,
    args.pageData,
    [...composeInputs].map(([pageId, c]) => ({
      pageId,
      modules: [...c.blocks, ...c.layoutBlocks].flatMap((b) => b.modules),
    })),
    nestedModules.modules,
  );
  const sources = new Map(answered);
  for (const [pageId, bySource] of declared.entries) {
    sources.set(pageId, { ...(sources.get(pageId) ?? {}), ...bySource });
  }
  return {
    composeInputs,
    nestedModules,
    sources,
    pageDataCut: declared.cut,
    pageDataKeys: declared.keys,
    pageDataReads: declared.reads,
    contentTimes,
  };
}
