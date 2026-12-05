// SPDX-License-Identifier: MPL-2.0

/**
 * Runtime Zod schemas for snapshot `state` payloads, keyed by schemaVersion.
 *
 * Why we need them: revert ops cast `row.state` from JSONB to a TypeScript
 * interface — that cast is not enforced at runtime. If a future migration
 * evolves the state shape (a new field, a renamed key) and an old snapshot
 * is reverted, the revert SQL would silently splat `undefined` into the
 * live row and corrupt it. Closes the snapshot ↔ live-row boundary,
 * which was the only validator gap left after CLAUDE.md §4.
 *
 * P4 ships only schemaVersion 1 for every entity kind. When a shape
 * changes, add the new entry to the matching map and write a small
 * `upgrade` function that takes the old shape and returns the new one;
 * `parseAndUpgrade*State` calls it transparently so revert ops always see
 * the latest shape.
 */

import {
  CHANGEFREQ_VALUES,
  completeSeoOrigins,
  listItemInputSchema,
  listTypeDefSchema,
  MAX_IMAGE_PREVIEW_VALUES,
  moduleKindSchema,
  pageTypeDefSchema,
  STATIC_FILE_CONTENT_TYPES,
  seoOriginsSchema,
} from "@caelo-cms/shared";
import { z } from "zod";
import type {
  ListState,
  ListTypeState,
  ModuleState,
  PageLayoutState,
  PageSeoState,
  PageState,
  PageTypeState,
  StaticFileState,
  TemplateState,
} from "./state.js";

const moduleStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    slug: z.string(),
    displayName: z.string(),
    /** #1746 — absent on snapshots written before it (see ModuleState). */
    description: z.string().optional(),
    kind: moduleKindSchema.optional(),
    /** v0.12.3 (issue #106) — stable module `type`. Defaults to "" for
     *  snapshots written before 0103; `parseAndUpgradeModuleState`
     *  fills it from `slug` when empty (matching the 0103 backfill). */
    type: z.string().default(""),
    html: z.string(),
    css: z.string(),
    js: z.string(),
    /** v0.4.0 — field schema captured for restore. Defaults to [] for
     *  snapshots written pre-v0.4.0 (post-truncate-only install — should
     *  not happen in practice but safer than rejecting on parse). */
    fields: z.array(z.unknown()).default([]),
    deletedAt: z.string().nullable(),
    /** Epic #1893 — absent on snapshots written before it (see ModuleState). */
    origin: z
      .object({
        pluginId: z.string().uuid(),
        template: z.string(),
        version: z.string(),
        digest: z.string(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

const templateStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    slug: z.string(),
    displayName: z.string(),
    html: z.string(),
    css: z.string(),
    deletedAt: z.string().nullable(),
    blocks: z.array(
      z
        .object({
          name: z.string(),
          displayName: z.string(),
          position: z.number().int(),
        })
        .strict(),
    ),
  })
  .strict();

/**
 * #1752 — the head fields a page SEO state written before migration 0894
 * does not carry, at the values a row without them holds (the column
 * defaults). Such a state is exactly the SEO its page had then: no own SEO
 * title or Open Graph texts, no robots directive but `noindex`. The parse
 * below adds them (input normalisation of an older encoding, like the
 * `locale` key of #384), so a merge or revert of it writes a complete row.
 */
export const PAGE_SEO_HEAD_COLUMN_DEFAULTS = Object.freeze({
  seoTitle: "",
  ogTitle: "",
  ogDescription: "",
  nofollow: false,
  noarchive: false,
  nosnippet: false,
  noimageindex: false,
  maxSnippet: null,
  maxImagePreview: "large",
  maxVideoPreview: null,
  nosnippetContent: [] as readonly string[],
  origins: {},
} as const);

const pageSeoStateV1 = z
  .preprocess(
    (raw) =>
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? { ...PAGE_SEO_HEAD_COLUMN_DEFAULTS, ...(raw as Record<string, unknown>) }
        : raw,
    z
      .object({
        seoTitle: z.string(),
        metaDescription: z.string(),
        ogTitle: z.string(),
        ogDescription: z.string(),
        ogImageAssetId: z.string().uuid().nullable(),
        canonicalUrl: z.string().nullable(),
        noindex: z.boolean(),
        nofollow: z.boolean(),
        noarchive: z.boolean(),
        nosnippet: z.boolean(),
        noimageindex: z.boolean(),
        maxSnippet: z.number().int().min(-1).nullable(),
        maxImagePreview: z.enum(MAX_IMAGE_PREVIEW_VALUES),
        maxVideoPreview: z.number().int().min(-1).nullable(),
        nosnippetContent: z.array(z.string().uuid()),
        origins: seoOriginsSchema,
        changefreq: z.enum(CHANGEFREQ_VALUES),
        priority: z.number().min(0).max(1),
        autofilledAt: z.string().nullable(),
        optimizedAt: z.string().nullable(),
      })
      .strict(),
  )
  // A text without a recorded origin gets 0894's backfill rule (seo-head.ts).
  .transform((s) => ({ ...s, origins: completeSeoOrigins(s) }));

const pageStateV1 = z.preprocess(
  // #384 — pre-cut snapshot rows carry a `locale` key; strip it at the
  // boundary (input normalisation of a legacy encoding, not a fallback)
  // so strict() keeps rejecting genuinely unknown keys.
  (raw) => {
    if (raw && typeof raw === "object" && "locale" in raw) {
      const { locale: _legacy, ...rest } = raw as Record<string, unknown>;
      return rest;
    }
    return raw;
  },
  z
    .object({
      schemaVersion: z.literal(1),
      slug: z.string(),
      title: z.string(),
      // #1142 — migration 0358 backfilled every older snapshot from `title`.
      shortTitle: z.string(),
      templateId: z.string().uuid(),
      status: z.enum(["draft", "published"]),
      version: z.number().int().nonnegative(),
      deletedAt: z.string().nullable(),
      // 0263 — absent on snapshots written before nested pages existed;
      // see PageState.parentPageId for how writers treat that.
      parentPageId: z.string().uuid().nullable().optional(),
      pendingRedirects: z.literal("skip").optional(),
      // Epic #1107 — migration 0351 backfilled every snapshot whose
      // template still exists; one without is refused here, loudly.
      pageTypeId: z.string().uuid(),
      // #1276 — migration 0443 backfilled every snapshot carrying pageTypeId.
      pageTypeConfirmed: z.boolean(),
      properties: z.record(z.string(), z.unknown()),
      terms: z.array(z.string()),
      // #1156 — absent when the snapshot did not write SEO; see
      // PageState.seo for how writers treat that.
      seo: pageSeoStateV1.optional(),
    })
    .strict(),
);

const pageLayoutStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    blocks: z.array(
      z
        .object({
          blockName: z.string(),
          moduleIds: z.array(z.string().uuid()),
          // v0.12.0 — per-placement binding metadata (moduleId,
          // contentInstanceId, syncMode). Producers always write it
          // post-v0.12; pre-v0.12 snapshots leave it undefined and the
          // merge / revert paths fall back to minting fresh unsynced
          // content_instances per moduleId.
          placements: z
            .array(
              z
                .object({
                  moduleId: z.string().uuid(),
                  contentInstanceId: z.string().uuid(),
                  syncMode: z.enum(["synced", "unsynced"]),
                })
                .strict(),
            )
            .optional(),
        })
        .strict(),
    ),
  })
  .strict();

const listTypeStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    slug: z.string(),
    definition: listTypeDefSchema,
    version: z.number().int().positive(),
    deletedAt: z.string().nullable(),
  })
  .strict();

const listStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    slug: z.string(),
    name: z.string(),
    purpose: z.string(),
    listTypeId: z.string().uuid(),
    items: z.array(listItemInputSchema),
    version: z.number().int().positive(),
    deletedAt: z.string().nullable(),
  })
  .strict();

const pageTypeStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    slug: z.string(),
    definition: pageTypeDefSchema,
    version: z.number().int().positive(),
    deletedAt: z.string().nullable(),
  })
  .strict();

