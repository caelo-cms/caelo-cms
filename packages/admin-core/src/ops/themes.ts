// SPDX-License-Identifier: MPL-2.0

/**
 * v0.11.0 — Themes primitive Query API ops (#45, Phase 2 routine).
 *
 * Routine (non-gated) surface: list / get / get_active / update_tokens
 * / set_asset / duplicate / import / export_dtcg. The hard-to-revert
 * ops (create / activate / delete) flow through the §11.A
 * propose/execute gate in `themes_pending.ts`.
 *
 * v0.11.1 (issue #76) — `import_dtcg` renamed to `import`; the op now
 * accepts pre-parsed `tokens: ThemeDocument` and the AI tool runs the
 * five-format auto-detect chain in TS-land before calling.
 *
 * Every write op:
 *   - normalizes loose AI inputs via theme-normalize.ts (where
 *     applicable),
 *   - validates the resulting DTCG document via themes.ts's Zod,
 *   - emits a `theme_snapshots` row in the same tx as the live write
 *     (so chat revert + site history can walk back the change),
 *   - records an audit event,
 *   - acquires the per-entity chat lock when ctx.chatBranchId is set
 *     so two concurrent chats can't clobber each other live.
 *
 * Branched-preview behaviour: when ctx.chatBranchId is set, the live
 * `themes.tokens` is NOT overwritten; instead a `theme_snapshots` row
 * is emitted carrying the new state. The preview path reads
 * branch-overlay snapshots on top of live so chat-scoped edits don't
 * leak across chats. Publishing the chat merges branched state into
 * live (handled by the chat.publish path's existing snapshot replay).
 */

