// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #553 — a short-lived loopback origin that serves ONE staged build
 * to the audit browser, for providers whose staging the browser cannot open
 * without the gate (gcp and gcp-firebase: the staging slot the gated staging
 * gateway serves, #1330 — Lighthouse must not measure through the gateway,
 * #875; aws / azure). Self-hosted keeps auditing its real staging URL.
 *
 * Shape (maintainer decision on PR #583):
 * - bound to 127.0.0.1 on a random port, alive only for one audit;
 * - read-only for the build: GET and HEAD, nothing else;
 * - `/api/plugin/*` is answered here with the staging stub
 *   (@caelo-cms/shared `staging-plugin-stub.ts`): an audit never writes
 *   visitor data, on live or on staging; nothing else under `/api/` is
 *   forwarded anywhere;
 * - path-traversal safe: the request path is decoded once and reduced to
 *   plain segments before it becomes a storage key; `.`/`..`, backslashes
 *   and NUL are refused, and a local file must resolve inside the build;
 * - served like staging serves it: the publishers' Content-Type and
 *   Cache-Control policy (#555 immutable hashed assets, #571 .ico), the
 *   media security headers every staging origin sends (#891: nosniff, the
 *   SVG CSP), the headers of the build's pages (#1454: Lighthouse sees a
 *   CSP violation as it happens on the site) plus staging's
 *   `X-Robots-Tag: noindex`;
 * - compressed like the CDN in front of every staging and live host: an
 *   uncompressed document fails Lighthouse's document-latency insight, and
 *   would measure transfer costs no visitor pays;
 * - to the audit browser over HTTP/2 like that CDN (`browserTls`): an
 *   HTTP/1.1 origin makes Lighthouse simulate a connection and handshake per
 *   parallel request, which cost searchviu.com's home page its Performance
 *   100 (loopback-tls.ts). Chromium speaks HTTP/2 only over TLS, so this
 *   listener serves a throwaway certificate the browser is told to trust;
 *   the plain HTTP listener stays for the checks that fetch pages.
 */

import { lstat, readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createSecureServer } from "node:http2";
import type { Socket } from "node:net";
import { basename, dirname, join, sep } from "node:path";
import { gzipSync } from "node:zlib";
import {
  isHtmlContentType,
  isPluginCallPath,
  mediaSecurityHeaders,
  parseSiteHeaderSet,
  SECURITY_HEADERS_BUILD_FILE,
  STAGING_PLUGIN_STUB_BODY,
  type StagedManifest,
  stagedFileKey,
  stagedKeysFor,
  stagedManifestKey,
  stagedManifestSchema,
} from "@caelo-cms/shared";
import { StagedRunError } from "../deploy/staged-build-files.js";
import { stagingBucket } from "../deploy/staging-slots.js";
import { cacheControlForContentType, contentTypeFor } from "../deploy/static-file-policy.js";
import type { LoopbackTls } from "./loopback-tls.js";

/** One file of a staged build. */
export interface StagedFile {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

/** Where a staged build's files come from. `key` is a safe site path
 *  without leading slash (`index.html`, `about/index.html`, `_assets/x.css`). */
export interface StagedFileSource {
  read(key: string): Promise<StagedFile | null>;
  /**
   * Whether the build holds `key`, without reading the file (a source that
   * cannot tell reads it). The audit's link check asks this for every
   * asset a page references: answered by reading, each such question
   * downloaded the whole file.
   */
  has?(key: string): Promise<boolean>;
}

/**
 * What the loopback origin answers a HEAD for `path`, taken from the
 * source itself: whether the build serves the path, by the origin's own
 * rules (a plugin call is answered, `stagedKeysFor` names the files a path
 * may be), with no request and no file read. The findings checks probe the
 * build through this ({@link import("./checks/check.js").StagedBuild.probe}).
 *
 * @param path - root-relative, as a link names it; normalised like a
 *   request's URL before it is looked up.
 * @throws when the path is none the origin answers (it would answer 400):
 *   neither served nor missing, so the check fails loudly.
 */
export async function probeStagedSource(
  source: StagedFileSource,
  path: string,
): Promise<{ readonly found: boolean; readonly status: number }> {
  const url = new URL(path, "http://staged.invalid");
  if (isPluginCallPath(url.pathname)) return { found: true, status: 200 };
  const keys = stagedKeysFor(`${url.pathname}${url.search}`);
  if (keys === null) {
    throw new Error(
      `staging answered 400 for ${path} — neither served nor missing; Stage again, and if it persists check the staging host`,
    );
  }
  for (const key of keys) {
    const held = source.has ? await source.has(key) : (await source.read(key)) !== null;
    if (held) return { found: true, status: 200 };
  }
  return { found: false, status: 404 };
}

/** #1330 — moved to @caelo-cms/shared staged-site.ts (the staging gateway uses it too). */
export { stagedKeysFor } from "@caelo-cms/shared";

/**
 * #1885 — the file `key` names inside the build directory `root`, or null
 * when it leaves the build or is no plain file (a symlink is never served:
 * a build holds files and hard links only).
 *
 * The directory is resolved, the file's own name is not. A directory has
 * one name, but a file can have several: the self-hosted `current/` mirror
 * hard-links every file of the build (#1877), and on macOS `realpath` of
 * such a file may return its other link's path (the kernel names the
 * vnode by its last lookup). Resolving the file named it outside the
 * build, and the audit's origin answered 404 for a page the build has: a
 * quality gate failed on a page that was there (and, while the audit
 * dropped the error of an unread page, passed without it). Linux resolves
 * component by component, so only macOS showed it.
 *
 * @param resolve - `realpath`; a test passes one that names a file by
 *   another of its links, as macOS may.
 */
export async function fileInsideBuild(
  root: string,
  key: string,
  resolve: (path: string) => Promise<string> = realpath,
): Promise<string | null> {
  const base = await resolve(root);
  const path = join(base, key);
  const dir = await resolve(dirname(path));
  if (dir !== base && !dir.startsWith(base + sep)) return null;
  const file = join(dir, basename(path));
  return (await lstat(file)).isFile() ? file : null;
}

/** Files of a build directory on this machine (`<outDir>/builds/<runId>`). */
export function localBuildSource(buildDir: string): StagedFileSource {
  let overrides: Promise<Record<string, string>> | null = null;
  const contentTypes = () => {
    // The generator's sidecar for keys whose type the extension cannot
    // tell (bare-slug pages in 'no-extension' builds).
    overrides ??= readFile(join(buildDir, "_content-types.json"), "utf8").then(
      (t) => JSON.parse(t) as Record<string, string>,
      (e: NodeJS.ErrnoException) => {
        // Only an ABSENT sidecar (older builds) means "no overrides". An
        // unreadable or malformed one would serve no-extension pages with
        // the wrong type and audit something staging never serves — fail.
        if (e.code === "ENOENT") return {};
        throw e;
      },
    );
    return overrides;
  };
  // #1885 — only a file that is not there is absent: any other failure
  // (too many open files on a busy machine) throws, and the origin answers
  // 500 (its log names the cause), instead of a 404 that reads as a page
  // the build lacks.
  const absent = (e: unknown) => {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    throw e;
  };
  return {
    async has(key) {
      return (await fileInsideBuild(buildDir, key).catch(absent)) !== null;
    },
    async read(key) {
      const file = await fileInsideBuild(buildDir, key).catch(absent);
      if (file === null) return null;
      let bytes: Buffer;
      try {
        bytes = await readFile(file);
      } catch (e) {
        return absent(e); // vanished
      }
      const type = (await contentTypes())[key] ?? contentTypeFor(key);
      return { bytes: new Uint8Array(bytes), contentType: type };
    },
  };
}

/**
 * #1330 — files of a staged build in its staging slot (`_slots/a` of the
 * private staging bucket, gcp and gcp-firebase): the complete mirror the
 * staging gateway serves, read through its manifest. The quality audit's
 * Lighthouse runs load it on a loopback origin instead of through the gated
 * gateway, so a cold start or the streaming rewrite never skews a score
 * (#875; decision 2026-11-04, D4). Throws a {@link StagedRunError} when the
 * slot holds another run (a later Stage resynced it): the audit is then of a
 * build staging no longer has.
 */
export function stagingSlotSource(location: string, runId: string): StagedFileSource {
  let opened: Promise<{
    bucket: import("@google-cloud/storage").Bucket;
    manifest: StagedManifest;
    generation: string;
  }> | null = null;
  const replaced = () =>
    new StagedRunError(
      `the staging slot ${location} no longer holds build ${runId} — a later Stage replaced it. Stage again to check the current build.`,
    );
  /** The manifest's generation, or null when it is gone (a Stage is resyncing the slot). */
  const generationOf = async (bucket: import("@google-cloud/storage").Bucket) => {
    try {
      const [meta] = await bucket.file(stagedManifestKey(location)).getMetadata();
      return meta.generation === undefined ? null : String(meta.generation);
    } catch {
      return null;
    }
  };
  const open = () => {
    opened ??= stagingBucket().then(async (bucket) => {
      const file = bucket.file(stagedManifestKey(location));
      const generation = await generationOf(bucket);
      if (generation === null) {
        throw new StagedRunError(
          `the staging slot ${location} has no manifest (a Stage is resyncing it). Stage again.`,
        );
      }
      const manifest = stagedManifestSchema.parse(
        JSON.parse((await file.download())[0].toString("utf8")),
      );
      if (manifest.runId !== runId) throw replaced();
      return { bucket, manifest, generation };
    });
    return opened;
  };
  return {
    // The manifest read at the start is this build's file list (it names
    // the run): a later Stage that reuses the slot cannot change what this
    // build holds, so no file and no generation is read for the answer.
    async has(key) {
      return (await open()).manifest.files[key] !== undefined;
    },
    async read(key) {
      const { bucket, manifest, generation } = await open();
      const entry = manifest.files[key];
      if (!entry) return null;
      const [body] = await bucket.file(stagedFileKey(location, key)).download();
      // The fence: a slot sync deletes the manifest before it writes the
      // first file, so a manifest still at the generation this source read
      // AFTER the download proves the bytes are this build's, not a later
      // Stage's that reuses the slot.
      if ((await generationOf(bucket)) !== generation) throw replaced();
      return { bytes: new Uint8Array(body), contentType: entry.type };
    },
  };
}

/** A running loopback origin. */
export interface StagedOrigin {
  /** Plain HTTP, for the checks that fetch pages themselves. */
  readonly baseUrl: string;
  /**
   * The same build over HTTP/2 and TLS, for the audit browser; set when
   * `serveStagedBuild` was given `browserTls`.
   */
  readonly browser?: {
    readonly baseUrl: string;
    /** The browser's trust entry for this origin's certificate (`LoopbackTls.spkiSha256`). */
    readonly trustSpki: string;
  };
  close(): Promise<void>;
}

/** The part of a request the handler reads, the same on HTTP/1.1 and HTTP/2. */
interface OriginRequest {
  readonly url?: string;
  readonly method?: string;
  readonly headers: IncomingHttpHeaders;
  resume(): unknown;
}

/** The part of a response the handler writes, the same on HTTP/1.1 and HTTP/2. */
interface OriginResponse {
  readonly headersSent: boolean;
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(body?: Uint8Array | string): unknown;
}

/** Answer with one status, headers and body. */
function reply(
  res: OriginResponse,
  status: number,
  headers: Record<string, string>,
  body?: Uint8Array | string,
): void {
  res.writeHead(status, headers);
  res.end(body);
}

const COMPRESSIBLE_TYPE =
  /^(?:text\/|application\/(?:json|javascript|xml|manifest\+json)|image\/svg\+xml)/i;

/** Whether `Accept-Encoding` names gzip with a quality above zero (`gzip;q=0` refuses it). */
function acceptsGzip(acceptEncoding: string | undefined): boolean {
  return (acceptEncoding ?? "").split(",").some((entry) => {
    const [coding, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    if (coding !== "gzip") return false;
    const q = params.find((param) => param.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/** The body and headers the CDN would send for `file` to this request. */
function encoded(
  file: StagedFile,
  acceptEncoding: string | undefined,
): { readonly body: Uint8Array; readonly headers: Record<string, string> } {
  if (!COMPRESSIBLE_TYPE.test(file.contentType)) return { body: file.bytes, headers: {} };
  const headers = { Vary: "Accept-Encoding" };
  if (!acceptsGzip(acceptEncoding)) return { body: file.bytes, headers };
  return {
    body: gzipSync(file.bytes),
    headers: { ...headers, "Content-Encoding": "gzip" },
  };
}

/** Listen on 127.0.0.1 at a random port; the port and a close that drops open connections. */
async function listenOnLoopback(
  server: ReturnType<typeof createServer> | ReturnType<typeof createSecureServer>,
): Promise<{ port: number; close: () => Promise<void> }> {
  // Every connection, HTTP/1.1 and HTTP/2 alike, so close() never waits for
  // a browser's idle keep-alive or HTTP/2 session.
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("staged origin: could not bind a loopback port");
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * Serve `source` on 127.0.0.1 at a random port until `close()`; with
 * `browserTls`, also over HTTP/2 and TLS for the audit browser.
 */
export async function serveStagedBuild(
  source: StagedFileSource,
  opts: { readonly browserTls?: LoopbackTls } = {},
): Promise<StagedOrigin> {
  // #1454 — one set per build; a build from before them has none.
  let headerSet: Promise<Readonly<Record<string, string>>> | null = null;
  const siteHeaders = () => {
    headerSet ??= source
      .read(SECURITY_HEADERS_BUILD_FILE)
      .then((file) =>
        file ? parseSiteHeaderSet(new TextDecoder().decode(file.bytes)).headers : {},
      );
    return headerSet;
  };
  const handle = async (req: OriginRequest, res: OriginResponse): Promise<void> => {
    // #1326 interim — a plugin call never goes to live: the live gateway
    // refuses the staged page (no live Origin), and must. Answer it here
    // the way the gateway answers staging (staging-plugin-stub.ts), so the
    // page logs no failed request and writes nothing into live data.
    if (isPluginCallPath(new URL(req.url ?? "/", "http://staged.invalid").pathname)) {
      if (req.method !== "GET" && req.method !== "HEAD") req.resume();
      reply(
        res,
        200,
        { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
        STAGING_PLUGIN_STUB_BODY,
      );
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      reply(res, 405, { Allow: "GET, HEAD" });
      return;
    }
    const keys = stagedKeysFor(req.url ?? "/");
    if (keys === null) {
      reply(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "bad path");
      return;
    }
    for (const key of keys) {
      const file = await source.read(key);
      if (!file) continue;
      const { body, headers } = encoded(file, req.headers["accept-encoding"]);
      reply(
        res,
        200,
        {
          "Content-Type": file.contentType,
          "Content-Length": String(body.byteLength),
          "Cache-Control": cacheControlForContentType(file.contentType, key),
          ...mediaSecurityHeaders(file.contentType),
          ...(isHtmlContentType(file.contentType) ? await siteHeaders() : {}),
          "X-Robots-Tag": "noindex",
          ...headers,
        },
        req.method === "HEAD" ? undefined : body,
      );
      return;
    }
    reply(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "not in this build");
  };
  const listener = (req: OriginRequest, res: OriginResponse) => {
    handle(req, res).catch((e: unknown) => {
      // The detail (a file system error names the server's paths and the
      // file) goes to the log, on one line; the request itself is not
      // logged (CodeQL: log injection). The answer only says the origin
      // failed, not a page missing.
      const detail = (e instanceof Error ? e.message : String(e)).replace(/\n|\r/g, " ");
      console.error(`[staged-origin] a request failed: ${detail}`);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("staged origin error: the file could not be read (the audit's log names the cause)");
    });
  };
  const plain = await listenOnLoopback(createServer(listener));
  if (!opts.browserTls) {
    return { baseUrl: `http://127.0.0.1:${plain.port}`, close: plain.close };
  }
  const { key, cert, spkiSha256 } = opts.browserTls;
  let secure: Awaited<ReturnType<typeof listenOnLoopback>>;
  try {
    // allowHTTP1: a client without HTTP/2 still gets the file; the audit
    // browser negotiates h2 through ALPN.
    secure = await listenOnLoopback(createSecureServer({ key, cert, allowHTTP1: true }, listener));
  } catch (e) {
    await plain.close();
    throw e;
  }
  return {
    baseUrl: `http://127.0.0.1:${plain.port}`,
    browser: { baseUrl: `https://127.0.0.1:${secure.port}`, trustSpki: spkiSha256 },
    close: async () => {
      await Promise.all([plain.close(), secure.close()]);
    },
  };
}
