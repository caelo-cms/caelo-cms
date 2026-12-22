// SPDX-License-Identifier: MPL-2.0

/**
 * The release check's pure parts: the "Check now" cooldown, how GitHub's
 * answers (release, rate limit, error, no answer) become an outcome, and
 * the route prediction's edges (the manifest comparison itself is
 * release-facts.test.ts and the check-now integration test). GitHub
 * is replaced at the fetcher boundary; nothing here touches a database.
 */

import { describe, expect, it } from "bun:test";
import { CAELO_VERSION, type ReleaseManifest } from "@caelo-cms/shared";
import {
  fetchLatestRelease,
  predictReleaseRoute,
  RELEASE_CHECK_COOLDOWN_MS,
  type ReleaseFetch,
  type ReleaseListReader,
  releaseCheckCooldownMessage,
  releaseCheckCooldownMs,
} from "./release-check.js";

const NOW = new Date("2026-10-14T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

describe("releaseCheckCooldownMs", () => {
  it("lets a check run when there was none", () => {
    expect(releaseCheckCooldownMs(null, NOW)).toBe(0);
  });

  it("refuses within a minute of the last check, with the time left", () => {
    expect(releaseCheckCooldownMs(ago(0), NOW)).toBe(RELEASE_CHECK_COOLDOWN_MS);
    expect(releaseCheckCooldownMs(ago(15_000), NOW)).toBe(45_000);
    expect(releaseCheckCooldownMs(ago(59_999), NOW)).toBe(1);
  });

  it("lets a check run once the minute is over", () => {
    expect(releaseCheckCooldownMs(ago(60_000), NOW)).toBe(0);
    expect(releaseCheckCooldownMs(ago(40 * 60_000), NOW)).toBe(0);
  });

  it("waits a full minute when the last check lies in the future (clock skew)", () => {
    expect(releaseCheckCooldownMs(ago(-5_000), NOW)).toBe(RELEASE_CHECK_COOLDOWN_MS);
  });
});

describe("releaseCheckCooldownMessage", () => {
  it("names the seconds left, rounded up", () => {
    expect(releaseCheckCooldownMessage(44_100)).toContain("Try again in 45 seconds.");
    expect(releaseCheckCooldownMessage(400)).toContain("Try again in 1 second.");
  });
});

function answering(res: Response | Error): ReleaseFetch {
  return async () => {
    if (res instanceof Error) throw res;
    return res;
  };
}

describe("fetchLatestRelease", () => {
  it("reads the release GitHub names", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(
        Response.json({
          tag_name: "v0.10.49",
          html_url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.10.49",
          body: "## Fixes",
          published_at: "2026-10-14T08:00:00Z",
        }),
      ),
    });
    expect(o).toEqual({
      reached: true,
      githubFailure: null,
      latestVersion: "0.10.49",
      releaseUrl: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.10.49",
      releaseNotes: "## Fixes",
      publishedAt: "2026-10-14T08:00:00Z",
      recentReleases: [{ version: "0.10.49", publishedAt: "2026-10-14T08:00:00Z" }],
    });
  });

  it("#1910: reads GitHub's list — the newest stable release, and the recent ones with their dates", async () => {
    const at = (h: number) => `2026-12-0${h}T10:00:00Z`;
    const o = await fetchLatestRelease({
      fetchImpl: answering(
        Response.json([
          { tag_name: "v0.12.25", draft: true, published_at: null },
          { tag_name: "v0.12.25-rc.1", prerelease: true, published_at: at(3) },
          { tag_name: "v0.12.24", body: "## 24", published_at: at(2) },
          // Listed after a newer one: GitHub lists by creation, the check by version.
          { tag_name: "v0.12.22", published_at: at(1) },
          { tag_name: "v0.12.23", published_at: null },
          { tag_name: "nightly", published_at: at(1) },
        ]),
      ),
    });
    expect(o.reached).toBe(true);
    if (!o.reached) return;
    expect(o.latestVersion).toBe("0.12.24");
    expect(o.releaseNotes).toBe("## 24");
    expect(o.publishedAt).toBe(at(2));
    expect(o.recentReleases).toEqual([
      { version: "0.12.24", publishedAt: at(2) },
      { version: "0.12.23", publishedAt: null },
      { version: "0.12.22", publishedAt: at(1) },
    ]);
  });

  it("#1910: a list with no stable release names none", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(Response.json([{ tag_name: "v1.0.0-rc.1", prerelease: true }])),
    });
    expect(!o.reached && o.problem).toBe("malformed");
  });

  it("caps the notes", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(Response.json({ tag_name: "v1.0.0", body: "x".repeat(30_000) })),
    });
    expect(o.reached && o.releaseNotes?.length).toBe(20_000);
  });

  it("says when GitHub is rate-limiting this server", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(
        new Response("{}", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1791993600" },
        }),
      ),
    });
    expect(o.reached).toBe(false);
    if (o.reached) return;
    expect(o.problem).toBe("rate_limited");
    expect(o.message).toContain("until ");
    expect(o.message).toContain("UTC");
  });

  it("treats 429 as a rate limit too", async () => {
    const o = await fetchLatestRelease({ fetchImpl: answering(new Response("", { status: 429 })) });
    expect(!o.reached && o.problem).toBe("rate_limited");
  });

  it("reports another HTTP error with its status", async () => {
    const o = await fetchLatestRelease({ fetchImpl: answering(new Response("", { status: 502 })) });
    expect(o.reached).toBe(false);
    if (o.reached) return;
    expect(o.problem).toBe("http_error");
    expect(o.message).toContain("HTTP 502");
  });

  it("reports an unreachable GitHub and a timeout", async () => {
    const down = await fetchLatestRelease({ fetchImpl: answering(new TypeError("fetch failed")) });
    expect(!down.reached && down.problem).toBe("unreachable");
    const timeout = new Error("The operation timed out.");
    timeout.name = "TimeoutError";
    const slow = await fetchLatestRelease({ fetchImpl: answering(timeout) });
    expect(slow.reached).toBe(false);
    if (slow.reached) return;
    expect(slow.message).toContain("5 seconds");
  });

  it("rejects an answer without a release name or that is not JSON", async () => {
    const empty = await fetchLatestRelease({ fetchImpl: answering(Response.json({})) });
    expect(!empty.reached && empty.problem).toBe("malformed");
    const garbage = await fetchLatestRelease({
      fetchImpl: answering(new Response("<html>", { status: 200 })),
    });
    expect(!garbage.reached && garbage.problem).toBe("malformed");
  });
});

