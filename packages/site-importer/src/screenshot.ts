// SPDX-License-Identifier: MPL-2.0

/**
 * P14 polish — Playwright-driven screenshot capture for the importer.
 *
 * Used by the admin's site-import crawl worker to take a "ground truth"
 * screenshot of each crawled URL and sample its computed styles in the
 * same render session, persisting the pixels + design tokens as the
 * live-inspect payload the theme proposal consumes.
 *
 * Playwright is a pinned dependency of this package, and the admin image
 * bundles the matching Chromium (#428), so every install can capture —
 * chat `screenshot_page`, MCP sessions, migration ground truth. It is still
 * loaded with a dynamic import (see createPlaywrightScreenshotter) so the
 * admin's server bundle never inlines it; a runtime without a browser gets
 * a null screenshotter, and callers report that loudly (issue #247).
 *
 * Callers pass a screenshotter implementation; this file ships only the
 * abstraction + a thin Playwright-backed factory.
 */

import {
  type BlackholeProxy,
  lockedDownContextOptions,
  NO_UNPROXIED_WEBRTC_UDP_ARG,
  startBlackholeProxy,
} from "./browser-egress.js";
import { COLLECT_STYLE_SAMPLES_SCRIPT, type ElementStyleSample } from "./design-tokens.js";
import { REMOVE_HIDDEN_ELEMENTS_SCRIPT } from "./hidden-elements.js";
import { openIsolatedWorld } from "./isolated-world.js";
import {
  assertPublicHttpUrl,
  type SafeFetchOptions,
  safeExternalFetchBinary,
} from "./safe-fetch.js";

/** Minimal Playwright route surface — typed locally so the package
 * doesn't need @types/playwright (Playwright stays a dynamic import). */
export interface PlaywrightRoute {
  request(): { url(): string; method(): string; headers(): Record<string, string> };
  abort(errorCode?: string): Promise<void>;
  continue(opts?: { headers?: Record<string, string> }): Promise<void>;
  fulfill(opts: {
    status: number;
    headers?: Record<string, string>;
    body?: Buffer | Uint8Array;
  }): Promise<void>;
}

export interface Screenshot {
  /** PNG bytes. */
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** The URL after redirects (`page.url()`), so callers report where they
   *  actually landed. */
  readonly finalUrl?: string;
  /** HTTP status of the navigation response, when the browser exposed one.
   *  issue #412 — the branch-preview screenshot service refuses to present
   *  a 401/404 error page as "the page", so it needs the status alongside
   *  the pixels. Undefined for non-HTTP navigations (about:blank etc.). */
  readonly finalStatus?: number;
  /** issue #247 — raw computed-style samples collected in the SAME
   *  render session, present only when `sampleStyles: true` was
   *  requested. Feed into `deriveDesignTokens`. */
  readonly styleSamples?: readonly ElementStyleSample[];
  /** The RENDERED HTML (`page.content()`, JS-applied DOM) captured in the
   *  same render session — present only when `captureHtml: true`. Lets the
   *  pageRef cache hold the rendered DOM so query_page_html's selectors run
   *  against it instead of the static fetched HTML. */
  readonly renderedHtml?: string;
  /** issue #415 — the rendered DOM AFTER the hidden-element pass removed
   *  invisible subtrees (mobile-nav clones, offscreen carousel slides,
   *  aria-hidden chrome). Present only when `stripHidden: true` was
   *  requested with `captureHtml`; `renderedHtml` above stays unstripped. */
  readonly visibleHtml?: string;
  /** Number of hidden subtrees the pass removed — callers MUST surface it
   *  (CLAUDE.md §2). Present exactly when `visibleHtml` is. */
  readonly hiddenRemoved?: number;
  /** issue #423 — `Content-Type` from the navigation response, so callers
   *  using `capture` as their PRIMARY fetch (the crawl's capture-first
   *  path) can gate non-HTML the same way `renderHtml` does. Undefined
   *  when the response exposed no headers (callers treat that as HTML,
   *  matching `fetchRenderedHtml`). */
  readonly contentType?: string;
  /** What `measure` returned in the same render, when it was asked for.
   *  Unvalidated: the caller that chose the function validates it. */
  readonly measured?: unknown;
}

/**
 * Result of `renderHtml` — the JS-applied DOM of a page, without the pixel
 * cost of a screenshot. The "rendered-first" primitive uses this so every
 * content extractor (markdown, links, asset discovery, describe) sees what
 * the browser actually built, not the pre-JS source.
 */
