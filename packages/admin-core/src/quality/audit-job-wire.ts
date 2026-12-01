// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1359 — the quality audit's reports: what its job asks the admin
 * and what it gets back, in JSON. Shared by the job (quality/audit-job.ts)
 * and the admin (quality/audit-job-kind.ts).
 *
 *   start            the run to audit (the admin claims it), or `stop`
 *   source           one read a findings check needs (modules, layouts,
 *                    the page index, redirects, link issues, the site's
 *                    own URLs): the job holds no database credential
 *   plugin-findings  one call of an active plugin's audit operation (the
 *                    plugin host lives only in the admin): the older
 *                    `auditFindingsOperation`, or a plugin's one
 *                    whole-site call (`siteAuditOperation`, label `site`)
 *   feed-findings    a content-feed plugin's stored findings of the staged
 *                    pages (#1843): no plugin call
 *   result           the audit's outcome, recorded by
 *                    `quality_audits.record_result`
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import type { ClaimedAuditRun } from "./audit-run.js";
import type { StructurePageIndex } from "./checks/structure-listing.js";

/** What `start` answers. */
export type AuditStart =
  | {
      readonly kind: "run";
      readonly run: ClaimedAuditRun;
      /** Slugs of the active plugins whose older `auditFindingsOperation` runs in this audit. */
      readonly pluginContributors: readonly string[];
      /**
       * #1843 — the active plugins on the content feed's terms: page
       * findings read from the feed (`feed`), and the one whole-site call
       * (`siteAudit`).
       */
      readonly feedContributors: readonly {
        readonly slug: string;
        readonly feed: boolean;
        readonly siteAudit: boolean;
      }[];
    }
  | {
      readonly kind: "stop";
      /** Why there is nothing to audit (superseded, already settled, deleted). */
      readonly reason: string;
    };

/** The reads `source` serves, with their arguments. */
export const auditSourceRequestSchema = z.discriminatedUnion("name", [
  z.object({ name: z.literal("modules") }).strict(),
  z.object({ name: z.literal("layouts") }).strict(),
  z.object({ name: z.literal("pageIndex") }).strict(),
  z.object({ name: z.literal("redirects") }).strict(),
  z.object({ name: z.literal("siteUrls") }).strict(),
  z.object({ name: z.literal("reportedDraftLinks") }).strict(),
  z
    .object({
      name: z.literal("neverLivePageIds"),
      pageIds: z.array(z.string().uuid()).max(100_000),
    })
    .strict(),
  z
    .object({ name: z.literal("referenceIssues"), limit: z.number().int().min(1).max(1000) })
    .strict(),
]);

export type AuditSourceRequest = z.infer<typeof auditSourceRequestSchema>;

type ValueOf<M> = M extends ReadonlyMap<string, infer V> ? V : never;

/** {@link StructurePageIndex} as JSON: its maps and set as entry lists. */
export interface PageIndexWire {
  readonly pageTypes: [string, ValueOf<StructurePageIndex["pageTypes"]>][];
  readonly pages: [string, ValueOf<StructurePageIndex["pages"]>][];
  readonly siteHosts: string[];
  readonly variantGroups: [string, string][];
  readonly pageLayouts: [string, string][];
}

/** The page index as JSON. Pure. */
export function pageIndexToWire(index: StructurePageIndex): PageIndexWire {
  return {
    pageTypes: [...index.pageTypes.entries()],
    pages: [...index.pages.entries()],
    siteHosts: [...index.siteHosts],
    variantGroups: [...index.variantGroups.entries()],
    pageLayouts: [...index.pageLayouts.entries()],
  };
}

/** The page index back from JSON. Pure. */
export function pageIndexFromWire(wire: PageIndexWire): StructurePageIndex {
  return {
    pageTypes: new Map(wire.pageTypes),
    pages: new Map(wire.pages),
    siteHosts: new Set(wire.siteHosts),
    variantGroups: new Map(wire.variantGroups),
    pageLayouts: new Map(wire.pageLayouts),
  };
}

/** What `plugin-findings` carries: one call of one plugin's audit operation. */
export const auditPluginCallSchema = z
  .object({
    slug: z.string().regex(/^[a-z][a-z0-9-]{0,119}$/),
    label: z.string().min(1).max(40),
    args: z
      .object({
        pages: z
          .array(z.object({ pageId: z.string().uuid(), path: z.string().max(2048) }).strict())
          .max(100_000),
        // The facts the job read from the staged HTML (plugin-sdk
        // PluginAuditPageFacts). The plugin validates what it reads; the
        // admin bounds how much reaches it.
        facts: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
        // #1721 — a batch call of a plugin that answered batchPages "own":
        // `pages` are the batch's, and the admin adds the audit run the
        // plugin reads the other pages of the build by.
        batchPages: z.literal("own").optional(),
        // #1843 — a whole-site call (label `site`): how the build serves
        // page URLs; the admin adds the Stage's run.
        pageUrlStyle: z.enum(["directory", "no-extension"]).optional(),
      })
      .strict()
      .refine(
        (a) =>
          a.batchPages === undefined || (a.facts !== undefined && a.pages.length <= a.facts.length),
        { message: 'batchPages "own" belongs to a batch call, whose pages are its facts\' pages' },
      ),
  })
  .strict();

/**
 * #1839 — a plugin call's arguments as a digest both sides compute alike:
 * SHA-256 of their JSON with object keys sorted (the admin reads them
 * through a schema, which may order keys its own way). With the call's
 * label it names the call in the admin's record of the audit's plugin
 * calls (`quality_audit_plugin_calls`).
 */
export function pluginCallDigest(args: unknown): string {
  const text = JSON.stringify(args, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) sorted[k] = (value as Record<string, unknown>)[k];
    return sorted;
  });
  return createHash("sha256").update(text).digest("hex");
}

/**
 * What `plugin-findings-recorded` carries (#1839): a later attempt asks
 * for the answer the admin recorded for one plugin call before it sends
 * the call with its arguments (a batch's facts are a megabyte, uploaded
 * in parts: on a busy database that alone can outlast the call's budget).
 */
export const auditPluginRecordedSchema = z
  .object({
    slug: auditPluginCallSchema.shape.slug,
    label: auditPluginCallSchema.shape.label,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** #1843 — the label of a plugin's one whole-site call (`siteAuditOperation`). */
export const SITE_CALL_LABEL = "site";

/** #1843 — what `feed-findings` carries: one content-feed plugin. */
export const auditFeedFindingsSchema = z
  .object({ slug: z.string().regex(/^[a-z][a-z0-9-]{0,119}$/) })
  .strict();
