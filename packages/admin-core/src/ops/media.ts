// SPDX-License-Identifier: MPL-2.0

/**
 * Media library ops (Phase 7).
 *
 * Uploads are orchestrated at the endpoint layer
 * (`apps/admin/src/routes/api/media/upload/+server.ts`):
 *   1. Sniff the MIME, sha-the-blob, dedupe against `media_assets`.
 *   2. Run `runMediaPipeline` from `media/pipeline.ts` to emit variants.
 *   3. `storage.put()` each variant's bytes via the configured adapter.
 *   4. Call `media.upload` op below — DB-only — to insert metadata.
 *
 * Splitting it this way keeps the Query API surface DB-only (no
 * sharp / fs imports leak into the chokepoint) and lets the endpoint
 * handle the multipart parsing.
 *
 * Per CLAUDE.md §2 no-fallbacks: callers see structured errors when
 * data is missing — never a silent fallback. A media reference in
 * module HTML pointing at a deleted asset crashes the renderer
 * loudly per the static-generator media-pass.
 */

import { defineOperation, uuidArray } from "@caelo-cms/query-api";
import {
  err,
  extractMediaRefs,
  mediaDeleteInputSchema,
  mediaListInputSchema,
  mediaRecordUsageInputSchema,
  mediaSetCdnInputSchema,
  mediaSetSourceInputSchema,
  mediaSetVisibilityInputSchema,
  mediaUpdateAltInputSchema,
  mediaUploadInputSchema,
  ok,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import { resolveUniqueMediaSlug } from "../media/slug.js";
import { loadBranchedModuleStates } from "../snapshots/load.js";
import { findContentInstancesContaining } from "./content/content-instance-refs.js";

// ---------------------------------------------------------------------
// Row shapes returned to callers.
// ---------------------------------------------------------------------

const mediaVariantRow = z.object({
  variant: z.string(),
  format: z.string(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  sizeBytes: z.number().int(),
  storageKey: z.string(),
});

const mediaAssetRow = z.object({
  id: z.string(),
  /** Human-meaningful, URL-safe name — the public asset URL segment. */
  slug: z.string(),
  sha256: z.string(),
  originalName: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  alt: z.string(),
  storageKey: z.string(),
  usageCount: z.number().int(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  /** Media provenance (0181) — where the asset came from + its licence. */
  sourceKind: z.enum(["upload", "ai_generated", "imported", "external"]).nullable(),
  sourceDetail: z.string().nullable(),
  license: z.string().nullable(),
  /** #531 — `reference` assets guide generation and never ship on a page. */
  visibility: z.enum(["library", "reference"]),
  variants: z.array(mediaVariantRow),
});

/** #532 — provenance of a generated or edited image. */
const mediaGenerationRow = z.object({
  operation: z.enum(["generate", "edit"]),
  prompt: z.string().nullable(),
  /** Immutable sources: the media id and the exact bytes' sha256. */
  references: z.array(z.object({ id: z.string(), sha256: z.string() }).passthrough()),
  requested: z.record(z.string(), z.unknown()),
  provider: z.string().nullable(),
  model: z.string(),
  createdAt: z.string(),
});

type AssetDbRow = {
  id: string;
  slug: string;
  sha256: string;
  original_name: string;
  mime: string;
  size_bytes: number | bigint | string;
  width: number | null;
  height: number | null;
  alt: string;
  storage_key: string;
  usage_count: number | bigint | string;
  last_used_at: Date | string | null;
  created_at: Date | string;
  source_kind: "upload" | "ai_generated" | "imported" | "external" | null;
  source_detail: string | null;
  license: string | null;
  visibility: "library" | "reference";
};

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));
const num = (v: number | bigint | string): number => Number(v);

function rowToAsset(
  r: AssetDbRow,
  variants: {
    variant: string;
    format: string;
    width: number | null;
    height: number | null;
    size_bytes: number | bigint | string;
    storage_key: string;
  }[],
): z.infer<typeof mediaAssetRow> {
  return {
    id: r.id,
    slug: r.slug,
    sha256: r.sha256,
    originalName: r.original_name,
    mime: r.mime,
    sizeBytes: num(r.size_bytes),
    width: r.width,
    height: r.height,
    alt: r.alt,
    storageKey: r.storage_key,
    usageCount: num(r.usage_count),
    lastUsedAt: r.last_used_at === null ? null : iso(r.last_used_at),
    createdAt: iso(r.created_at),
    sourceKind: r.source_kind,
    sourceDetail: r.source_detail,
    license: r.license,
    visibility: r.visibility,
    variants: variants.map((v) => ({
      variant: v.variant,
      format: v.format,
      width: v.width,
      height: v.height,
      sizeBytes: num(v.size_bytes),
      storageKey: v.storage_key,
    })),
  };
}

// ---------------------------------------------------------------------
// media.upload — DB-only. Endpoint already wrote bytes to storage.
// ---------------------------------------------------------------------

export const mediaUploadOp = defineOperation({
  name: "media.upload",
  readScope: "request",
  // Why human-only: the HTTP upload endpoint writes the bytes, then this row; the AI's media intake
  // (import_media_from_urls, generate_image, edit_image) writes through its own ops.
  // Humans + system. AI uploads live in P11+ (plugin SDK) or the
  // `import-site` skill; the routine surface is human-driven so the
  // audit trail is unambiguous.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: mediaUploadInputSchema,
  output: z.object({ assetId: z.string(), slug: z.string(), deduped: z.boolean() }),
  handler: async (ctx, input, tx) => {
    // Dedupe by content hash. If a row already exists we return its id +
    // slug; the endpoint should NOT have run `storage.put` again (the
    // dedupe check happens before the pipeline).
    const existing = (await tx.execute(sql`
      SELECT id::text AS id, slug FROM media_assets
      WHERE sha256 = ${input.sha256} AND deleted_at IS NULL
      LIMIT 1
    `)) as unknown as { id: string; slug: string }[];
    if (existing[0]) {
      // #1271 — the endpoint stored this upload's variants before the
      // dedupe (same storage keys); the stored digests must describe the
      // bytes now in the store, which a newer encoder may have changed.
      for (const v of input.variants) {
        await tx.execute(sql`
          UPDATE media_variants
          SET content_sha256 = ${v.digest.contentSha256},
              gzip_sha256 = ${v.digest.gzipSha256},
              gzip_size = ${v.digest.gzipSize},
              digest_profile = ${v.digest.profile},
              size_bytes = ${v.sizeBytes}
          WHERE asset_id = ${existing[0].id}::uuid AND storage_key = ${v.storageKey}
        `);
      }
      // Re-uploads of the same content still need an audit trail entry
      // so /settings/audit shows who attempted the upload, even though
      // no new row landed in media_assets.
      await recordAudit(tx, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: "media.upload",
        input: { sha256: input.sha256, mime: input.mime, originalName: input.originalName },
        succeeded: true,
        entityId: existing[0].id,
        resultSummary: "deduped",
      });
      return ok({ assetId: existing[0].id, slug: existing[0].slug, deduped: true });
    }

    // P7 optimization #3 — stamp the active storage provider so we
    // can later migrate / dual-write between adapters and tell at a
    // glance which assets live where.
    const provider = (input as { storageProvider?: string }).storageProvider ?? "local";
    // Meaningful public URL segment. The operator/AI-supplied `name` wins;
    // fall back to alt → originalName so a plain upload still gets a
    // readable slug. Uniquified against the live library inside this tx.
    const slug = await resolveUniqueMediaSlug(
      tx,
      input.name ?? (input.alt || undefined) ?? input.originalName,
    );
    const inserted = (await tx.execute(sql`
      INSERT INTO media_assets (
        sha256, slug, original_name, mime, size_bytes, width, height, alt, storage_key, storage_provider,
        source_kind, source_detail, license, visibility, derived_from_id, created_by
      )
      VALUES (
        ${input.sha256},
        ${slug},
        ${input.originalName},
        ${input.mime},
        ${input.sizeBytes},
        ${input.width},
        ${input.height},
        ${input.alt},
        ${input.storageKey},
        ${provider},
        ${input.sourceKind ?? null},
        ${input.sourceDetail ?? null},
        ${input.license ?? null},
        ${input.visibility ?? "library"},
        ${input.derivedFromId ?? null}::uuid,
        ${ctx.actorId}::uuid
      )
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const assetId = inserted[0]?.id;
    if (!assetId) {
      return err({
        kind: "HandlerError",
        operation: "media.upload",
        message: "no id returned",
        internal: true,
      });
    }

    // Bulk-insert variants. Bun SQL doesn't support array unnesting via
    // tagged literals cleanly, so we issue one statement per variant —
    // the variant set is small (<= 5) so the cost is negligible.
    for (const v of input.variants) {
      await tx.execute(sql`
        INSERT INTO media_variants (asset_id, variant, format, width, height, size_bytes, storage_key,
                                    content_sha256, gzip_sha256, gzip_size, digest_profile)
        VALUES (
          ${assetId}::uuid,
          ${v.variant},
          ${v.format},
          ${v.width},
          ${v.height},
          ${v.sizeBytes},
          ${v.storageKey},
          ${v.digest.contentSha256},
          ${v.digest.gzipSha256},
          ${v.digest.gzipSize},
          ${v.digest.profile}
        )
      `);
    }

    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.upload",
      input: { sha256: input.sha256, mime: input.mime, originalName: input.originalName },
      succeeded: true,
      entityId: assetId,
      resultSummary: `variants=${input.variants.length}`,
    });

    return ok({ assetId, slug, deduped: false });
  },
});

// ---------------------------------------------------------------------
// media.list — paginated, filtered, sorted.
// ---------------------------------------------------------------------

export const mediaListOp = defineOperation({
  name: "media.list",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mediaListInputSchema,
  output: z.object({
    assets: z.array(mediaAssetRow),
    totalCount: z.number().int(),
  }),
  handler: async (_ctx, input, tx) => {
    // The id tiebreak keeps `offset` pages stable (#1538): rows with equal
    // keys could otherwise swap between two calls and show twice.
    const orderBy =
      input.sort === "most_used"
        ? sql`ORDER BY usage_count DESC, last_used_at DESC NULLS LAST, created_at DESC, id`
        : sql`ORDER BY created_at DESC, id`;

    // Build WHERE clause incrementally. Only `query` and `mime` are
    // user-controlled filter inputs; both are Zod-bounded.
    const queryCondition =
      input.query !== undefined && input.query.length > 0
        ? sql`AND (alt ILIKE ${`%${input.query}%`} OR original_name ILIKE ${`%${input.query}%`})`
        : sql``;
    const mimeCondition = input.mime !== undefined ? sql`AND mime = ${input.mime}` : sql``;
    const visibilityCondition =
      input.visibility === "all" ? sql`` : sql`AND visibility = ${input.visibility}`;

    const rows = (await tx.execute(sql`
      SELECT
        id::text AS id, slug, sha256, original_name, mime, size_bytes, width, height, alt,
        storage_key, usage_count, last_used_at, created_at,
        source_kind, source_detail, license, visibility
      FROM media_assets
      WHERE deleted_at IS NULL ${queryCondition} ${mimeCondition} ${visibilityCondition}
      ${orderBy}
      LIMIT ${input.limit} OFFSET ${input.offset}
    `)) as unknown as AssetDbRow[];

    const totalRows = (await tx.execute(sql`
      SELECT count(*)::int AS count FROM media_assets
      WHERE deleted_at IS NULL ${queryCondition} ${mimeCondition} ${visibilityCondition}
    `)) as unknown as { count: number }[];

    if (rows.length === 0) {
      return ok({ assets: [], totalCount: totalRows[0]?.count ?? 0 });
    }

    const ids = rows.map((r) => r.id);
    type VariantRow = {
      asset_id: string;
      variant: string;
      format: string;
      width: number | null;
      height: number | null;
      size_bytes: number | bigint | string;
      storage_key: string;
    };
    // Per-id query — Bun SQL's drizzle integration doesn't reliably
    // splat a JS array into a Postgres array param across all driver
    // versions. The list page is bounded by `limit` (max 200), so the
    // round-trip count is bounded; the readability win + portability
    // makes this preferable to a raw-SQL escape hatch.
    const variantRows: VariantRow[] = [];
    for (const id of ids) {
      const part = (await tx.execute(sql`
        SELECT asset_id::text AS asset_id, variant, format, width, height, size_bytes, storage_key
        FROM media_variants WHERE asset_id = ${id}::uuid
      `)) as unknown as VariantRow[];
      variantRows.push(...part);
    }

    const variantsByAsset = new Map<string, VariantRow[]>();
    for (const v of variantRows) {
      const list = variantsByAsset.get(v.asset_id) ?? [];
      list.push(v);
      variantsByAsset.set(v.asset_id, list);
    }

    return ok({
      assets: rows.map((r) => rowToAsset(r, variantsByAsset.get(r.id) ?? [])),
      totalCount: totalRows[0]?.count ?? 0,
    });
  },
});

// ---------------------------------------------------------------------
// media.get — single asset by id, with variants.
// ---------------------------------------------------------------------

export const mediaGetOp = defineOperation({
  name: "media.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  // `assetId` accepts EITHER a UUID id or a meaningful slug: module HTML +
  // the admin media route now address assets by slug (`/_caelo/media/<slug>`),
  // so the resolver looks the ref up by id when it's a UUID, else by slug
  // among live rows.
  input: z.object({ assetId: z.string().min(1) }).strict(),
  output: z.object({
    asset: mediaAssetRow
      .extend({
        /** #532 — the asset this one was made from (an edit, an upscale). */
        derivedFromId: z.string().nullable(),
        /** #532 — how a generated/edited image was made; null otherwise. */
        generation: mediaGenerationRow.nullable(),
      })
      .nullable(),
  }),
  handler: async (_ctx, input, tx) => {
    const isUuid = z.string().uuid().safeParse(input.assetId).success;
    const refCondition = isUuid ? sql`id = ${input.assetId}::uuid` : sql`slug = ${input.assetId}`;
    const rows = (await tx.execute(sql`
      SELECT
        id::text AS id, slug, sha256, original_name, mime, size_bytes, width, height, alt,
        storage_key, usage_count, last_used_at, created_at,
        source_kind, source_detail, license, visibility
      FROM media_assets
      WHERE ${refCondition} AND deleted_at IS NULL
      LIMIT 1
    `)) as unknown as AssetDbRow[];
    const r = rows[0];
    if (!r) return ok({ asset: null });

    const variants = (await tx.execute(sql`
      SELECT variant, format, width, height, size_bytes, storage_key
      FROM media_variants WHERE asset_id = ${r.id}::uuid
      ORDER BY variant
    `)) as unknown as {
      variant: string;
      format: string;
      width: number | null;
      height: number | null;
      size_bytes: number | bigint | string;
      storage_key: string;
    }[];

    const lineage = (await tx.execute(sql`
      SELECT derived_from_id::text AS derived_from_id FROM media_assets WHERE id = ${r.id}::uuid
    `)) as unknown as { derived_from_id: string | null }[];
    // Chat requests are the site's own provenance (RLS: readable by any
    // authenticated actor); plugin requests stay private to the plugin.
    const generation = (await tx.execute(sql`
      SELECT operation, prompt, references_json, requested, provider, model,
             created_at::text AS created_at
      FROM image_requests
      WHERE output_media_id = ${r.id}::uuid AND scope LIKE 'chat:%'
      ORDER BY image_requests.created_at DESC
      LIMIT 1
    `)) as unknown as {
      operation: "generate" | "edit";
      prompt: string | null;
      references_json: unknown;
      requested: unknown;
      provider: string | null;
      model: string;
      created_at: string;
    }[];
    const g = generation[0];
    return ok({
      asset: {
        ...rowToAsset(r, variants),
        derivedFromId: lineage[0]?.derived_from_id ?? null,
        generation: g
          ? {
              operation: g.operation,
              prompt: g.prompt,
              references: (g.references_json as { id: string; sha256: string }[]) ?? [],
              requested: (g.requested as Record<string, unknown>) ?? {},
              provider: g.provider,
              model: g.model,
              createdAt: g.created_at,
            }
          : null,
      },
    });
  },
});

// ---------------------------------------------------------------------
// media.update_alt — narrow surface AI is allowed to touch (a11y).
// ---------------------------------------------------------------------

export const mediaUpdateAltOp = defineOperation({
  name: "media.update_alt",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mediaUpdateAltInputSchema,
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      UPDATE media_assets SET alt = ${input.alt}, updated_at = now()
      WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL
      RETURNING 1
    `)) as unknown as { exists: number }[];
    if (rows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "media.update_alt",
        message: "asset not found",
        refusal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.update_alt",
      input,
      succeeded: true,
      entityId: input.assetId,
      resultSummary: `altLength=${input.alt.length}`,
    });
    return ok({});
  },
});

