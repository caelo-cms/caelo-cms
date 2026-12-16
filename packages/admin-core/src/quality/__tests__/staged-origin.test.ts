// SPDX-License-Identifier: MPL-2.0

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  composeSiteHeaders,
  DEFAULT_SITE_SECURITY_POLICY,
  EMPTY_CSP_FACTS,
  SECURITY_HEADERS_BUILD_FILE,
  STAGING_PLUGIN_STUB_BODY,
  SVG_DOCUMENT_CSP,
} from "@caelo-cms/shared";
import { createLoopbackTls } from "../loopback-tls.js";
import {
  fileInsideBuild,
  localBuildSource,
  probeStagedSource,
  type StagedOrigin,
  serveStagedBuild,
  stagedKeysFor,
} from "../staged-origin.js";

/** Status of a GET with the path sent byte-for-byte (no URL normalisation). */
function rawStatus(baseUrl: string, path: string): Promise<number> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: "GET" }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("stagedKeysFor", () => {
  it("maps site paths to build keys", () => {
    expect(stagedKeysFor("/")).toEqual(["index.html"]);
    expect(stagedKeysFor("/about/")).toEqual(["about/index.html"]);
    expect(stagedKeysFor("/about")).toEqual(["about", "about/index.html"]);
    expect(stagedKeysFor("/_assets/site.css?v=1#x")).toEqual([
      "_assets/site.css",
      "_assets/site.css/index.html",
    ]);
    expect(stagedKeysFor("/caf%C3%A9/")).toEqual(["café/index.html"]);
  });

  it("refuses traversal, backslashes, NUL and broken escapes", () => {
    for (const bad of [
      "/../secret",
      "/a/../../etc/passwd",
      "/%2e%2e/secret",
      "/a/%2E%2E/b",
      "/a\\..\\b",
      "/a%5c..%5cb",
      "/a%00b",
      "/%E0%A4%A",
      "relative",
    ]) {
      expect(stagedKeysFor(bad)).toBeNull();
    }
  });
});

