// SPDX-License-Identifier: MPL-2.0

/**
 * Embed verdicts: which modules reach a third party, and what was decided
 * about each (`module_guards`).
 *
 * ## Where the judgement runs (#1214, #1267, #1843)
 *
 * Judging a module means reading its source and every content value it
 * renders with — the vendor URL usually sits in a value, not in markup.
 * Doing that for the whole site on every preview made a render's cost
 * grow with the site.
 *
 * So the judgement is STORED and kept current where content changes: the
 * content feed's draft feed (feed.ts) hands every module and
 * content-instance change, on its branch, with this plugin's rows for it,
 * and the handler answers the verdicts and value hosts to store. A chat's
 * verdicts live on its branch and publish with it. The feed's full pass
 * (activation, a new version) judges every module of main the same way.
 *
 * Render hooks then read verdicts only, handed to them with each render
 * chunk (`renderOwnRows`): no module or content-instance list on the
 * render path. The deferral gate still judges the content it is handed,
 * so an edit the verdicts have not caught up with is withheld, never
 * shipped.
 *
 * The AI's tools (`list_embeds`, `classify_embed`, …) read what they
 * decide about on demand ({@link scanEmbeds}).
 */

import {
  BULK_KEYS_MAX,
  type PluginAdminQuery,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { moduleSourceHosts } from "./scan.js";
import { adminQueryOf, cmsOf, type GuardRow } from "./storage.js";
import { valueHostsOfModules } from "./value-hosts.js";

/**
 * Which consent category a set of third-party hosts falls under, or
 * null when any of them is unrecognised.
 *
 * Null is deliberately sticky: one unknown host makes the whole module
 * unclassified, because the known ones say nothing about what the
 * unknown one does.
 */
export function classifyHosts(hosts: ReadonlyArray<string>): string | null {
  let strongest: string | null = null;
  for (const host of hosts) {
    const match = Object.entries(HOST_CATEGORIES).find(
      ([domain]) => host === domain || host.endsWith(`.${domain}`),
    );
    if (!match) return null;
    const category = match[1];
    // Marketing wins over analytics: a module carrying both must be
    // held to the stricter of the two.
    if (category === "marketing" || strongest === null) strongest = category;
  }
  return strongest;
}

/**
 * Vendors whose category is not in question, so the common cases need
 * no operator decision. Everything else is `pending` until someone
 * says otherwise — the list is a shortcut, never a judgement that an
 * absent host is harmless.
 */
const HOST_CATEGORIES: Readonly<Record<string, string>> = {
  "youtube.com": "marketing",
  "youtube-nocookie.com": "functional",
  "vimeo.com": "marketing",
  "google.com": "marketing",
  "googleapis.com": "marketing",
  "gstatic.com": "functional",
  "googletagmanager.com": "marketing",
  "google-analytics.com": "analytics",
  "doubleclick.net": "marketing",
  "facebook.net": "marketing",
  "facebook.com": "marketing",
  "twitter.com": "marketing",
  "x.com": "marketing",
  "linkedin.com": "marketing",
  "instagram.com": "marketing",
  "hotjar.com": "analytics",
  "openstreetmap.org": "functional",
  "soundcloud.com": "marketing",
  "spotify.com": "marketing",
};

/** A module's third-party hosts now, next to the verdict stored for it (if any). */
export interface EmbedScan {
  readonly moduleId: string;
  readonly moduleSlug: string;
  /** Site chrome (header, footer, navigation): withheld, it vanishes from every page. */
  readonly siteChrome: boolean;
  readonly hosts: string[];
  readonly guard: GuardRow | undefined;
}

/** The verdict a guard row should hold, as stored fields. */
type GuardVerdict = Pick<GuardRow, "category_key" | "detected_hosts" | "status" | "decided_by">;

/**
 * What a module's guard should say given the hosts it reaches now (the
 * same `moduleHosts` judgement the render-time gate applies):
 *
 * - `null` — no third-party host; any stored guard is stale.
 * - the stored guard — the hosts it was decided about are unchanged.
 * - a fresh verdict — vendor-table classification, else pending.
 */
export function verdictFor(scan: EmbedScan): GuardVerdict | null {
  if (scan.hosts.length === 0) return null;
  const existing = scan.guard;
  if (existing && JSON.stringify(existing.detected_hosts ?? []) === JSON.stringify(scan.hosts)) {
    return existing;
  }
  // Hosts changed under an existing verdict (or none was recorded): the
  // decision was made about a different set, so it no longer applies.
  const known = classifyHosts(scan.hosts);
  return {
    category_key: known ?? existing?.category_key ?? "marketing",
    detected_hosts: scan.hosts,
    status: known ? "gated" : "pending",
    decided_by: known ? "vendor-table" : "",
  };
}

/** The stored guard of each of these modules, in one read per 10,000 ids. */
export async function guardsByModule(
  q: PluginAdminQuery,
  moduleIds: ReadonlyArray<string>,
): Promise<Map<string, GuardRow>> {
  const ids = [...new Set(moduleIds)];
  const out = new Map<string, GuardRow>();
  for (let i = 0; i < ids.length; i += BULK_KEYS_MAX)
    for (const g of await q.readByKeys<string, GuardRow>(
      "module_guards",
      "module_id",
      ids.slice(i, i + BULK_KEYS_MAX),
    ))
      out.set(g.module_id, g);
  return out;
}

/**
 * The consent categories a stored verdict withholds something behind —
 * what the banner must offer so those modules can be consented to. One
 * distinct read, so the cost does not grow with the number of modules,
 * guards or categories.
 */
export async function gatedCategoryKeys(q: PluginAdminQuery): Promise<Set<string>> {
  return new Set(
    (await q.distinct("module_guards", "category_key", { status: "gated" })).filter(
      (k): k is string => typeof k === "string",
    ),
  );
}

interface ModuleRow {
  id: string;
  slug: string;
  kind: string;
  html: string;
  css: string;
  js: string;
  fields?: unknown;
}

/**
 * Modules with their current hosts and stored guard — every module, or
 * only `moduleIds`. Read-only; in a chat it reads the chat's branch, so
 * the verdicts follow the modules the chat just edited. Not for render
 * hooks: with no `moduleIds` it reads the whole site.
 */
export async function scanEmbeds(
  ctx: PluginContextTier1,
  moduleIds?: ReadonlyArray<string>,
): Promise<EmbedScan[]> {
  const q = adminQueryOf(ctx);
  const cms = cmsOf(ctx);
  const filter = moduleIds ? { moduleIds: [...new Set(moduleIds)] } : {};
  const { modules } = await cms.call<{ modules: ModuleRow[] }>("modules.list", filter);
  // The vendor URL is DATA, not markup. Authoring lifts
  // `src="https://youtube.com/…"` out of the HTML into a field
  // default, and a placement can point the same module at a
  // different vendor through its content values. Scanning the HTML
  // alone would therefore find nothing on exactly the modules that
  // matter most. Those values' hosts are stored per instance
  // (value-hosts.ts, #1269): judging a module reads no instance.
  const sources = new Map(modules.map((m) => [m.id, moduleSourceHosts(m)]));
  const valueHosts = await valueHostsOfModules(
    q,
    new Map([...sources].map(([id, src]) => [id, src.keys])),
  );
  const guards = await guardsByModule(
    q,
    modules.map((m) => m.id),
  );
  return modules.map((m) => {
    const hosts = new Set([...(sources.get(m.id)?.hosts ?? []), ...(valueHosts.get(m.id) ?? [])]);
    return {
      moduleId: m.id,
      moduleSlug: m.slug,
      siteChrome: m.kind === "chrome",
      hosts: [...hosts].sort(),
      guard: guards.get(m.id),
    };
  });
}