// ---------------------------------------------------------------------
// media.set_source — record/patch an asset's provenance + licence.
// COALESCE semantics: omitted fields stay unchanged, so this both sets
// provenance the first time and patches a single field later.
// ---------------------------------------------------------------------

export const mediaSetSourceOp = defineOperation({
  name: "media.set_source",
  readScope: "request",
  // CLAUDE.md §11: recording where media came from + its licence is
  // routine AI territory (after importing/generating, or when the
  // operator states a licence). Undoable by another set_source call.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mediaSetSourceInputSchema,
  output: z.object({ assetId: z.string() }),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      UPDATE media_assets SET
        source_kind = COALESCE(${input.sourceKind ?? null}, source_kind),
        source_detail = COALESCE(${input.sourceDetail ?? null}, source_detail),
        license = COALESCE(${input.license ?? null}, license),
        updated_at = now()
      WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL
      RETURNING 1
    `)) as unknown as { exists: number }[];
    if (rows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "media.set_source",
        message: "media asset not found",
        refusal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.set_source",
      input,
      succeeded: true,
      entityId: input.assetId,
      resultSummary: `kind=${input.sourceKind ?? "-"},license=${input.license ?? "-"}`,
    });
    return ok({ assetId: input.assetId });
  },
});

// ---------------------------------------------------------------------
// media.set_visibility (#531) — library ⇄ reference.
// ---------------------------------------------------------------------

export const mediaSetVisibilityOp = defineOperation({
  name: "media.set_visibility",
  readScope: "request",
  // CLAUDE.md §11: routine and undoable by the reverse call. Marking an
  // asset `reference` never unpublishes anything silently — a page that
  // uses it fails its next deploy with the fix spelled out.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mediaSetVisibilityInputSchema,
  output: z.object({ assetId: z.string() }),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      UPDATE media_assets SET visibility = ${input.visibility}, updated_at = now()
      WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL
      RETURNING 1
    `)) as unknown as { exists: number }[];
    if (rows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "media.set_visibility",
        message: 'media asset not found — take the id from find_media (visibility: "all")',
        refusal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.set_visibility",
      input,
      succeeded: true,
      entityId: input.assetId,
      resultSummary: `visibility=${input.visibility}`,
    });
    return ok({ assetId: input.assetId });
  },
});

