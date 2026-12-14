// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the coordinator's content read of one
 * chunk (`docs/dev/stage-pipeline.md`, section 6): the chunk's pages with
 * their SEO rows, their placements with the content values inline, and the
 * content instances those nest, at any depth.
 *
 * The statements are the generator's own per-batch reads (page-batch.ts,
 * nested-modules-pass.ts, seo-pass.ts): placements in one statement, the
 * nested instances in one per level of nesting, the SEO rows in one. A
 * module whose row moved since the bundle was read travels with the chunk
 * at the version its placements were read with, so code and values are of
 * one moment (module-definitions.ts), as in a build that reads for itself.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import type { ModuleDefinition, ModuleDefinitions } from "../module-definitions.js";
import { loadNestedModules } from "../nested-modules-pass.js";
import { type PageRow, parseContentValues, readPlacements } from "../page-batch.js";
import { readSeoBundleRows } from "../seo-pass.js";
import {
  CHUNK_PAGES,
  type ChunkInput,
  type ChunkInstance,
  type ChunkPage,
  type ChunkPlacement,
  type ModuleDefinitionRow,
  PIPELINE_FORMAT,
} from "./formats.js";
import { moduleRowOf } from "./site-inputs.js";

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

/**
 * Read the input of one chunk.
 *
 * @param args.pages the chunk's pages, in page-id order (the plan's).
 * @param args.modules the coordinator's module definitions, holding what the
 *   bundle shipped: a module is read again only when its row moved.
 * @param args.bundleVersions per module id, the version the bundle carries.
 */
export async function readChunkInput(
  tx: TransactionRunner,
  args: {
    readonly runId: string;
    readonly chunk: number;
    readonly pages: readonly PageRow[];
    readonly modules: ModuleDefinitions;
    readonly bundleVersions: ReadonlyMap<string, string>;
  },
): Promise<ChunkInput> {
  if (args.pages.length === 0 || args.pages.length > CHUNK_PAGES) {
    throw new Error(
      `a chunk holds 1 to ${CHUNK_PAGES} pages, chunk ${args.chunk} was planned with ${args.pages.length}`,
    );
  }
  const ids = args.pages.map((p) => p.page_id);
  const placed = await readPlacements(tx, ids, args.modules);
  const seoRows = new Map((await readSeoBundleRows(tx, ids)).map((r) => [r.page_id, r]));

  // What travels with the chunk because the bundle holds another version.
  const overrides = new Map<string, ModuleDefinitionRow>();
  const note = (def: ModuleDefinition): void => {
    if (args.bundleVersions.get(def.moduleId) !== def.version)
      overrides.set(def.moduleId, moduleRowOf(def));
  };

  const placementsOf = new Map<string, ChunkPlacement[]>();
  const placedValues: {
    fields: ModuleDefinition["fields"];
    contentValues?: Record<string, unknown>;
  }[] = [];
  for (const r of placed) {
    note(r.module);
    const values = parseContentValues(r.content_values);
    placedValues.push({ fields: r.module.fields, ...(values ? { contentValues: values } : {}) });
    const list = placementsOf.get(r.page_id) ?? [];
    list.push({
      b: r.block_name,
      p: r.position,
      m: r.module_id,
      mv: r.module.version,
      i: r.content_instance_id,
      u: iso(r.content_updated_at),
      s: r.sync_mode,
      n: r.nosnippet === true,
      v: values ?? null,
    });
    placementsOf.set(r.page_id, list);
  }

  // The instances the placements nest, a statement per level.
  const nested = await loadNestedModules(
    tx,
    args.modules,
    placedValues.map((p) => ({ fields: p.fields ?? [], contentValues: p.contentValues ?? {} })),
  );
  const instances: Record<string, ChunkInstance> = {};
  for (const id of nested.contentInstanceIds) {
    const instance = nested.getContentInstance(id);
    const at = nested.contentTimes.get(`instance:${id}`);
    if (instance === null || at === undefined) continue;
    instances[id] = { m: instance.moduleId, u: new Date(at).toISOString(), v: instance.values };
  }
  const read = nested.read;
  if (read === undefined) throw new Error("the nested-module load did not say what it read");
  for (const def of read.definitions.values()) note(def);
  const gone = [...read.modulesAsked]
    .filter((id) => !read.definitions.has(id) && args.bundleVersions.has(id))
    .sort();

  const pages: ChunkPage[] = args.pages.map((p) => {
    const seo = seoRows.get(p.page_id);
    if (seo === undefined) {
      throw new Error(
        `page ${p.page_id} was planned for chunk ${args.chunk} and is gone from the main line; Stage again`,
      );
    }
    return {
      id: p.page_id,
      slug: p.slug,
      path: p.current_path,
      title: p.title,
      status: p.status,
      templateId: p.template_id,
      layoutId: p.layout_id,
      seo: seo as unknown as Record<string, unknown>,
      placements: placementsOf.get(p.page_id) ?? [],
    };
  });

  return {
    v: PIPELINE_FORMAT,
    runId: args.runId,
    chunk: args.chunk,
    modules: [...overrides.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    gone,
    instances,
    pages,
  };
}