export class SnapshotSchemaError extends Error {
  readonly kind: "SnapshotSchemaError" = "SnapshotSchemaError";
  constructor(
    readonly entity:
      | "module"
      | "template"
      | "page"
      | "pageLayout"
      | "listType"
      | "staticFile"
      | "list"
      | "pageType",
    readonly version: unknown,
    readonly issues: unknown,
  ) {
    super(
      `snapshot ${entity} state failed schema check (version=${String(version)}): ${JSON.stringify(issues)}`,
    );
  }
}

function pickVersion(raw: unknown): number | "unknown" {
  if (raw && typeof raw === "object" && "schemaVersion" in raw) {
    const v = (raw as { schemaVersion: unknown }).schemaVersion;
    return typeof v === "number" ? v : "unknown";
  }
  return "unknown";
}

export function parseAndUpgradeModuleState(raw: unknown): ModuleState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = moduleStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("module", v, r.error.issues);
    // v0.12.3 — a pre-0103 snapshot has no `type`; fall back to `slug`
    // so revert restores the column the same way the migration backfilled
    // the live rows (type = slug), never NULL.
    return r.data.type === "" ? { ...r.data, type: r.data.slug } : r.data;
  }
  throw new SnapshotSchemaError("module", v, "no upgrade path from this version");
}

export function parseAndUpgradeTemplateState(raw: unknown): TemplateState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = templateStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("template", v, r.error.issues);
    return r.data;
  }
  throw new SnapshotSchemaError("template", v, "no upgrade path from this version");
}

/**
 * #1752 — a page snapshot's `seo` as the current shape: a reader that takes
 * a pending page state without parsing the whole of it (the SEO write path
 * builds on `loadPageStateWithBranchOverlay`'s raw state) parses its SEO
 * here, so an older state never reaches a write without the head fields.
 */
export function parsePageSeoState(raw: unknown): PageSeoState {
  const r = pageSeoStateV1.safeParse(raw);
  if (!r.success) throw new SnapshotSchemaError("page", 1, r.error.issues);
  return r.data;
}

export function parseAndUpgradePageState(raw: unknown): PageState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = pageStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("page", v, r.error.issues);
    return r.data;
  }
  throw new SnapshotSchemaError("page", v, "no upgrade path from this version");
}

export function parseAndUpgradePageLayoutState(raw: unknown): PageLayoutState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = pageLayoutStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("pageLayout", v, r.error.issues);
    return r.data;
  }
  throw new SnapshotSchemaError("pageLayout", v, "no upgrade path from this version");
}

const staticFileStateV1 = z
  .object({
    schemaVersion: z.literal(1),
    path: z.string().min(2),
    contentType: z.enum(STATIC_FILE_CONTENT_TYPES),
    body: z.string(),
    purpose: z.string(),
    version: z.number().int().positive(),
    deletedAt: z.string().nullable(),
  })
  .strict();

/** Issue #1461 — validate a static file snapshot state at the snapshot ↔ live-row boundary. */
export function parseAndUpgradeStaticFileState(raw: unknown): StaticFileState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = staticFileStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("staticFile", v, r.error.issues);
    return r.data;
  }
  throw new SnapshotSchemaError("staticFile", v, "no upgrade path from this version");
}

/** Epic #1107 — validate a list type snapshot state at the snapshot ↔ live-row boundary. */
export function parseAndUpgradeListTypeState(raw: unknown): ListTypeState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = listTypeStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("listType", v, r.error.issues);
    return r.data;
  }
  throw new SnapshotSchemaError("listType", v, "no upgrade path from this version");
}

/** Epic #1107 — validate a list snapshot state. Entry ids are always present in stored states. */
export function parseAndUpgradeListState(raw: unknown): ListState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = listStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("list", v, r.error.issues);
    return r.data as ListState;
  }
  throw new SnapshotSchemaError("list", v, "no upgrade path from this version");
}

/** Epic #1107 — validate a page type snapshot state. */
export function parseAndUpgradePageTypeState(raw: unknown): PageTypeState {
  const v = pickVersion(raw);
  if (v === 1) {
    const r = pageTypeStateV1.safeParse(raw);
    if (!r.success) throw new SnapshotSchemaError("pageType", v, r.error.issues);
    return r.data;
  }
  throw new SnapshotSchemaError("pageType", v, "no upgrade path from this version");
}