// ---------------------------------------------------------------------
// media.delete — soft-delete; force required when usage_count > 0.
// ---------------------------------------------------------------------

export const mediaDeleteOp = defineOperation({
  name: "media.delete",
  readScope: "request",
  // CLAUDE.md §11: AI cleans stale media. Soft-delete only; the
  // referenced-rows guard refuses without `force=true` when usage_count
  // > 0, so an over-eager AI can't strand modules silently.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mediaDeleteInputSchema,
  output: z.object({
    deletedAt: z.string(),
    /** Modules referencing this asset; non-empty when `force` was set. */
    referencingModules: z.array(z.object({ id: z.string(), slug: z.string() })),
  }),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, slug, usage_count FROM media_assets
      WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL
      LIMIT 1
    `)) as unknown as { id: string; slug: string; usage_count: number | bigint | string }[];
    const target = rows[0];
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "media.delete",
        message: "asset not found",
        refusal: true,
      });
    }

    // Lookup referencing modules — used for both the blocked-without-
    // force path and the success-with-force resultSummary. Modules embed
    // assets by SLUG (`/_caelo/media/<slug>`); legacy embeds still use the
    // id form (`/_caelo/media/<uuid>/<variant>`), so match both.
    const refRows = (await tx.execute(sql`
      SELECT id::text AS id, slug FROM modules
      WHERE deleted_at IS NULL
        AND (html LIKE ${`%/_caelo/media/${target.slug}%`}
             OR html LIKE ${`%/_caelo/media/${input.assetId}/%`}
             OR html LIKE ${`%caelo:media/${input.assetId}%`})
    `)) as unknown as { id: string; slug: string }[];

    if (num(target.usage_count) > 0 && !input.force) {
      return err({
        kind: "HandlerError",
        operation: "media.delete",
        message: `asset is used in ${refRows.length} module(s); pass force=true to delete anyway: ${refRows
          .map((r) => r.slug)
          .join(", ")}`,
      });
    }

    const updated = (await tx.execute(sql`
      UPDATE media_assets SET deleted_at = now()
      WHERE id = ${input.assetId}::uuid
      RETURNING deleted_at
    `)) as unknown as { deleted_at: Date | string }[];

    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.delete",
      input,
      succeeded: true,
      entityId: input.assetId,
      resultSummary: `force=${input.force},refs=${refRows.length}`,
    });

    const deletedAt = updated[0]?.deleted_at;
    return ok({
      deletedAt: deletedAt === undefined ? new Date().toISOString() : iso(deletedAt),
      referencingModules: refRows,
    });
  },
});

// ---------------------------------------------------------------------
// media.record_usage — system-only; called from modules.update hook.
// ---------------------------------------------------------------------

export const mediaRecordUsageOp = defineOperation({
  name: "media.record_usage",
  readScope: "request",
  // Why system-only: usage-count bookkeeping driven by module writes (see above).
  actorScope: ["system"],
  database: "cms_admin",
  input: mediaRecordUsageInputSchema,
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    for (const [assetId, delta] of Object.entries(input.deltas)) {
      if (delta === 0) continue;
      // Clamp at zero — avoids negative counts if a module was edited
      // outside our usage tracker (e.g. raw SQL fix in dev).
      await tx.execute(sql`
        UPDATE media_assets
        SET usage_count = GREATEST(0, usage_count + ${delta}),
            last_used_at = CASE WHEN ${delta} > 0 THEN now() ELSE last_used_at END
        WHERE id = ${assetId}::uuid AND deleted_at IS NULL
      `);
    }
    return ok({});
  },
});

// ---------------------------------------------------------------------
// media.list_usages — modules referencing a given asset.
// ---------------------------------------------------------------------

export const mediaListUsagesOp = defineOperation({
  name: "media.list_usages",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ assetId: z.string().uuid() }).strict(),
  output: z.object({
    modules: z.array(z.object({ id: z.string(), slug: z.string(), displayName: z.string() })),
  }),
  handler: async (_ctx, input, tx) => {
    // Resolve the asset's slug — modules embed it by slug now; legacy
    // embeds still use the id form, so match both shapes.
    const assetRows = (await tx.execute(sql`
      SELECT slug FROM media_assets WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL LIMIT 1
    `)) as unknown as { slug: string }[];
    const assetSlug = assetRows[0]?.slug;
    if (assetSlug === undefined) return ok({ modules: [] });
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, slug, display_name FROM modules
      WHERE deleted_at IS NULL
        AND (html LIKE ${`%/_caelo/media/${assetSlug}%`}
             OR html LIKE ${`%/_caelo/media/${input.assetId}/%`}
             OR html LIKE ${`%caelo:media/${input.assetId}%`})
      ORDER BY slug
    `)) as unknown as { id: string; slug: string; display_name: string }[];
    return ok({
      modules: rows.map((r) => ({ id: r.id, slug: r.slug, displayName: r.display_name })),
    });
  },
});

