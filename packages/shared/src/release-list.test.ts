// SPDX-License-Identifier: MPL-2.0

/**
 * The release list (#2021): how GitHub's releases become the list, and how
 * an install reads it from the registry. The registry is replaced at the
 * fetch boundary.
 */

import { describe, expect, it } from "bun:test";
import {
  fetchReleaseList,
  parseReleaseList,
  RELEASE_LIST_ARTIFACT_TYPE,
  RELEASE_LIST_MAX,
  RELEASE_LIST_MEDIA_TYPE,
  type ReleaseList,
  releaseListFromGitHub,
} from "./release-list.js";

const BASE = "https://europe-west1-docker.pkg.dev/v2/caelo-website/caelo-cms-images/release-list";

const LIST: ReleaseList = {
  listVersion: 1,
  generatedAt: "2026-12-16T12:05:00.000Z",
  releases: [
    {
      version: "0.12.36",
      publishedAt: "2026-12-16T12:00:00Z",
      url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.36",
      notes: "### Fixes",
    },
    {
      version: "0.12.35",
      publishedAt: "2026-12-15T16:24:58Z",
      url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.35",
      notes: null,
    },
  ],
};

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

async function digestOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A registry that serves `bytes` as the list; `over` replaces single answers. */
async function registry(
  bytes: Uint8Array<ArrayBuffer>,
  over: {
    artifactType?: string;
    layers?: { mediaType: string; digest: string }[];
    manifest?: Response;
    blob?: Response;
  } = {},
): Promise<{ fetch: (url: string) => Promise<Response>; seen: string[] }> {
  const digest = await digestOf(bytes);
  const seen: string[] = [];
  return {
    seen,
    fetch: async (url) => {
      seen.push(url);
      if (url === `${BASE}/manifests/stable`) {
        return (
          over.manifest ??
          Response.json({
            artifactType: over.artifactType ?? RELEASE_LIST_ARTIFACT_TYPE,
            layers: over.layers ?? [{ mediaType: RELEASE_LIST_MEDIA_TYPE, digest }],
          })
        );
      }
      if (url.startsWith(`${BASE}/blobs/`)) return over.blob ?? new Response(bytes);
      return new Response("missing", { status: 404 });
    },
  };
}

describe("releaseListFromGitHub", () => {
  const at = (d: number) => `2026-12-0${d}T10:00:00Z`;

  it("keeps the stable releases, newest by version first", () => {
    expect(
      releaseListFromGitHub([
        { tag_name: "v0.12.25", draft: true, published_at: null },
        { tag_name: "v0.12.25-rc.1", prerelease: true, published_at: at(3) },
        { tag_name: "v0.12.24", html_url: "https://x/24", body: "## 24", published_at: at(2) },
        // Listed after a newer one: GitHub lists by creation, the list by version.
        { tag_name: "v0.12.22", html_url: "https://x/22", body: "## 22", published_at: at(1) },
        { tag_name: "v0.12.23", published_at: null },
        { tag_name: "nightly", published_at: at(1) },
        null,
        "v0.12.26",
      ]),
    ).toEqual([
      { version: "0.12.24", publishedAt: at(2), url: "https://x/24", notes: "## 24" },
      { version: "0.12.23", publishedAt: null, url: null, notes: null },
      // Only the newest release carries its notes.
      { version: "0.12.22", publishedAt: at(1), url: "https://x/22", notes: null },
    ]);
  });

  it("keeps only a date that is one and a page address that is https", () => {
    expect(
      releaseListFromGitHub([
        { tag_name: "v1.0.2", published_at: "yesterday", html_url: "javascript:alert(1)" },
        { tag_name: "v1.0.1", published_at: "2026-12-16", html_url: "http://github.com/x" },
        { tag_name: "v1.0.0", published_at: "2026-12-16T12:00:00Z", html_url: "https://x/1.0.0" },
      ]),
    ).toEqual([
      { version: "1.0.2", publishedAt: null, url: null, notes: null },
      { version: "1.0.1", publishedAt: null, url: null, notes: null },
      {
        version: "1.0.0",
        publishedAt: "2026-12-16T12:00:00Z",
        url: "https://x/1.0.0",
        notes: null,
      },
    ]);
  });

  it("reads the one release object /releases/latest answers", () => {
    expect(releaseListFromGitHub({ tag_name: "v1.2.3", body: "" })).toEqual([
      { version: "1.2.3", publishedAt: null, url: null, notes: null },
    ]);
  });

  it("names nothing when the answer holds no stable release", () => {
    expect(releaseListFromGitHub([{ tag_name: "v1.0.0-rc.1", prerelease: true }])).toEqual([]);
    expect(releaseListFromGitHub({})).toEqual([]);
    expect(releaseListFromGitHub(null)).toEqual([]);
  });

  it("keeps at most the newest 30 and caps the notes", () => {
    const many = Array.from({ length: 45 }, (_, i) => ({
      tag_name: `v1.0.${i}`,
      body: "x".repeat(30_000),
    }));
    const list = releaseListFromGitHub(many);
    expect(list).toHaveLength(RELEASE_LIST_MAX);
    expect(list[0]?.version).toBe("1.0.44");
    expect(list.at(-1)?.version).toBe("1.0.15");
    expect(list[0]?.notes?.length).toBe(20_000);
  });
});

