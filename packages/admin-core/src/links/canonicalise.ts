// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #724 (rollout C) — write-time canonicalisation of internal links,
 * the I/O half. The pure rules live in `@caelo-cms/shared`
 * (`link-canonicalise.ts`); this module builds the site lookup they run
 * against and gives the write ops one call.
 *
 * Every write op that persists a link-carrying surface runs its input
 * through {@link canonicaliseLinksForWrite} BEFORE persisting, inside
 * the op's own transaction — the Validator boundary for checks that
 * need the database (a Zod schema cannot know which pages exist):
 *
 *   - content values      content_instances.create / .set_values (and
 *                         everything routed through them: create_many,
 *                         set_values_many, page_module_content.*, build_page)
 *   - module HTML + field defaults   modules.create / .update (and update_many)
 *   - layout HTML         layouts.create / .update
 *   - shared list entries lists.upsert_many / .patch_items_many / .promote_local
 *                         (ops/lists/_shared.ts)
 *
 * NOT covered (deliberately, out of scope for rollout C): CSS `url(...)`
 * media references — in inline `style` attributes and in the module /
 * layout `css` columns. They stay literal `/_caelo/media/<slug>` URLs,
 * resolved at build time as before; a renamed or deleted asset there is
 * caught by the media usage guards, not by a stored reference.
 *
 * Inside a chat that rebuilds an active site import, a link to one of
 * that run's planned-but-unbuilt pages is kept literal and recorded
 * against the run (`import-targets.ts`) instead of refused, for the
 * content values, module code and shared lists the run's
 * finalisation (`imports.resolve_links`) can rewrite. Layout HTML and
 * plugin-owned values keep the strict refusal.
 *
 * Internal copies (fork, duplicate, chat merge, snapshot revert) copy
 * stored references verbatim and are not re-canonicalised. Undo restores
 * whatever was stored, references included.
 *
 * #1600 — a media link that names a variant (`/_caelo/media/hero/webp-800`)
 * is refused when the asset has no such variant, on every surface above:
 * after the run, the variants of exactly the assets it named are read and
 * the shared `reportMissingMediaVariants` adds the issue, with the sizes
 * the asset has and the URL to write instead.
 */

import { createHash } from "node:crypto";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  collectLinkLiterals,
  describeLinkIssues,
  type ExecutionContext,
  type LinkCanonicaliseIssue,
  type LinkCanonicaliseRun,
  type LinkTargetLookup,
  linkCanonicaliseRun,
  normaliseLinkPath,
  reportMissingMediaVariants,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { PageRows } from "../lists/pages-view.js";
import { SHARED_DRAFT_PENDING } from "../redirects/model.js";
import {
  type ActiveImportTargets,
  type ImportLinkEntityKind,
  loadActiveImportTargets,
  type PendingLinkRecord,
} from "./import-targets.js";
import { type LinkTargetPage, type LinkTargets, loadLinkTargets } from "./link-targets.js";

/**
 * Does `apply` reach the site lookup at all? Most content edits carry no
 * link and skip loading pages / media / redirects. The probe runs the
 * canonicaliser itself against a lookup that only records being asked,
 * so "is there a link here" is decided by exactly the positions, trimming
 * and srcset splitting the real run uses — a hand-written string test
 * drifted from those (` /about` with a leading space slipped past it).
 *
 * When the lookup is never asked, the canonicaliser cannot have produced
 * a reference (that needs an answer), so `value` is the final result. It
 * CAN have recorded an issue that needs no answer — a malformed
 * `caelo:page/…` reference is broken whatever the site holds — so a probe
 * that recorded one also takes the real run, which reports it.
 */
export function probeLinkLookup<T>(apply: (run: LinkCanonicaliseRun) => T): {
  readonly needsLookup: boolean;
  readonly value: T;
} {
  let asked = false;
  const ask = (): null => {
    asked = true;
    return null;
  };
  const run = linkCanonicaliseRun({
    pageIdForPath: ask,
    mediaIdForSlug: ask,
    pageExists: () => ask() ?? false,
    mediaExists: () => ask() ?? false,
    isOwnHost: () => ask() ?? false,
  });
  const value = apply(run);
  return { needsLookup: asked || run.issues.length > 0, value };
}