// ---------------------------------------------------------------------
// media.get_settings — read-only view of the CDN toggle + threshold.
// Lives next to the other media ops so the Owner panel doesn't have to
// reach into the singleton through a wider schema.
// ---------------------------------------------------------------------

export const mediaGetSettingsOp = defineOperation({
  name: "media.get_settings",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    cdnCopyEnabled: z.boolean(),
    cdnUsageThreshold: z.number().int(),
  }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT media_cdn_copy_enabled AS cdn_copy_enabled,
             media_cdn_usage_threshold AS cdn_usage_threshold
      FROM site_defaults WHERE id = 1 LIMIT 1
    `)) as unknown as { cdn_copy_enabled: boolean; cdn_usage_threshold: number }[];
    const r = rows[0];
    return ok({
      cdnCopyEnabled: r?.cdn_copy_enabled ?? false,
      cdnUsageThreshold: r?.cdn_usage_threshold ?? 5,
    });
  },
});

// ---------------------------------------------------------------------
// site_defaults.set_media_cdn — Owner toggle.
// ---------------------------------------------------------------------

export const setMediaCdnOp = defineOperation({
  name: "site_defaults.set_media_cdn",
  readScope: "request",
  // Why human-only: Owner-only — CDN copy is a billing/infrastructure decision.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: mediaSetCdnInputSchema,
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    await tx.execute(sql`
      UPDATE site_defaults
      SET media_cdn_copy_enabled = ${input.enabled},
          media_cdn_usage_threshold = ${input.threshold},
          updated_at = now(),
          updated_by = ${ctx.actorId}::uuid
      WHERE id = 1
    `);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "site_defaults.set_media_cdn",
      input,
      succeeded: true,
      resultSummary: `enabled=${input.enabled},threshold=${input.threshold}`,
    });
    return ok({});
  },
});

// ---------------------------------------------------------------------
// P7 optimization #2 — focal-point + named crops.
//
// Both ops fan out variants synchronously through the standard
// pipeline; the new variant rows are appended to `media_variants` and
// the same content-addressed storage_key convention applies. Re-
// running with the same name + ratio is idempotent — variant
// emission is keyed by storage_key (sha + tag), and the asset blob
// is content-addressed.
// ---------------------------------------------------------------------

export const setFocalPointOp = defineOperation({
  name: "media.set_focal_point",
  readScope: "request",
  // CLAUDE.md §11: visual content curation is AI territory ("center
  // the focal point on the model's face"). Two floats; bounded.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      assetId: z.string().uuid(),
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      UPDATE media_assets SET focal_x = ${input.x}, focal_y = ${input.y}, updated_at = now()
      WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL
      RETURNING 1
    `)) as unknown as { exists: number }[];
    if (rows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "media.set_focal_point",
        message: "asset not found",
        refusal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.set_focal_point",
      input,
      succeeded: true,
      entityId: input.assetId,
      resultSummary: `x=${input.x.toFixed(2)},y=${input.y.toFixed(2)}`,
    });
    return ok({});
  },
});