describe("parseReleaseList", () => {
  it("reads a list and ignores a field a later release adds", () => {
    const later = { ...LIST, minReader: 2, releases: [{ ...LIST.releases[0], security: true }] };
    const parsed = parseReleaseList(encode(later));
    expect(parsed).toEqual({ ok: true, list: { ...LIST, releases: [LIST.releases[0]] } });
  });

  it("refuses what is not a list, with where it is wrong", () => {
    const notJson = parseReleaseList(new TextEncoder().encode("<html>"));
    expect(notJson).toEqual({ ok: false, message: "the release list is not valid JSON" });
    const empty = parseReleaseList(encode({ ...LIST, releases: [] }));
    expect(empty.ok ? "" : empty.message).toContain("releases");
    const preRelease = parseReleaseList(
      encode({ ...LIST, releases: [{ ...LIST.releases[0], version: "0.13.0-rc.1" }] }),
    );
    expect(preRelease.ok ? "" : preRelease.message).toContain("releases.0.version");
    const otherVersion = parseReleaseList(encode({ ...LIST, listVersion: 2 }));
    expect(otherVersion.ok ? "" : otherVersion.message).toContain("listVersion");
  });

  it("refuses a link the admin must not render, and a date that is none", () => {
    // The list is not signed and the admin links to `url`.
    for (const url of ["javascript:alert(1)", "http://github.com/x", "data:text/html,x", "/x"]) {
      const parsed = parseReleaseList(
        encode({ ...LIST, releases: [{ ...LIST.releases[0], url }] }),
      );
      expect(parsed.ok ? "" : parsed.message).toContain("releases.0.url");
    }
    // A string that is no date would count as a soak period already over.
    for (const publishedAt of ["soon", "2026-12-16", "2026-12-16 12:00:00", ""]) {
      const parsed = parseReleaseList(
        encode({ ...LIST, releases: [{ ...LIST.releases[0], publishedAt }] }),
      );
      expect(parsed.ok ? "" : parsed.message).toContain("releases.0.publishedAt");
    }
  });
});