import { fontRef, resolveFontOp } from "@caelo-cms/font-service";
import { defineOperation, type QueryError, type TransactionRunner } from "@caelo-cms/query-api";
import {
  applyDtcgWrites,
  buildMediaUrl,
  collectPinnedFaces,
  type ExecutionContext,
  err,
  exportDtcg,
  FONT_AXES_EXTENSION,
  FontAxisPolicyError,
  InvalidColorValue,
  normalizeTokens,
  ok,
  type Result,
  removeDtcgPath,
  type Theme,
  type ThemeDocument,
  TokenCategoryMismatch,
  themeDocument,
  UnknownTokenName,
  validateThemeTokens,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import { checkAndAcquireEntityLock, entityWriteBlockedError } from "../locks.js";
import type { PipelineOutputVariant } from "../media/pipeline.js";
import { shareImageAssetIssue } from "../seo/share-image.js";
import { emitSnapshot, type SnapshotOpKind } from "../snapshots/index.js";
import type { ThemeState } from "../snapshots/state.js";
import {
  planFaviconRendition,
  recordFaviconRendition,
  renderFaviconFile,
} from "./media_favicon.js";
import {
  applyFontAxisOverrides,
  fontAxesInput,
  overrideForNewBinding,
  overrideWeightConflict,
} from "./theme-font-axes.js";

// ────────────────────────────────────────────────────────────────────
// Zod row schemas
// ────────────────────────────────────────────────────────────────────

const themeAssetRefSchema = z
  .object({
    mediaId: z.string(),
    url: z.string(),
  })
  .nullable();

const themeAssetsSchema = z.object({
  logo: themeAssetRefSchema,
  logoDark: themeAssetRefSchema,
  favicon: themeAssetRefSchema,
  socialShare: themeAssetRefSchema,
});

const themeRow = z.object({
  id: z.string(),
  slug: z.string(),
  displayName: z.string(),
  description: z.string().nullable(),
  // v0.11.4 (issue #76 follow-up) — provenance of current state. See
  // ThemeOrigin in @caelo-cms/shared/themes.ts.
  origin: z.enum(["seed", "ai", "operator"]),
  isActive: z.boolean(),
  tokens: z.unknown(),
  assets: themeAssetsSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

const slugSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    "lowercase letters/digits/hyphens, must start with letter or digit",
  );

// ────────────────────────────────────────────────────────────────────
// Row → Theme aggregate
// ────────────────────────────────────────────────────────────────────

interface ThemeDbRow {
  id: string;
  slug: string;
  display_name: string;
  description: string | null;
  origin: "seed" | "ai" | "operator";
  is_active: boolean;
  tokens: unknown;
  logo_media_id: string | null;
  logo_slug: string | null;
  logo_dark_media_id: string | null;
  logo_dark_slug: string | null;
  favicon_media_id: string | null;
  favicon_slug: string | null;
  social_share_media_id: string | null;
  social_share_slug: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function dbRowToTheme(r: ThemeDbRow): Theme {
  const tokensJson = r.tokens as ThemeDocument;
  // URL is built from the media asset's SLUG (public form); the id stays
  // the mediaId. A null slug means the bound asset was deleted — drop it.
  const asset = (
    id: string | null,
    assetSlug: string | null,
  ): { mediaId: string; url: string } | null =>
    id === null || assetSlug === null
      ? null
      : { mediaId: id, url: buildMediaUrl(assetSlug, "orig") };
  return {
    id: r.id,
    slug: r.slug,
    displayName: r.display_name,
    description: r.description,
    origin: r.origin,
    isActive: r.is_active,
    tokens: tokensJson,
    assets: {
      logo: asset(r.logo_media_id, r.logo_slug),
      logoDark: asset(r.logo_dark_media_id, r.logo_dark_slug),
      favicon: asset(r.favicon_media_id, r.favicon_slug),
      socialShare: asset(r.social_share_media_id, r.social_share_slug),
    },
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  };
}

const SELECT_THEME_COLUMNS = sql`
  SELECT
    id::text                       AS id,
    slug                            AS slug,
    display_name                    AS display_name,
    description                     AS description,
    origin                          AS origin,
    is_active                       AS is_active,
    tokens                          AS tokens,
    logo_media_id::text             AS logo_media_id,
    (SELECT slug FROM media_assets WHERE id = themes.logo_media_id AND deleted_at IS NULL)         AS logo_slug,
    logo_dark_media_id::text        AS logo_dark_media_id,
    (SELECT slug FROM media_assets WHERE id = themes.logo_dark_media_id AND deleted_at IS NULL)    AS logo_dark_slug,
    favicon_media_id::text          AS favicon_media_id,
    (SELECT slug FROM media_assets WHERE id = themes.favicon_media_id AND deleted_at IS NULL)      AS favicon_slug,
    social_share_media_id::text     AS social_share_media_id,
    (SELECT slug FROM media_assets WHERE id = themes.social_share_media_id AND deleted_at IS NULL) AS social_share_slug,
    created_at                      AS created_at,
    updated_at                      AS updated_at
  FROM themes
`;

// ────────────────────────────────────────────────────────────────────
// Snapshot helpers
// ────────────────────────────────────────────────────────────────────

/**
 * Fetch one themes row by id / slug / active flag, joined with the
 * derived asset URLs. Exported so the propose/execute path in
 * themes_pending.ts can hydrate the full Theme aggregate before
 * emitting activation snapshots (step-11 opt §2).
 */
export async function fetchThemeOrNull(
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  by: { id?: string; slug?: string; active?: true },
): Promise<Theme | null> {
  let rows: ThemeDbRow[];
  if (by.id) {
    rows = (await tx.execute(
      sql`${SELECT_THEME_COLUMNS} WHERE id = ${by.id}::uuid LIMIT 1`,
    )) as unknown as ThemeDbRow[];
  } else if (by.slug) {
    rows = (await tx.execute(
      sql`${SELECT_THEME_COLUMNS} WHERE slug = ${by.slug} LIMIT 1`,
    )) as unknown as ThemeDbRow[];
  } else {
    rows = (await tx.execute(
      sql`${SELECT_THEME_COLUMNS} WHERE is_active = true LIMIT 1`,
    )) as unknown as ThemeDbRow[];
  }
  const row = rows[0];
  return row ? dbRowToTheme(row) : null;
}

/**
 * Thin wrapper around the shared emitSnapshot — keeps the per-call
 * boilerplate (opKind + description + state-from-theme) compact at
 * every theme-write site without duplicating the snapshot emission
 * itself. Step-11 opt §1: themes now ride the standard emitSnapshot
 * path so revert / lock / audit improvements apply uniformly.
 *
 * Exported so the propose/execute path in themes_pending.ts (which
 * emits a snapshot on the activation flip per step-11 opt §2) can
 * reuse the same boilerplate-compaction.
 */
export async function emitThemeWrite(
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  args: {
    actorId: string;
    chatBranchId?: string | null;
    chatTaskId?: string | null;
    opKind: SnapshotOpKind;
    description: string;
    theme: Theme;
    /** Epic #1893 part C — the theme's mail frame, when this write set it. */
    mailFrame?: string | null;
  },
): Promise<void> {
  await emitSnapshot(tx, {
    actorId: args.actorId,
    opKind: args.opKind,
    description: args.description,
    chatTaskId: args.chatTaskId ?? null,
    chatBranchId: args.chatBranchId ?? null,
    entities: [
      {
        kind: "theme",
        entityId: args.theme.id,
        state:
          args.mailFrame === undefined
            ? buildSnapshotState(args.theme)
            : { ...buildSnapshotState(args.theme), mailFrame: args.mailFrame },
      },
    ],
  });
}

function buildSnapshotState(theme: Theme): ThemeState {
  return {
    schemaVersion: 1,
    slug: theme.slug,
    displayName: theme.displayName,
    description: theme.description,
    origin: theme.origin,
    isActive: theme.isActive,
    tokens: theme.tokens,
    assets: {
      logo: theme.assets.logo?.mediaId ?? null,
      logoDark: theme.assets.logoDark?.mediaId ?? null,
      favicon: theme.assets.favicon?.mediaId ?? null,
      socialShare: theme.assets.socialShare?.mediaId ?? null,
    },
    deletedAt: null,
  };
}

// ────────────────────────────────────────────────────────────────────
// Read ops
// ────────────────────────────────────────────────────────────────────

export const listThemesOp = defineOperation({
  name: "themes.list",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ themes: z.array(themeRow) }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(
      sql`${SELECT_THEME_COLUMNS} ORDER BY is_active DESC, slug ASC`,
    )) as unknown as ThemeDbRow[];
    return ok({ themes: rows.map(dbRowToTheme) });
  },
});

export const getThemeOp = defineOperation({
  name: "themes.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ slug: slugSchema }).strict(),
  output: z.object({ theme: themeRow.nullable() }),
  handler: async (_ctx, input, tx) => {
    const t = await fetchThemeOrNull(tx, { slug: input.slug });
    return ok({ theme: t });
  },
});

export const getActiveThemeOp = defineOperation({
  name: "themes.get_active",
  readOnly: true,
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ theme: themeRow.nullable() }),
  handler: async (_ctx, _input, tx) => {
    const t = await fetchThemeOrNull(tx, { active: true });
    return ok({ theme: t });
  },
});