export const addCropOp = defineOperation({
  name: "media.add_crop",
  readScope: "request",
  // CLAUDE.md §11: AI declares named crops for layouts that need
  // a square / wide / tall variant. Pipeline fans out the variants
  // on the next call.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      assetId: z.string().uuid(),
      name: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-z][a-z0-9-]*$/, "crop name must be lowercase kebab-case"),
      ratio: z.number().positive(),
    })
    .strict(),
  output: z.object({ cropId: z.string() }),
  handler: async (ctx, input, tx) => {
    // Upsert by (asset_id, name).
    const rows = (await tx.execute(sql`
      INSERT INTO media_crops (asset_id, name, ratio)
      VALUES (${input.assetId}::uuid, ${input.name}, ${input.ratio})
      ON CONFLICT (asset_id, name) DO UPDATE SET ratio = EXCLUDED.ratio
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const cropId = rows[0]?.id;
    if (!cropId) {
      return err({
        kind: "HandlerError",
        operation: "media.add_crop",
        message: "no id returned",
        internal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.add_crop",
      input,
      succeeded: true,
      entityId: input.assetId,
      resultSummary: `crop=${input.name}@${input.ratio}`,
    });
    return ok({ cropId });
  },
});

export const deleteCropOp = defineOperation({
  name: "media.delete_crop",
  readScope: "request",
  // CLAUDE.md §11: parity with add_crop.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ cropId: z.string().uuid() }).strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      DELETE FROM media_crops WHERE id = ${input.cropId}::uuid RETURNING 1
    `)) as unknown as { exists: number }[];
    if (rows.length === 0) {
      return err({
        kind: "HandlerError",
        operation: "media.delete_crop",
        message: "crop not found",
        refusal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.delete_crop",
      input,
      succeeded: true,
      entityId: input.cropId,
      resultSummary: "deleted",
    });
    return ok({});
  },
});

