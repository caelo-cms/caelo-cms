// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 (review of #1843, decision 5) — a shipped plugin's measurement
 * travels with its release. CI measures every shipped plugin's content-feed
 * handlers (admin-core `shipped-feed-cost.test.ts`) and checks that the
 * plugin package carries exactly that result in `feed-cost.json`, bound to
 * the release it measured (its slug, version and declarations digest,
 * {@link feedCostDigest}). The
 * image ships the file beside the plugin's dist; the approval card of a
 * release that waits for the Owner reads it ({@link readShippedFeedCost}).
 *
 * Nothing of a release that waits for approval runs in the admin to show
 * its cost: activation is a hard state (CLAUDE.md §2), and measuring there
 * ran the release's handlers in the admin process, unsandboxed, while the
 * approval op held its transaction.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseManifestDigest } from "@caelo-cms/plugin-sandbox";
import {
  manifestFromDefinition,
  type PluginDefinition,
  type PluginManifest,
} from "@caelo-cms/plugin-sdk";
import { z } from "zod";
import {
  type CostMeasurement,
  describeCost,
  measureFeedCost,
  type OperationRunner,
} from "./measure.js";

/** The file a shipped plugin's package carries its measurement in. */
export const SHIPPED_FEED_COST_FILE = "feed-cost.json";

/**
 * The digest a measurement is bound to: the release's manifest digest
 * without its client files. A client file can be text a function's source
 * is built into (site-search's runtime script), and that text is the
 * toolchain's: the dist `tsc` emits, a test's transpile and a coverage run
 * each give another, so the full manifest digest of one release differs
 * between CI and the image. What it reads per page depends on its feed
 * declarations and handlers, never on the browser files it ships; with the
 * version, this names the release the measurement is of.
 */
export function feedCostDigest(manifest: PluginManifest): string {
  const { clientFiles: _clientFiles, ...declarations } = manifest;
  return releaseManifestDigest(declarations as PluginManifest);
}

const sample = z
  .object({
    pages: z.number().int().positive(),
    calls: z.number().int().nonnegative(),
    rows: z.number().int().nonnegative(),
    largest: z.object({ call: z.string(), rows: z.number().int().nonnegative() }).nullable(),
  })
  .strict();

