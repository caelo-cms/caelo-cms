// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #724 — the link index a deploy build resolves internal references
 * (`caelo:page/<id>`, `caelo:media/<id>`) against.
 *
 * Main-line only, like every other build query: a chat's branch never
 * ships. Drafts are loaded too — not to render them, but so a link to a
 * draft resolves as `unpublished` (the page exists, this build does not
 * ship it: warning at Stage, blocking at Publish live) instead of
 * `missing` (no such page: the render gate refuses the build).
 *
 * The generator runs outside admin-core (subprocess), so it reads the two
 * tables itself; admin-core's `links/link-targets.ts` is the branch-aware
 * twin for the editor preview. Both feed the same shared
 * `createSiteLinkIndex` — with the same link-resolve answer (rollout D:
 * the page-variant partition that sends a German page's links to German
 * pages) — which is what keeps preview and build URLs equal.
 */

import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  createSiteLinkIndex,
  type LinkIndexMedia,
  type LinkIndexPage,
  type LinkPageVariant,
  type LinkRenderEnv,
  type PageUrlStyle,
  type SiteLinkIndex,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/**
 * The render env of a deploy target. `dev` builds every page regardless
 * of status (a debugging surface), so links to drafts are not issues
 * there — the same semantics as the editor preview.
 */
export function linkEnvOfTarget(env: "dev" | "staging" | "production"): LinkRenderEnv {
  return env === "dev" ? "preview" : env;
}

/** The link index of a build, which also names pages for its error reports. */
export interface BuildLinkIndex extends SiteLinkIndex {
  /** The page's title, or null when unknown. */
  titleOf(pageId: string): string | null;
  /**
   * #1875 — the variant the page's references resolve in (its language), or
   * null: two pages of one variant get the same resolution of every
   * reference (`forPage`).
   */
  variantOf(pageId: string): string | null;
  /** #1878 — every live page the index knows: its path and status (part of its face). */
  readonly pageFacts: ReadonlyMap<string, { readonly path: string; readonly status: string }>;
  /** #1878 — every live media asset's slug, by id (a media change names its slug). */
  readonly mediaSlugs: ReadonlyMap<string, string>;
}

/**
 * Load the main-line link index for one build.
 *
 * @param plugins the build's plugin answers (in-process or over the
 *   generator's RPC); asked for the link-resolve partition only when a
 *   plugin contributes one.
 */
export async function loadBuildLinkIndex(
  tx: TransactionRunner,
  targetEnv: "dev" | "staging" | "production",
  pageUrlStyle: PageUrlStyle,
  plugins: BuildPluginServices,
): Promise<BuildLinkIndex> {
  const pages = (await tx.execute(sql`
    SELECT id::text AS id, current_path AS path, status, title
    FROM pages
    WHERE deleted_at IS NULL AND chat_branch_id IS NULL
  `)) as unknown as (LinkIndexPage & { readonly title: string })[];
  const media = (await tx.execute(sql`
    SELECT id::text AS id, slug FROM media_assets WHERE deleted_at IS NULL
  `)) as unknown as LinkIndexMedia[];
  const pageVariants =
    pages.length > 0 && (await plugins.hasLinkResolveContributors())
      ? await plugins.resolveLinkVariants(pages.map((p) => p.id))
      : undefined;
  return buildLinkIndexOf({ pages, media, targetEnv, pageUrlStyle, pageVariants });
}

/**
 * Epic #1872 (the Stage pipeline) — the link index of a build over rows
 * already read: a shard builds it from its bundle's tables.
 */
export function buildLinkIndexOf(args: {
  readonly pages: readonly (LinkIndexPage & { readonly title: string })[];
  readonly media: readonly LinkIndexMedia[];
  readonly targetEnv: "dev" | "staging" | "production";
  readonly pageUrlStyle: PageUrlStyle;
  readonly pageVariants?: ReadonlyMap<string, LinkPageVariant> | undefined;
}): BuildLinkIndex {
  const { pages, media, pageVariants } = args;
  const titles = new Map(pages.map((p) => [p.id, p.title]));
  return {
    ...createSiteLinkIndex({
      pages,
      media,
      env: linkEnvOfTarget(args.targetEnv),
      pageUrlStyle: args.pageUrlStyle,
      ...(pageVariants ? { pageVariants } : {}),
    }),
    titleOf: (pageId) => titles.get(pageId) ?? null,
    variantOf: (pageId) => pageVariants?.get(pageId)?.variant ?? null,
    pageFacts: new Map(pages.map((p) => [p.id, { path: p.path, status: p.status }])),
    mediaSlugs: new Map(media.map((m) => [m.id, m.slug])),
  };
}