describe("serveStagedBuild over a local build", () => {
  const root = mkdtempSync(join(tmpdir(), "caelo-staged-origin-"));
  const build = join(root, "builds", "run1");
  let origin: StagedOrigin;

  beforeAll(async () => {
    mkdirSync(join(build, "about"), { recursive: true });
    mkdirSync(join(build, "_assets", "fonts", "inter"), { recursive: true });
    writeFileSync(join(build, "index.html"), "<h1>home</h1>");
    writeFileSync(join(build, "about", "index.html"), "<h1>about</h1>");
    writeFileSync(join(build, "favicon.ico"), new Uint8Array([0, 0, 1, 0]));
    writeFileSync(join(build, "_assets", "fonts", "inter", "0123456789abcdef.woff2"), "font");
    writeFileSync(join(build, "_assets", "logo.0123456789abcdef.png"), "png");
    writeFileSync(join(build, "_assets", "mark.0123456789abcdef.svg"), "<svg/>");
    writeFileSync(join(build, "pricing"), "<h1>pricing</h1>");
    writeFileSync(
      join(build, "_content-types.json"),
      JSON.stringify({ pricing: "text/html; charset=utf-8" }),
    );
    writeFileSync(join(root, "secret.txt"), "outside the build");
    symlinkSync(join(root, "secret.txt"), join(build, "leak.txt"));
    origin = await serveStagedBuild(localBuildSource(build));
  });

  afterAll(async () => {
    await origin.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("binds a random loopback port", () => {
    expect(origin.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("serves pages with staging's headers", async () => {
    const res = await fetch(`${origin.baseUrl}/about/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>about</h1>");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=60, stale-while-revalidate=86400",
    );
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect((await fetch(`${origin.baseUrl}/`)).status).toBe(200);
  });

  it("compresses text like the CDN does, and leaves binaries alone", async () => {
    const raw = (path: string, acceptEncoding = "gzip, deflate, br") =>
      new Promise<{ encoding?: string; body: Buffer }>((resolve, reject) => {
        const { hostname, port } = new URL(origin.baseUrl);
        const req = request(
          { hostname, port, path, headers: { "Accept-Encoding": acceptEncoding } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                ...(res.headers["content-encoding"]
                  ? { encoding: res.headers["content-encoding"] }
                  : {}),
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });
    const page = await raw("/about/");
    expect(page.encoding).toBe("gzip");
    expect(gunzipSync(page.body).toString()).toBe("<h1>about</h1>");
    expect((await raw("/about/", "gzip;q=0, br")).encoding).toBeUndefined();
    expect((await raw("/about/", "br, GZIP;q=0.5")).encoding).toBe("gzip");
    expect((await raw("/favicon.ico")).encoding).toBeUndefined();
    expect((await raw("/_assets/logo.0123456789abcdef.png")).encoding).toBeUndefined();
  });

  it("serves .ico, content-hashed fonts (immutable) and no-extension pages", async () => {
    const ico = await fetch(`${origin.baseUrl}/favicon.ico`);
    expect(ico.headers.get("content-type")).toBe("image/x-icon");
    const font = await fetch(`${origin.baseUrl}/_assets/fonts/inter/0123456789abcdef.woff2`);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(font.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const bare = await fetch(`${origin.baseUrl}/pricing`);
    expect(bare.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("serves content-hashed media immutable and never marks a page no-store (#667)", async () => {
    // Lighthouse audits this origin: media under a hashed name must pass
    // "efficient cache lifetimes", and a `no-store` page would fail the
    // back/forward-cache audit.
    const logo = await fetch(`${origin.baseUrl}/_assets/logo.0123456789abcdef.png`);
    expect(logo.headers.get("content-type")).toBe("image/png");
    expect(logo.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    for (const path of ["/", "/about/", "/pricing"]) {
      const page = await fetch(`${origin.baseUrl}${path}`);
      expect(page.headers.get("cache-control") ?? "").not.toContain("no-store");
    }
  });

  it("serves SVGs with the sandboxing CSP and everything nosniff, like staging (#891)", async () => {
    const svg = await fetch(`${origin.baseUrl}/_assets/mark.0123456789abcdef.svg`);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toBe(SVG_DOCUMENT_CSP);
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
    const page = await fetch(`${origin.baseUrl}/about/`);
    expect(page.headers.get("content-security-policy")).toBeNull();
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("sends the build's page headers on documents, so the audit sees its CSP (#1454)", async () => {
    const file = join(build, SECURITY_HEADERS_BUILD_FILE);
    writeFileSync(
      file,
      JSON.stringify(composeSiteHeaders(DEFAULT_SITE_SECURITY_POLICY, EMPTY_CSP_FACTS)),
    );
    const own = await serveStagedBuild(localBuildSource(build));
    try {
      const page = await fetch(`${own.baseUrl}/`);
      expect(page.headers.get("content-security-policy-report-only")).toContain(
        "script-src 'self'",
      );
      expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      const logo = await fetch(`${own.baseUrl}/_assets/logo.0123456789abcdef.png`);
      expect(logo.headers.get("content-security-policy-report-only")).toBeNull();
    } finally {
      await own.close();
      rmSync(file);
    }
  });

  it("is read-only and refuses escapes", async () => {
    expect((await fetch(`${origin.baseUrl}/`, { method: "POST" })).status).toBe(405);
    // fetch() would normalise the dot segments away; send the raw path.
    expect(await rawStatus(origin.baseUrl, "/%2e%2e/secret.txt")).toBe(400);
    expect(await rawStatus(origin.baseUrl, "/../secret.txt")).toBe(400);
    // A symlink inside the build that points outside it is not served.
    expect((await fetch(`${origin.baseUrl}/leak.txt`)).status).toBe(404);
    expect((await fetch(`${origin.baseUrl}/missing/`)).status).toBe(404);
    const head = await fetch(`${origin.baseUrl}/about/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("stops listening after close", async () => {
    const other = await serveStagedBuild(localBuildSource(build));
    await other.close();
    await expect(fetch(`${other.baseUrl}/`)).rejects.toThrow();
  });
});

describe("serveStagedBuild: nothing under /api/ leaves the loopback (#1330)", () => {
  let origin: StagedOrigin;

  beforeAll(async () => {
    origin = await serveStagedBuild({
      read: async (key) =>
        key === "index.html" ? { bytes: new Uint8Array([60]), contentType: "text/html" } : null,
    });
  });

  afterAll(async () => {
    await origin.close();
  });

  it("answers plugin calls itself with the staging stub (#1326)", async () => {
    for (const init of [
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pageId: "p1" }),
      },
      { method: "POST", body: new Uint8Array(1024 * 1024 + 1) },
      { method: "GET" },
    ]) {
      const res = await fetch(`${origin.baseUrl}/api/plugin/ratings/summary`, init);
      // 200: the audit browser logs no failed request.
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(STAGING_PLUGIN_STUB_BODY);
    }
  });

  it("forwards no other /api/ call, serves the build and refuses build writes", async () => {
    expect((await fetch(`${origin.baseUrl}/api/captcha/challenge`)).status).toBe(404);
    expect((await fetch(`${origin.baseUrl}/`)).status).toBe(200);
    expect((await fetch(`${origin.baseUrl}/`, { method: "POST" })).status).toBe(405);
  });
});

/** One HTTP/2 request, verifying the origin's certificate against `ca`. */
function h2Request(
  baseUrl: string,
  ca: string,
  path: string,
  init: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, unknown>;
  body: Buffer;
  alpn: string | false;
}> {
  return new Promise((resolve, reject) => {
    const session = connect(baseUrl, { ca });
    session.on("error", reject);
    const req = session.request({
      ":method": init.method ?? "GET",
      ":path": path,
      ...(init.headers ?? {}),
    });
    const chunks: Buffer[] = [];
    let headers: Record<string, unknown> = {};
    req.on("response", (h) => {
      headers = h as Record<string, unknown>;
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const alpn = session.alpnProtocol ?? false;
      session.close();
      resolve({ status: Number(headers[":status"]), headers, body: Buffer.concat(chunks), alpn });
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

describe("serveStagedBuild for the audit browser: HTTP/2 over TLS", () => {
  const root = mkdtempSync(join(tmpdir(), "caelo-staged-origin-h2-"));
  const tls = createLoopbackTls();
  let origin: StagedOrigin;

  beforeAll(async () => {
    writeFileSync(join(root, "index.html"), "<h1>home</h1>");
    origin = await serveStagedBuild(localBuildSource(root), { browserTls: tls });
  });

  afterAll(async () => {
    await origin.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the browser on its own https port and the checks on plain http", async () => {
    expect(origin.browser?.baseUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    expect(origin.browser?.trustSpki).toBe(tls.spkiSha256);
    expect(origin.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await (await fetch(`${origin.baseUrl}/`)).text()).toBe("<h1>home</h1>");
  });

  it("speaks HTTP/2 with the headers and compression staging sends", async () => {
    const res = await h2Request(origin.browser?.baseUrl ?? "", tls.cert, "/", {
      headers: { "accept-encoding": "gzip" },
    });
    // Why the listener exists: Lighthouse simulates one shared connection, as the CDN gives.
    expect(res.alpn).toBe("h2");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["x-robots-tag"]).toBe("noindex");
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(res.body).toString()).toBe("<h1>home</h1>");
  });

  it("answers plugin calls with the staging stub there too", async () => {
    const res = await h2Request(
      origin.browser?.baseUrl ?? "",
      tls.cert,
      "/api/plugin/ratings/summary",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(STAGING_PLUGIN_STUB_BODY);
  });

  it("closes with a browser session still open", async () => {
    const own = await serveStagedBuild(localBuildSource(root), { browserTls: createLoopbackTls() });
    const ownTls = own.browser?.baseUrl ?? "";
    const session = connect(ownTls, { rejectUnauthorized: false });
    session.on("error", () => {});
    await new Promise<void>((resolve) => session.once("connect", () => resolve()));
    await own.close();
    await expect(fetch(`${own.baseUrl}/`)).rejects.toThrow();
    session.destroy();
  });

  it("has no browser listener unless asked", async () => {
    const plain = await serveStagedBuild(localBuildSource(root));
    expect(plain.browser).toBeUndefined();
    await plain.close();
  });
});

describe("#1885 — a build file with another hard link is the build's", () => {
  // The self-hosted `current/` mirror hard-links every file of the build
  // (#1877). On macOS `realpath` of such a file may name its other link:
  // the audit caught `realpath(builds/<run>/index.html)` answering
  // `…/current/index.html`, and a probe saw it for 4 in 10 fresh links in
  // one directory and none in another, so no test on the real file system
  // can fail on it reliably. This one answers as macOS did, every time.
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "t1885-links-"));
    mkdirSync(join(dir, "builds", "r1", "about"), { recursive: true });
    mkdirSync(join(dir, "current", "about"), { recursive: true });
    for (const rel of ["index.html", "about/index.html"]) {
      writeFileSync(join(dir, "builds", "r1", rel), `<p>${rel}</p>`);
      linkSync(join(dir, "builds", "r1", rel), join(dir, "current", rel));
    }
    writeFileSync(join(dir, "outside.txt"), "secret");
    symlinkSync(join(dir, "outside.txt"), join(dir, "builds", "r1", "leak.txt"));
    symlinkSync(join(dir, "builds", "r1", "index.html"), join(dir, "builds", "r1", "alias.html"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("is served when the file's realpath names its other link", async () => {
    // macOS's answer, every time: a file is named by its `current/` link.
    const asMacOs = async (p: string) => {
      const real = await realpath(p);
      return real.includes(`${sep}builds${sep}r1${sep}`) && real.endsWith(".html")
        ? real.replace(`${sep}builds${sep}r1${sep}`, `${sep}current${sep}`)
        : real;
    };
    const build = join(dir, "builds", "r1");
    expect(await fileInsideBuild(build, "about/index.html", asMacOs)).toBe(
      join(await realpath(build), "about/index.html"),
    );
    expect(await fileInsideBuild(build, "index.html", asMacOs)).not.toBeNull();
  });

  it("never serves a symlink, inside the build or out of it", async () => {
    const build = join(dir, "builds", "r1");
    expect(await fileInsideBuild(build, "leak.txt")).toBeNull();
    expect(await fileInsideBuild(build, "alias.html")).toBeNull();
  });

  it("refuses a symlinked directory that leads out of the build", async () => {
    mkdirSync(join(dir, "elsewhere"), { recursive: true });
    writeFileSync(join(dir, "elsewhere", "index.html"), "secret");
    symlinkSync(join(dir, "elsewhere"), join(dir, "builds", "r1", "away"));
    expect(await fileInsideBuild(join(dir, "builds", "r1"), "away/index.html")).toBeNull();
  });

  it("refuses a sibling build whose name starts with the build's (r1 against r10)", async () => {
    mkdirSync(join(dir, "builds", "r10"), { recursive: true });
    writeFileSync(join(dir, "builds", "r10", "index.html"), "another build");
    symlinkSync(join(dir, "builds", "r10"), join(dir, "builds", "r1", "next"));
    expect(await fileInsideBuild(join(dir, "builds", "r1"), "next/index.html")).toBeNull();
  });

  it("answers a failed read with a 500 that names no path of the server", async () => {
    const failing = await serveStagedBuild({
      async read() {
        throw new Error(
          `EMFILE: too many open files, open '${join(dir, "builds", "r1", "index.html")}'`,
        );
      },
    });
    try {
      const res = await fetch(`${failing.baseUrl}/`);
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).toContain("staged origin error");
      expect(body).not.toContain(dir);
    } finally {
      await failing.close();
    }
  });
});

describe("epic #1872 — a probe answered from the build's file list", () => {
  const root = mkdtempSync(join(tmpdir(), "caelo-staged-probe-"));
  const build = join(root, "builds", "run1");
  let origin: StagedOrigin;
  const reads: string[] = [];
  const local = localBuildSource(build);
  /** The local source with its reads counted: a probe must make none. */
  const counting = {
    read: (key: string) => {
      reads.push(key);
      return local.read(key);
    },
    has: (key: string) => (local.has as (key: string) => Promise<boolean>)(key),
  };

  beforeAll(async () => {
    mkdirSync(join(build, "about"), { recursive: true });
    mkdirSync(join(build, "_assets"), { recursive: true });
    writeFileSync(join(build, "index.html"), "<h1>home</h1>");
    writeFileSync(join(build, "about", "index.html"), "<h1>about</h1>");
    writeFileSync(join(build, "pricing"), "<h1>pricing</h1>");
    writeFileSync(join(build, "_assets", "big.css"), "a{}".repeat(200_000));
    writeFileSync(join(build, "_assets", "café.png"), new Uint8Array([1, 2, 3]));
    origin = await serveStagedBuild(local);
  });
  afterAll(async () => {
    await origin.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("answers what the origin answers a HEAD for the same path, and reads no file", async () => {
    for (const path of [
      "/",
      "/about",
      "/about/",
      "/about/index.html",
      "/pricing",
      "/pricing/",
      "/_assets/big.css",
      "/_assets/big.css?v=3",
      "/_assets/caf%C3%A9.png",
      "/_assets/missing.css",
      "/nothing/here",
      "/a/../about/",
      "/api/plugin/comments/list",
    ]) {
      const head = await fetch(`${origin.baseUrl}${path}`, { method: "HEAD" });
      const probed = await probeStagedSource(counting, path);
      expect({ path, ...probed }).toEqual({ path, found: head.ok, status: head.status });
    }
    expect(reads).toEqual([]);
  });

  it("throws for a path the origin answers with neither a file nor a 404", async () => {
    await expect(probeStagedSource(counting, "/a%00b")).rejects.toThrow(/staging answered 400/);
    expect(await rawStatus(origin.baseUrl, "/a%00b")).toBe(400);
  });

  it("reads the file from a source that cannot tell otherwise", async () => {
    const readOnly = { read: counting.read };
    expect(await probeStagedSource(readOnly, "/about/")).toEqual({ found: true, status: 200 });
    expect(await probeStagedSource(readOnly, "/gone")).toEqual({ found: false, status: 404 });
    expect(reads).toEqual(["about/index.html", "gone", "gone/index.html"]);
  });
});