// ────────────────────────────────────────────────────────────────────
// update_tokens (loose-name patch)
// ────────────────────────────────────────────────────────────────────

const updateTokensInput = z
  .object({
    /**
     * Optional — defaults to the currently-active theme. Passing a
     * slug targets a specific (possibly inactive) theme. The op never
     * silently switches the active theme; activation goes through
     * propose/execute.
     */
    themeSlug: slugSchema.optional(),
    /**
     * Map of loose name → value. Server normalizes via
     * theme-normalize.ts to canonical DTCG paths and writes them as
     * `{$value, $type}` leaves.
     */
    set: z.record(z.string(), z.unknown()).optional(),
    fontBindings: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]{0,79}$/), fontRef).optional(),
    /**
     * Variation-axis override per typography role (`null` resets to the
     * derived default). Applied face-wide: every role bound to the same
     * font file gets it. See theme-font-axes.ts.
     */
    fontAxes: fontAxesInput.optional(),
    /**
     * Canonical DTCG paths to drop. No normalization — caller must
     * know the path (looked up via get_theme first if needed).
     */
    remove: z.array(z.string()).optional(),
  })
  .strict()
  .refine(
    (v) =>
      (v.set && Object.keys(v.set).length > 0) ||
      (v.remove && v.remove.length > 0) ||
      (v.fontBindings && Object.keys(v.fontBindings).length > 0) ||
      (v.fontAxes && Object.keys(v.fontAxes).length > 0),
    {
      message: "pass at least one of `set`, `remove`, `fontBindings` or `fontAxes`",
    },
  );