export interface RenderedHtml {
  /** URL after redirects (`page.url()`). */
  readonly finalUrl: string;
  /** `page.content()` after `domcontentloaded` + a short network settle. */
  readonly html: string;
  /** `Content-Type` from the navigation response, so callers can gate
   *  non-HTML (a PDF/image renders in a viewer, not usable HTML). Undefined
   *  when the response exposed no headers. */
  readonly contentType?: string;
  /** Computed-style samples from the same render, when `sampleStyles: true`. */
  readonly styleSamples?: readonly ElementStyleSample[];
  /** issue #415 — the DOM AFTER the hidden-element pass, when
   *  `stripHidden: true`; `html` above stays the full unstripped DOM. */
  readonly visibleHtml?: string;
  /** Removed-subtree count of the hidden-element pass — present exactly
   *  when `visibleHtml` is; callers MUST surface it (CLAUDE.md §2). */
  readonly hiddenRemoved?: number;
}

export interface Screenshotter {
  /**
   * Capture a single full-page screenshot of `url` at the given viewport.
   * Caller is responsible for closing the underlying browser via
   * `dispose()` when done with all captures.
   *
   * issue #191 — pass `external: true` for third-party URLs: the page
   * then refuses navigations AND subresource loads that target
   * non-public addresses (the staged-preview captures of Caelo's own
   * localhost admin must NOT set it, which is why this is per-capture
   * rather than per-screenshotter).
   */
  capture(
    url: string,
    opts?: {
      width?: number;
      height?: number;
      external?: boolean;
      /** Default true (import-diff behaviour). issue #189's glance
       *  tools pass false: one viewport of pixels, not an archive. */
      fullPage?: boolean;
      /** issue #247 — also run the computed-style sampling script in
       *  the rendered page and return `styleSamples`. A sampling
       *  failure fails the capture (retry + loud note live at the
       *  caller): screenshot and tokens come from one render session,
       *  and a page that rendered will evaluate a style read. */
      sampleStyles?: boolean;
      /** Also return `page.content()` (the rendered JS-applied HTML) in the
       *  same render session, as `renderedHtml`. */
      captureHtml?: boolean;
      /** issue #415 — additionally run the hidden-element removal pass
       *  AFTER `renderedHtml` was read and return the visible-only DOM as
       *  `visibleHtml` (+ `hiddenRemoved`). Only meaningful together with
       *  `captureHtml`. */
      stripHidden?: boolean;
      /** issue #412 — capture ONLY the first element matching this CSS
       *  selector instead of the page. Fails loudly when nothing matches
       *  (a silent full-page capture would misrepresent the crop). */
      selector?: string;
      /** issue #412 — headers sent ONLY with requests to the navigation
       *  URL's own origin (navigation + same-origin subresources), never to
       *  third-party hosts. The branch-preview service rides its short-lived
       *  signed token here so the admin's asset routes (`/_caelo/media`,
       *  `/_caelo/fonts`) authorize without a session; a page embedding an
       *  external font/image/script must not receive the credential (PR #427
       *  security-review finding — a context-wide extraHTTPHeaders would
       *  leak it to every embedded CDN host). */
      sameOriginHeaders?: Record<string, string>;
      /** issue #1217 — answer every request to the navigation URL's own
       *  origin from this function instead of the network (the capture
       *  job renders a preview the admin prepared; it has no admin to
       *  reach). A null answer is a 404; cross-origin requests are
       *  aborted. Only for own-origin captures (`external` unset). */
      serve?: ServeOwnOrigin;
      /** #1330 — headers an EXTERNAL render sends only with requests to
       *  this one origin (the protected staging site: the capture's per-run
       *  staging token), never to any other host the page embeds. */
      originHeaders?: OriginHeaders;
      /** A page function run in the rendered page right after the
       *  screenshot, in an isolated world (isolated-world.ts: its source is
       *  evaluated, so it must reference nothing outside its body), e.g.
       *  `measureClippedText`: what the image shows is what it measures.
       *  Its JSON result comes back as `measured`; a throw fails the
       *  capture. */
      measure?: () => unknown;
    },
  ): Promise<Screenshot>;
  /**
   * Render `url` (real `page.goto`, JS runs) and return its post-JS DOM
   * WITHOUT taking a screenshot — the cheap half of `capture` for the
   * "rendered-first" HTML primitive. SSRF-guarded like `capture` when
   * `external: true`.
   */
  renderHtml(
    url: string,
    opts?: {
      width?: number;
      height?: number;
      external?: boolean;
      sampleStyles?: boolean;
      /** issue #415 — also run the hidden-element removal pass after the
       *  full DOM was read; returns `visibleHtml` + `hiddenRemoved`. */
      stripHidden?: boolean;
      /** #1330 — headers an EXTERNAL render sends only with requests to
       *  this one origin (the protected staging site: the capture's per-run
       *  staging token), never to any other host the page embeds. */
      originHeaders?: OriginHeaders;
    },
  ): Promise<RenderedHtml>;
  /**
   * Run a css/xpath selector against an HTML STRING (via `setContent` — no
   * navigation, no re-fetch) and return the matching elements' outerHTML,
   * capped by `maxMatches`. Powers `query_page_html`'s selector modes over
   * a cached page. All subresource requests are blocked (structure only).
   */
  query(
    html: string,
    opts: { cssSelector?: string; xpath?: string; maxMatches?: number },
  ): Promise<string[]>;
  dispose(): Promise<void>;
}

