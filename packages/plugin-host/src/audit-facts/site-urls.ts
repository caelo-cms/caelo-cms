// SPDX-License-Identifier: MPL-2.0

/**
 * How a URL on a staged page resolves on the site, the way a browser
 * resolves it: the shared base of the quality audit's link check (admin-core
 * `quality/checks/links-analysis.ts` re-exports these) and of the page facts
 * the content feed extracts during a Stage (./page-facts.ts, #1843). One
 * resolver, so a plugin reads a page's URLs the same way core's checks do.
 */

/** Why a URL is not checked. */
export type SkipReason = "empty" | "fragment" | "scheme" | "external" | "runtime" | "malformed";

/** A URL resolved on the site. */
export interface SameSiteUrl {
  readonly kind: "same-site";
  /** The URL path as a browser would request it (percent-encoded, no query). */
  readonly requestPath: string;
  /** The path to compare with pages and redirects ({@link pathKey}). */
  readonly key: string;
}

/** The hosts that are this site, lower-case `host[:port]` (as `URL.host`). */
export type SiteHosts = ReadonlySet<string>;

/** The path prefix the public API gateway owns on every provider. */
export const GATEWAY_PATH_PREFIX = "/api/";

/** Paths served by the gateway, not the static build. */
export function isRuntimePath(path: string): boolean {
  return path === "/api" || path.startsWith(GATEWAY_PATH_PREFIX);
}

/**
 * Resolve one attribute value the way a browser does, and decide whether
 * the check looks at it.
 *
 * @param raw - the attribute value.
 * @param documentBase - the page URL, or its `<base href>` resolved against it.
 * @param hosts - the site's own hosts.
 */
export function resolveLink(
  raw: string,
  documentBase: string,
  hosts: SiteHosts,
): SameSiteUrl | { readonly kind: "skip"; readonly reason: SkipReason } {
  const value = raw.trim();
  if (value === "") return { kind: "skip", reason: "empty" };
  if (value.startsWith("#")) return { kind: "skip", reason: "fragment" };
  let url: URL;
  try {
    url = new URL(value, documentBase);
  } catch {
    return { kind: "skip", reason: "malformed" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "skip", reason: "scheme" };
  }
  if (!hosts.has(url.host.toLowerCase())) return { kind: "skip", reason: "external" };
  if (isRuntimePath(url.pathname)) return { kind: "skip", reason: "runtime" };
  return { kind: "same-site", requestPath: url.pathname, key: pathKey(url.pathname) };
}

/**
 * The comparable form of a site path: percent-decoded, no trailing slash
 * (except the root), `…/index.html` folded into its directory — the forms
 * one page answers to on every provider (`/about`, `/about/`,
 * `/about/index.html`).
 */
export function pathKey(path: string): string {
  let p: string;
  try {
    p = decodeURIComponent(path);
  } catch {
    p = path;
  }
  if (p.endsWith("/index.html")) p = p.slice(0, -"index.html".length);
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p === "" ? "/" : p;
}

/** The site's own hosts from the origins and domains that serve it. */
export function siteHostsOf(urls: readonly (string | null | undefined)[]): Set<string> {
  const hosts = new Set<string>();
  for (const u of urls) {
    if (!u) continue;
    try {
      hosts.add(new URL(u.includes("://") ? u : `https://${u}`).host.toLowerCase());
    } catch {
      // A malformed domain row cannot be a link target either.
    }
  }
  return hosts;
}