describe("fetchLatestRelease — the registry's release list (#2021)", () => {
  const LIMITED = new Response("{}", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1791993600" },
  });
  const listed: ReleaseListReader = async () => ({
    ok: true,
    releases: [
      {
        version: "0.12.36",
        publishedAt: "2026-12-16T12:00:00Z",
        url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.36",
        notes: "### Fixes",
      },
      { version: "0.12.35", publishedAt: "2026-12-15T16:24:58Z", url: null, notes: null },
    ],
  });
  const never: ReleaseListReader = async () => {
    throw new Error("the registry's list must not be read when GitHub answered");
  };

  it("names the releases when GitHub refuses this server", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(LIMITED.clone()),
      readReleaseList: listed,
    });
    expect(o).toEqual({
      reached: true,
      // Why GitHub did not answer travels with the list's answer.
      githubFailure: {
        problem: "rate_limited",
        message: expect.stringContaining("GitHub is limiting how often this server may ask"),
      },
      latestVersion: "0.12.36",
      releaseUrl: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.36",
      releaseNotes: "### Fixes",
      publishedAt: "2026-12-16T12:00:00Z",
      recentReleases: [
        { version: "0.12.36", publishedAt: "2026-12-16T12:00:00Z" },
        { version: "0.12.35", publishedAt: "2026-12-15T16:24:58Z" },
      ],
    });
  });

  it("is read for every way GitHub fails: unreachable, an HTTP error, an unreadable answer", async () => {
    for (const github of [
      new TypeError("fetch failed"),
      new Response("", { status: 502 }),
      new Response("<html>", { status: 200 }),
      Response.json([{ tag_name: "v1.0.0-rc.1", prerelease: true }]),
    ]) {
      const o = await fetchLatestRelease({
        fetchImpl: answering(github),
        readReleaseList: listed,
      });
      expect(o.reached && o.githubFailure !== null).toBe(true);
    }
  });

  it("is not read when GitHub answered", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(Response.json([{ tag_name: "v0.12.35" }])),
      readReleaseList: never,
    });
    expect(o.reached && o.githubFailure).toBeNull();
    expect(o.reached && o.latestVersion).toBe("0.12.35");
  });

  it("is not read for a check pointed at other releases (a fork's `url`)", async () => {
    const o = await fetchLatestRelease({
      url: "https://api.github.com/repos/someone/fork/releases?per_page=30",
      fetchImpl: answering(LIMITED.clone()),
      readReleaseList: never,
    });
    // Caelo's list names Caelo's releases: the fork's check fails instead.
    expect(!o.reached && o.problem).toBe("rate_limited");
    expect(!o.reached && o.message).not.toContain("release list");
  });

  it("when neither answers, the check fails with GitHub's reason and the list's", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(LIMITED.clone()),
      readReleaseList: async () => ({
        ok: false,
        message: "the registry could not serve the release list (HTTP 503); try again later.",
      }),
    });
    expect(o.reached).toBe(false);
    if (o.reached) return;
    // GitHub's problem stays the check's problem: it is what the hourly retry waits out.
    expect(o.problem).toBe("rate_limited");
    expect(o.message).toContain("GitHub is limiting how often this server may ask until ");
    expect(o.message).toContain("Caelo's own release list could not be read either: ");
    expect(o.message).toContain("HTTP 503");
    expect(o.message.length).toBeLessThanOrEqual(500);
  });

  it("a list that names no release is no answer", async () => {
    const o = await fetchLatestRelease({
      fetchImpl: answering(LIMITED.clone()),
      readReleaseList: async () => ({ ok: true, releases: [] }),
    });
    expect(o.reached).toBe(false);
    if (o.reached) return;
    expect(o.message).toContain("it names no release");
  });

  it("without a list reader, GitHub's failure is the outcome (a fork's own releases)", async () => {
    const o = await fetchLatestRelease({ fetchImpl: answering(LIMITED.clone()) });
    expect(!o.reached && o.problem).toBe("rate_limited");
    expect(!o.reached && o.message).not.toContain("release list");
  });
});