/** #1330 — headers for requests to exactly one origin (see `capture`'s `originHeaders`). */
export interface OriginHeaders {
  readonly origin: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** One answer of a {@link ServeOwnOrigin} function. */
export interface ServedResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

/**
 * issue #1217 — answers the requests of a capture whose page is not on the
 * network: the capture job renders a branch preview the admin rendered and
 * handed over, so the document and its media come from that hand-over.
 * Return null for a URL the hand-over does not contain (answered 404).
 */
export type ServeOwnOrigin = (url: URL) => Promise<ServedResponse | null>;

/**
 * issue #1217 — route handler of a served capture (`capture({ serve })`):
 * GET/HEAD to `selfOrigin` are fulfilled from `serve` (404 when it has
 * nothing), every other request is aborted fail-closed — the rendered
 * preview runs untrusted module scripts and must reach nothing else.
 */
export async function handleServedRoute(
  route: PlaywrightRoute,
  selfOrigin: string,
  serve: ServeOwnOrigin,
): Promise<void> {
  const req = route.request();
  const method = req.method().toUpperCase();
  let url: URL;
  try {
    url = new URL(req.url());
  } catch {
    await route.abort("blockedbyclient");
    return;
  }
  if ((method !== "GET" && method !== "HEAD") || url.origin !== selfOrigin) {
    await route.abort("blockedbyclient");
    return;
  }
  let res: ServedResponse | null;
  try {
    res = await serve(url);
  } catch {
    await route.abort("failed");
    return;
  }
  // A Buffer, never a bare Uint8Array: Playwright under Bun hangs the
  // navigation on a Uint8Array body (handleExternalRoute does the same).
  if (!res) {
    await route.fulfill({
      status: 404,
      headers: { "content-type": "text/plain" },
      body: Buffer.alloc(0),
    });
    return;
  }
  await route.fulfill({
    status: res.status,
    headers: res.headers,
    body:
      method === "HEAD"
        ? Buffer.alloc(0)
        : Buffer.from(res.body.buffer, res.body.byteOffset, res.body.byteLength),
  });
}

/**
 * issue #412 / PR #427 security review — decide whether a request may carry
 * the caller's `sameOriginHeaders` credential: returns the merged header
 * object ONLY when `requestUrl` targets `selfOrigin`, null otherwise
 * (cross-origin request, unparseable URL). Pure + exported so the
 * "credential never leaves the origin" invariant is unit-testable without
 * launching a browser.
 */
export function sameOriginHeaderPatch(
  requestUrl: string,
  selfOrigin: string,
  existingHeaders: Record<string, string>,
  headers: Record<string, string>,
): Record<string, string> | null {
  try {
    if (new URL(requestUrl).origin !== selfOrigin) return null;
  } catch {
    return null;
  }
  return { ...existingHeaders, ...headers };
}

/**
 * Fail-closed route handler for own-origin preview captures (`external: false`):
 * only GET/HEAD requests targeting `selfOrigin` are continued (with any
 * `sameOriginHeaders` credential merged in). Cross-origin requests (third-party
 * hosts, cloud metadata IPs like 169.254.169.254, other localhost ports, `file:`,
 * `data:`) and non-GET/HEAD requests are aborted so untrusted module scripts
 * rendered inside the branch preview cannot trigger SSRF or cross-origin egress.
 */
export async function handleSameOriginRoute(
  route: PlaywrightRoute,
  selfOrigin: string,
  extraHeaders: Record<string, string> = {},
): Promise<void> {
  const req = route.request();
  const method = req.method().toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    await route.abort("blockedbyclient");
    return;
  }
  const patched = sameOriginHeaderPatch(req.url(), selfOrigin, req.headers(), extraHeaders);
  if (!patched) {
    await route.abort("blockedbyclient");
    return;
  }
  await route.continue({ headers: patched });
}