/** One handler's cost, as {@link measureFeedCost} reports it. */
const handlerCost = z
  .object({
    handler: z.string().min(1),
    small: sample,
    large: sample,
    grew: z
      .object({
        what: z.enum(["storage calls", "rows read", "full passes asked for"]),
        smallPerPage: z.number(),
        largePerPage: z.number(),
        largest: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

/** A {@link CostMeasurement} as stored (a release's file, a submission's row). */
export const costMeasurement = z
  .object({
    handlers: z.array(handlerCost),
    refusal: z.string().nullable(),
    unfinished: z.string().nullable().optional(),
  })
  .strict();

/** `feed-cost.json`: one release's measurement, and the release it measured. */
export const shippedFeedCost = z
  .object({
    slug: z.string().min(1),
    version: z.string().min(1),
    /** {@link feedCostDigest} of the release's manifest. */
    declarationsDigest: z.string().regex(/^[0-9a-f]{64}$/),
    handlers: z.array(handlerCost),
    refusal: z.string().nullable(),
  })
  .strict();

export type ShippedFeedCost = z.infer<typeof shippedFeedCost>;

/**
 * Measure a shipped plugin's release as CI does, into the record its
 * package carries. In-process: for CI and for writing the file, never for
 * an admin (see the file header).
 *
 * @returns null for a plugin without a content feed (it carries no file).
 */
export async function measureShippedRelease(
  def: PluginDefinition<never>,
): Promise<ShippedFeedCost | null> {
  if (!def.contentFeed) return null;
  const manifest: PluginManifest = manifestFromDefinition(def);
  const run: OperationRunner = async (op, ctx, args) =>
    (def.operations[op] as (c: unknown, a: unknown) => Promise<unknown>)(ctx, args);
  const m: CostMeasurement = await measureFeedCost(manifest, run);
  return {
    slug: manifest.slug,
    version: manifest.version,
    declarationsDigest: feedCostDigest(manifest),
    handlers: m.handlers.map((h) => ({ ...h })),
    refusal: m.refusal,
  };
}

/** What a waiting release's package says about its cost. */
export type ShippedCostReading =
  | { readonly kind: "measured"; readonly cost: CostMeasurement }
  | { readonly kind: "missing"; readonly why: string };

/** The release a measurement must be of. */
interface MeasuredRelease {
  readonly slug: string;
  readonly version: string;
  readonly declarationsDigest: string;
}

/**
 * A measurement record (`raw`, the file's or a release entry's) read for
 * `release`: measured when it is of exactly that release.
 *
 * @param where what carried it, for the reason it does not count.
 */
function readingOf(raw: unknown, release: MeasuredRelease, where: string): ShippedCostReading {
  const parsed = shippedFeedCost.safeParse(raw);
  if (!parsed.success)
    return {
      kind: "missing",
      why: `its ${where} is unreadable (${parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")})`,
    };
  const record = parsed.data;
  if (
    record.slug !== release.slug ||
    record.version !== release.version ||
    record.declarationsDigest !== release.declarationsDigest
  )
    return {
      kind: "missing",
      why: `its ${where} measured another release (${record.slug} ${record.version}, declarations ${record.declarationsDigest.slice(0, 12)}), not this one (${release.version}, declarations ${release.declarationsDigest.slice(0, 12)})`,
    };
  return { kind: "measured", cost: { handlers: record.handlers, refusal: record.refusal } };
}

/**
 * The measurement `pluginDir` carries for the release `slug`@`version`
 * with declarations digest `declarationsDigest` ({@link feedCostDigest}).
 *
 * @param pluginDir the plugin's package directory; null when the plugin
 *   was handed to the host as a definition (tests), which carries no file.
 */
export function readShippedFeedCost(
  pluginDir: string | null,
  release: MeasuredRelease,
): ShippedCostReading {
  const path = pluginDir === null ? null : join(pluginDir, SHIPPED_FEED_COST_FILE);
  if (path === null || !existsSync(path))
    return { kind: "missing", why: `the release carries no ${SHIPPED_FEED_COST_FILE}` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return {
      kind: "missing",
      why: `its ${SHIPPED_FEED_COST_FILE} is unreadable (${e instanceof Error ? e.message.slice(0, 200) : String(e)})`,
    };
  }
  return readingOf(raw, release, SHIPPED_FEED_COST_FILE);
}

/**
 * #1894 — the approval card of a release offered before it is installed
 * (Settings → Updates): the measurement the signed release manifest names
 * for the plugin (`plugins[].feedCost`, the same record as its
 * feed-cost.json), in the Owner's words. Nothing of the release is on this
 * install yet; nothing runs to tell.
 *
 * @returns no line for a plugin without a content feed.
 */
export function releaseEntryCost(entry: {
  readonly slug: string;
  readonly version: string;
  readonly manifest: unknown;
  readonly feedCost?: unknown;
}): string[] {
  const manifest = entry.manifest as PluginManifest;
  if (!manifest?.contentFeed) return [];
  const reading =
    entry.feedCost === undefined
      ? ({ kind: "missing", why: "the release names no measurement of it" } as const)
      : readingOf(
          entry.feedCost,
          {
            slug: entry.slug,
            version: entry.version,
            declarationsDigest: feedCostDigest(manifest),
          },
          "release entry's measurement",
        );
  return costLines(reading);
}

/** A reading in the Owner's words: the measurement, or that it is not measured. */
export function costLines(reading: ShippedCostReading): string[] {
  if (reading.kind === "measured") return describeCost(reading.cost);
  return [
    `Not measured: ${reading.why}. Caelo measures every shipped plugin before a release; this release came without its result, so what it reads per page is unknown. Report it (bug_report) before you approve it.`,
  ];
}