export const updateThemeTokensOp = defineOperation({
  name: "themes.update_tokens",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: updateTokensInput,
  output: z.object({
    themeId: z.string(),
    canonicalPathsWritten: z.array(z.string()),
    canonicalPathsRemoved: z.array(z.string()),
  }),
  handler: async (ctx, input, tx) => {
    const target = input.themeSlug
      ? await fetchThemeOrNull(tx, { slug: input.themeSlug })
      : await fetchThemeOrNull(tx, { active: true });
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "themes.update_tokens",
        message: input.themeSlug
          ? `theme '${input.themeSlug}' not found — call list_themes to see what's available`
          : "no active theme — call list_themes; an Owner must activate one via propose_activate_theme",
        refusal: true,
      });
    }

    // Lock the entity when running under a chat branch.
    if (ctx.chatBranchId) {
      const lock = await checkAndAcquireEntityLock(tx, {
        kind: "theme",
        entityId: target.id,
        chatBranchId: ctx.chatBranchId,
        holderKey: ctx.chatTaskId,
      });
      if (!lock.permitted) {
        return err(
          await entityWriteBlockedError(tx, "themes.update_tokens", "theme", target.id, lock),
        );
      }
    }

    // Normalize loose names (throws UnknownTokenName on ambiguity).
    let canonicalPathsWritten: readonly string[] = [];
    let nextTokens = target.tokens;
    if (input.set && Object.keys(input.set).length > 0) {
      try {
        const normalized = normalizeTokens(input.set);
        nextTokens = applyDtcgWrites(
          nextTokens,
          normalized.set,
          normalized.types,
          normalized.descriptions,
        );
        canonicalPathsWritten = normalized.canonicalPaths;
      } catch (e) {
        // AI-actionable error surface (#45 AC #7). Every typed error
        // already carries the next step the AI should try inside its
        // .message; surface it verbatim so the AI doesn't lose context.
        if (
          e instanceof UnknownTokenName ||
          e instanceof InvalidColorValue ||
          e instanceof TokenCategoryMismatch
        ) {
          return err({
            kind: "HandlerError",
            operation: "themes.update_tokens",
            message: e.message,
          });
        }
        throw e;
      }
    }

    // Remove tokens by canonical path.
    const removed: string[] = [];
    if (input.remove && input.remove.length > 0) {
      for (const path of input.remove) {
        const result = removeDtcgPath(nextTokens, path);
        if (result.removed) {
          nextTokens = result.tokens;
          removed.push(path);
        }
      }
    }

    if (input.fontBindings) {
      nextTokens = structuredClone(nextTokens);
      const doc = nextTokens as Record<string, unknown>;
      const typography = (doc.typography ?? {}) as Record<string, unknown>;
      doc.typography = typography;
      for (const [role, ref] of Object.entries(input.fontBindings)) {
        const resolved = await resolveFontOp.handler(
          ctx,
          { ...ref, use: "web", text: "", formats: ["ttf", "otf", "woff", "woff2"] },
          tx,
        );
        if (!resolved.ok) return resolved;
        const face = resolved.value;
        const previous = typography[role] as
          | { $value?: unknown; $extensions?: Record<string, unknown> }
          | undefined;
        if (previous && typeof previous.$value === "string")
          throw new Error("Bind the concrete typography role instead of an alias");
        // The axis override belongs to the face: inherit the one its other
        // roles carry; drop one that was validated against another face.
        const { [FONT_AXES_EXTENSION]: _dropped, ...otherExtensions } = previous?.$extensions ?? {};
        const axes = overrideForNewBinding(typography, role, ref.sha256, previous);
        typography[role] = {
          ...previous,
          $type: "typography",
          $value: {
            ...(typeof previous?.$value === "object" ? previous.$value : {}),
            fontFamily: face.cssFamily,
            fontWeight: face.weight,
            fontStyle: face.style,
          },
          $extensions: {
            ...otherExtensions,
            "caelo.font": ref,
            ...(axes === undefined ? {} : { [FONT_AXES_EXTENSION]: axes }),
          },
        };
        canonicalPathsWritten = [...canonicalPathsWritten, `typography.${role}`];
      }
    }

    if (input.fontAxes) {
      nextTokens = structuredClone(nextTokens);
      const doc = nextTokens as Record<string, unknown>;
      const typography = (doc.typography ?? {}) as Record<string, unknown>;
      doc.typography = typography;
      const applied = await applyFontAxisOverrides(ctx, tx, typography, input.fontAxes);
      if (!applied.ok) return applied;
      canonicalPathsWritten = [
        ...canonicalPathsWritten,
        ...applied.value.filter((p) => !canonicalPathsWritten.includes(p)),
      ];
    }

    // Every role of a pinned face must carry the same axis override, and
    // no override may exclude a weight its roles use; a write that broke
    // either would fail every render later, so it fails here instead.
    try {
      collectPinnedFaces(nextTokens);
    } catch (e) {
      if (!(e instanceof FontAxisPolicyError)) throw e;
      return err({ kind: "HandlerError", operation: "themes.update_tokens", message: e.message });
    }
    const weightConflict = overrideWeightConflict(
      ((nextTokens as Record<string, unknown>).typography ?? {}) as Record<string, unknown>,
    );
    if (weightConflict !== null) {
      return err({
        kind: "HandlerError",
        operation: "themes.update_tokens",
        message: weightConflict,
      });
    }

    // Validate the resulting document (catches removes that orphan
    // aliases, set-writes that bypass the normalizer's category check).
    try {
      nextTokens = validateThemeTokens(nextTokens);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return err({
        kind: "HandlerError",
        operation: "themes.update_tokens",
        message: `theme document invalid after edit: ${msg}`,
      });
    }

    // v0.11.4 (issue #76 follow-up) — flip origin to reflect this
    // actor. 'seed' → 'ai'|'operator' on first edit; 'ai' ↔ 'operator'
    // afterwards. Plugin actors are treated as 'system'-equivalent and
    // do not flip the column (keeps an AI-flavoured theme labelled 'ai'
    // when a plugin runs maintenance).
    const nextOrigin: "seed" | "ai" | "operator" =
      ctx.actorKind === "ai" ? "ai" : ctx.actorKind === "human" ? "operator" : target.origin;

    // v0.11.4 (issue #76 follow-up) — theme writes ALWAYS land live,
    // even from a chat branch. Rationale: themes are site-wide config
    // (not per-page content), and the cold-start gate on module-
    // creation tools reads `themes.get_active` (live state) to decide
    // whether to fire. If theme writes only landed at the snapshot
    // layer in branched mode, the gate would keep firing even after
    // the AI calls `set_theme_tokens`, looping forever. Snapshot is
    // still emitted with `chatBranchId` set so chat revert can roll
    // the change back. The branched-preview-only semantics that
    // v0.11.0 originally added for themes turned out to be
    // mis-applied — themes don't need preview-before-publish.
    await tx.execute(sql`
      UPDATE themes
      SET tokens = ${JSON.stringify(nextTokens)}::text::jsonb,
          origin = ${nextOrigin},
          updated_at = now(),
          updated_by = ${ctx.actorId}::uuid
      WHERE id = ${target.id}::uuid
    `);
    const branched = !!ctx.chatBranchId;

    const nextTheme: Theme = { ...target, tokens: nextTokens, origin: nextOrigin };
    await emitThemeWrite(tx, {
      actorId: ctx.actorId,
      chatBranchId: ctx.chatBranchId,
      chatTaskId: ctx.chatTaskId ?? null,
      opKind: "themes.update_tokens",
      description: `themes.update_tokens ${target.slug} written=${canonicalPathsWritten.length} removed=${removed.length}${branched ? " (branched)" : ""}`,
      theme: nextTheme,
    });

    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "themes.update_tokens",
      input,
      succeeded: true,
      entityId: target.id,
      resultSummary: `wrote=${canonicalPathsWritten.length} removed=${removed.length}${branched ? " (branched)" : ""}`,
    });

    return ok({
      themeId: target.id,
      canonicalPathsWritten: [...canonicalPathsWritten],
      canonicalPathsRemoved: removed,
    });
  },
});

// v0.11.0 (#45, step-11 opt §5) — `applyDtcgWrites` + `removeDtcgPath`
// moved to packages/shared/src/themes.ts so themes_pending.ts's execute
// branch can share the dotted-path merge logic with this file.

// ────────────────────────────────────────────────────────────────────
// update_meta (description / displayName)
// ────────────────────────────────────────────────────────────────────

