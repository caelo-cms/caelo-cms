// SPDX-License-Identifier: MPL-2.0

/**
 * Typed `state` payloads for snapshot rows. The JSONB column on each
 * snapshot table holds these shapes verbatim. `schemaVersion` is on every
 * shape so revert ops can grow a version-shape map when payloads evolve;
 * P4 only has version 1.
 *
 * The shapes intentionally mirror the live-row shape (snake_case mapped to
 * camelCase) so the revert op can splat back into the live row without a
 * field-by-field translation.
 */

import type {
  ListItem,
  ListTypeDef,
  MaxImagePreview,
  ModuleKind,
  PageTypeDef,
  SeoOrigins,
  StaticFileContentType,
} from "@caelo-cms/shared";

export type StateSchemaVersion = 1;

/**
 * Epic #1893 — the plugin module template a module was copied from
 * (`modules.source_*`, migration 1051). It decides whether the library
 * offers an update and whether the Stage's `plugin-module-contract` check
 * asks the plugin about the copy, so every snapshot carries it.
 */
export interface ModuleOrigin {
  readonly pluginId: string;
  readonly template: string;
  readonly version: string;
  readonly digest: string;
}

export interface ModuleState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly displayName: string;
  /**
   * #1746 — the catalog metadata `list_modules` shows (what the module is
   * for, its role). A chat's edit of them is branch state like every other
   * column, so the snapshot carries them. `undefined` only on snapshots
   * written before #1746: they never captured them, so a merge or revert
   * of one leaves the live columns as they are instead of inventing values.
   */
  readonly description?: string;
  readonly kind?: ModuleKind;
  /** v0.12.3 (issue #106) — stable module `type`, captured so revert
   *  restores the NOT NULL column. Snapshots written before 0103 lack
   *  it; the parse-upgrade falls back to `slug` (matching how 0103
   *  backfilled the live rows). */
  readonly type: string;
  readonly html: string;
  readonly css: string;
  readonly js: string;
  /** v0.4.0 — module field schema (captured for snapshot-restore). */
  readonly fields: unknown[];
  readonly deletedAt: string | null;
  /**
   * Epic #1893 — the template the module is a copy of; null for a module
   * the site wrote itself. `undefined` only on snapshots written before
   * it was captured: a merge or revert of one leaves the live columns as
   * they are.
   */
  readonly origin?: ModuleOrigin | null;
}

/**
 * v0.4.0 — Page-placement content state. One row per placement
 * (page + block + position).
 */
export interface PageModuleContentState {
  readonly schemaVersion: StateSchemaVersion;
  readonly pageId: string;
  readonly blockName: string;
  readonly position: number;
  readonly contentValues: Record<string, unknown>;
  readonly version: number;
}

export interface TemplateState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly displayName: string;
  readonly html: string;
  readonly css: string;
  readonly deletedAt: string | null;
  readonly blocks: readonly {
    readonly name: string;
    readonly displayName: string;
    readonly position: number;
  }[];
}

export interface PageState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly title: string;
  /** #1142 — the breadcrumb / navigation label (0358 backfilled every older snapshot). */
  readonly shortTitle: string;
  readonly templateId: string;
  readonly status: "draft" | "published";
  readonly version: number;
  readonly deletedAt: string | null;
  /**
   * 0263 — the parent page (nested URLs), null at top level. `undefined`
   * only on snapshots written before 0263: they never captured a parent,
   * so replaying them (merge / revert) leaves the live column untouched
   * instead of inventing a value.
   */
  readonly parentPageId?: string | null;
  /**
   * Only on a chat's PENDING rename / move whose caller asked for no
   * 301s from the old URLs (`redirectFromOld: "skip"`): the publish that
   * makes the move live honours it. Never set on live-state snapshots.
   */
  readonly pendingRedirects?: "skip";
  /** Epic #1107 — the page type (0351 backfilled every older snapshot). */
  readonly pageTypeId: string;
  /**
   * #1276 — whether someone chose `pageTypeId` (0443 backfilled every older
   * snapshot: false only on the old stored default type).
   */
  readonly pageTypeConfirmed: boolean;
  /** Property values, validated against the page type. */
  readonly properties: Readonly<Record<string, unknown>>;
  /** Terms as `caelo:term/<listId>/<itemId>`, materialised into `page_terms` at merge. */
  readonly terms: readonly string[];
  /**
   * #1156 — the page's SEO fields (`pages_seo`), present exactly when this
   * snapshot (or the branch state it was built on) WROTE them: an SEO op
   * sets it, a later edit of the same page on the branch carries it along.
   * SEO belongs to the page, so a chat's SEO edit is a pending page change,
   * merged by Stage, undone with the chat, restored by a revert.
   * `undefined` = this snapshot did not change SEO: replaying it (merge /
   * revert) leaves the live row untouched, so an SEO write outside the
   * chat made meanwhile survives a Stage of the chat's title edit.
   */
  readonly seo?: PageSeoState;
}

/**
 * #1156 — one page's SEO fields as a page snapshot carries them (the
 * `pages_seo` columns, camelCased; `updated_at` / `updated_by` are stamped
 * by whoever writes the live row).
 */