/** Result of `launchBundledChromium`. `browser` is Playwright's opaque
 *  Browser handle (dynamic import, no @types). */
export type BundledChromiumLaunch =
  | {
      readonly ok: true;
      // biome-ignore lint/suspicious/noExplicitAny: opaque Playwright Browser handle
      readonly browser: any;
      /** DevTools port on 127.0.0.1, present exactly when requested. */
      readonly remoteDebuggingPort?: number;
    }
  | {
      readonly ok: false;
      readonly reason: "playwright-unavailable" | "launch-failed";
      readonly message: string;
    };

/**
 * issue #1217 — keep a screenshot browser small. It runs next to other work
 * (the self-hosted admin) or in a 2 GiB job container whose filesystem is
 * memory too:
 * - `/dev/shm` is a small tmpfs in containers; shared memory goes to the
 *   profile's temp files instead, so a large page cannot crash the renderer.
 * - no GPU process (headless renders in software anyway);
 * - at most two renderer processes, however many contexts are open;
 * - a capped V8 heap per renderer, so one heavy page fails alone instead of
 *   taking the host's memory;
 * - no disk or media cache: the profile directory (in the OS temp dir) stays
 *   a few files, wherever that directory lives.
 */
export const SCREENSHOT_MEMORY_ARGS = [
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--renderer-process-limit=2",
  "--js-flags=--max-old-space-size=512",
  "--disk-cache-size=1",
  "--media-cache-size=1",
] as const;

/**
 * Playwright launch options for the bundled Chromium. Pure (exported for
 * the regression test).
 *
 * With a DevTools port the browser is the #553 Lighthouse audit browser,
 * which must behave like a visitor's Chrome: Playwright's default switches
 * include `--disable-back-forward-cache` (so `page.goBack()` always hits
 * the network in tests), and with it Lighthouse's `bf-cache` audit failed
 * on every page of every site ("Back/forward cache is disabled by flags /
 * by the command line", #667). The audit browser drops that one default;
 * the screenshotter keeps Playwright's defaults and adds only the WebRTC
 * UDP lock it needs to render untrusted pages (browser-egress.ts).
 */
export function bundledChromiumLaunchOptions(
  remoteDebuggingPort?: number,
  trustCertificateSpki?: string,
): {
  readonly headless: true;
  readonly channel: "chromium";
  readonly args?: readonly string[];
  readonly ignoreDefaultArgs?: readonly string[];
} {
  // `channel: "chromium"` runs the full Chromium build in headless mode
  // rather than the stripped chromium-headless-shell: the image installs
  // only the full build (#428), which also speaks the complete DevTools
  // protocol the Lighthouse audit needs (#553).
  // The screenshotter renders untrusted pages: WebRTC must not send UDP
  // around the black-hole proxy (see browser-egress.ts).
  if (remoteDebuggingPort === undefined) {
    return {
      headless: true,
      channel: "chromium",
      args: [NO_UNPROXIED_WEBRTC_UDP_ARG, ...SCREENSHOT_MEMORY_ARGS],
    };
  }
  return {
    headless: true,
    channel: "chromium",
    args: [
      `--remote-debugging-port=${remoteDebuggingPort}`,
      "--remote-debugging-address=127.0.0.1",
      // The audit's loopback origin serves HTTP/2 over TLS with a throwaway
      // certificate (admin-core quality/loopback-tls.ts): trust exactly that
      // key, and keep every other certificate error an error.
      ...(trustCertificateSpki
        ? [`--ignore-certificate-errors-spki-list=${trustCertificateSpki}`]
        : []),
    ],
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  };
}

/**
 * The ONE place Caelo launches Chromium: the full build the admin image
 * bundles (#428), through the repo-pinned Playwright. Screenshots, the
 * importer and the #553 Lighthouse audit all start their browser here, so
 * there is a single browser stack to install, pin and upgrade.
 *
 * `remoteDebuggingPort` additionally opens the Chrome DevTools Protocol on
 * 127.0.0.1 at that port (loopback only), which Lighthouse drives the
 * browser through, and keeps the back/forward cache enabled (see
 * `bundledChromiumLaunchOptions`). Playwright itself keeps talking over
 * its pipe. `trustCertificateSpki` (with a DevTools port only) is the one
 * public key the browser accepts without a CA: the audit's loopback origin.
 */