const updateMetaInput = z
  .object({
    themeSlug: slugSchema.optional(),
    /**
     * Operator- or AI-written description of the design intent
     * ("Indigo primary for a SaaS B2B feel. Open Sans body."). Carried
     * into the `## Theme` system-prompt block so future AI turns stay
     * consistent with the established intent. Nullable to clear.
     */
    description: z.string().max(1000).nullable().optional(),
    /** Human-readable name shown in the admin UI + system prompt. */
    displayName: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((v) => v.description !== undefined || v.displayName !== undefined, {
    message: "pass at least one of `description` or `displayName`",
  });

export const updateThemeMetaOp = defineOperation({
  name: "themes.update_meta",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: updateMetaInput,
  output: z.object({ themeId: z.string() }),
  handler: async (ctx, input, tx) => {
    const target = input.themeSlug
      ? await fetchThemeOrNull(tx, { slug: input.themeSlug })
      : await fetchThemeOrNull(tx, { active: true });
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "themes.update_meta",
        message: input.themeSlug
          ? `theme '${input.themeSlug}' not found — call list_themes to see what's available`
          : "no active theme — an Owner must activate one via propose_activate_theme",
        refusal: true,
      });
    }

    if (ctx.chatBranchId) {
      const lock = await checkAndAcquireEntityLock(tx, {
        kind: "theme",
        entityId: target.id,
        chatBranchId: ctx.chatBranchId,
        holderKey: ctx.chatTaskId,
      });
      if (!lock.permitted) {
        return err(
          await entityWriteBlockedError(tx, "themes.update_meta", "theme", target.id, lock),
        );
      }
    }

    const nextDescription =
      input.description === undefined ? target.description : input.description;
    const nextDisplayName = input.displayName ?? target.displayName;
    // v0.11.4 — same actor-based origin flip as token edits.
    const nextOrigin: "seed" | "ai" | "operator" =
      ctx.actorKind === "ai" ? "ai" : ctx.actorKind === "human" ? "operator" : target.origin;

    // v0.11.4 (issue #76 follow-up) — meta writes always land live,
    // see the same-rationale comment in `themes.update_tokens`.
    await tx.execute(sql`
      UPDATE themes
      SET description = ${nextDescription},
          display_name = ${nextDisplayName},
          origin = ${nextOrigin},
          updated_at = now(),
          updated_by = ${ctx.actorId}::uuid
      WHERE id = ${target.id}::uuid
    `);
    const branched = !!ctx.chatBranchId;

    const nextTheme: Theme = {
      ...target,
      description: nextDescription,
      displayName: nextDisplayName,
      origin: nextOrigin,
    };
    await emitThemeWrite(tx, {
      actorId: ctx.actorId,
      chatBranchId: ctx.chatBranchId,
      chatTaskId: ctx.chatTaskId ?? null,
      opKind: "themes.update_meta",
      description: `themes.update_meta ${target.slug}${branched ? " (branched)" : ""}`,
      theme: nextTheme,
    });
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "themes.update_meta",
      input,
      succeeded: true,
      entityId: target.id,
      resultSummary: `description=${input.description !== undefined} displayName=${input.displayName !== undefined}${branched ? " (branched)" : ""}`,
    });
    return ok({ themeId: target.id });
  },
});

// ────────────────────────────────────────────────────────────────────
// set_asset
// ────────────────────────────────────────────────────────────────────

const ASSET_SLOTS = ["logo", "logoDark", "favicon", "socialShare"] as const;
type AssetSlot = (typeof ASSET_SLOTS)[number];

const SLOT_COLUMN: Record<AssetSlot, string> = {
  logo: "logo_media_id",
  logoDark: "logo_dark_media_id",
  favicon: "favicon_media_id",
  socialShare: "social_share_media_id",
};

const setAssetInput = z
  .object({
    themeSlug: slugSchema.optional(),
    slot: z.enum(ASSET_SLOTS),
    mediaId: z.string().uuid().nullable(),
  })
  .strict();

export const setThemeAssetOp = defineOperation({
  name: "themes.set_asset",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: setAssetInput,
  output: z.object({ themeId: z.string(), asset: themeAssetRefSchema }),
  // Issue #1254 — a raster favicon's rendition is made (sharp + storage)
  // between two short transactions, never inside one.
  transaction: "none",
  handler: async (ctx, input, tx) => {
    const faviconFailure = (mediaId: string, e: unknown) =>
      err({
        kind: "HandlerError" as const,
        operation: "themes.set_asset",
        message: `media asset ${mediaId} could not be turned into a favicon (${(e as Error).message.slice(0, 300)}) — pick another image from find_media, or upload an .ico / .svg favicon`,
      });
    // A raster favicon ships as its small PNG rendition, never the
    // original (see ops/media_favicon.ts) — make it now, so every render
    // after this bind can link it. Its file is made with no transaction
    // held; the bind below records the row.
    let favicon: PipelineOutputVariant | null = null;
    const faviconId = input.slot === "favicon" ? input.mediaId : null;
    if (faviconId) {
      const planned = await tx.transaction(async (t) => {
        // An unknown theme is refused by the bind; make no file for it.
        const target = input.themeSlug
          ? await fetchThemeOrNull(t, { slug: input.themeSlug })
          : await fetchThemeOrNull(t, { active: true });
        if (!target) return { plan: null, error: null };
        const found = (await t.execute(sql`
          SELECT mime, sha256 FROM media_assets WHERE id = ${faviconId}::uuid AND deleted_at IS NULL LIMIT 1
        `)) as unknown as Array<{ mime: string; sha256: string }>;
        const media = found[0];
        // A missing or non-image asset is refused by the bind's own checks.
        if (!media?.mime.startsWith("image/")) return { plan: null, error: null };
        try {
          return { plan: await planFaviconRendition(t, { id: faviconId, ...media }), error: null };
        } catch (e) {
          return { plan: null, error: e };
        }
      });
      if (planned.error !== null) return faviconFailure(faviconId, planned.error);
      if (planned.plan) {
        try {
          favicon = await renderFaviconFile(planned.plan);
        } catch (e) {
          return faviconFailure(faviconId, e);
        }
      }
    }
    return tx.transaction((t) => bindThemeAsset(ctx, input, t, favicon));
  },
});

