// SPDX-License-Identifier: MPL-2.0

/**
 * Firebase Hosting in memory, with enough of its REST API for Stage,
 * Publish live, rollback and plugin-data builds: versions with their files
 * and config, populateFiles, uploads (gzipped bodies kept by hash),
 * preview channels with their lifetimes and releases, and the live channel
 * serving the live version's files. No network, no credentials. The
 * Stage-only, memory-lean twin is fake-firebase-hosting.ts.
 *
 * #1877 — it counts what Stage and Publish live ask of Hosting: every
 * `populateFiles` call with its number of entries, every upload, and the
 * most uploads and `populateFiles` calls in flight at once. Calls take
 * `latencyMs`, so the ones the publisher keeps in flight overlap.
 *
 * Epic #1872 — and what Publish live builds its version with, as measured on
 * a real site on 2026-12-16 (docs/dev/firebase-hosting-versions.md):
 * `versions:clone` as a long-running operation (a copy of every file and the
 * config, `finalize` honoured), a file listing in pages of `pageSize` (1,000
 * by default, at most 10,000), `populateFiles` with an empty hash removing a
 * path, and DELETE marking a version DELETED while its hashes stay
 * reusable. A clone with a filter is refused outright: on a real site
 * `exclude` drops files silently above about 10,000 of them, and the
 * publisher must never send one. `cloneDropsFiles` makes the next clones
 * incomplete, for the publisher's check of a clone.
 *
 * Like the real one (the 0.12.38-rc.1 cloud test), every version's file
 * listing also names Hosting's reserved `/__/firebase/init.js` and
 * `init.json`, which no version named ({@link HOSTING_RESERVED_LISTING});
 * a `populateFiles` naming a `/__/` path is refused, so a publisher that
 * counted or copied them fails here as it failed there.
 */

import { gunzipSync } from "node:zlib";
import { FakeChannelLifetimes } from "./firebase-channel-lifetime.js";
import { populateRefusalResponse } from "./hosting-populate-limit.js";

const API = "https://firebasehosting.googleapis.com/v1beta1/";
const UPLOAD = "https://upload.test/";

export interface HeaderEntry {
  glob?: string;
  regex?: string;
  headers: Record<string, string>;
}
export interface VersionConfig {
  headers?: HeaderEntry[];
  rewrites?: unknown[];
  redirects?: unknown[];
}
export interface FakeVersion {
  config: VersionConfig;
  files: Record<string, string>;
  status: string;
  /** Order of creation: a version created later has a larger one. */
  created: number;
}

/**
 * What Hosting lists in every version besides the files it was given: its
 * reserved namespace (measured: `/__/firebase/init.js` and `init.json`, also
 * on a project without a web app).
 */
export const HOSTING_RESERVED_LISTING: Readonly<Record<string, string>> = {
  "/__/firebase/init.js": "f".repeat(64),
  "/__/firebase/init.json": "e".repeat(64),
};