export async function launchBundledChromium(opts?: {
  readonly remoteDebuggingPort?: number;
  readonly trustCertificateSpki?: string;
}): Promise<BundledChromiumLaunch> {
  // Playwright is intentionally NOT a static dependency — see file
  // header. Dynamic + cast-to-unknown so the type-check doesn't need
  // @types/playwright in this package.
  // biome-ignore lint/suspicious/noExplicitAny: opt-in dynamic import
  let pw: any;
  try {
    // The specifier goes through a variable so bundlers CANNOT
    // statically follow it: rolldown/the adapter build otherwise inlines
    // playwright → playwright-core → fsevents.node and the macOS
    // server build dies on the native binary ("stream did not
    // contain valid UTF-8"). The old `"playwright" as string` cast
    // only fooled TypeScript — it compiles to a static specifier.
    const specifier = "playwright";
    pw = await import(/* @vite-ignore */ specifier);
  } catch (e) {
    return {
      ok: false,
      reason: "playwright-unavailable",
      message: e instanceof Error ? e.message : String(e),
    };
  }
  const port = opts?.remoteDebuggingPort;
  try {
    const browser = await pw.chromium.launch(
      bundledChromiumLaunchOptions(port, opts?.trustCertificateSpki),
    );
    return { ok: true, browser, ...(port !== undefined ? { remoteDebuggingPort: port } : {}) };
  } catch (e) {
    return {
      ok: false,
      reason: "launch-failed",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Browser request headers worth forwarding to the guarded fetch so the
 * source site serves what a browser would get. Never cookies or
 * credentials: the fulfilled responses carry no Set-Cookie, so the context
 * holds none anyway.
 */
const FORWARDED_REQUEST_HEADERS = ["user-agent", "accept", "accept-language", "referer"] as const;

/**
 * Fulfill an external browser request via `safeExternalFetchBinary` so
 * connect-time DNS validation (`makeGuardedLookup`), redirect re-validation,
 * and response size caps apply with zero DNS-rebinding TOCTOU gap between
 * route inspection and Chromium's socket connect. Non-GET/HEAD requests are
 * aborted so rendered third-party pages cannot trigger cross-site state
 * mutations.
 *
 * Redirects are followed by the guarded fetch, never handed to Chromium:
 * Chromium follows a redirect (from `continue()` or a fulfilled 3xx) on its
 * own network stack WITHOUT routing the next hop, so a 3xx to an internal
 * address would bypass this guard entirely. The fulfilled response therefore
 * never carries a `Location` header.
 */
export async function handleExternalRoute(
  route: PlaywrightRoute,
  opts: {
    readonly allowedHosts: readonly string[];
    readonly lookupFn?: SafeFetchOptions["lookupFn"];
    readonly fetchBinaryFn?: typeof safeExternalFetchBinary;
    readonly onFinalUrl?: (requestUrl: string, finalUrl: string) => void;
    /** #1330 — added only to requests whose origin is exactly `origin`. */
    readonly originHeaders?: OriginHeaders;
  },
): Promise<void> {
  const req = route.request();
  const method = req.method().toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    await route.abort("blockedbyclient");
    return;
  }
  const requestUrl = req.url();
  const fetchFn = opts.fetchBinaryFn ?? safeExternalFetchBinary;
  try {
    const browserHeaders = req.headers();
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = browserHeaders[name];
      if (value !== undefined) headers[name] = value;
    }
    const res = await fetchFn(requestUrl, {
      allowedHosts: opts.allowedHosts,
      headers,
      // Per hop: a redirect off the origin never carries them.
      ...(opts.originHeaders ? { originHeaders: opts.originHeaders } : {}),
      ...(opts.lookupFn ? { lookupFn: opts.lookupFn } : {}),
    });
    opts.onFinalUrl?.(requestUrl, res.finalUrl);
    await route.fulfill({
      status: res.status,
      ...(res.contentType ? { headers: { "content-type": res.contentType } } : {}),
      body: method === "HEAD" ? Buffer.alloc(0) : Buffer.from(res.bodyBytes),
    });
  } catch {
    await route.abort("blockedbyclient");
  }
}

/** A navigation URL as the browser requests it: normalized, no fragment. */
function navigationKey(rawUrl: string): string {
  const u = new URL(rawUrl);
  u.hash = "";
  return u.href;
}

/**
 * Returns a Playwright-backed screenshotter, or null if Playwright isn't
 * importable in the current runtime. issue #247: a null return is NOT a
 * silent skip anymore — the crawl worker records a loud
 * `screenshot_missing` note on every affected import page so the run
 * report and downstream verification see those pages as UNVERIFIED.
 *
 * The dynamic import is wrapped in try/catch so a missing module (e.g.
 * a self-hosted install that didn't pre-install chromium) degrades to
 * "no screenshots, loudly noted" instead of crashing the crawl worker
 * tick.
 */
export async function createPlaywrightScreenshotter(guardOpts?: {
  /** issue #191 — hostnames exempt from the external-capture guard. */
  readonly allowedHosts?: readonly string[];
}): Promise<Screenshotter | null> {
  const launched = await launchBundledChromium();
  if (!launched.ok) {
    if (launched.reason === "launch-failed") {
      console.warn(
        "[site-importer] Playwright chromium launch failed — install the repo-pinned build with `bun node_modules/playwright/cli.js install chromium` (bunx may fetch a mismatched registry version). Skipping screenshot capture.",
        launched.message,
      );
    }
    return null;
  }
  const browser = launched.browser;
  let blackhole: BlackholeProxy;
  try {
    blackhole = await startBlackholeProxy();
  } catch (e) {
    await browser.close();
    throw e;
  }
  const allowedHosts = (guardOpts?.allowedHosts ?? []).map((h) => h.toLowerCase());

  /**
   * Open an SSRF-guarded context + page, navigate (domcontentloaded + a short
   * network settle), hand the page to `fn`, and always close the context.
   * `capture` and `renderHtml` share it so the route guard + goto policy live
   * in ONE place. `external:true` applies the per-request guard (issue #191).
   */
  async function withGuardedPage<T>(
    url: string,
    opts: {
      external?: boolean;
      width?: number;
      height?: number;
      sameOriginHeaders?: Record<string, string>;
      serve?: ServeOwnOrigin;
      originHeaders?: OriginHeaders;
    },
    // biome-ignore lint/suspicious/noExplicitAny: Playwright page + response handles (dynamic import, no @types)
    fn: (page: any, gotoResponse: any, navFinalUrl?: string) => Promise<T>,
  ): Promise<T> {
    if (opts.external) {
      // Static pre-check: scheme/port/IP-literal blocks fire before a
      // browser context is even opened.
      assertPublicHttpUrl(url, { allowedHosts });
    }
    if (opts.serve && opts.external) {
      throw new Error("a served capture is an own-origin capture; it cannot be external");
    }
    const selfUrl = new URL(url);
    const ctx = await browser.newContext({
      viewport: { width: opts.width ?? 1280, height: opts.height ?? 800 },
      // Non-routed egress (navigation preconnects, WebRTC) goes to the
      // black hole and service workers are blocked — see browser-egress.ts.
      // Own-origin captures (`external: false`) bypass the black-hole proxy
      // ONLY for the navigation URL's `host:port` so `route.continue()` reaches
      // the local preview route while every other host/port is black-holed.
      // A served capture never reaches the network, so nothing bypasses it.
      ...lockedDownContextOptions(
        blackhole.server,
        opts.external || opts.serve ? undefined : selfUrl.host,
      ),
    });
    let navTarget = navigationKey(url);
    let navFinalUrl: string | undefined;
    if (opts.external) {
      // Guard every request the page makes (navigation + subresources) by
      // fulfilling it through safeExternalFetchBinary, eliminating the
      // DNS-rebinding TOCTOU window between route-time DNS lookup and
      // Chromium's own socket connection.
      await ctx.route("**/*", async (route: PlaywrightRoute) => {
        await handleExternalRoute(route, {
          allowedHosts,
          ...(opts.originHeaders ? { originHeaders: opts.originHeaders } : {}),
          onFinalUrl: (reqUrl, finalUrl) => {
            if (navigationKey(reqUrl) === navTarget) navFinalUrl = finalUrl;
          },
        });
      });
    } else if (opts.serve) {
      const serve = opts.serve;
      const selfOrigin = selfUrl.origin;
      await ctx.route("**/*", async (route: PlaywrightRoute) => {
        await handleServedRoute(route, selfOrigin, serve);
      });
    } else {
      // Deliberately NOT `newContext({ extraHTTPHeaders })`: that would send
      // the caller's credential (the preview capture token) to EVERY host the
      // page embeds — external fonts, CDN images, analytics. Route-inject the
      // headers only when the request targets the navigation URL's origin, and
      // abort all cross-origin or non-GET/HEAD requests fail-closed.
      const selfOrigin = selfUrl.origin;
      const headers = opts.sameOriginHeaders ?? {};
      await ctx.route("**/*", async (route: PlaywrightRoute) => {
        await handleSameOriginRoute(route, selfOrigin, headers);
      });
    }
    // WebSockets bypass `ctx.route`; a rendered page (external or own-origin
    // branch preview) must not open one to an internal address. Closing
    // without connectToServer() never dials.
    await ctx.routeWebSocket(/.*/, (ws: { close(): Promise<void> }) => ws.close());
    const page = await ctx.newPage();
    try {
      // `domcontentloaded` is fast + reliable; then a SHORT best-effort wait
      // for the network to settle so late imagery / JS-applied DOM is present
      // — capped so we never pay the old 30s `networkidle` timeout, which
      // routinely fired because the SSRF route-guard aborts blocked
      // subresources and `networkidle` then never settles.
      let gotoResponse = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      if (navFinalUrl !== undefined && navigationKey(navFinalUrl) !== navTarget) {
        // The guarded fetch followed a redirect, but the browser rendered the
        // final document under the ORIGINAL url, so relative URLs and the
        // page's own `location` would be wrong. Navigate to where the
        // redirect landed; that request goes through the guard again.
        navTarget = navigationKey(navFinalUrl);
        gotoResponse = await page.goto(navFinalUrl, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
      }
      await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
      return await fn(page, gotoResponse, navFinalUrl);
    } finally {
      await ctx.close();
    }
  }

  /** Content-type from the navigation response so callers can gate
   *  non-HTML (a PDF/image renders in a viewer, not usable HTML). Shared
   *  by `capture` and `renderHtml`; best-effort — undefined means the
   *  response exposed no headers. */
  // biome-ignore lint/suspicious/noExplicitAny: Playwright response handle (dynamic import, no @types)
  async function contentTypeOf(gotoResponse: any): Promise<string | undefined> {
    try {
      const headers = (await gotoResponse?.headers?.()) as Record<string, string> | undefined;
      return headers?.["content-type"];
    } catch {
      return undefined;
    }
  }

  return {
    async capture(url, opts) {
      return withGuardedPage(
        url,
        {
          external: opts?.external,
          width: opts?.width,
          height: opts?.height,
          ...(opts?.sameOriginHeaders ? { sameOriginHeaders: opts.sameOriginHeaders } : {}),
          ...(opts?.serve ? { serve: opts.serve } : {}),
          ...(opts?.originHeaders ? { originHeaders: opts.originHeaders } : {}),
        },
        async (page, gotoResponse, navFinalUrl) => {
          let png: Uint8Array;
          if (opts?.selector) {
            const loc = page.locator(opts.selector).first();
            if ((await loc.count()) === 0) {
              // Loud, not a silent full-page fallback — the caller asked for
              // a crop and must not get "the whole page" labelled as one.
              throw new Error(`selector matched no element: ${opts.selector}`);
            }
            png = await loc.screenshot({ type: "png", timeout: 10_000 });
          } else {
            png = await page.screenshot({ fullPage: opts?.fullPage ?? true, type: "png" });
          }
          // Measured on the render the pixels show, before any pass below
          // changes the DOM, in an isolated world: the page's own scripts
          // cannot replace what the measurement calls.
          let measured: unknown;
          if (opts?.measure) {
            const world = await openIsolatedWorld(page);
            try {
              measured = await world.evaluate(opts.measure);
            } finally {
              await world.close();
            }
          }
          // issue #247 — sample AFTER the screenshot so the pixels are
          // captured even if the evaluate throws mid-flight; the throw still
          // fails this capture attempt (loud, retried upstream).
          let styleSamples: ElementStyleSample[] | undefined;
          if (opts?.sampleStyles) {
            styleSamples = (await page.evaluate(
              COLLECT_STYLE_SAMPLES_SCRIPT,
            )) as ElementStyleSample[];
          }
          // Rendered (JS-applied) HTML from the same session — so a later
          // query_page_html runs its selectors against the real DOM.
          const renderedHtml: string | undefined = opts?.captureHtml
            ? ((await page.content()) as string)
            : undefined;
          // issue #412 — navigation HTTP status alongside #434's content-type:
          // the preview capture service refuses to present an error page as
          // "the page", so it needs the status with the pixels.
          const finalStatus =
            typeof gotoResponse?.status === "function"
              ? (gotoResponse.status() as number)
              : undefined;
          // issue #415 — the hidden-element pass runs IN the page (only the
          // browser knows layout/visibility) and MUTATES the DOM, so it goes
          // last: pixels, styles, and the full `renderedHtml` above are all
          // read first, keeping the unstripped DOM for query_page_html.
          let visibleHtml: string | undefined;
          let hiddenRemoved: number | undefined;
          if (opts?.captureHtml && opts?.stripHidden) {
            hiddenRemoved = (await page.evaluate(REMOVE_HIDDEN_ELEMENTS_SCRIPT)) as number;
            visibleHtml = (await page.content()) as string;
          }
          const contentType = await contentTypeOf(gotoResponse);
          return {
            bytes: new Uint8Array(png),
            width: opts?.width ?? 1280,
            height: opts?.height ?? 800,
            finalUrl: navFinalUrl ?? (page.url() as string),
            ...(finalStatus !== undefined ? { finalStatus } : {}),
            ...(styleSamples ? { styleSamples } : {}),
            ...(renderedHtml !== undefined ? { renderedHtml } : {}),
            ...(visibleHtml !== undefined ? { visibleHtml } : {}),
            ...(hiddenRemoved !== undefined ? { hiddenRemoved } : {}),
            ...(contentType !== undefined ? { contentType } : {}),
            ...(opts?.measure ? { measured } : {}),
          };
        },
      );
    },
    async renderHtml(url, opts) {
      return withGuardedPage(
        url,
        {
          external: opts?.external,
          width: opts?.width,
          height: opts?.height,
          ...(opts?.originHeaders ? { originHeaders: opts.originHeaders } : {}),
        },
        async (page, gotoResponse, navFinalUrl) => {
          let styleSamples: ElementStyleSample[] | undefined;
          if (opts?.sampleStyles) {
            styleSamples = (await page.evaluate(
              COLLECT_STYLE_SAMPLES_SCRIPT,
            )) as ElementStyleSample[];
          }
          const html = (await page.content()) as string;
          // issue #415 — hidden-element pass AFTER the full DOM read (it
          // mutates the page); see the matching block in `capture`.
          let visibleHtml: string | undefined;
          let hiddenRemoved: number | undefined;
          if (opts?.stripHidden) {
            hiddenRemoved = (await page.evaluate(REMOVE_HIDDEN_ELEMENTS_SCRIPT)) as number;
            visibleHtml = (await page.content()) as string;
          }
          // Content-type from the navigation response so callers can gate
          // non-HTML (a PDF/image renders in a viewer, not usable HTML).
          let contentType: string | undefined;
          try {
            const headers = (await gotoResponse?.headers?.()) as Record<string, string> | undefined;
            contentType = headers?.["content-type"];
          } catch {
            contentType = undefined;
          }
          return {
            finalUrl: navFinalUrl ?? (page.url() as string),
            html,
            ...(contentType !== undefined ? { contentType } : {}),
            ...(styleSamples ? { styleSamples } : {}),
            ...(visibleHtml !== undefined ? { visibleHtml } : {}),
            ...(hiddenRemoved !== undefined ? { hiddenRemoved } : {}),
          };
        },
      );
    },
    async query(html, opts) {
      // The HTML is a cached third-party DOM: no script runs (a script
      // could open a WebSocket or WebRTC session `ctx.route` never sees),
      // and every other egress path is black-holed like an external capture.
      const ctx = await browser.newContext({
        javaScriptEnabled: false,
        ...lockedDownContextOptions(blackhole.server),
      });
      try {
        // Structure only — block every subresource (SSRF + speed). The
        // document itself is set directly, so there is no navigation.
        await ctx.route("**/*", (route: PlaywrightRoute) => route.abort());
        await ctx.routeWebSocket(/.*/, (ws: { close(): Promise<void> }) => ws.close());
        const page = await ctx.newPage();
        await page.setContent(html, { waitUntil: "domcontentloaded", timeout: 10_000 });
        const selector = opts.cssSelector
          ? opts.cssSelector
          : opts.xpath
            ? `xpath=${opts.xpath}`
            : null;
        if (selector === null) return [];
        const loc = page.locator(selector);
        const max = Math.min(await loc.count(), opts.maxMatches ?? 10);
        const out: string[] = [];
        for (let i = 0; i < max; i += 1) {
          // biome-ignore lint/suspicious/noExplicitAny: DOM element in the page context
          const h = (await loc.nth(i).evaluate((el: any) => el.outerHTML)) as string;
          out.push(h);
        }
        return out;
      } finally {
        await ctx.close();
      }
    },
    async dispose() {
      await browser.close();
      await blackhole.close();
    },
  };
}
