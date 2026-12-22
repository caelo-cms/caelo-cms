// SPDX-License-Identifier: MPL-2.0

/**
 * The staging host's old route on gcp-firebase. Until #1330 the staging host
 * was a Cloud Run domain mapping (#650) to the service that became the
 * MCP-Auth-Proxy (#1328, E13 a). An install whose staging DNS still points
 * there keeps that mapping, because it holds the host's certificate
 * (#1455; packages/provisioning staging-gateway-setup.ts). While it does,
 * the converge sets {@link STAGING_OLD_ROUTE_ENV} on that service: the host,
 * and the origin of the staging site that serves it now. The proxy sends
 * that host's requests there with a redirect (apps/mcp-auth-proxy
 * server.ts), so the address keeps reaching the staging site, behind its
 * gate, until the DNS moves. A redirect, not forwarding: the proxy still
 * passes no request on (#1331). Once the DNS points at the staging site the
 * converge deletes the mapping, and no request for the host reaches the
 * proxy again.
 */

/** Env var on the MCP-Auth-Proxy: `<staging host> <staging site origin>`. */
export const STAGING_OLD_ROUTE_ENV = "CAELO_STAGING_OLD_ROUTE";

/** Where requests for the staging host that still arrive over its old route go. */
export interface StagingOldRoute {
  /** The staging host, lower case (`staging.example.com`). */
  readonly host: string;
  /** The staging site's origin (`https://caelo-production-stg-1a2b3c.web.app`). */
  readonly origin: string;
}

/** A DNS host name: dot-separated labels of letters, digits and inner hyphens. */
function isHostName(value: string): boolean {
  if (value.length > 253 || !value.includes(".")) return false;
  return value.split(".").every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** {@link STAGING_OLD_ROUTE_ENV}'s value for `route`. */
export function formatStagingOldRoute(route: StagingOldRoute): string {
  return `${route.host} ${route.origin}`;
}

/**
 * Parse {@link STAGING_OLD_ROUTE_ENV}: null when it is unset or empty.
 *
 * @throws Error when it is set but not `<host> https://<host>` — only the
 *   converge writes it, so anything else is a deployment error, and
 *   redirecting somewhere guessed would be worse than refusing to start.
 */
export function parseStagingOldRoute(raw: string | undefined): StagingOldRoute | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const refuse = (): never => {
    throw new Error(
      `${STAGING_OLD_ROUTE_ENV} is "${value}"; it must be "<staging host> https://<staging site host>". The update that changes the cloud setup sets it; run it again.`,
    );
  };
  const parts = value.split(" ");
  if (parts.length !== 2) return refuse();
  const host = (parts[0] as string).toLowerCase();
  const origin = (parts[1] as string).toLowerCase();
  if (!isHostName(host)) return refuse();
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return refuse();
  }
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.origin !== origin ||
    !isHostName(url.hostname)
  ) {
    return refuse();
  }
  if (url.hostname === host) return refuse();
  return { host, origin };
}
