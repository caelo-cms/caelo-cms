// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — rendering the page-data regions of the live build
 * again from the rows that are live now (docs/plugin-page-data.md
 * "Regions"). The plugin-data build (admin-core `plugin-data/build.ts`)
 * finds the regions in the live files and asks {@link PAGE_DATA_RENDER_OP}
 * for their new text; it replaces only the bytes between the markers.
 *
 * What a region is rendered from: its template as the build stored it
 * (`deploy_source_templates` of the live run's template run), the live
 * rows of the source (`readDeclaredSources`, view `live`), and page links
 * as the live build's routing manifest names the pages. Never plugin
 * code, never a page, module or setting nobody published.
 *
 * A region waits (keeps its published bytes) when its template is not
 * stored, when the plugin's declaration changed since the build (another
 * digest: the template may name fields the rows no longer have), when the
 * plugin does not run, or when its render records a failure. The next
 * Publish live renders it from the new declaration.
 */

import { defineOperation, type TransactionRunner, textArray } from "@caelo-cms/query-api";
import {
  ok,
  PAGE_URL_STYLES,
  pageHrefForStyle,
  renderSourceRegion,
  SOURCE_TEMPLATE_HASH_RE,
  wrapSourceRegion,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type DeclaredSourceBinding, declaredSourceUse } from "./declarations.js";
import { readDeclaredSources } from "./read.js";
import { regionCapable } from "./regions.js";
import { activePageDataSources } from "./registry.js";

/** The plugin-data build's render of live regions. */
export const PAGE_DATA_RENDER_OP = "page_data.render_regions";

/** Regions one call renders at most (a plugin-data build's batch). */
export const RENDER_REGIONS_MAX = 4000;

const regionRef = z
  .object({
    slug: z.string().min(1).max(64),
    source: z.string().min(1).max(64),
    pageId: z.string().uuid(),
    tplHash: z.string().regex(SOURCE_TEMPLATE_HASH_RE),
  })
  .strict();

export const renderRegionsInput = z
  .object({
    /** The run whose stored templates the live files carry (`deploy_runs.source_template_run_id`). */
    templateRunId: z.string().uuid(),
    pageUrlStyle: z.enum(PAGE_URL_STYLES),
    /** The live build's pages (routing manifest): page id → its path. */
    pagePaths: z.record(z.string().uuid(), z.string().max(2048)),
    regions: z.array(regionRef).max(RENDER_REGIONS_MAX),
  })
  .strict();

const renderedRegion = regionRef.extend({
  /** The whole new region (markers included); null when it waits. */
  text: z.string().nullable(),
  /** Why it keeps its published bytes; null when rendered. */
  waiting: z.string().nullable(),
});
export type RenderedRegion = z.infer<typeof renderedRegion>;

interface StoredTemplateRow {
  tpl_hash: string;
  plugin_id: string;
  source: string;
  source_digest: string;
  site_language: string;
  template: string;
}

/** Render `regions` again from the live rows (see the file comment). */
export async function renderLiveRegions(
  tx: TransactionRunner,
  input: z.infer<typeof renderRegionsInput>,
): Promise<RenderedRegion[]> {
  if (input.regions.length === 0) return [];
  const hashes = [...new Set(input.regions.map((r) => r.tplHash))];
  const rows = (await tx.execute(sql`
    SELECT tpl_hash, plugin_id::text AS plugin_id, source, source_digest, site_language, template
    FROM deploy_source_templates
    WHERE run_id = ${input.templateRunId}::uuid AND tpl_hash = ANY(${textArray(hashes)})
  `)) as unknown as StoredTemplateRow[];
  const templates = new Map(rows.map((r) => [r.tpl_hash, r]));
  const bindings = new Map<string, DeclaredSourceBinding>();
  for (const b of activePageDataSources()) {
    if (regionCapable(b)) bindings.set(`${b.pluginSlug}:${b.source.name}`, b);
  }

  const out: RenderedRegion[] = [];
  const renderable: {
    ref: z.infer<typeof regionRef>;
    tpl: StoredTemplateRow;
    b: DeclaredSourceBinding;
  }[] = [];
  for (const ref of input.regions) {
    const b = bindings.get(`${ref.slug}:${ref.source}`);
    const tpl = templates.get(ref.tplHash);
    const waiting =
      b === undefined
        ? `plugin "${ref.slug}" does not run, or no longer offers "${ref.source}" with regions`
        : tpl === undefined
          ? "the live build stored no template for this region"
          : tpl.plugin_id !== b.pluginId || tpl.source !== ref.source
            ? "the stored template belongs to another source"
            : tpl.source_digest !== b.digest
              ? `the plugin's declaration of "${ref.source}" changed since the live build`
              : null;
    if (waiting !== null || b === undefined || tpl === undefined) {
      out.push({ ...ref, text: null, waiting: waiting ?? "not renderable" });
      continue;
    }
    renderable.push({ ref, tpl, b });
  }
  if (renderable.length === 0) return out;

  const uses = [...new Map(renderable.map((r) => [r.b.source.name, r.b])).values()].map((b) =>
    declaredSourceUse(b, null),
  );
  const read = await readDeclaredSources(tx, {
    pageIds: [...new Set(renderable.map((r) => r.ref.pageId))],
    uses,
    view: { kind: "live" },
    pageUrls: async (ids) =>
      new Map(
        ids.flatMap((id) => {
          const path = input.pagePaths[id];
          return path === undefined ? [] : [[id, pageHrefForStyle(path, input.pageUrlStyle)]];
        }),
      ),
  });
  for (const { ref, tpl } of renderable) {
    const r = renderSourceRegion({
      template: tpl.template,
      source: ref.source,
      entries: read.entries.get(ref.pageId)?.[ref.source] ?? [],
      pageId: ref.pageId,
      siteLanguage: tpl.site_language,
    });
    if (r.missing.length > 0) {
      out.push({ ...ref, text: null, waiting: `the render recorded ${r.missing.join(", ")}` });
      continue;
    }
    out.push({ ...ref, text: wrapSourceRegion(ref, r.html), waiting: null });
  }
  return out;
}

/** {@link PAGE_DATA_RENDER_OP}: registered with the preview op (`registerPageDataOps`). */
export const renderRegionsOp = defineOperation({
  name: PAGE_DATA_RENDER_OP,
  readScope: "request",
  // Why human-only: a step of the plugin-data build (system actor); it
  // renders, it writes nothing.
  actorScope: ["system"],
  database: "cms_admin",
  input: renderRegionsInput,
  output: z.object({ regions: z.array(renderedRegion) }),
  handler: async (_ctx, input, tx) => ok({ regions: await renderLiveRegions(tx, input) }),
});
