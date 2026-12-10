// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — a page's face: everything another page's
 * render can read about it.
 *
 * Pages show each other: a link renders the target's path (or, for a
 * draft, its URL and an "unpublished" warning), a breadcrumb the
 * ancestors' short titles, a page query its hits' titles, summaries, dates,
 * terms and properties, `{{page.updated_at}}` the live date, a language
 * switcher the group's members. A reader records `entry:<id>` for each page
 * it looked at and a page set for each scan (`reads.ts`, `page-set.ts`).
 *
 * The planner learns which faces changed by comparing every page's face
 * digest with the one the last build recorded, not from the change journal:
 * some of a face is not a stored column at all (a never-published page's
 * first publication is derived, #1954: its last content change, never
 * later than the run's start; the live date comes from the live record),
 * and an update that only moves `updated_at` leaves no journal row, yet a
 * query's order reads it.
 * The comparison costs one read of the faces the build loads anyway.
 */

import { createHash } from "node:crypto";
import { type StoredSetFace, storedSetFace } from "@caelo-cms/shared";

/** Everything another page's render can read about one page. */
export interface PageFace {
  /** Published in the build: queries return it, links resolve to it. */
  readonly inBuild: boolean;
  /** `pages.status` (a link to a draft renders as unpublished). */
  readonly status: string;
  readonly path: string;
  readonly title: string;
  readonly shortTitle: string;
  readonly parentId: string | null;
  readonly pageTypeSlug: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly terms: readonly string[];
  /** As the build's list data has it (#1954: `notLiveDate` for a page it ships first). */
  readonly firstPublishedAt: string | null;
  readonly updatedAt: string;
  readonly summary: string | null;
  readonly image: string | null;
  /** Its `link-resolve` language and group. */
  readonly variant: string | null;
  readonly group: string | null;
  /** `pages_seo.canonical_url`: part of its public URL (breadcrumb JSON-LD). */
  readonly canonical: string | null;
  /**
   * #1880 — `pages_seo.noindex`: a language version's hreflang names the
   * other versions only while they are indexable (international-site's
   * `pages.list_statuses` read, which its declaration follows by face).
   */
  readonly noindex: boolean;
  /** What the live record holds for it (its live date shows on other pages); null: never live. */
  readonly live: unknown;
}

/** `value` as JSON with object keys sorted, so equal values serialise equal. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The digest of a face the record keeps and compares. */
export function faceDigest(face: PageFace): string {
  return createHash("sha256").update(stableJson(face)).digest("base64url").slice(0, 32);
}

/** What a link renders of a page: the part of its face `target:` keys read. */
export function linkDigestOf(face: PageFace): string {
  return createHash("sha256")
    .update(stableJson([face.inBuild, face.status, face.path, face.variant, face.group]))
    .digest("base64url")
    .slice(0, 32);
}

/** The part of a face page sets read (stored for the planner's "did it leave the set?"). */
export function setFaceOf(face: PageFace): StoredSetFace {
  return storedSetFace({
    inBuild: face.inBuild,
    variant: face.variant,
    group: face.group,
    path: face.path,
    pageTypeSlug: face.pageTypeSlug,
    parentId: face.parentId,
    terms: face.terms,
    properties: face.properties,
  });
}
