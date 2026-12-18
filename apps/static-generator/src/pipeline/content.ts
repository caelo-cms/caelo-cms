// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — content objects
 * (`docs/dev/stage-pipeline.md`, section 6).
 *
 * The coordinator reads a chunk's content from Postgres once and writes it
 * as a content object. The object holds only what a page's own rows say:
 * its `pages` and `pages_seo` columns, its placements with their values,
 * and the content instances those list in their stored values. So it holds
 * for a page exactly as long as none of the page's own rows changed, and a
 * later Stage renders the page from the kept object instead of reading
 * Postgres again.
 *
 * What a render needs beyond a page's own rows is never in the object: the
 * page's row as it is now travels in the chunk's head, the page type's SEO
 * and the instances a module's field default lists come from the bundle,
 * and so does every module's code.
 */

import { collectNestedRefs } from "@caelo-cms/shared";
import type { ChunkContent, ContentPage } from "./content-format.js";
import { type ChunkHead, type ChunkInput, PIPELINE_FORMAT } from "./formats.js";

/**
 * The code of the content read: the SHA-256 of the files that decide what
 * a content object holds (`content-code.test.ts` computes it and fails
 * until this is the computed value). A kept object written by another code
 * is not used: the page is read again.
 */
export const CONTENT_READ_CODE = "aaee47a3ca651f1353b656d53fc700122a561d339c1a3ade3ca1636ff579d24f";

/**
 * The content instances a page holds by the site's own structure: the ones
 * placed on it and the ones those list in their stored values, at any
 * depth, whether the listed row exists or not. Who reads such an instance
 * is in the site's data (`page_modules`, `content_instance_refs`), so the
 * record stores no read key for it and finds the page there when the
 * instance changes (`admin-core` `stage/pipeline/record.ts`).
 *
 * An instance a page reaches another way (a module field's default, a
 * shared list's entry, the layout's chrome) is not among them: no row of
 * the page says so.
 */
export function heldInstancesOf(
  page: Pick<ContentPage, "placements">,
  instances: ChunkContent["instances"],
): Set<string> {
  const held = new Set<string>();
  let frontier: (Readonly<Record<string, unknown>> | null)[] = [];
  for (const placed of page.placements) {
    held.add(placed.i);
    frontier.push(placed.v);
  }
  while (frontier.length > 0) {
    const next: (Readonly<Record<string, unknown>> | null)[] = [];
    for (const values of frontier) {
      if (values === null) continue;
      for (const ref of collectNestedRefs(values)) {
        if (held.has(ref.contentInstanceId)) continue;
        held.add(ref.contentInstanceId);
        next.push(instances[ref.contentInstanceId]?.v ?? null);
      }
    }
    frontier = next;
  }
  return held;
}

/** What a page type adds to a page's SEO row. */
export interface PageTypeSeo {
  /** `page_types.definition->'seo'`. */
  readonly seo: unknown;
  /** `page_types.updated_at`, in milliseconds. */
  readonly updatedAt: number;
}

/** The fields of the SEO pass's row that follow the page type, not the page. */
const TYPE_FIELDS = ["type_seo", "own_rows_at"] as const;

/**
 * A page's SEO row as a content object keeps it: `row` without what the
 * page type adds.
 *
 * @param row `readSeoBundleRows`' row, with `page_rows_at`.
 */
export function contentSeoOf(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const field of TYPE_FIELDS) delete out[field];
  return out;
}

const millis = (value: unknown): number => new Date(value as string | Date).getTime();

/**
 * The input of a chunk's render: the head's pages with their own rows from
 * the content object.
 *
 * @param pageTypes the bundle's page types: each page's SEO row gets its
 *   type's SEO and the later of its own rows' date and the type's.
 * @throws when the content object does not hold a page the head names, or
 *   was written by another code.
 */
export function chunkInputOf(
  head: ChunkHead,
  content: ChunkContent,
  pageTypes: ReadonlyMap<string, PageTypeSeo>,
): ChunkInput {
  if (content.code !== CONTENT_READ_CODE) {
    throw new Error(
      `the content of chunk ${head.chunk} was read by another release's code (${content.code.slice(0, 12)}, this shard reads ${CONTENT_READ_CODE.slice(0, 12)}): the coordinator must read it again (a Caelo bug)`,
    );
  }
  return {
    v: PIPELINE_FORMAT,
    runId: head.runId,
    chunk: head.chunk,
    reuse: head.reuse,
    modules: head.modules,
    gone: head.gone,
    instances: content.instances,
    pages: head.pages.map((page) => {
      const own: ContentPage | undefined = content.pages[page.id];
      if (own === undefined) {
        throw new Error(
          `the content object of chunk ${head.chunk} does not hold page ${page.id} (a Caelo bug)`,
        );
      }
      const typeId = String(own.seo.page_type_id);
      const type = pageTypes.get(typeId);
      if (type === undefined) {
        throw new Error(
          `page ${page.id} is of page type ${typeId}, which the bundle does not hold (a Caelo bug)`,
        );
      }
      return {
        ...page,
        seo: {
          ...own.seo,
          type_seo: type.seo,
          own_rows_at: new Date(
            Math.max(millis(own.seo.page_rows_at), type.updatedAt),
          ).toISOString(),
        },
        placements: own.placements,
      };
    }),
  };
}
