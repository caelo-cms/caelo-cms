// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the coordinator's content read of one
 * chunk (`docs/dev/stage-pipeline.md`, section 6): the chunk's pages' own
 * rows as a content object (`content.ts`): their SEO rows, their placements
 * with the content values inline, and the content instances those list in
 * their stored values, at any depth.
 *
 * The statements are the generator's own per-batch reads (page-batch.ts,
 * nested-modules-pass.ts, seo-pass.ts): placements in one statement, the
 * nested instances in one per level of nesting, the SEO rows in one. The
 * instances a module's field default lists are not read here: no row of
 * the page names them, so they travel in the bundle (site-inputs.ts).
 *
 * A module whose row moved since the bundle was read travels with the
 * chunk's head at the version its placements were read with, so code and
 * values are of one moment (module-definitions.ts), as in a build that
 * reads for itself.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import type { ModuleDefinition, ModuleDefinitions } from "../module-definitions.js";
import { loadNestedModules } from "../nested-modules-pass.js";
import { type PageRow, parseContentValues } from "../page-batch.js";
import { readSeoBundleRows } from "../seo-rows.js";
import { CONTENT_READ_CODE, contentSeoOf } from "./content.js";
import {
  type ChunkContent,
  type ChunkInstance,
  type ChunkPlacement,
  CONTENT_FORMAT,
  type ContentPage,
} from "./content-format.js";
import { CHUNK_PAGES, type ChunkHead, type ModuleDefinitionRow } from "./formats.js";
import { moduleRowOf } from "./site-inputs.js";

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

/** How often the placements are read again while a module moves between two reads. */
const PLACEMENT_READS = 3;

/** One placement as {@link readOwnPlacements} reads it. */
interface OwnPlacement {
  page_id: string;
  block_name: string;
  position: number;
  module_id: string;
  content_values: string | null;
  content_updated_at: string | Date;
  content_instance_id: string;
  sync_mode: "synced" | "unsynced";
  nosnippet: boolean;
}

/**
 * Every placement of `pageIds` with its content values, and the
 * definitions of their modules at the versions the same statement saw.
 *
 * Unlike the generator's read (`page-batch.ts` `readPlacements`) it keeps
 * a placement whose module is deleted or lives on a chat branch: whether a
 * placement renders then follows from the module's row, not from the
 * page's, and a content object holds only what the page's own rows say.
 * The render leaves such a placement out (`render-chunk.ts`), as the
 * generator's join does.
 *
 * @returns `unplaced`: the placed modules that are no main-line module.
 */
async function readOwnPlacements(
  tx: TransactionRunner,
  pageIds: readonly string[],
  modules: ModuleDefinitions,
): Promise<{
  placed: OwnPlacement[];
  definitions: ReadonlyMap<string, ModuleDefinition>;
  unplaced: string[];
}> {
  for (let attempt = 1; ; attempt += 1) {
    const placed = (await tx.execute(sql`
      SELECT pm.page_id::text AS page_id, pm.block_name, pm.position,
             pm.module_id::text AS module_id,
             m.xmin::text AS module_version,
             ci.values::text AS content_values,
             ci.updated_at AS content_updated_at,
             pm.content_instance_id::text AS content_instance_id,
             pm.sync_mode
      FROM (
        SELECT o.page_id, o.block_name, o.position, o.module_id, o.content_instance_id,
               o.sync_mode
        FROM page_modules o
        WHERE o.page_id = ANY(${uuidArray(pageIds)})
        ORDER BY o.page_id, o.block_name ASC, o.position ASC
        OFFSET 0
      ) pm
        LEFT JOIN modules m ON m.id = pm.module_id
          AND m.deleted_at IS NULL AND m.chat_branch_id IS NULL
        JOIN content_instances ci ON ci.id = pm.content_instance_id
      ORDER BY pm.page_id, pm.block_name ASC, pm.position ASC
    `)) as unknown as (Omit<OwnPlacement, "nosnippet"> & { module_version: string | null })[];
    // #1752 — the contents a page keeps out of snippets, per page.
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
    const seen = new Map<string, string>();
    const unplaced = new Set<string>();
    for (const r of placed) {
      if (r.module_version === null) unplaced.add(r.module_id);
      else seen.set(r.module_id, r.module_version);
    }
    const { definitions, moved } = await modules.atVersions(tx, seen);
    if (moved.length === 0) {
      return {
        placed: placed.map(({ module_version: _version, ...r }) => ({
          ...r,
          nosnippet: withheld.get(r.page_id)?.has(r.content_instance_id) === true,
        })),
        definitions,
        unplaced: [...unplaced],
      };
    }
    if (attempt === PLACEMENT_READS) {
      throw new Error(
        `static-generator: module(s) ${moved.join(", ")} changed between two reads of the same pages ${PLACEMENT_READS} times in a row, so their code and their pages' content could not be read from one moment. Something is still writing them; Stage again once it has finished.`,
      );
    }
  }
}

