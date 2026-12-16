// SPDX-License-Identifier: MPL-2.0

/**
 * #1157 — a saved redirect reaches Firebase Hosting without a build: a new
 * version that reuses the served version's files by hash, with only
 * `config.redirects` replaced, released on the channel it was served on.
 *
 * Runs syncFirebaseRedirects against an in-memory fake of the Hosting REST
 * calls it makes — no network, no credentials.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { RedirectTableRow } from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { populateRefusal } from "../../__tests__/fixtures/hosting-populate-limit.js";
import type { FirebaseCall } from "../firebase-populate.js";
import { _clearFirebaseFileListCache, syncFirebaseRedirects } from "../firebase-redirect-sync.js";
import { SECURITY_HEADER_ENTRIES, VERSION_CONFIG_HEADERS } from "../firebase-version-headers.js";

const SITE = "s";

interface Version {
  config: Record<string, unknown>;
  files: Record<string, string>;
  status: string;
}

/** Just the Hosting calls a redirect sync makes. */
class FakeHosting {
  versions = new Map<string, Version>();
  /** channelId → released version names, newest first. */
  releases = new Map<string, string[]>();
  /** Release bodies, for the release message. */
  releaseBodies: unknown[] = [];
  fileListCalls = 0;
  /** Hashes populateFiles pretends are missing (each answered by the request naming it). */
  missing: string[] = [];
  /** #2034 — files each `populateFiles` request named, in order. */
  populateSizes: number[] = [];
  private seq = 0;

  seed(channelId: string, version: Version): string {
    const name = `sites/${SITE}/versions/seed${++this.seq}`;
    this.versions.set(name, version);
    this.releases.set(channelId, [name]);
    return name;
  }

  served(channelId: string): Version {
    const name = this.releases.get(channelId)?.[0];
    const v = name ? this.versions.get(name) : undefined;
    if (!v) throw new Error(`nothing released on ${channelId}`);
    return v;
  }

  call: FirebaseCall = async <T>(path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : {};
    const [route = "", query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    const reply = (v: unknown) => v as T;
    let m = route.match(/^sites\/s\/channels\/([^/]+)\/releases$/);
    if (m && method === "GET") {
      return reply({
        releases: (this.releases.get(m[1]!) ?? []).map((name) => ({ version: { name } })),
      });
    }
    if (m && method === "POST") {
      this.releases.get(m[1]!)?.unshift(params.get("versionName") ?? "");
      this.releaseBodies.push(body);
      return reply({});
    }
    if (route === "sites/s/releases" && method === "POST") {
      this.releases.get("live")?.unshift(params.get("versionName") ?? "");
      this.releaseBodies.push(body);
      return reply({});
    }
    if (route === "sites/s/versions" && method === "POST") {
      const name = `sites/${SITE}/versions/v${++this.seq}`;
      this.versions.set(name, { config: body.config, files: {}, status: "CREATED" });
      return reply({ name });
    }
    m = route.match(/^sites\/s\/versions\/([^/:]+):populateFiles$/);
    if (m) {
      const v = this.versions.get(`sites/${SITE}/versions/${m[1]}`);
      if (!v) throw new Error("populate on unknown version");
      // #2034 — more than 1,000 files in one request: refused, as Hosting does.
      const refused = populateRefusal(body.files);
      if (refused) throw Object.assign(new Error(refused), { status: 400 });
      this.populateSizes.push(Object.keys(body.files).length);
      // Requests add up to the version's files.
      v.files = { ...v.files, ...body.files };
      const named = new Set(Object.values(body.files as Record<string, string>));
      return reply({
        uploadRequiredHashes: this.missing.filter((h) => named.has(h)),
        uploadUrl: `https://upload.test/${m[1]}`,
      });
    }
    m = route.match(/^sites\/s\/versions\/([^/:]+)\/files$/);
    if (m) {
      this.fileListCalls += 1;
      const v = this.versions.get(`sites/${SITE}/versions/${m[1]}`);
      if (!v) throw new Error("files of unknown version");
      const all = Object.entries(v.files).map(([p, hash]) => ({ path: p, hash }));
      // Two pages, so the sync must follow nextPageToken.
      return params.get("pageToken") === "p2"
        ? reply({ files: all.slice(1) })
        : reply({ files: all.slice(0, 1), nextPageToken: "p2" });
    }
    m = route.match(/^sites\/s\/versions\/([^/:]+)$/);
    if (m) {
      const v = this.versions.get(`sites/${SITE}/versions/${m[1]}`);
      if (!v) throw new Error("unknown version");
      if (method === "PATCH") {
        v.status = body.status;
        return reply({});
      }
      return reply({ config: v.config });
    }
    throw new Error(`unhandled ${method} ${path}`);
  };
}

const PRODUCTION: DeployTarget = {
  id: "00000000-0000-0000-0000-000000000002",
  name: "production",
  env: "production",
  outDir: "output/production",
  baseUrl: "",
  robotsDefault: "index",
  pageUrlStyle: "directory",
};

const LIVE_CONFIG = {
  headers: [...VERSION_CONFIG_HEADERS] as unknown[],
  rewrites: [{ glob: "/api/**", run: { serviceId: "gw", region: "europe-west1" } }],
  redirects: [] as unknown[],
};

const ROWS: RedirectTableRow[] = [
  { fromPath: "/old", toPath: "/about", statusCode: 301 },
  // The live version serves /about: the live page wins.
  { fromPath: "/about", toPath: "/elsewhere", statusCode: 301 },
];

let fake: FakeHosting;
const GATEWAY_ENV = ["CAELO_GATEWAY_SERVICE", "CAELO_GATEWAY_REGION"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  // The gateway LIVE_CONFIG's rewrite names is the current one.
  for (const k of GATEWAY_ENV) savedEnv[k] = process.env[k];
  process.env.CAELO_GATEWAY_SERVICE = "gw";
  process.env.CAELO_GATEWAY_REGION = "europe-west1";
  _clearFirebaseFileListCache();
  fake = new FakeHosting();
  fake.seed("live", {
    config: LIVE_CONFIG,
    files: { "/index.html": "h1", "/about/index.html": "h2" },
    status: "FINALIZED",
  });
});

