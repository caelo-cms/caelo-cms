// SPDX-License-Identifier: MPL-2.0

/**
 * #1328 — the MCP-Auth-Proxy's request order (server.ts): health always,
 * the fixed 404 while remote MCP is unavailable, off or not asked for, then
 * the router — and no database anywhere on the way, nothing forwarded
 * elsewhere (#1331).
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JSON_SECURITY_HEADERS,
  STAGING_OLD_ROUTE_ENV,
  TRUSTED_PROXY_HOPS_ENV,
} from "@caelo-cms/shared";
import { BASE_ENV, CONFIGURED_FILE, PUBLIC } from "./__tests__/harness.js";
import { createProxyHandler, REMOTE_MCP_ENV, remoteMcpModeFromEnv } from "./server.js";

const PEER = { peerAddress: "198.51.100.7" };
const DATA_GATEWAY = "https://caelo-production-data-gateway-abc-ew.a.run.app";
const OFF = { error: "not_found", configured: false };

function clientFile(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "caelo-mcp-")), "client.json");
  writeFileSync(file, content);
  return file;
}

/** Env of a configured gcp install (remote MCP available, client set up). */
function configuredEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...BASE_ENV,
    CAELO_OPERATOR_OAUTH_CLIENT_FILE: clientFile(CONFIGURED_FILE),
    [REMOTE_MCP_ENV]: "available",
    [TRUSTED_PROXY_HOPS_ENV]: "0",
    ...extra,
  };
}

describe("CAELO_REMOTE_MCP", () => {
  it("refuses to start without a valid mode", () => {
    expect(() => remoteMcpModeFromEnv({})).toThrow(/CAELO_REMOTE_MCP is not set/);
    expect(() => remoteMcpModeFromEnv({ [REMOTE_MCP_ENV]: "on" })).toThrow(/"on"/);
    expect(() => createProxyHandler({ env: { ...BASE_ENV } })).toThrow(/CAELO_REMOTE_MCP/);
  });
});