/** What the content read of one chunk answers. */
export interface ChunkContentRead {
  /** The pages' own rows, to keep ({@link ChunkContent}). */
  readonly content: ChunkContent;
  /** The module definitions the content was read with that the bundle holds otherwise. */
  readonly modules: readonly ModuleDefinitionRow[];
  /** Modules the pages name that are gone since the bundle was read. */
  readonly gone: readonly string[];
}

/**
 * Read the content of one chunk.
 *
 * @param args.pages the chunk's pages (the plan's).
 * @param args.modules the coordinator's module definitions, holding what the
 *   bundle shipped: a module is read again only when its row moved.
 * @param args.bundleVersions per module id, the version the bundle carries.
 */
export async function readChunkContent(
  tx: TransactionRunner,
  args: {
    readonly pages: readonly PageRow[];
    readonly modules: ModuleDefinitions;
    readonly bundleVersions: ReadonlyMap<string, string>;
  },
): Promise<ChunkContentRead> {
  if (args.pages.length === 0 || args.pages.length > CHUNK_PAGES) {
    throw new Error(
      `a chunk holds 1 to ${CHUNK_PAGES} pages, this one was planned with ${args.pages.length}`,
    );
  }
  const ids = args.pages.map((p) => p.page_id);
  const { placed, definitions, unplaced } = await readOwnPlacements(tx, ids, args.modules);
  const seoRows = new Map((await readSeoBundleRows(tx, ids)).map((r) => [r.page_id, r]));

  // What travels with the chunk because the bundle holds another version.
  const overrides = new Map<string, ModuleDefinitionRow>();
  const note = (def: ModuleDefinition): void => {
    if (args.bundleVersions.get(def.moduleId) !== def.version)
      overrides.set(def.moduleId, moduleRowOf(def));
  };
  for (const def of definitions.values()) note(def);

  const placementsOf = new Map<string, ChunkPlacement[]>();
  const placedValues: Record<string, unknown>[] = [];
  for (const r of placed) {
    const values = parseContentValues(r.content_values);
    if (values) placedValues.push(values);
    const list = placementsOf.get(r.page_id) ?? [];
    list.push({
      b: r.block_name,
      p: r.position,
      m: r.module_id,
      i: r.content_instance_id,
      u: iso(r.content_updated_at),
      s: r.sync_mode,
      n: r.nosnippet === true,
      v: values ?? null,
    });
    placementsOf.set(r.page_id, list);
  }

  // The instances the placements list in their stored values, a statement
  // per level. No field defaults: what a default lists is the bundle's.
  const nested = await loadNestedModules(
    tx,
    args.modules,
    placedValues.map((contentValues) => ({ fields: [], contentValues })),
  );
  const instances: Record<string, ChunkInstance> = {};
  for (const id of [...nested.contentInstanceIds].sort()) {
    const instance = nested.getContentInstance(id);
    const at = nested.contentTimes.get(`instance:${id}`);
    if (instance === null || at === undefined) continue;
    instances[id] = { m: instance.moduleId, u: new Date(at).toISOString(), v: instance.values };
  }
  const read = nested.read;
  if (read === undefined) throw new Error("the nested-module load did not say what it read");
  for (const def of read.definitions.values()) note(def);
  // A module the bundle holds that is no main-line module any more: named
  // by a nested reference, or placed.
  const gone = [
    ...new Set([...[...read.modulesAsked].filter((id) => !read.definitions.has(id)), ...unplaced]),
  ]
    .filter((id) => args.bundleVersions.has(id))
    .sort();

  const pages: Record<string, ContentPage> = {};
  for (const p of args.pages) {
    const seo = seoRows.get(p.page_id);
    if (seo === undefined) {
      throw new Error(
        `page ${p.page_id} was planned for a chunk and is gone from the main line; Stage again`,
      );
    }
    pages[p.page_id] = {
      seo: contentSeoOf(seo as unknown as Record<string, unknown>),
      placements: placementsOf.get(p.page_id) ?? [],
    };
  }

  return {
    content: { v: CONTENT_FORMAT, code: CONTENT_READ_CODE, pages, instances },
    modules: [...overrides.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    gone,
  };
}

/** A page's row as a chunk's head carries it. */
export function headPageOf(p: PageRow): ChunkHead["pages"][number] {
  return {
    id: p.page_id,
    slug: p.slug,
    path: p.current_path,
    title: p.title,
    status: p.status,
    templateId: p.template_id,
    layoutId: p.layout_id,
  };
}
