// SPDX-License-Identifier: MPL-2.0

/**
 * Firebase Hosting in memory, with enough of its REST API for Stage,
 * Publish live, rollback and plugin-data builds: versions with their files
 * and config, populateFiles, uploads (gzipped bodies kept by hash),
 * preview channels with their lifetimes and releases, and the live channel
 * serving the live version's files. No network, no credentials. The
 * Stage-only, memory-lean twin is fake-firebase-hosting.ts.
 */

import { gunzipSync } from "node:zlib";
import { FakeChannelLifetimes } from "./firebase-channel-lifetime.js";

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
}

/** In-memory Firebase Hosting: just enough of the REST API. */
export class FakeFirebase {
  versions = new Map<string, FakeVersion>();
  channels = new Map<string, string[]>(); // channelId → versionNames (newest first)
  live: string[] = []; // versionNames released on the live channel (newest first)
  blobs = new Map<string, Buffer>(); // sha256 → gzipped body
  deletedChannels: string[] = [];
  /** The last version finalized or seeded: what a Stage recorded as its location (#1330). */
  lastFinalized: string | null = null;
  /** `populateFiles` calls (#1271: in batches as files arrive). */
  populateCalls = 0;
  /** When each channel expires, as the live API keeps it (#969). */
  lifetimes = new FakeChannelLifetimes();
  /** Live-channel paths that answer 503, as a transient Hosting failure would (#1155). */
  failLiveReads = new Set<string>();
  /** Channels whose DELETE answers 503, as a transient API failure would. */
  failDelete = new Set<string>();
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
    this.versions.set(id, { config, files, status: "FINALIZED" });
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
    if (url.startsWith(UPLOAD)) {
      const sha = url.split("/").pop() ?? "";
      // A media upload is streamed (#1271): read it as Hosting does.
      this.blobs.set(sha, Buffer.from(await new Response(init?.body ?? null).arrayBuffer()));
      return json({});
    }
    if (!url.startsWith(API)) throw new Error(`unexpected fetch ${url}`);
    const path = url.slice(API.length);
    const [route = "", query = ""] = path.split("?");
    const params = new URLSearchParams(query);
    const populate = route.match(/^sites\/[^/]+\/versions\/([^/:]+):populateFiles$/);
    const files = route.match(/^sites\/[^/]+\/versions\/([^/:]+)\/files$/);
    const version = route.match(/^sites\/[^/]+\/versions\/([^/:]+)$/);
    const channelReleases = route.match(/^sites\/[^/]+\/channels\/([^/]+)\/releases$/);

    if (method === "POST" && route === `sites/${this.site}/versions`) {
      const id = `v${++this.seq}`;
      this.versions.set(id, { config: parsed.config ?? {}, files: {}, status: "CREATED" });
      return json({ name: this.versionName(id) });
    }
    if (populate) {
      this.populateCalls += 1;
      const m = populate;
      const v = this.versions.get(m[1]!);
      if (!v) throw new Error("populate on unknown version");
      // Calls add up (the publisher populates in batches, as firebase-tools does).
      v.files = { ...v.files, ...parsed.files };
      const batch = Object.values(parsed.files as Record<string, string>);
      const required = [...new Set(batch)].filter((h) => !this.blobs.has(h));
      return json({ uploadRequiredHashes: required, uploadUrl: `${UPLOAD}${m[1]}` });
    }
    if (files) {
      const m = files;
      const v = this.versions.get(m[1]!);
      if (!v) throw new Error("files of unknown version");
      return json({
        files: Object.entries(v.files).map(([p, hash]) => ({ path: p, hash, status: "ACTIVE" })),
      });
    }
    if (version) {
      const m = version;
      const v = this.versions.get(m[1]!);
      if (!v) throw new Error("unknown version");
      if (method === "DELETE") {
        this.versions.delete(m[1]!);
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
      return json({ name: this.versionName(m[1]!), config: v.config });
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