export const listCropsOp = defineOperation({
  name: "media.list_crops",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ assetId: z.string().uuid() }).strict(),
  output: z.object({
    crops: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        ratio: z.number(),
        createdAt: z.string(),
      }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, name, ratio, created_at
      FROM media_crops WHERE asset_id = ${input.assetId}::uuid
      ORDER BY name
    `)) as unknown as { id: string; name: string; ratio: number; created_at: Date | string }[];
    return ok({
      crops: rows.map((r) => ({
        id: r.id,
        name: r.name,
        ratio: Number(r.ratio),
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      })),
    });
  },
});

// ---------------------------------------------------------------------
// P7 optimization #4 — processing-status read endpoint backing.
// ---------------------------------------------------------------------

export const getProcessingStatusOp = defineOperation({
  name: "media.get_processing_status",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ assetId: z.string().uuid() }).strict(),
  output: z.object({
    status: z.enum(["processing", "ready", "failed"]),
    error: z.string().nullable(),
    processedAt: z.string().nullable(),
  }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT processing_status AS status, processing_error AS error, processed_at
      FROM media_assets WHERE id = ${input.assetId}::uuid AND deleted_at IS NULL
      LIMIT 1
    `)) as unknown as {
      status: "processing" | "ready" | "failed";
      error: string | null;
      processed_at: Date | string | null;
    }[];
    const r = rows[0];
    if (!r) {
      return err({
        kind: "HandlerError",
        operation: "media.get_processing_status",
        message: "asset not found",
        refusal: true,
      });
    }
    return ok({
      status: r.status,
      error: r.error,
      processedAt:
        r.processed_at === null
          ? null
          : r.processed_at instanceof Date
            ? r.processed_at.toISOString()
            : String(r.processed_at),
    });
  },
});

// ---------------------------------------------------------------------
// P7 optimization #5 — AI-proposed alt text. Mirrors site_memory_proposals.
// ---------------------------------------------------------------------