afterEach(() => {
  for (const k of GATEWAY_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const sync = (rows = ROWS, channelId = "live") =>
  syncFirebaseRedirects({ call: fake.call, site: SITE, channelId, target: PRODUCTION, rows });

/** `n` pages, `/p<i>/index.html` with hash `h<i>`. */
function pages(n: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < n; i += 1) files[`/p${i}/index.html`] = `h${i}`;
  return files;
}

describe("syncFirebaseRedirects (#1157)", () => {
  it("releases the served files with only the redirects replaced", async () => {
    const result = await sync();
    expect(result).toMatchObject({ outcome: "applied", redirectCount: 1, shadowedCount: 1 });
    const live = fake.served("live");
    expect(live.status).toBe("FINALIZED");
    expect(live.files).toEqual({ "/index.html": "h1", "/about/index.html": "h2" });
    expect(live.config.headers).toEqual(LIVE_CONFIG.headers);
    expect(live.config.rewrites).toEqual(LIVE_CONFIG.rewrites);
    expect(live.config.redirects).toEqual([
      { regex: "^/old/?$", location: "/about/", statusCode: 301 },
    ]);
    expect(result.location).toBe(fake.releases.get("live")?.[0] ?? "");
    // The served run follows its build to the new version (rollback source).
    expect(result.movedServedBuild?.to).toBe(result.location);
    expect(result.movedServedBuild?.from).toMatch(/versions\/seed/);
    expect(fake.releaseBodies).toEqual([{ message: "Caelo: redirects updated (no build)" }]);
  });

  it("an unchanged plan creates no release; the file list is read once per version", async () => {
    await sync();
    const releasesAfterFirst = fake.releases.get("live")?.length;
    const again = await sync();
    expect(again.outcome).toBe("unchanged");
    expect(fake.releases.get("live")?.length).toBe(releasesAfterFirst);
    // Only the seeded version was listed (two pages); the version the first
    // sync released has the same files, so the second sync lists nothing.
    expect(fake.fileListCalls).toBe(2);
  });

  it("#1328 a served version naming an old gateway is re-released with the current one", async () => {
    await sync();
    // The converge moved the gateway: the admin's env names a new service.
    process.env.CAELO_GATEWAY_SERVICE = "data-gw";
    const result = await sync();
    // Same redirects, but the stale rewrite alone is a change.
    expect(result.outcome).toBe("applied");
    const live = fake.served("live");
    expect(live.config.rewrites).toEqual([
      { glob: "/api/**", run: { serviceId: "data-gw", region: "europe-west1" } },
    ]);
    expect(live.config.headers).toEqual(LIVE_CONFIG.headers);
    // And once current, nothing more to release.
    expect((await sync()).outcome).toBe("unchanged");
  });

  it("a served version with the v0.12.1 header patterns is re-released with the whole-path ones", async () => {
    await sync();
    // What a v0.12.1 release stored: the unanchored patterns anchored at
    // both ends, so nosniff reached only `/` and the SVG CSP no path.
    const live = fake.served("live");
    const cache = VERSION_CONFIG_HEADERS.slice(0, 2);
    live.config = {
      ...live.config,
      headers: [
        ...cache,
        { regex: "^\\.ico$", headers: { "Content-Type": "image/x-icon" } },
        { regex: "^/$", headers: { "X-Content-Type-Options": "nosniff" } },
        { regex: "^\\.[sS][vV][gG]$", headers: { "Content-Security-Policy": "x" } },
      ],
    };
    const redirectsBefore = live.config.redirects;
    // Same redirects, but the stale headers alone are a change.
    const result = await sync();
    expect(result.outcome).toBe("applied");
    const after = fake.served("live");
    expect(after.config.headers).toEqual([...VERSION_CONFIG_HEADERS]);
    expect(after.config.headers).toContainEqual(SECURITY_HEADER_ENTRIES[0]);
    expect(after.config.redirects).toEqual(redirectsBefore);
    expect((await sync()).outcome).toBe("unchanged");
  });

  it("#1328 fails loudly, releasing nothing, without the gateway env", async () => {
    delete process.env.CAELO_GATEWAY_SERVICE;
    const before = fake.releases.get("live")?.[0];
    await expect(sync()).rejects.toThrow(/CAELO_GATEWAY_SERVICE/);
    expect(fake.releases.get("live")?.[0]).toBe(before);
  });

  it("names redirects to pages the served version does not have", async () => {
    const result = await sync([{ fromPath: "/promo", toPath: "/draft", statusCode: 302 }]);
    expect(result.unservedTargets).toEqual([{ fromPath: "/promo", location: "/draft/" }]);
  });

  it("re-releases a staging preview on its own channel", async () => {
    fake.seed("runid-abc", { config: {}, files: { "/index.html": "s1" }, status: "FINALIZED" });
    const result = await syncFirebaseRedirects({
      call: fake.call,
      site: SITE,
      channelId: "runid-abc",
      target: { ...PRODUCTION, env: "staging", name: "staging" },
      rows: ROWS,
    });
    expect(result.outcome).toBe("applied");
    expect(fake.served("runid-abc").config.redirects).toHaveLength(2);
    expect(fake.served("live").config.redirects).toEqual([]);
  });

  it("fails loudly, releasing nothing, when Hosting wants bytes it cannot have", async () => {
    fake.missing = ["h2"];
    const before = fake.releases.get("live")?.[0];
    await expect(sync()).rejects.toThrow(/re-upload 1 file.*Nothing changed/);
    expect(fake.releases.get("live")?.[0]).toBe(before);
  });

  it("#2034 names a served version of 2,500 files in three requests, then finalizes and releases", async () => {
    const files = pages(2_500);
    fake.seed("live", { config: LIVE_CONFIG, files, status: "FINALIZED" });
    const result = await sync();
    expect(result.outcome).toBe("applied");
    // Hosting takes at most 1,000 files per request; the fake refuses more.
    expect([...fake.populateSizes].sort((a, b) => b - a)).toEqual([1_000, 1_000, 500]);
    const live = fake.served("live");
    expect(live.status).toBe("FINALIZED");
    expect(live.files).toEqual(files);
    expect(result.location).toBe(fake.releases.get("live")?.[0] ?? "");
    expect(fake.releaseBodies).toEqual([{ message: "Caelo: redirects updated (no build)" }]);
  });

  it("#2034 a hash Hosting lacks in any request refuses the sync, counted over all requests", async () => {
    const served = fake.seed("live", {
      config: LIVE_CONFIG,
      files: pages(2_500),
      status: "FINALIZED",
    });
    // One in the first request, one in the last.
    fake.missing = ["h0", "h2499"];
    await expect(sync()).rejects.toThrow(/re-upload 2 file.*Nothing changed/);
    expect(fake.populateSizes).toHaveLength(3);
    // The new version was populated but neither finalized nor released.
    const created = [...fake.versions].filter(([name]) => /\/versions\/v\d+$/.test(name));
    expect(created.map(([, v]) => v.status)).toEqual(["CREATED"]);
    expect(fake.releases.get("live")).toEqual([served]);
  });

  it("fails loudly when the channel serves nothing", async () => {
    fake.releases.set("live", []);
    await expect(sync()).rejects.toThrow(/serves no version.*Publish live first/);
  });

  it("a redirect loop fails loudly with the fix", async () => {
    await expect(
      sync([
        { fromPath: "/a", toPath: "/b", statusCode: 301 },
        { fromPath: "/b", toPath: "/a", statusCode: 301 },
      ]),
    ).rejects.toThrow(/form a loop/);
  });
});