describe("predictReleaseRoute (#817)", () => {
  const found = {
    reached: true as const,
    githubFailure: null,
    latestVersion: "99.0.0",
    releaseUrl: null,
    releaseNotes: null,
    publishedAt: null,
    recentReleases: [{ version: "99.0.0", publishedAt: null }],
  };
  let reads = 0;
  const opts = {
    provider: "gcp",
    readManifest: async (version: string) => {
      reads += 1;
      return { ok: false as const, message: `no manifest for v${version}` };
    },
  };

  it("passes a failed check through untouched", async () => {
    const failed = { reached: false as const, problem: "unreachable" as const, message: "x" };
    expect(await predictReleaseRoute(failed, opts)).toEqual(failed);
  });

  it("routes nothing when the release is not newer than what runs", async () => {
    reads = 0;
    const same = await predictReleaseRoute({ ...found, latestVersion: CAELO_VERSION }, opts);
    expect(same).toEqual({
      ...found,
      latestVersion: CAELO_VERSION,
      infraChange: null,
      ownerAction: null,
      plugins: null,
      updatePath: null,
    });
    expect(reads).toBe(0);
  });

  it("leaves the route unknown when a manifest cannot be read", async () => {
    expect(await predictReleaseRoute(found, opts)).toEqual({
      ...found,
      infraChange: null,
      ownerAction: null,
      plugins: null,
      updatePath: null,
    });
  });

  it("#868: carries the release manifest's owner action", async () => {
    // Above what runs, whatever the release stamp says (0.0.0 off a tag,
    // 0.12.38-rc.1 on a release candidate): no direct update path.
    const ABOVE = "98.0.0";
    const manifest = (version: string, over: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
      manifestVersion: 1,
      version,
      channel: "stable",
      digests: {
        admin: `sha256:${"a".repeat(64)}`,
        gateway: `sha256:${"b".repeat(64)}`,
        ops: `sha256:${"c".repeat(64)}`,
      },
      minFromVersion: "0.1.0",
      infraContractVersion: 9,
      migrations: { contract: false, lastContractVersion: null, head: "0332_x" },
      security: false,
      advisories: [],
      ...over,
    });
    const r = await predictReleaseRoute(found, {
      provider: "gcp",
      readManifest: async (version) => ({
        ok: true,
        manifest:
          version === "99.0.0"
            ? manifest(version, {
                ownerAction: "Re-enter the SMTP password.",
                minFromVersion: ABOVE,
              })
            : manifest(version),
      }),
    });
    expect(r).toEqual({
      ...found,
      infraChange: false,
      ownerAction: "Re-enter the SMTP password.",
      plugins: null,
      // What runs is below the release's oldest direct source, and the list
      // does not reach back that far: the way is not known here.
      updatePath: null,
    });

    // #1894 — and its shipped plugins, as the manifest names them.
    const plugins = [
      {
        slug: "forms",
        version: "2.0.0",
        manifestDigest: "f".repeat(64),
        manifest: { slug: "forms", version: "2.0.0", tier: 1 },
      },
    ];
    const withPlugins = await predictReleaseRoute(found, {
      provider: "gcp",
      readManifest: async (version) => ({
        ok: true,
        manifest:
          version === "99.0.0"
            ? manifest(version, { plugins, minFromVersion: ABOVE })
            : manifest(version),
      }),
    });
    expect(withPlugins).toEqual({
      ...found,
      infraChange: false,
      ownerAction: null,
      plugins,
      updatePath: null,
    });
  });

  it("#1993: names the stepping stone from the releases GitHub listed", async () => {
    const D = (c: string) => `sha256:${c.repeat(64)}`;
    const m = (version: string, over: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
      manifestVersion: 1,
      version,
      channel: "stable",
      digests: { admin: D("a"), gateway: D("b"), ops: D("c"), "mcp-auth-proxy": D("d") },
      minFromVersion: "0.0.0",
      infraContractVersion: 9,
      // Signed: a release after the legacy record without it has no known
      // roll configuration, and no stone qualifies (#1993 S3).
      rollConfigVersion: 4,
      migrations: { contract: false, lastContractVersion: null, head: "0332_x" },
      security: false,
      advisories: [],
      ...over,
    });
    const r = await predictReleaseRoute(
      {
        ...found,
        recentReleases: [
          { version: "99.0.0", publishedAt: null },
          { version: "98.0.0", publishedAt: null },
          { version: "0.0.0", publishedAt: null },
        ],
      },
      {
        provider: "gcp",
        readManifest: async (version) => ({
          ok: true,
          manifest:
            version === "99.0.0"
              ? m(version, { minFromVersion: "0.0.0", directFromVersion: "98.0.0" })
              : m(version),
        }),
      },
    );
    expect(r.reached && r.updatePath).toEqual({ via: ["98.0.0"] });
  });
});