export const proposeAltOp = defineOperation({
  name: "media.propose_alt",
  readScope: "request",
  // Why system-only: proposals come from the alt-text scanner (see below); the AI writes alt text
  // directly with set_media_alt_many.
  // System-only — proposals come from a scanner CLI / future cron job.
  // AI cannot write directly to alt; the audit path stays unambiguous.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      assetId: z.string().uuid(),
      proposedAlt: z.string().min(1).max(2048),
      rationale: z.string().max(2048).default(""),
    })
    .strict(),
  output: z.object({ proposalId: z.string() }),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      INSERT INTO media_alt_proposals (asset_id, proposed_alt, rationale, proposed_by)
      VALUES (${input.assetId}::uuid, ${input.proposedAlt}, ${input.rationale}, ${ctx.actorId}::uuid)
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const proposalId = rows[0]?.id;
    if (!proposalId) {
      return err({
        kind: "HandlerError",
        operation: "media.propose_alt",
        message: "no id returned",
        internal: true,
      });
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.propose_alt",
      input: { assetId: input.assetId, proposedAltLen: input.proposedAlt.length },
      succeeded: true,
      entityId: proposalId,
      resultSummary: `proposal for asset ${input.assetId}`,
    });
    return ok({ proposalId });
  },
});

export const listAltProposalsOp = defineOperation({
  name: "media.list_alt_proposals",
  readScope: "request",
  // CLAUDE.md §11: AI inspects pending alt proposals so it doesn't
  // re-propose what the Owner is already reviewing.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      pendingOnly: z.boolean().default(true),
      limit: z.number().int().positive().max(200).default(50),
    })
    .strict(),
  output: z.object({
    proposals: z.array(
      z.object({
        id: z.string(),
        assetId: z.string(),
        assetName: z.string(),
        currentAlt: z.string(),
        proposedAlt: z.string(),
        rationale: z.string(),
        proposedAt: z.string(),
        decidedAt: z.string().nullable(),
        accepted: z.boolean().nullable(),
      }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const filter = input.pendingOnly ? sql`AND p.decided_at IS NULL` : sql``;
    const rows = (await tx.execute(sql`
      SELECT
        p.id::text AS id,
        p.asset_id::text AS asset_id,
        a.original_name AS asset_name,
        a.alt AS current_alt,
        p.proposed_alt,
        p.rationale,
        p.proposed_at,
        p.decided_at,
        p.accepted
      FROM media_alt_proposals p
      JOIN media_assets a ON a.id = p.asset_id
      WHERE a.deleted_at IS NULL ${filter}
      ORDER BY p.proposed_at DESC
      LIMIT ${input.limit}
    `)) as unknown as {
      id: string;
      asset_id: string;
      asset_name: string;
      current_alt: string;
      proposed_alt: string;
      rationale: string;
      proposed_at: Date | string;
      decided_at: Date | string | null;
      accepted: boolean | null;
    }[];
    const isoOpt = (v: Date | string | null): string | null =>
      v === null ? null : v instanceof Date ? v.toISOString() : String(v);
    return ok({
      proposals: rows.map((r) => ({
        id: r.id,
        assetId: r.asset_id,
        assetName: r.asset_name,
        currentAlt: r.current_alt,
        proposedAlt: r.proposed_alt,
        rationale: r.rationale,
        proposedAt:
          r.proposed_at instanceof Date ? r.proposed_at.toISOString() : String(r.proposed_at),
        decidedAt: isoOpt(r.decided_at),
        accepted: r.accepted,
      })),
    });
  },
});

export const reviewAltProposalOp = defineOperation({
  name: "media.review_alt_proposal",
  readScope: "request",
  // Why human-only: Owner approval queue — AI proposes via media.propose_alt; humans accept.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      proposalId: z.string().uuid(),
      accept: z.boolean(),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT asset_id::text AS asset_id, proposed_alt FROM media_alt_proposals
      WHERE id = ${input.proposalId}::uuid AND decided_at IS NULL
      LIMIT 1
    `)) as unknown as { asset_id: string; proposed_alt: string }[];
    const target = rows[0];
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "media.review_alt_proposal",
        message: "proposal not found or already decided",
      });
    }
    await tx.execute(sql`
      UPDATE media_alt_proposals
      SET decided_at = now(), decided_by = ${ctx.actorId}::uuid, accepted = ${input.accept}
      WHERE id = ${input.proposalId}::uuid
    `);
    if (input.accept) {
      await tx.execute(sql`
        UPDATE media_assets SET alt = ${target.proposed_alt}, updated_at = now()
        WHERE id = ${target.asset_id}::uuid AND deleted_at IS NULL
      `);
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.review_alt_proposal",
      input,
      succeeded: true,
      entityId: input.proposalId,
      resultSummary: input.accept ? "accepted" : "rejected",
    });
    return ok({});
  },
});

// ---------------------------------------------------------------------
// media.delete_many — bulk variant per CLAUDE.md §11. Lets the AI
// clean N stale assets in one tool call. Mirrors the singular semantics:
// soft-delete; force=true required when the asset is still referenced
// (per-asset force flag — bulk applies the SAME force to every input).
// ---------------------------------------------------------------------

export const mediaDeleteManyOp = defineOperation({
  name: "media.delete_many",
  readScope: "request",
  // CLAUDE.md §11: AI uses this for routine library cleanup; same
  // guard semantics as the singular `media.delete`.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      assetIds: z.array(z.string().uuid()).min(1).max(200),
      force: z.boolean().default(false),
    })
    .strict(),
  output: z.object({
    deleted: z.number().int(),
    blocked: z.array(
      z.object({
        assetId: z.string(),
        referencingModuleSlugs: z.array(z.string()),
      }),
    ),
  }),
  handler: async (ctx, input, tx) => {
    let deleted = 0;
    const blocked: { assetId: string; referencingModuleSlugs: string[] }[] = [];
    // `usage_count` only follows LIVE module HTML. Two more places can
    // embed an asset without bumping it, and both are checked here:
    //   - a chat's module edits live in branched snapshots until merge
    //     (the merge applies the delta), so an asset the chat just
    //     embedded reads as unused on main;
    //   - content-instance values (`image` fields) never touch the count.
    // Without these the delete succeeds and the page renders a broken
    // image. Matching is exact on the parsed media refs (slug or legacy
    // id), so `hero` is not "used" by an embed of `hero-dark`.
    const branchedModules = ctx.chatBranchId
      ? [...(await loadBranchedModuleStates(tx, ctx.chatBranchId)).values()].filter(
          (m) => m.deletedAt === null,
        )
      : [];
    for (const assetId of input.assetIds) {
      const rows = (await tx.execute(sql`
        SELECT slug, usage_count FROM media_assets
        WHERE id = ${assetId}::uuid AND deleted_at IS NULL LIMIT 1
      `)) as unknown as { slug: string; usage_count: number | bigint | string }[];
      const target = rows[0];
      if (!target) continue;
      const usage = Number(target.usage_count);
      const refersToTarget = (text: string) =>
        extractMediaRefs(text).some((r) => (r.isSlug ? r.ref === target.slug : r.ref === assetId));
      const branchRefs = branchedModules.filter((m) => refersToTarget(m.html)).map((m) => m.slug);
      const instanceRefs = (
        await findContentInstancesContaining(tx, ctx.chatBranchId, [
          { kind: "media_slug", slug: target.slug },
          // The id forms: legacy `/_caelo/media/<id>/<variant>` and the
          // stored reference `caelo:media/<id>` (epic #724).
          { kind: "id", id: assetId },
        ])
      ).filter((ci) => refersToTarget(ci.valuesText));
      const instanceModuleSlugs =
        instanceRefs.length === 0
          ? []
          : (
              (await tx.execute(sql`
                SELECT slug FROM modules
                 WHERE id = ANY(${uuidArray([...new Set(instanceRefs.map((ci) => ci.moduleId))])})
              `)) as unknown as { slug: string }[]
            ).map((r) => r.slug);
      if ((usage > 0 || branchRefs.length > 0 || instanceRefs.length > 0) && !input.force) {
        const refs = (await tx.execute(sql`
          SELECT slug FROM modules
          WHERE deleted_at IS NULL
            AND (html LIKE ${`%/_caelo/media/${target.slug}%`}
                 OR html LIKE ${`%/_caelo/media/${assetId}/%`}
                 OR html LIKE ${`%caelo:media/${assetId}%`})
        `)) as unknown as { slug: string }[];
        blocked.push({
          assetId,
          referencingModuleSlugs: [
            ...new Set([...refs.map((r) => r.slug), ...branchRefs, ...instanceModuleSlugs]),
          ],
        });
        continue;
      }
      await tx.execute(sql`
        UPDATE media_assets SET deleted_at = now()
        WHERE id = ${assetId}::uuid
      `);
      deleted += 1;
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "media.delete_many",
      input: { count: input.assetIds.length, force: input.force },
      succeeded: true,
      resultSummary: `deleted=${deleted},blocked=${blocked.length}`,
    });
    return ok({ deleted, blocked });
  },
});

// ---------------------------------------------------------------------
// media.describe_many (#1729) — what the plugin host checks of a media
// value a plugin hands a page (docs/dev/external-plugin-brokers.md §4.5):
// that the asset exists, is in the library (not a reference image) and is
// an image. System only: the host asks it for the ids one answer names.
// ---------------------------------------------------------------------

export const mediaDescribeManyOp = defineOperation({
  name: "media.describe_many",
  readScope: "request",
  // Why system-only: the plugin host asks it for the ids one render answer
  // names; a person or the AI reads media through media.list / media.get.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ ids: z.array(z.string().uuid()).max(1000) }).strict(),
  output: z.object({
    assets: z.array(
      z.object({ id: z.string(), visibility: z.enum(["library", "reference"]), mime: z.string() }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    if (input.ids.length === 0) return ok({ assets: [] });
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, visibility, mime
      FROM media_assets
      WHERE id = ANY(${uuidArray(input.ids)})
    `)) as unknown as { id: string; visibility: "library" | "reference"; mime: string }[];
    return ok({ assets: rows.map((r) => ({ id: r.id, visibility: r.visibility, mime: r.mime })) });
  },
});