export interface PageSeoState {
  /** #1752 — the page's own `<title>`; "" = its page type's or the site's template. */
  readonly seoTitle: string;
  readonly metaDescription: string;
  /** #1752 — own og:title / og:description; "" = shared from the SEO title / description. */
  readonly ogTitle: string;
  readonly ogDescription: string;
  readonly ogImageAssetId: string | null;
  readonly canonicalUrl: string | null;
  readonly noindex: boolean;
  /** #1752 — the robots directives besides `noindex` (`RobotsDirectives`). */
  readonly nofollow: boolean;
  readonly noarchive: boolean;
  readonly nosnippet: boolean;
  readonly noimageindex: boolean;
  readonly maxSnippet: number | null;
  readonly maxImagePreview: MaxImagePreview;
  readonly maxVideoPreview: number | null;
  /** #1752 — content instances of the page's placements rendered with `data-nosnippet` (sorted). */
  readonly nosnippetContent: readonly string[];
  /** #1752 — who wrote each non-empty own text (complete: `completeSeoOrigins`). */
  readonly origins: SeoOrigins;
  readonly changefreq: string;
  readonly priority: number;
  /** Fill-once marker: set by the first autofill, never cleared by one. */
  readonly autofilledAt: string | null;
  readonly optimizedAt: string | null;
}

/**
 * Page layout state — the ordered (block, module) tuples that make up
 * a page's main content slot.
 *
 * v0.4.0–v0.11.x carried only `{ blockName, moduleIds }`. v0.12.0 adds
 * `placements` carrying the full `(moduleId, contentInstanceId, syncMode)`
 * triple so chat.publish can re-insert page_modules rows with the new
 * NOT NULL content_instance_id column populated.
 *
 * `moduleIds` is retained for backward-compatibility with pre-v0.12
 * snapshots: when reverting an old snapshot, `placements` is undefined,
 * the merger falls back to `moduleIds`, and mints a fresh unsynced
 * content_instance per placement.
 */
export interface PageLayoutPlacement {
  readonly moduleId: string;
  readonly contentInstanceId: string;
  readonly syncMode: "synced" | "unsynced";
}

export interface PageLayoutState {
  readonly schemaVersion: StateSchemaVersion;
  readonly blocks: readonly {
    readonly blockName: string;
    /** Pre-v0.12 shape. Always present so old snapshots can be reverted. */
    readonly moduleIds: readonly string[];
    /** v0.12.0+ — full placement metadata. Producers ALWAYS set this. */
    readonly placements?: readonly PageLayoutPlacement[];
  }[];
}

/**
 * v0.12.0 — content_instance state. One row per identity-bearing content
 * instance. Reverting copies back into the live `content_instances` row;
 * for branch overlays, the renderer reads this state via
 * `loadContentInstanceStateWithBranchOverlay` so chained branched edits
 * compose correctly (same pattern as `loadModuleStateWithBranchOverlay`
 * fixed for modules in v0.10.0).
 */
export interface ContentInstanceState {
  readonly schemaVersion: StateSchemaVersion;
  readonly moduleId: string;
  readonly slug: string | null;
  readonly displayName: string | null;
  readonly values: Record<string, unknown>;
  readonly version: number;
  readonly deletedAt: string | null;
}

/**
 * Issue #1461 — whole state of one `static_files` row. `path` never changes
 * on a row (a rename is a delete plus a new path), so restoring a state can
 * never collide with another row.
 */
export interface StaticFileState {
  readonly schemaVersion: StateSchemaVersion;
  readonly path: string;
  readonly contentType: StaticFileContentType;
  readonly body: string;
  readonly purpose: string;
  readonly version: number;
  readonly deletedAt: string | null;
}

/**
 * v0.11.0 (#45) — whole-blob state for one `themes` row. Stored in
 * `theme_snapshots.state` by the shared emitSnapshot path. The shape
 * matches the live `themes` row + the four media FK ids; restoring a
 * snapshot copies the values back into the live row.
 *
 * Theme is small enough (one DTCG document + four media FK ids) that
 * whole-blob is sufficient for revert.
 */
export interface ThemeState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly displayName: string;
  readonly description: string | null;
  /**
   * v0.11.4 (issue #76 follow-up) — provenance at time of snapshot.
   * Older snapshot rows (pre-0100) carry no origin in their state jsonb;
   * the revert path treats absence as 'seed' (the column's default).
   * Optional in the type to keep historical-state reads typed.
   */
  readonly origin?: "seed" | "ai" | "operator";
  readonly isActive: boolean;
  readonly tokens: unknown;
  readonly assets: {
    readonly logo: string | null;
    readonly logoDark: string | null;
    readonly favicon: string | null;
    readonly socialShare: string | null;
  };
  /**
   * Epic #1893 part C — the mail frame, in the snapshots of a write that
   * set it (`mail_design.set_frame`); absent in every other theme write.
   */
  readonly mailFrame?: string | null;
  readonly deletedAt: string | null;
}

/**
 * Epic #1107 — whole-entity state of a list type (`list_types` row). The
 * definition is the full ListTypeDef (`@caelo-cms/shared` lists).
 */
export interface ListTypeState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly definition: ListTypeDef;
  readonly version: number;
  readonly deletedAt: string | null;
}

/** Epic #1107 — whole-entity state of a shared list (`lists` row). */
export interface ListState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly name: string;
  readonly purpose: string;
  readonly listTypeId: string;
  readonly items: readonly ListItem[];
  readonly version: number;
  readonly deletedAt: string | null;
}

/** Epic #1107 — whole-entity state of a page type (`page_types` row). */
export interface PageTypeState {
  readonly schemaVersion: StateSchemaVersion;
  readonly slug: string;
  readonly definition: PageTypeDef;
  readonly version: number;
  readonly deletedAt: string | null;
}