/**
 * The write of `themes.set_asset`, in one short transaction: lock, the
 * media checks, the favicon rendition's row (its file already stored),
 * the theme update, snapshot and audit.
 */
async function bindThemeAsset(
  ctx: ExecutionContext,
  input: z.infer<typeof setAssetInput>,
  tx: TransactionRunner,
  favicon: PipelineOutputVariant | null,
): Promise<Result<{ themeId: string; asset: z.infer<typeof themeAssetRefSchema> }, QueryError>> {
  const target = input.themeSlug
    ? await fetchThemeOrNull(tx, { slug: input.themeSlug })
    : await fetchThemeOrNull(tx, { active: true });
  if (!target) {
    return err({
      kind: "HandlerError",
      operation: "themes.set_asset",
      message: "target theme not found",
      refusal: true,
    });
  }
  if (ctx.chatBranchId) {
    const lock = await checkAndAcquireEntityLock(tx, {
      kind: "theme",
      entityId: target.id,
      chatBranchId: ctx.chatBranchId,
      holderKey: ctx.chatTaskId,
    });
    if (!lock.permitted) {
      return err(await entityWriteBlockedError(tx, "themes.set_asset", "theme", target.id, lock));
    }
  }

  // Verify the media row exists before binding (no-fallbacks: a
  // dangling FK would silently render a broken image).
  if (input.mediaId) {
    const found = (await tx.execute(sql`
        SELECT mime, sha256 FROM media_assets WHERE id = ${input.mediaId}::uuid AND deleted_at IS NULL LIMIT 1
      `)) as unknown as Array<{ mime: string; sha256: string }>;
    const media = found[0];
    if (!media) {
      return err({
        kind: "HandlerError",
        operation: "themes.set_asset",
        message: `media asset ${input.mediaId} not found — upload one via /api/media/upload first`,
        refusal: true,
      });
    }
    // The favicon is emitted as `<link rel="icon" type="<mime>">` in every
    // page's <head>; a PDF or video bound here would ship an unusable icon.
    if (input.slot === "favicon" && !media.mime.startsWith("image/")) {
      return err({
        kind: "HandlerError",
        operation: "themes.set_asset",
        message: `media asset ${input.mediaId} is ${media.mime}, not an image — the favicon slot needs an image (ICO, PNG or SVG); pick an image row from find_media`,
      });
    }
    // #1452 — every page without its own image publishes this one.
    if (input.slot === "socialShare") {
      const issue = await shareImageAssetIssue(tx, input.mediaId);
      if (issue)
        return err({ kind: "HandlerError", operation: "themes.set_asset", message: issue });
    }
    if (favicon) await recordFaviconRendition(tx, { id: input.mediaId, ...media }, favicon);
  }

  const column = SLOT_COLUMN[input.slot];
  // v0.11.4 (issue #76 follow-up) — asset binding is a deliberate
  // edit; flip origin same as token edits.
  const nextOrigin: "seed" | "ai" | "operator" =
    ctx.actorKind === "ai" ? "ai" : ctx.actorKind === "human" ? "operator" : target.origin;
  await tx.execute(sql`
      UPDATE themes
      SET ${sql.raw(column)} = ${input.mediaId === null ? null : sql`${input.mediaId}::uuid`},
          origin = ${nextOrigin},
          updated_at = now(),
          updated_by = ${ctx.actorId}::uuid
      WHERE id = ${target.id}::uuid
    `);

  const refreshed = await fetchThemeOrNull(tx, { id: target.id });
  if (!refreshed) {
    return err({
      kind: "HandlerError",
      operation: "themes.set_asset",
      message: "refresh-after-write returned no row",
      internal: true,
    });
  }
  await emitThemeWrite(tx, {
    actorId: ctx.actorId,
    chatBranchId: ctx.chatBranchId,
    chatTaskId: ctx.chatTaskId ?? null,
    opKind: "themes.set_asset",
    description: `themes.set_asset ${refreshed.slug} slot=${input.slot}`,
    theme: refreshed,
  });
  await recordAudit(tx, {
    actorId: ctx.actorId,
    requestId: ctx.requestId,
    operation: "themes.set_asset",
    input,
    succeeded: true,
    entityId: refreshed.id,
    resultSummary: `slot=${input.slot} mediaId=${input.mediaId ?? "(cleared)"}`,
  });
  return ok({ themeId: refreshed.id, asset: refreshed.assets[input.slot] });
}

// ────────────────────────────────────────────────────────────────────
// duplicate
// ────────────────────────────────────────────────────────────────────

const duplicateInput = z
  .object({
    sourceSlug: slugSchema,
    newSlug: slugSchema,
    newDisplayName: z.string().min(1).max(200),
    description: z.string().max(1000).optional(),
  })
  .strict()
  .refine((v) => v.sourceSlug !== v.newSlug, {
    message: "newSlug must differ from sourceSlug",
    path: ["newSlug"],
  });