/** In-memory Firebase Hosting: just enough of the REST API. */
export class FakeFirebase {
  versions = new Map<string, FakeVersion>();
  /** Versions deleted (DELETE): a GET still answers them, with status DELETED. */
  deletedVersions = new Map<string, FakeVersion>();
  /** `versions:clone` calls, each with the body it was sent. */
  readonly clones: { sourceVersion: string; finalize: boolean }[] = [];
  /** Files the next clone leaves out (a clone Hosting cut short), then back to 0. */
  cloneDropsFiles = 0;
  /** Whether every listing names Hosting's reserved files, as the real one does. */
  listsHostingReservedFiles = true;
  /** Polls of a clone operation before it is done. */
  clonePolls = 1;
  /** File listings: the `pageSize` each page was asked with (null: none). */
  readonly listPageSizes: (number | null)[] = [];
  #operations = new Map<string, { left: number; versionName: string; status: string }>();
  channels = new Map<string, string[]>(); // channelId → versionNames (newest first)
  live: string[] = []; // versionNames released on the live channel (newest first)
  blobs = new Map<string, Buffer>(); // sha256 → gzipped body
  deletedChannels: string[] = [];
  /** The last version finalized or seeded: what a Stage recorded as its location (#1330). */
  lastFinalized: string | null = null;
  /** `populateFiles` calls (#1271: in batches as files arrive). */
  populateCalls = 0;
  /** #1877 — entries of each `populateFiles` call, in order. */
  readonly populateSizes: number[] = [];
  /** #1877 — uploads received. */
  uploadCount = 0;
  /** #1877 — the most uploads in flight at once. */
  peakUploads = 0;
  /** #1877 — the most `populateFiles` calls in flight at once. */
  peakPopulates = 0;
  /** #1877 — every API request, by `<method> <route>` without ids. */
  readonly requests = new Map<string, number>();
  /** #1877 — how long each upload and `populateFiles` call takes. */
  latencyMs = 0;
  /** #1877 — statuses the next uploads and `populateFiles` calls answer with, one each (a 429 under load). */
  readonly faults: number[] = [];
  #uploadsInFlight = 0;
  #populatesInFlight = 0;
  /** #1877 — while set, uploads (or `populateFiles` calls) wait here before they answer. */
  #held: { upload: Promise<void> | null; populate: Promise<void> | null } = {
    upload: null,
    populate: null,
  };

  /** #1877 — uploads in flight right now. */
  get uploadsInFlight(): number {
    return this.#uploadsInFlight;
  }

  /** #1877 — `populateFiles` calls in flight right now. */
  get populatesInFlight(): number {
    return this.#populatesInFlight;
  }

  /**
   * #1877 — keep every upload (or `populateFiles` call) pending until the
   * returned function is called: what the publisher keeps in flight is then
   * counted without a clock.
   */
  hold(kind: "upload" | "populate"): () => void {
    let release!: () => void;
    this.#held[kind] = new Promise<void>((r) => {
      release = r;
    });
    return () => {
      this.#held[kind] = null;
      release();
    };
  }
  /** When each channel expires, as the live API keeps it (#969). */
  lifetimes = new FakeChannelLifetimes();
  /** Live-channel paths that answer 503, as a transient Hosting failure would (#1155). */
  failLiveReads = new Set<string>();
  /** Channels whose DELETE answers 503, as a transient API failure would. */
  failDelete = new Set<string>();
  /** Version ids whose DELETE answers 503. */
  failVersionDelete = new Set<string>();
  private seq = 0;
  /** The origin the live channel serves at (`https://<site>.web.app/`). */
  readonly liveOrigin: string;

  /** @param site the Hosting site the publisher addresses (`CAELO_FIREBASE_SITE`). */
  constructor(readonly site: string) {
    this.liveOrigin = `https://${site}.web.app/`;
  }

  versionName(id: string): string {
    return `sites/${this.site}/versions/${id}`;
  }

  liveVersion(): FakeVersion {
    const name = this.live[0];
    if (!name) throw new Error("nothing released live");
    const v = this.versions.get(name.split("/").pop() ?? "");
    if (!v) throw new Error(`unknown live version ${name}`);
    return v;
  }

  fileBody(v: FakeVersion, path: string): string {
    const hash = v.files[path];
    const gz = hash ? this.blobs.get(hash) : undefined;
    if (!gz) throw new Error(`no uploaded body for ${path}`);
    return gunzipSync(gz).toString("utf8");
  }

  /** Seed a staging version the way a pre-fix publisher created it. */
  seedVersion(channelId: string, config: VersionConfig, files: Record<string, string>): void {
    const id = `seed${++this.seq}`;
    this.versions.set(id, { config, files, status: "FINALIZED", created: this.seq });
    this.channels.set(channelId, [this.versionName(id)]);
    this.lastFinalized = this.versionName(id);
    this.lifetimes.create(channelId, "604800s");
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const parsed = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : {};

    // #1155 — the live channel serves the live version's files.
    if (url.startsWith(this.liveOrigin)) {
      const key = `/${url.slice(this.liveOrigin.length)}`;
      if (this.failLiveReads.has(key)) return new Response("", { status: 503 });
      const name = this.live[0];
      const v = name ? this.versions.get(name.split("/").pop() ?? "") : undefined;
      const hash = v?.files[key];
      const gz = hash ? this.blobs.get(hash) : undefined;
      return gz ? new Response(gunzipSync(gz)) : new Response("", { status: 404 });
    }
    if (url.startsWith(UPLOAD) || /:populateFiles$/.test(url)) {
      const fault = this.faults.shift();
      if (fault !== undefined) return new Response("{}", { status: fault });
    }
    if (url.startsWith(UPLOAD)) {
      const sha = url.split("/").pop() ?? "";
      this.uploadCount += 1;
      this.#uploadsInFlight += 1;
      this.peakUploads = Math.max(this.peakUploads, this.#uploadsInFlight);
      try {
        // A media upload is streamed (#1271): read it as Hosting does.
        const body = Buffer.from(await new Response(init?.body ?? null).arrayBuffer());
        if (this.#held.upload) await this.#held.upload;
        if (this.latencyMs > 0) await Bun.sleep(this.latencyMs);
        this.blobs.set(sha, body);
      } finally {
        this.#uploadsInFlight -= 1;
      }
      return json({});
    }
    if (!url.startsWith(API)) throw new Error(`unexpected fetch ${url}`);
    const path = url.slice(API.length);
    const [route = "", query = ""] = path.split("?");
    const kind = `${method} ${route.replace(/versions\/[^/:]+/, "versions/{v}").replace(/channels\/[^/]+/, "channels/{c}")}`;
    this.requests.set(kind, (this.requests.get(kind) ?? 0) + 1);
    const params = new URLSearchParams(query);
    const populate = route.match(/^sites\/[^/]+\/versions\/([^/:]+):populateFiles$/);
    const operation = route.match(/^sites\/[^/]+\/versions\/[^/:]+\/operations\/([^/]+)$/);
    const files = route.match(/^sites\/[^/]+\/versions\/([^/:]+)\/files$/);
    const version = route.match(/^sites\/[^/]+\/versions\/([^/:]+)$/);
    const channelReleases = route.match(/^sites\/[^/]+\/channels\/([^/]+)\/releases$/);

    if (method === "POST" && route === `sites/${this.site}/versions`) {
      const id = `v${++this.seq}`;
      this.versions.set(id, {
        config: parsed.config ?? {},
        files: {},
        status: "CREATED",
        created: this.seq,
      });
      return json({ name: this.versionName(id) });
    }
    if (method === "POST" && route === `sites/${this.site}/versions:clone`) {
      if (parsed.include !== undefined || parsed.exclude !== undefined) {
        throw new Error(
          "versions:clone with a filter: on a real site `exclude` drops files silently above about 10,000 (docs/dev/firebase-hosting-versions.md); never send one",
        );
      }
      const sourceVersion = String(parsed.sourceVersion ?? "");
      const source = this.versions.get(sourceVersion.split("/").pop() ?? "");
      if (!source) return new Response(JSON.stringify({ error: "no source" }), { status: 404 });
      const finalize = parsed.finalize === true;
      this.clones.push({ sourceVersion, finalize });
      const files = { ...source.files };
      for (const path of Object.keys(files).slice(0, this.cloneDropsFiles)) delete files[path];
      this.cloneDropsFiles = 0;
      const id = `v${++this.seq}`;
      const status = finalize ? "FINALIZED" : "CREATED";
      this.versions.set(id, {
        config: structuredClone(source.config),
        files,
        status,
        created: this.seq,
      });
      const op = `op${this.seq}`;
      this.#operations.set(op, {
        left: this.clonePolls,
        versionName: this.versionName(id),
        status,
      });
      return json({ name: `${this.versionName(id)}/operations/${op}`, done: false });
    }
    if (method === "GET" && operation) {
      const op = this.#operations.get(operation[1]!);
      if (!op) return new Response(JSON.stringify({ error: "no operation" }), { status: 404 });
      op.left -= 1;
      return json(
        op.left > 0
          ? { name: route, done: false }
          : { name: route, done: true, response: { name: op.versionName, status: op.status } },
      );
    }
    if (populate) {
      // #2034 — more than 1,000 files in one request: refused, as Hosting does.
      const refused = populateRefusalResponse(parsed.files);
      if (refused) return refused;
      const reserved = Object.keys(parsed.files ?? {}).filter((p) => p.startsWith("/__/"));
      if (reserved.length > 0) {
        return new Response(
          JSON.stringify({ error: `reserved path named: ${reserved.join(", ")}` }),
          { status: 400 },
        );
      }
      this.populateCalls += 1;
      this.populateSizes.push(Object.keys(parsed.files ?? {}).length);
      this.#populatesInFlight += 1;
      this.peakPopulates = Math.max(this.peakPopulates, this.#populatesInFlight);
      try {
        if (this.#held.populate) await this.#held.populate;
        if (this.latencyMs > 0) await Bun.sleep(this.latencyMs);
      } finally {
        this.#populatesInFlight -= 1;
      }
      const m = populate;
      const v = this.versions.get(m[1]!);
      if (!v) throw new Error("populate on unknown version");
      if (v.status !== "CREATED") throw new Error(`populate on a ${v.status} version`);
      // Calls add up (the publisher populates in batches, as firebase-tools
      // does); an empty hash takes the path out of the version.
      for (const [path, hash] of Object.entries(parsed.files as Record<string, string>)) {
        if (hash === "") delete v.files[path];
        else v.files[path] = hash;
      }
      const batch = Object.values(parsed.files as Record<string, string>).filter((h) => h !== "");
      const required = [...new Set(batch)].filter((h) => !this.blobs.has(h));
      return json({ uploadRequiredHashes: required, uploadUrl: `${UPLOAD}${m[1]}` });
    }
    if (files) {
      const m = files;
      const v = this.versions.get(m[1]!);
      if (!v) throw new Error("files of unknown version");
      const asked = params.get("pageSize");
      this.listPageSizes.push(asked === null ? null : Number(asked));
      const size = Math.min(asked === null ? 1000 : Number(asked), 10_000);
      const from = Number(params.get("pageToken") ?? "0");
      // Sorted by path, as Hosting lists them, Hosting's own reserved files among them.
      const all = Object.entries({
        ...v.files,
        ...(this.listsHostingReservedFiles ? HOSTING_RESERVED_LISTING : {}),
      }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const page = all.slice(from, from + size);
      return json({
        files: page.map(([p, hash]) => ({ path: p, hash, status: "ACTIVE" })),
        ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}),
      });
    }
    if (version) {
      const m = version;
      const deleted = this.deletedVersions.get(m[1]!);
      if (deleted) {
        // A deleted version still answers, as DELETED; deleting it again is a no-op.
        return json({ name: this.versionName(m[1]!), config: deleted.config, status: "DELETED" });
      }
      const v = this.versions.get(m[1]!);
      if (!v) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      if (method === "DELETE") {
        if (this.failVersionDelete.has(m[1]!)) {
          return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
        }
        if (this.live.includes(this.versionName(m[1]!))) {
          return new Response(JSON.stringify({ error: "a released version" }), { status: 400 });
        }
        this.versions.delete(m[1]!);
        this.deletedVersions.set(m[1]!, { ...v, status: "DELETED" });
        return json({});
      }
      if (method === "PATCH") {
        // #1271 — the config is set when the version is finalized (as
        // firebase-tools does): the redirects need every served path.
        const mask = (params.get("updateMask") ?? "").split(",");
        if (mask.includes("status")) v.status = parsed.status;
        if (parsed.status === "FINALIZED") this.lastFinalized = this.versionName(m[1]!);
        if (mask.includes("config")) v.config = parsed.config ?? {};
        return json({});
      }
      return json({ name: this.versionName(m[1]!), config: v.config, status: v.status });
    }
    if (method === "GET" && route === `sites/${this.site}/channels`) {
      // Two pages, so pruning has to follow nextPageToken.
      const all = [...this.channels.keys(), "live"];
      const page = params.get("pageToken") === "p2" ? all.slice(1) : all.slice(0, 1);
      return json({
        channels: page.map((id) => ({
          name: `sites/${this.site}/channels/${id}`,
          expireTime: this.lifetimes.expireTime(id),
        })),
        ...(params.get("pageToken") === "p2" ? {} : { nextPageToken: "p2" }),
      });
    }
    const channel = route.match(/^sites\/[^/]+\/channels\/([^/]+)$/);
    if (method === "DELETE" && channel) {
      if (channel[1] === "live") throw new Error("must never delete the live channel");
      if (this.failDelete.has(channel[1]!)) {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      if (!this.channels.delete(channel[1]!)) {
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      this.deletedChannels.push(channel[1]!);
      this.lifetimes.forget(channel[1]!);
      return new Response("", { status: 200 });
    }
    if (method === "GET" && channel?.[1] === "live") {
      return json({ name: `sites/${this.site}/channels/live`, url: this.liveOrigin.slice(0, -1) });
    }
    if (method === "GET" && channel) {
      if (!this.channels.has(channel[1]!)) {
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      return json({
        name: `sites/${this.site}/channels/${channel[1]}`,
        expireTime: this.lifetimes.expireTime(channel[1]!),
      });
    }
    if (method === "PATCH" && channel) {
      // The live API would implicitly create a missing channel; Caelo must
      // never rely on that (staging would serve an empty channel).
      if (!this.channels.has(channel[1]!)) throw new Error("patch on unknown channel");
      return this.lifetimes.patch(this.site, channel[1]!, params.get("updateMask"), parsed);
    }
    if (method === "POST" && route === `sites/${this.site}/channels`) {
      const channelId = params.get("channelId") ?? "";
      this.channels.set(channelId, []);
      this.lifetimes.create(channelId, parsed.ttl);
      return json({
        name: `sites/${this.site}/channels/${channelId}`,
        url: `https://${this.site}--${channelId}.web.app`,
      });
    }
    if (method === "GET" && channelReleases?.[1] === "live") {
      return json({ releases: this.live.map((name) => ({ name: "r", version: { name } })) });
    }
    if (channelReleases) {
      const m = channelReleases;
      const releases = this.channels.get(m[1]!) ?? [];
      if (method === "POST") {
        releases.unshift(params.get("versionName") ?? "");
        this.channels.set(m[1]!, releases);
        return json({});
      }
      return json({ releases: releases.map((name) => ({ name: "r", version: { name } })) });
    }
    if (method === "POST" && route === `sites/${this.site}/releases`) {
      this.live.unshift(params.get("versionName") ?? "");
      return json({});
    }
    throw new Error(`unhandled ${method} ${url}`);
  };
}