describe("fetchReleaseList", () => {
  it("reads the list tagged stable and its one layer", async () => {
    const bytes = encode(LIST);
    const r = await registry(bytes);
    expect(await fetchReleaseList({ fetch: r.fetch })).toEqual({ ok: true, list: LIST });
    expect(r.seen).toEqual([`${BASE}/manifests/stable`, `${BASE}/blobs/${await digestOf(bytes)}`]);
  });

  it("refuses a blob that is not what its digest names", async () => {
    const r = await registry(encode(LIST), {
      blob: new Response(encode({ ...LIST, generatedAt: "2027-01-01T00:00:00Z" })),
    });
    const result = await fetchReleaseList({ fetch: r.fetch });
    expect(result.ok ? null : result.error.code).toBe("blob-digest");
  });

  it("refuses another artifact under the tag", async () => {
    const bytes = encode(LIST);
    const digest = await digestOf(bytes);
    const otherType = await fetchReleaseList({
      fetch: (await registry(bytes, { artifactType: "application/vnd.caelo.release-manifest.v1" }))
        .fetch,
    });
    expect(otherType.ok ? null : otherType.error.code).toBe("artifact-shape");
    const twoLayers = await fetchReleaseList({
      fetch: (
        await registry(bytes, {
          layers: [
            { mediaType: RELEASE_LIST_MEDIA_TYPE, digest },
            { mediaType: RELEASE_LIST_MEDIA_TYPE, digest },
          ],
        })
      ).fetch,
    });
    expect(twoLayers.ok ? "" : twoLayers.error.message).toContain("exactly one layer of type");
  });

  it("ignores a layer of another type, which a later writer may add", async () => {
    const bytes = encode(LIST);
    const r = await registry(bytes, {
      layers: [
        { mediaType: RELEASE_LIST_MEDIA_TYPE, digest: await digestOf(bytes) },
        {
          mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
          digest: `sha256:${"0".repeat(64)}`,
        },
      ],
    });
    expect(await fetchReleaseList({ fetch: r.fetch })).toEqual({ ok: true, list: LIST });
    // Only the list's layer is fetched.
    expect(r.seen).toHaveLength(2);
  });

  it("refuses a list that does not parse, and one too large to be a list", async () => {
    const bad = encode({ ...LIST, releases: [] });
    const shape = await fetchReleaseList({ fetch: (await registry(bad)).fetch });
    expect(shape.ok ? null : shape.error.code).toBe("artifact-shape");
    const huge = new TextEncoder().encode(" ".repeat(1_048_577));
    const large = await fetchReleaseList({ fetch: (await registry(huge)).fetch });
    expect(large.ok ? "" : large.error.message).toContain("larger than the 1048576 bytes");
  });

  it("stops reading at the size bound, whatever length the registry declares", async () => {
    // 64 KiB pieces without end and no Content-Length: the reader must stop
    // by itself instead of buffering what it is sent.
    let sent = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 65_536;
        controller.enqueue(new Uint8Array(65_536));
      },
      cancel() {
        cancelled = true;
      },
    });
    const r = await registry(encode(LIST), { blob: new Response(endless) });
    const result = await fetchReleaseList({ fetch: r.fetch });
    expect(result.ok ? "" : result.error.message).toContain("larger than the 1048576 bytes");
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(2 * 1_048_576);
  });

  it("an outage is a retry, a missing list is not", async () => {
    const bytes = encode(LIST);
    const outage = await fetchReleaseList({
      fetch: (await registry(bytes, { manifest: new Response("", { status: 503 }) })).fetch,
    });
    expect(outage.ok ? null : outage.error.transient).toBe(true);
    const missing = await fetchReleaseList({
      fetch: (await registry(bytes, { manifest: new Response("", { status: 404 }) })).fetch,
    });
    expect(missing.ok ? null : missing.error.transient).toBeUndefined();
    expect(missing.ok ? "" : missing.error.message).toContain("HTTP 404");
    const down = await fetchReleaseList({
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(down.ok ? null : down.error.transient).toBe(true);
    const blobGone = await fetchReleaseList({
      fetch: (await registry(bytes, { blob: new Response("", { status: 502 }) })).fetch,
    });
    expect(blobGone.ok ? null : blobGone.error.transient).toBe(true);
  });

  it("reads the registry and repository it is pointed at", async () => {
    const bytes = encode(LIST);
    const digest = await digestOf(bytes);
    const seen: string[] = [];
    const result = await fetchReleaseList({
      registry: "registry.example",
      repository: "fork/release-list",
      fetch: async (url) => {
        seen.push(url);
        return url.endsWith("/manifests/stable")
          ? Response.json({
              artifactType: RELEASE_LIST_ARTIFACT_TYPE,
              layers: [{ mediaType: RELEASE_LIST_MEDIA_TYPE, digest }],
            })
          : new Response(bytes);
      },
    });
    expect(result.ok).toBe(true);
    expect(seen[0]).toBe("https://registry.example/v2/fork/release-list/manifests/stable");
  });
});