export const duplicateThemeOp = defineOperation({
  name: "themes.duplicate",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: duplicateInput,
  output: z.object({ themeId: z.string(), slug: z.string() }),
  handler: async (ctx, input, tx) => {
    const source = await fetchThemeOrNull(tx, { slug: input.sourceSlug });
    if (!source) {
      return err({
        kind: "HandlerError",
        operation: "themes.duplicate",
        message: `source theme '${input.sourceSlug}' not found`,
        refusal: true,
      });
    }
    // Slug uniqueness pre-check.
    const dup = (await tx.execute(sql`
      SELECT 1 FROM themes WHERE slug = ${input.newSlug} LIMIT 1
    `)) as unknown as Array<{ exists: number }>;
    if (dup.length > 0) {
      return err({
        kind: "HandlerError",
        operation: "themes.duplicate",
        message: `theme slug '${input.newSlug}' already exists — pick a different slug or update the existing theme via update_theme_tokens`,
      });
    }
    // v0.11.4 (issue #76 follow-up) — origin reflects WHO duplicated.
    // Duplicate copies tokens but the row itself is a fresh creation,
    // so this isn't 'seed' — it's whichever actor wanted the variant.
    const newOrigin: "ai" | "operator" = ctx.actorKind === "ai" ? "ai" : "operator";
    const rows = (await tx.execute(sql`
      INSERT INTO themes (
        slug, display_name, description, origin, is_active, tokens,
        logo_media_id, logo_dark_media_id, favicon_media_id, social_share_media_id,
        updated_by
      )
      VALUES (
        ${input.newSlug},
        ${input.newDisplayName},
        ${input.description ?? null},
        ${newOrigin},
        false,
        ${JSON.stringify(source.tokens)}::text::jsonb,
        ${source.assets.logo?.mediaId === undefined || source.assets.logo === null ? null : sql`${source.assets.logo.mediaId}::uuid`},
        ${source.assets.logoDark === null ? null : sql`${source.assets.logoDark.mediaId}::uuid`},
        ${source.assets.favicon === null ? null : sql`${source.assets.favicon.mediaId}::uuid`},
        ${source.assets.socialShare === null ? null : sql`${source.assets.socialShare.mediaId}::uuid`},
        ${ctx.actorId}::uuid
      )
      RETURNING id::text AS id
    `)) as unknown as Array<{ id: string }>;
    const newId = rows[0]?.id;
    if (!newId) {
      return err({
        kind: "HandlerError",
        operation: "themes.duplicate",
        message: "insert returned no id",
      });
    }
    const newTheme = await fetchThemeOrNull(tx, { id: newId });
    if (!newTheme) {
      return err({
        kind: "HandlerError",
        operation: "themes.duplicate",
        message: "fetch-after-insert returned no row",
        internal: true,
      });
    }
    await emitThemeWrite(tx, {
      actorId: ctx.actorId,
      chatBranchId: ctx.chatBranchId,
      chatTaskId: ctx.chatTaskId ?? null,
      opKind: "themes.duplicate",
      description: `themes.duplicate ${input.sourceSlug} → ${input.newSlug}`,
      theme: newTheme,
    });
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "themes.duplicate",
      input,
      succeeded: true,
      entityId: newId,
      resultSummary: `${input.sourceSlug} → ${input.newSlug}`,
    });
    return ok({ themeId: newId, slug: input.newSlug });
  },
});

// ────────────────────────────────────────────────────────────────────
// import / export_dtcg
// ────────────────────────────────────────────────────────────────────

const importInput = z
  .object({
    /**
     * v0.11.1 (issue #76) — pre-parsed DTCG document. Format detection
     * moved to the AI tool (`autoDetectAndImport` in
     * @caelo-cms/shared) so the op surface stays parser-free.
     *
     * Validated by the shared `themeDocument` schema at the Validator
     * boundary per CLAUDE.md §4 (Zod at every boundary) — the handler
     * trusts its input type and doesn't redo validation. Callers that
     * feed malformed tokens get a structured Zod error from the
     * Validator before the handler ever runs.
     */
    tokens: themeDocument,
    /**
     * Target theme slug. If it exists, the import REPLACES its tokens
     * (asset FKs are untouched). If it doesn't exist, the import
     * rejects — minting a new theme goes through `propose_create_theme`
     * so the §11.A gate isn't bypassed.
     */
    themeSlug: slugSchema,
  })
  .strict();

export const importThemeOp = defineOperation({
  // v0.11.1 (issue #76) — renamed from `themes.import_dtcg`. v0.11.0
  // had no external consumers; the op now accepts pre-parsed tokens
  // (caller runs autoDetectAndImport in TS-land).
  name: "themes.import",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: importInput,
  output: z.object({ themeId: z.string() }),
  handler: async (ctx, input, tx) => {
    // input.tokens is already a validated ThemeDocument — the
    // themeDocument Zod schema ran at the Validator boundary
    // (CLAUDE.md §4). No redundant try/catch + handler-side validation.
    const validated: ThemeDocument = input.tokens;

    const target = await fetchThemeOrNull(tx, { slug: input.themeSlug });
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "themes.import",
        message: `theme '${input.themeSlug}' not found — mint a new theme via propose_create_theme first, then import into it.`,
        refusal: true,
      });
    }

    if (ctx.chatBranchId) {
      const lock = await checkAndAcquireEntityLock(tx, {
        kind: "theme",
        entityId: target.id,
        chatBranchId: ctx.chatBranchId,
        holderKey: ctx.chatTaskId,
      });
      if (!lock.permitted) {
        return err(await entityWriteBlockedError(tx, "themes.import", "theme", target.id, lock));
      }
    }

    // v0.11.4 (issue #76 follow-up) — import writes live (themes are
    // site-wide config; same rationale as `themes.update_tokens`).
    const nextOrigin: "seed" | "ai" | "operator" =
      ctx.actorKind === "ai" ? "ai" : ctx.actorKind === "human" ? "operator" : target.origin;
    await tx.execute(sql`
      UPDATE themes
      SET tokens = ${JSON.stringify(validated)}::text::jsonb,
          origin = ${nextOrigin},
          updated_at = now(),
          updated_by = ${ctx.actorId}::uuid
      WHERE id = ${target.id}::uuid
    `);
    const branched = !!ctx.chatBranchId;
    const nextTheme: Theme = { ...target, tokens: validated, origin: nextOrigin };
    await emitThemeWrite(tx, {
      actorId: ctx.actorId,
      chatBranchId: ctx.chatBranchId,
      chatTaskId: ctx.chatTaskId ?? null,
      opKind: "themes.import",
      description: `themes.import ${target.slug}${branched ? " (branched)" : ""}`,
      theme: nextTheme,
    });
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "themes.import",
      input: { themeSlug: input.themeSlug },
      succeeded: true,
      entityId: target.id,
      resultSummary: `imported tokens (categories=${Object.keys(validated).length})`,
    });
    return ok({ themeId: target.id });
  },
});