describe("request order", () => {
  it("answers health on every provider, feature on or off", async () => {
    const handler = createProxyHandler({ env: { [REMOTE_MCP_ENV]: "unavailable" } });
    for (const path of ["/healthz", "/api/mcp/health"]) {
      const res = await handler(new Request(`${PUBLIC}${path}`), PEER);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("answers the fixed 404 for everything while remote MCP is unavailable", async () => {
    const handler = createProxyHandler({ env: { [REMOTE_MCP_ENV]: "unavailable" } });
    for (const path of ["/api/mcp/chat", "/api/mcp/oauth/status", "/", "/api/plugin/x/y"]) {
      const res = await handler(new Request(`${PUBLIC}${path}`, { method: "POST" }), PEER);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(OFF);
    }
  });

  it("gives its own JSON answers the JSON security headers (#1326 L2)", async () => {
    const handler = createProxyHandler({ env: { [REMOTE_MCP_ENV]: "unavailable" } });
    for (const path of ["/api/mcp/health", "/api/mcp/chat"]) {
      const res = await handler(new Request(`${PUBLIC}${path}`), PEER);
      for (const [name, value] of Object.entries(JSON_SECURITY_HEADERS)) {
        expect(res.headers.get(name)).toBe(value);
      }
    }
  });

  it("answers the fixed 404 while the Owner has not set up Google sign-in", async () => {
    const handler = createProxyHandler({
      env: configuredEnv({ CAELO_OPERATOR_OAUTH_CLIENT_FILE: clientFile("{}") }),
    });
    for (const path of ["/api/mcp/chat", "/api/mcp/oauth/status"]) {
      const res = await handler(new Request(`${PUBLIC}${path}`, { method: "POST" }), PEER);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(OFF);
    }
  });

  it("answers the fixed 404 for a path that is not remote MCP", async () => {
    const handler = createProxyHandler({ env: configuredEnv() });
    const res = await handler(new Request(`${PUBLIC}/api/plugin/forms/submit`), PEER);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(OFF);
  });

  it("serves remote MCP once configured", async () => {
    const handler = createProxyHandler({ env: configuredEnv() });
    const meta = await handler(
      new Request(`${PUBLIC}/.well-known/oauth-authorization-server/api/mcp/oauth`),
      PEER,
    );
    expect(meta.status).toBe(200);
    const status = await handler(new Request(`${PUBLIC}/api/mcp/oauth/status`), PEER);
    expect(((await status.json()) as { configured: boolean }).configured).toBe(true);
    const chat = await handler(new Request(`${PUBLIC}/api/mcp/chat`, { method: "POST" }), PEER);
    expect(chat.status).toBe(401);
  });

  it("answers the structured 503 when the install lacks the MCP env", async () => {
    const handler = createProxyHandler({
      env: { [REMOTE_MCP_ENV]: "available", [TRUSTED_PROXY_HOPS_ENV]: "0" },
    });
    const res = await handler(new Request(`${PUBLIC}/api/mcp/chat`, { method: "POST" }), PEER);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("remote_mcp_not_configured");
  });

  it("refuses to serve without knowing the client address (no guessed bucket)", async () => {
    const env = configuredEnv();
    delete env[TRUSTED_PROXY_HOPS_ENV];
    const handler = createProxyHandler({ env });
    const res = await handler(new Request(`${PUBLIC}/api/mcp/oauth/status`), PEER);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("ClientAddressUnavailable");
  });
});

describe("no forwarding (#1331)", () => {
  it("answers the fixed 404 for visitor and staging traffic instead of passing it on", async () => {
    // Until #1331 the gcp-firebase proxy streamed the old /api/** rewrite and
    // the staging domain mapping to the data gateway. Both are gone: the
    // live rewrite names the data gateway (#1380), the staging host is the
    // staging gateway's (#1330). A leftover env var forwards nothing.
    const handler = createProxyHandler({
      env: configuredEnv({ CAELO_INTERIM_FORWARD_ORIGIN: DATA_GATEWAY }),
    });
    for (const url of [
      "https://staging.example.com/",
      "https://staging.example.com/api/plugin/forms/submit",
      `${PUBLIC}/api/plugin/forms/submit`,
    ]) {
      const res = await handler(new Request(url, { method: "POST", body: "{}" }), PEER);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(OFF);
    }
  });
});

describe("the staging host's old route (#1455, v0.12.29)", () => {
  // caelo-cms.com: staging.caelo-cms.com is still a CNAME to the Cloud Run
  // domain mapping that leads here, so the update kept the mapping (it holds
  // the certificate), and the address answered this service's JSON 404
  // until the DNS moved. The converge now names the host and the staging
  // site that serves it; its requests go there with a redirect.
  const STAGING_SITE = "https://caelo-production-stg-84d7a4.web.app";
  const oldRouteEnv = (extra: Record<string, string> = {}) =>
    configuredEnv({ [STAGING_OLD_ROUTE_ENV]: `staging.example.com ${STAGING_SITE}`, ...extra });

  it("sends the staging host to the staging site, path and query kept, never cached", async () => {
    for (const env of [
      oldRouteEnv(),
      {
        [REMOTE_MCP_ENV]: "unavailable",
        [STAGING_OLD_ROUTE_ENV]: `staging.example.com ${STAGING_SITE}`,
      },
    ]) {
      const handler = createProxyHandler({ env });
      for (const [path, method] of [
        ["/", "GET"],
        ["/_caelo/staging-access?t=abc&next=%2Fblog", "GET"],
        ["/api/plugin/forms/submit", "POST"],
        ["/api/mcp/chat", "POST"],
      ] as const) {
        const res = await handler(
          new Request(`https://STAGING.example.com${path}`, {
            method,
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
          PEER,
        );
        expect(res.status).toBe(307);
        expect(res.headers.get("location")).toBe(`${STAGING_SITE}${path}`);
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    }
  });

  it("leaves every other host as it was: health, remote MCP, the fixed 404", async () => {
    const handler = createProxyHandler({ env: oldRouteEnv() });
    expect((await handler(new Request("https://staging.example.com/healthz"), PEER)).status).toBe(
      200,
    );
    const status = await handler(new Request(`${PUBLIC}/api/mcp/oauth/status`), PEER);
    expect(status.status).toBe(200);
    const other = await handler(new Request(`${PUBLIC}/api/plugin/forms/submit`), PEER);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual(OFF);
  });

  it("refuses to start on a value the converge would never write", () => {
    expect(() =>
      createProxyHandler({
        env: oldRouteEnv({ [STAGING_OLD_ROUTE_ENV]: "staging.example.com http://evil.test" }),
      }),
    ).toThrow(STAGING_OLD_ROUTE_ENV);
  });

  it("keeps the staging gate's cookie in play: the access link and every rewritten staging URL land on the cookie's origin", async () => {
    // The staging gateway answers the access link with a host-only
    // `__session` cookie and a 303 to a path, so the cookie belongs to the
    // staging site's own address. Its pages link to the staging host (the
    // gateway rewrites the build's origin to it), and on the old route those
    // requests reach this proxy, not the gate: each one goes back to the
    // staging site, where the browser sends the cookie (a top-level GET, so
    // SameSite=Lax holds). A tiny browser follows that here: one cookie jar
    // per host, and a fake staging site that gates on the cookie.
    const handler = createProxyHandler({ env: oldRouteEnv() });
    const jar = new Map<string, string>();
    const stagingSite = (url: URL, cookie: string | undefined): Response => {
      if (url.pathname === "/_caelo/staging-access" && url.searchParams.get("t") === "ok") {
        return new Response(null, {
          status: 303,
          headers: {
            location: url.searchParams.get("next") ?? "/",
            "set-cookie": "__session=s1; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure",
          },
        });
      }
      return cookie === "__session=s1"
        ? new Response('<a href="https://staging.example.com/blog/post">post</a>', { status: 200 })
        : new Response("staging gate", { status: 401 });
    };
    const browse = async (start: string): Promise<{ status: number; visited: string[] }> => {
      let url = new URL(start);
      const visited: string[] = [];
      for (let hop = 0; hop < 5; hop++) {
        visited.push(url.origin);
        const res =
          url.origin === STAGING_SITE
            ? stagingSite(url, jar.get(url.host))
            : await handler(new Request(url), PEER);
        const setCookie = res.headers.get("set-cookie");
        // Host-only: no Domain attribute, so it is the answering host's alone.
        if (setCookie) {
          expect(setCookie).not.toMatch(/domain=/i);
          jar.set(url.host, setCookie.split(";")[0] as string);
        }
        const location = res.headers.get("location");
        if (res.status < 300 || res.status >= 400 || !location) {
          return { status: res.status, visited };
        }
        url = new URL(location, url);
      }
      throw new Error("redirect loop");
    };
    const opened = await browse(
      "https://staging.example.com/_caelo/staging-access?t=ok&next=%2Fblog",
    );
    expect(opened).toEqual({
      status: 200,
      visited: ["https://staging.example.com", STAGING_SITE, STAGING_SITE],
    });
    // The page's rewritten link, followed: no second gate.
    const next = await browse("https://staging.example.com/blog/post");
    expect(next).toEqual({ status: 200, visited: ["https://staging.example.com", STAGING_SITE] });
    // The staging host itself never held a cookie, and needed none.
    expect(jar.has("staging.example.com")).toBe(false);
  });
});

describe("no raw JSON on a site address", () => {
  const browser = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

  it("answers a browser on a site address with a readable page that names the in-product fix", async () => {
    // Without the old route set (an install the converge has not reached
    // yet), the staging host still must not show a person JSON.
    const handler = createProxyHandler({ env: configuredEnv() });
    const res = await handler(
      new Request("https://staging.example.com/", { headers: browser }),
      PEER,
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("This address is not served here");
    expect(html).toContain(
      '<a href="https://admin.example.com/settings/updates">Settings → Updates</a>',
    );
    expect(html).toContain("DNS records");
    expect(html).not.toContain("{");
    expect(html).not.toMatch(/gcloud|pulumi|cms-provision/);
  });

  it("names Settings → Updates without a link when it does not know the admin's origin", async () => {
    const handler = createProxyHandler({ env: { [REMOTE_MCP_ENV]: "unavailable" } });
    const res = await handler(
      new Request("https://staging.example.com/", { headers: browser }),
      PEER,
    );
    const html = await res.text();
    expect(html).toContain("Settings → Updates shows the DNS records");
    expect(html).not.toContain("<a ");
  });

  it("keeps the fixed JSON for API clients and on this service's own run.app address", async () => {
    const handler = createProxyHandler({ env: configuredEnv() });
    const api = await handler(new Request("https://staging.example.com/"), PEER);
    expect(api.headers.get("content-type")).toBe("application/json");
    expect(await api.json()).toEqual(OFF);
    const own = await handler(
      new Request("https://caelo-production-gateway-eed8d4c-xyz-ew.a.run.app/", {
        headers: browser,
      }),
      PEER,
    );
    expect(await own.json()).toEqual(OFF);
  });
});
