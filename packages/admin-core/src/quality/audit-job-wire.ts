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
 *   plugin-findings  a plugin's one whole-site call of the audit
 *                    (`siteAuditOperation`, label `site`; the plugin host
 *                    lives only in the admin)
 *   feed-findings    a content-feed plugin's stored findings of the staged
 *                    pages (#1843): no plugin call
 *   facts-read       the kept facts of staged pages (#1885), by the key
 *                    of the file each was taken from
 *   facts-parts-read the parts those facts name (each once per site)
 *   facts-write      facts the job took of pages it read, to keep
 *   stored-facts     the facts a pipeline Stage took while it rendered
 *                    (epic #1872): one kept object per chunk, as kept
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
  // Epic #1893 — the copies of plugin module templates, with their plugins' answers.
  z.object({ name: z.literal("moduleContract") }).strict(),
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

/** #1843 — the label of a plugin's one whole-site call (`siteAuditOperation`). */
export const SITE_CALL_LABEL = "site";

/** What `plugin-findings` carries: a plugin's one whole-site call. */
export const auditPluginCallSchema = z
  .object({
    slug: z.string().regex(/^[a-z][a-z0-9-]{0,119}$/),
    label: z.literal(SITE_CALL_LABEL),
    args: z
      .object({
        pages: z
          .array(z.object({ pageId: z.string().uuid(), path: z.string().max(2048) }).strict())
          .max(100_000),
        // How the build serves page URLs; the admin adds the Stage's run.
        pageUrlStyle: z.enum(["directory", "no-extension"]),
      })
      .strict(),
  })
  .strict();

/** The arguments the job sends with a whole-site call (the admin adds the Stage's run). */
export type SiteAuditCallArgs = z.infer<typeof auditPluginCallSchema>["args"];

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
 * the call with its arguments again.
 */
export const auditPluginRecordedSchema = z
  .object({
    slug: auditPluginCallSchema.shape.slug,
    label: auditPluginCallSchema.shape.label,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** #1843 — what `feed-findings` carries: one content-feed plugin. */
export const auditFeedFindingsSchema = z
  .object({ slug: z.string().regex(/^[a-z][a-z0-9-]{0,119}$/) })
  .strict();

/** A facts key: SHA-256 hex (page-facts-pipeline.ts `factsKey`). */
const factsKeySchema = z.string().regex(/^[0-9a-f]{64}$/);

/** A part's digest: 128 bits of the SHA-256 of its JSON, base64url (page-facts-parts.ts). */
const partDigestSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

/** #1885 — what `facts-read` carries: the pages and the key their facts must have. */
export const auditFactsReadSchema = z
  .object({
    pages: z.array(z.object({ pageId: z.string().uuid(), key: factsKeySchema }).strict()).max(1000),
  })
  .strict();

/**
 * #1885 — one page's kept record on the wire: the dependencies its facts
 * noted, the record as the gzip of its JSON, base64 (the admin keeps it
 * without reading it), and the parts it names.
 */
export const wireKeptFactsSchema = z
  .object({
    pageId: z.string().uuid(),
    key: factsKeySchema,
    deps: z.record(z.string().min(1).max(300), z.string().max(200)),
    facts: z
      .string()
      .min(1)
      .max(4 * 1024 * 1024),
    parts: z.array(partDigestSchema).max(10_000),
  })
  .strict();

export type WireKeptFacts = z.infer<typeof wireKeptFactsSchema>;

/** #1885 — one part on the wire: its digest and its items as gzip of their JSON, base64. */
export const wireFactsPartSchema = z
  .object({
    digest: partDigestSchema,
    items: z
      .string()
      .min(1)
      .max(4 * 1024 * 1024),
  })
  .strict();

export type WireFactsPart = z.infer<typeof wireFactsPartSchema>;

/** #1885 — what `facts-parts-read` carries: the parts the job holds no items of. */
export const auditFactsPartsReadSchema = z
  .object({ digests: z.array(partDigestSchema).max(1000) })
  .strict();

/** #1885 — the most records one `facts-write` report carries. */
export const FACTS_WRITE_MAX_PAGES = 200;

/** #1885 — the most parts one `facts-write` report carries, whatever its records. */
export const FACTS_WRITE_MAX_PARTS = 5000;

/**
 * #1885 review — the most characters of facts (gzip, base64) one
 * `facts-write` report carries; one record or part larger than that goes
 * alone (each is at most 4 MiB). Far under the reporter's upload limit
 * (128 parts of 1 MiB), and what the admin holds of one report at once.
 */
export const FACTS_WRITE_MAX_CHARS = 16 * 1024 * 1024;

/** #1885 — what `facts-write` carries: records, and the parts the store does not keep yet. */
export const auditFactsWriteSchema = z
  .object({
    pages: z.array(wireKeptFactsSchema).max(FACTS_WRITE_MAX_PAGES),
    parts: z.array(wireFactsPartSchema).max(FACTS_WRITE_MAX_PARTS),
  })
  .strict();

/** Epic #1872 — the most kept facts objects one `stored-facts` report asks for. */
export const STORED_FACTS_MAX_PACKS = 64;

/**
 * Epic #1872 — the most characters (base64) one `stored-facts` answer
 * carries: the admin answers the first of the objects asked for up to
 * this, at least one, and the job asks for the rest again.
 */
export const STORED_FACTS_ANSWER_CHARS = 8 * 1024 * 1024;

/** Epic #1872 — what `stored-facts` carries: the chunks whose kept facts the job asks for. */
export const auditStoredFactsSchema = z
  .object({
    packs: z
      .array(
        z
          .object({ runId: z.string().uuid(), chunk: z.number().int().min(0).max(1_000_000) })
          .strict(),
      )
      .min(1)
      .max(STORED_FACTS_MAX_PACKS),
  })
  .strict();

/** One kept facts object on the wire: its bytes as base64, null when the store holds none. */
export interface WireStoredFacts {
  readonly runId: string;
  readonly chunk: number;
  readonly facts: string | null;
}