export const exportThemeDtcgOp = defineOperation({
  name: "themes.export_dtcg",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ themeSlug: slugSchema }).strict(),
  output: z.object({ body: z.string(), themeId: z.string() }),
  handler: async (_ctx, input, tx) => {
    const target = await fetchThemeOrNull(tx, { slug: input.themeSlug });
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "themes.export_dtcg",
        message: `theme '${input.themeSlug}' not found`,
        refusal: true,
      });
    }
    const body = exportDtcg({ tokens: target.tokens });
    return ok({ themeId: target.id, body });
  },
});

// ────────────────────────────────────────────────────────────────────
// list_history
// ────────────────────────────────────────────────────────────────────

/**
 * v0.11.4 (issue #76 follow-up) — surface theme_snapshots as a readable
 * changelog. The whole-blob `state` jsonb already carries displayName /
 * description / tokens / asset FKs at the time of each write; this op
 * joins to `site_snapshots` for op_kind + actor + chat-origin, returning
 * a per-write row the AI can scan to answer "how has this theme evolved?"
 * (and the operator can show in a "Theme history" panel later).
 *
 * Per CLAUDE.md §1A: every row carries decision-support context (who,
 * when, what changed at a glance) so the AI can reason without a second
 * tool call per entry.
 */
const historyEntrySchema = z.object({
  snapshotId: z.string(),
  createdAt: z.string(),
  opKind: z.string(),
  actorKind: z.enum(["human", "ai", "system", "plugin"]),
  actorName: z.string(),
  chatBranchId: z.string().nullable(),
  descriptionAtTime: z.string().nullable(),
  displayNameAtTime: z.string(),
  originAtTime: z.enum(["seed", "ai", "operator"]).nullable(),
  summary: z.string(),
});

export const listThemeHistoryOp = defineOperation({
  name: "themes.list_history",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      themeSlug: slugSchema.optional(),
      limit: z.number().int().min(1).max(100).default(20),
      /** #1538 — entries to skip, newest first, so a reader reaches older edits. */
      offset: z.number().int().min(0).default(0),
    })
    .strict(),
  output: z.object({ entries: z.array(historyEntrySchema), themeId: z.string() }),
  handler: async (_ctx, input, tx) => {
    const target = input.themeSlug
      ? await fetchThemeOrNull(tx, { slug: input.themeSlug })
      : await fetchThemeOrNull(tx, { active: true });
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "themes.list_history",
        message: input.themeSlug
          ? `theme '${input.themeSlug}' not found`
          : "no active theme — call list_themes",
        refusal: true,
      });
    }
    const rows = (await tx.execute(sql`
      SELECT
        ts.id::text                        AS snapshot_id,
        ss.created_at                      AS created_at,
        ss.op_kind                         AS op_kind,
        ss.description                     AS site_description,
        ss.chat_branch_id::text            AS chat_branch_id,
        a.kind                             AS actor_kind,
        a.display_name                     AS actor_name,
        ts.state->>'description'           AS theme_description_at_time,
        ts.state->>'displayName'           AS theme_display_name_at_time,
        ts.state->>'origin'                AS theme_origin_at_time
      FROM theme_snapshots ts
        JOIN site_snapshots ss ON ss.id = ts.site_snapshot_id
        JOIN actors a ON a.id = ss.actor_id
      WHERE ts.theme_id = ${target.id}::uuid
      ORDER BY ss.created_at DESC, ts.id DESC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `)) as unknown as Array<{
      snapshot_id: string;
      created_at: string | Date;
      op_kind: string;
      site_description: string;
      chat_branch_id: string | null;
      actor_kind: "human" | "ai" | "system" | "plugin";
      actor_name: string;
      theme_description_at_time: string | null;
      theme_display_name_at_time: string;
      theme_origin_at_time: "seed" | "ai" | "operator" | null;
    }>;
    const entries = rows.map((r) => ({
      snapshotId: r.snapshot_id,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      opKind: r.op_kind,
      actorKind: r.actor_kind,
      actorName: r.actor_name,
      chatBranchId: r.chat_branch_id,
      descriptionAtTime: r.theme_description_at_time,
      displayNameAtTime: r.theme_display_name_at_time,
      // Older snapshot rows (pre-0100) carry no origin key in state jsonb.
      originAtTime: r.theme_origin_at_time,
      summary: r.site_description,
    }));
    return ok({ entries, themeId: target.id });
  },
});
