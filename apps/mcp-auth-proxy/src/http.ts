// SPDX-License-Identifier: MPL-2.0

/**
 * Response helpers shared by the remote-MCP routes (issue #806): JSON
 * bodies, RFC 6749 error bodies and the CORS headers browser-based MCP
 * clients need.
 *
 * CORS is `*` on purpose: every MCP and OAuth endpoint here authenticates
 * with a bearer token or a sealed value in the request, so a cross-origin
 * page gains nothing a non-browser client lacks. The one cookie (the
 * consent binding, consent.ts) is `SameSite=Lax`, so a cross-site request
 * never carries it, and `*` never allows credentialed reads anyway.
 */

/** Request headers a browser-based MCP client may send. */
const CORS_ALLOW_HEADERS =
  "authorization, content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id";

/** Response headers a browser-based MCP client must be able to read. */
const CORS_EXPOSE_HEADERS = "mcp-session-id, www-authenticate";

/** Add the CORS headers every MCP response carries. */
export function withCors(headers: Headers): Headers {
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-expose-headers", CORS_EXPOSE_HEADERS);
  return headers;
}

/** The answer to a CORS preflight on an MCP or OAuth endpoint. */
export function corsPreflight(): Response {
  const headers = withCors(new Headers());
  headers.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  headers.set("access-control-allow-headers", CORS_ALLOW_HEADERS);
  headers.set("access-control-max-age", "600");
  return new Response(null, { status: 204, headers });
}

/**
 * The fixed body of {@link fixedNotFound}. `configured: false` lets the
 * admin's setup self-check (admin-core security/remote-mcp/setup.ts) read
 * "remote MCP is off" from it like it reads the status endpoint.
 */
export const FIXED_NOT_FOUND_BODY = '{"error":"not_found","configured":false}';

/**
 * E14 (a, #1328) — the proxy is always deployed, at zero minimum instances;
 * while its feature is off (remote MCP unavailable on the provider, or the
 * Owner has not set up Google sign-in) and for any path that is not remote
 * MCP, it answers this one constant response before it parses anything of
 * the request, so the code a request can reach stays a few lines long.
 */
export function fixedNotFound(): Response {
  return new Response(FIXED_NOT_FOUND_BODY, {
    status: 404,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * The fixed 404 as a page a person can read, for a browser that opened a
 * site address (server.ts): never raw JSON on a site address. A site
 * address reaches this service only over an old route: on gcp-firebase, the
 * staging host's Cloud Run domain mapping from before #1330, which leads
 * here. The converge sends that host on to the staging site while it keeps
 * the mapping, so a person sees this page only when that is missing. It
 * names the fix the Owner takes in the Caelo admin, not a command, and
 * nothing of the request goes into it.
 *
 * @param updatesUrl Settings → Updates in the admin (`<admin origin>/settings/updates`),
 *   or null when this service does not know the admin's origin
 */
export function siteAddressNotServed(updatesUrl: string | null): Response {
  const where = updatesUrl
    ? `<a href="${updatesUrl}">Settings → Updates</a>`
    : "Settings → Updates";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>This address is not served here</title></head>
<body><main>
<h1>This address is not served here</h1>
<p>This address still points at an old route of this Caelo site. If it is the site's staging address: the staging site moved, and the address answers again once its DNS records point at the new place.</p>
<p>Site owner: in the Caelo admin, ${where} shows the DNS records to set at your domain's registrar.</p>
</main></body></html>
`;
  return new Response(html, {
    status: 404,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

/** A JSON response with CORS and `no-store` (tokens and metadata must not sit in shared caches). */
export function json(body: unknown, status = 200, extra?: Record<string, string>): Response {
  const headers = withCors(new Headers(extra));
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  return new Response(JSON.stringify(body), { status, headers });
}

/** RFC 6749 §5.2 error codes (+ RFC 7591 / RFC 8707 ones) this broker answers with. */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "invalid_scope"
  | "invalid_target"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "access_denied"
  | "server_error"
  | "temporarily_unavailable";

/** An RFC 6749 JSON error. `description` is for the developer; it never holds a token or secret. */
export function oauthError(
  error: OAuthErrorCode,
  description: string,
  status = 400,
  extra?: Record<string, string>,
): Response {
  return json({ error, error_description: description }, status, extra);
}

/**
 * An error the authorization endpoint cannot redirect (unknown client, a
 * redirect URI that is not the client's): RFC 6749 §4.1.2.1 forbids
 * redirecting then, so the user's browser gets a plain page.
 */
export function authorizePageError(description: string, status = 400): Response {
  return new Response(
    `Caelo could not start the sign-in: ${description}\n\nGo back to your AI app and connect again. If it keeps failing, the app's sign-in settings do not match this Caelo site.\n`,
    {
      status,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
