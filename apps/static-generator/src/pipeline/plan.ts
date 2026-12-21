// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what the coordinator plans a Stage
 * from, worked out of the run's bundle: every page's face, the site key,
 * and the planner's view of the site as it is now.
 *
 * The planner is the build record's own (`build-record/plan.ts`,
 * `docs/dev/build-record.md`): the pipeline changes where the record is
 * kept, not which pages a change reaches.
 */

import { createHash } from "node:crypto";
import { sortsBefore } from "@caelo-cms/shared";
import {
  faceDigest,
  linkDigestOf,
  type PageFace,
  setFaceOf,
  stableJson,
} from "../build-record/faces.js";
import type { PlanNow } from "../build-record/plan.js";
import { type SiteKey, siteKeyOf } from "../build-record/site-key.js";
import { consumersFingerprint } from "./consumers.js";
import type { SiteContext } from "./site-context.js";
import type { SiteInputs } from "./site-inputs.js";

/**
 * The version of the pipeline's record: raise it when what the record
 * stores of a page, or what a pack index holds, changes its meaning. It is
 * part of the site key, so the next Stage builds every page.
 *
 * 2: the record's facts hold every site-level file of the build (they held
 * the sitemap parts), and the entries object names the build's shared
 * assets: a Stage that starts from the served build removes what is gone.
 *
 * 3: the entries are kept by segment with a summary of every segment
 * (`build-record/segments.ts`), and a segment's summary is what the site
 * files take of a segment the Stage does not read.
 */
export const PIPELINE_RECORD = 3;

/** A page's face with its digests. */
export interface FaceDigests {
  readonly digest: string;
  readonly linkDigest: string;
  readonly face: PageFace;
}

/**
 * Every live main-line page's face (published or not): what other pages
 * read of it.
 *
 * @param only the pages to take, by id (all when absent): a coordinator
 *   keeps the digests and makes the faces again where it writes them.
 */
export function facesOf(
  inputs: SiteInputs,
  only?: (pageId: string) => boolean,
): Map<string, FaceDigests> {
  const out = new Map<string, FaceDigests>();
  for (const p of inputs.pages) {
    if (only !== undefined && !only(p.id)) continue;
    const listed = inputs.host.listData.pages.get(p.id);
    if (!listed) {
      throw new Error(`page ${p.id} is in the bundle's targets but not in its list data`);
    }
    const face: PageFace = {
      inBuild: listed.inBuild,
      status: p.status,
      path: p.path,
      title: listed.title,
      shortTitle: listed.shortTitle,
      parentId: listed.parentId,
      pageTypeSlug: listed.pageTypeSlug,
      properties: listed.properties,
      terms: listed.terms,
      firstPublishedAt: listed.firstPublishedAt,
      updatedAt: listed.updatedAt,
      summary: listed.summary,
      image: listed.image,
      variant: null,
      group: null,
      canonical: p.canonical,
      noindex: p.noindex,
      live: p.live,
    };
    out.set(p.id, { digest: faceDigest(face), linkDigest: linkDigestOf(face), face });
  }
  return out;
}

/**
 * The site key of a pipeline run: the generator's (`site-key.ts`), with no
 * active plugin, and one part more for the pipeline itself (its record's
 * version and its consumers), so a Stage of the generator and a Stage of
 * the pipeline never share a key.
 */
export function pipelineSiteKey(inputs: SiteInputs, ctx: SiteContext): SiteKey {
  const { site } = inputs;
  const base = siteKeyOf({
    target: {
      env: site.target.env,
      pageUrlStyle: site.target.pageUrlStyle,
      baseUrl: site.target.baseUrl,
      robots: site.target.robotsDefault,
    },
    settings: {
      seo: site.seoSettings,
      home: inputs.host.listData.homePageId,
      notFound: site.notFoundPageId,
      language: inputs.host.listData.siteLanguage,
      feedHosts: null,
    },
    theme: { theme: ctx.theme ?? null, fonts: ctx.fonts ?? null },
    plugins: { lists: site.pluginListNames, dormant: site.dormantSources, active: [] },
    media: inputs.host.mediaSettings,
  });
  const digest = (value: unknown): string =>
    createHash("sha256").update(stableJson(value)).digest("base64url").slice(0, 24);
  const parts = {
    ...base.parts,
    pipeline: digest({ record: PIPELINE_RECORD, consumers: consumersFingerprint() }),
  };
  return { key: digest(parts), parts };
}

/** The planner's view of the site now (plan.ts `PlanNow`). */
export function planNowOf(
  inputs: SiteInputs,
  faces: ReadonlyMap<string, FaceDigests>,
  siteKey: SiteKey,
): PlanNow {
  const listData = inputs.host.listData;
  const collator = new Intl.Collator(listData.siteLanguage);
  return {
    siteKey: siteKey.key,
    siteKeyParts: siteKey.parts,
    faces: new Map(
      [...faces].map(([id, f]) => [
        id,
        { digest: f.digest, linkDigest: f.linkDigest, setFace: setFaceOf(f.face) },
      ]),
    ),
    built: inputs.host.pageRows.map((p) => p.page_id),
    keyFacts: {},
    lists: new Map(
      [...listData.lists.values()].map((l) => [l.id, { slug: l.slug, typeSlug: l.typeSlug }]),
    ),
    listTypeSlugs: new Map([...listData.listTypes.values()].map((t) => [t.id, t.def.slug])),
    pageTypeSlugs: new Map([...listData.pageTypes.values()].map((t) => [t.id, t.def.slug])),
    mediaSlugs: new Map(inputs.media.map((m) => [m.id, m.slug])),
    sortsBefore: (window, pageId) => {
      const page = listData.pages.get(pageId);
      return (
        page !== undefined &&
        sortsBefore(window.order as Parameters<typeof sortsBefore>[0], window.last, page, collator)
      );
    },
  };
}