/**
 * The site lookup for one scope: pages, media, redirects, own hosts.
 *
 * @param extraOwnHosts hosts that count as this site besides the base
 *   URL and the public domains — an import passes the migrated site's
 *   host, whose absolute self-links mean its (now imported) pages.
 * @param imports the active import runs of the writing chat (see
 *   `import-targets.ts`): a planned page already rebuilt resolves to its
 *   page, one not built yet is pending.
 * @param opts.pageRows the scope's page rows, when the caller read them
 *   already (see {@link loadLinkTargets}).
 */
export async function loadLinkTargetLookup(
  tx: TransactionRunner,
  chatBranchId: string | null,
  extraOwnHosts: readonly string[] = [],
  imports: ActiveImportTargets | null = null,
  opts: {
    readonly pageRows?: PageRows;
    readonly targetPages?: readonly LinkTargetPage[];
    /** See {@link loadLinkTargets}. */
    readonly drift?: Set<string>;
  } = {},
): Promise<
  LinkTargetLookup & {
    readonly targets: LinkTargets;
    readonly digests: LookupDigests;
    /**
     * Review of #1926 — the path a permanent redirect sends `path` to, or
     * null: a page created there answers `path` too, so a reference check
     * that asked `path` notes that one as well.
     */
    readonly redirectTargetOf: (path: string) => string | null;
  }
> {
  const targets = await loadLinkTargets(tx, chatBranchId, opts);
  const byPath = new Map<string, string>();
  for (const p of targets.pages) byPath.set(normaliseLinkPath(p.path), p.id);
  const pageIds = new Set(targets.pages.map((p) => p.id));
  const bySlug = new Map(targets.media.map((m) => [m.slug, m.id]));
  const mediaIds = new Set(targets.media.map((m) => m.id));

  // An old URL that PERMANENTLY redirects to a page IS that page (a
  // rename left the 301 behind; links written with the old path mean the
  // page). A temporary redirect (302 / 307) says the old URL comes back,
  // so pinning a link to its current destination would be a guess.
  // #1550 — the pending view: a rename's 301 is a Staged change until the
  // Publish live that ships it, and a removal pending takes a rule away.
  const redirects = (await tx.execute(sql`
    SELECT r.from_path, r.to_path FROM redirects r
    WHERE r.status_code IN (301, 308)
      AND NOT EXISTS (
        SELECT 1 FROM pending_redirects p
        WHERE p.address = r.address AND ${SHARED_DRAFT_PENDING}
      )
    UNION ALL
    SELECT p.from_path, p.to_path FROM pending_redirects p
    WHERE p.status_code IN (301, 308) AND ${SHARED_DRAFT_PENDING}
  `)) as unknown as { from_path: string; to_path: string }[];
  const redirectTo = new Map(
    redirects.map((r) => [normaliseLinkPath(r.from_path), normaliseLinkPath(r.to_path)]),
  );

  const hosts = new Set<string>(
    [...extraOwnHosts, ...(imports?.sourceHosts ?? [])].map((h) => h.toLowerCase()),
  );
  const base = (await tx.execute(sql`
    SELECT site_base_url FROM site_defaults WHERE id = 1 LIMIT 1
  `)) as unknown as { site_base_url: string | null }[];
  const siteBaseUrl = base[0]?.site_base_url;
  if (siteBaseUrl) {
    try {
      hosts.add(new URL(siteBaseUrl).host.toLowerCase());
    } catch {
      // A malformed stored base URL is reported by every build; here it
      // only means no absolute URL counts as own-domain.
    }
  }
  const domains = (await tx.execute(sql`
    SELECT hostname FROM domains WHERE kind = 'public'
  `)) as unknown as { hostname: string }[];
  for (const d of domains) hosts.add(d.hostname.toLowerCase());

  return {
    targets,
    digests: {
      paths: digestOf([
        ...[...redirectTo].map(([from, to]) => `${from}>${to}`).sort(),
        ...[...(imports?.runsByPath.keys() ?? [])].map((p) => `run:${p}`).sort(),
        ...[...(imports?.rebuiltByPath ?? [])].map(([p, id]) => `rebuilt:${p}>${id}`).sort(),
      ]),
      hosts: digestOf([...hosts].sort()),
    },
    pageIdForPath(path) {
      const direct = byPath.get(path);
      if (direct !== undefined) return direct;
      const to = redirectTo.get(path);
      const redirected = to === undefined ? undefined : byPath.get(to);
      if (redirected !== undefined) return redirected;
      // A planned page of the chat's import that is already rebuilt —
      // possibly under a translated slug — is the page its source path names.
      const rebuilt = imports?.rebuiltByPath.get(path);
      return rebuilt !== undefined && pageIds.has(rebuilt) ? rebuilt : null;
    },
    redirectTargetOf: (path) => (byPath.has(path) ? null : (redirectTo.get(path) ?? null)),
    mediaIdForSlug: (slug) => bySlug.get(slug) ?? null,
    pageExists: (id) => pageIds.has(id),
    mediaExists: (id) => mediaIds.has(id),
    isOwnHost: (host) => hosts.has(host),
    ...(imports ? { isPendingPagePath: (path: string) => imports.runsByPath.has(path) } : {}),
  };
}

/**
 * #1926 — what a link lookup answers besides the target pages and media:
 * the old paths it follows to a page (permanent redirects, an import's
 * planned and rebuilt pages) and the hosts it counts as the site's own. A
 * reference check that kept a page's findings checks the page again when
 * the one its references asked moved.
 */
export interface LookupDigests {
  readonly paths: string;
  readonly hosts: string;
}

function digestOf(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** The outcome of canonicalising one write. */
export type CanonicaliseOutcome<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly issues: readonly LinkCanonicaliseIssue[];
      /**
       * Links kept literal because they point at a page the chat's import
       * run will still build; the op records them against the entity it
       * wrote ({@link recordPendingImportLinks}). Null = none.
       */
      readonly pending: PendingLinkRecord | null;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly issues: readonly LinkCanonicaliseIssue[];
    };

/**
 * Canonicalise one write's link-carrying input.
 *
 * @param apply runs the shared canonicalise functions against the run;
 *   pure — it runs once as a probe (see {@link probeLinkLookup}) and once
 *   more against the real lookup when the input carries a link.
 * @param opts.previous the stored state this write replaces; its link
 *   literals are grandfathered (see shared `link-canonicalise.ts`).
 * @param opts.mode `strict` refuses on any issue with an AI-actionable
 *   message; `report` (imports) keeps unresolved literals and returns
 *   them as issues.
 * @param opts.pendingEntity the write records links to its chat's
 *   planned import pages against an entity of this kind (see
 *   `import-targets.ts`). Only writes that can record — and whose entity
 *   the run's finalisation can rewrite — pass it; every other write
 *   refuses such a link like any unknown path.
 */
export async function canonicaliseLinksForWrite<T>(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  apply: (run: LinkCanonicaliseRun) => T,
  opts: {
    readonly previous?: unknown;
    readonly mode?: "strict" | "report";
    readonly pendingEntity?: ImportLinkEntityKind;
  } = {},
): Promise<CanonicaliseOutcome<T>> {
  const probe = probeLinkLookup(apply);
  if (!probe.needsLookup) return { ok: true, value: probe.value, issues: [], pending: null };
  const imports =
    opts.pendingEntity !== undefined && ctx.chatBranchId
      ? await loadActiveImportTargets(tx, ctx.chatBranchId)
      : null;
  const lookup = await loadLinkTargetLookup(tx, ctx.chatBranchId ?? null, [], imports);
  const run = linkCanonicaliseRun(lookup, {
    mode: opts.mode ?? "strict",
    grandfathered: opts.previous === undefined ? new Set() : collectLinkLiterals(opts.previous),
  });
  const value = apply(run);
  // #1600 — a media link naming a variant its asset does not have would
  // stop every build that publishes it; refused here, with the sizes the
  // asset has.
  if (run.mediaVariantRefs.length > 0) {
    reportMissingMediaVariants(
      run,
      await loadMediaVariants(
        tx,
        run.mediaVariantRefs.map((r) => r.mediaId),
      ),
    );
  }
  if (run.mode === "strict" && run.issues.length > 0) {
    return { ok: false, message: describeLinkIssues(run.issues), issues: run.issues };
  }
  return {
    ok: true,
    value,
    issues: run.issues,
    pending: imports && run.pending.length > 0 ? { targets: imports, pending: run.pending } : null,
  };
}

/**
 * #1600 — every variant tag of exactly these assets (one indexed read by
 * primary key prefix); an asset without a row has none. Media variants are
 * not branch-scoped: an upload is visible to every chat at once.
 */
async function loadMediaVariants(
  tx: TransactionRunner,
  mediaIds: readonly string[],
): Promise<Map<string, string[]>> {
  const rows = (await tx.execute(sql`
    SELECT asset_id::text AS asset_id, variant FROM media_variants
     WHERE asset_id = ANY(${uuidArray([...new Set(mediaIds)])})
  `)) as unknown as { asset_id: string; variant: string }[];
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.asset_id, [...(out.get(r.asset_id) ?? []), r.variant]);
  return out;
}
