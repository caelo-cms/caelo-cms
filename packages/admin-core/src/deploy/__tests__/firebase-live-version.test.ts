// SPDX-License-Identifier: MPL-2.0

/**
 * Regression (0.12.38-rc.1 cloud test): every Publish live on gcp-firebase
 * failed with "the new live version … lists 2033 files and the build has
 * 2031". Hosting lists its reserved `/__/firebase/init.js` and `init.json`
 * in every version's file listing, also on a project without a web app,
 * and the check of the new version counted them. Caelo leaves Hosting's
 * `/__/` namespace out of every listing it compares or copies, and never
 * names a path in it.
 */

import { describe, expect, it } from "bun:test";
import {
  FakeFirebase,
  HOSTING_RESERVED_LISTING,
} from "../../__tests__/fixtures/fake-firebase-release.js";
import {
  buildFullVersion,
  type FullVersionDeps,
  listVersionFileMap,
} from "../firebase-live-version.js";
import {
  assertNotHostingReserved,
  type FirebaseCall,
  isHostingReservedPath,
  populateVersionFiles,
} from "../firebase-populate.js";

const SITE = "caelo-production-site-60268d";

/** The Hosting REST calls the publisher makes, against the fake. */
function callOf(fake: FakeFirebase): FirebaseCall {
  return async <T>(path: string, init?: { method?: string; body?: string }): Promise<T> => {
    const res = await fake.fetch(`https://firebasehosting.googleapis.com/v1beta1/${path}`, {
      method: init?.method ?? "GET",
      ...(init?.body !== undefined ? { body: init.body } : {}),
    });
    if (!res.ok) throw new Error(`${path} → ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
}

function depsOf(fake: FakeFirebase): FullVersionDeps {
  return {
    call: callOf(fake),
    upload: async () => {
      throw new Error("every hash is in Hosting already");
    },
    sleep: async () => undefined,
    now: () => 0,
  };
}

/** A finalized version of `files`, released on the live channel; its name. */
function releaseLive(fake: FakeFirebase, files: ReadonlyMap<string, string>): string {
  fake.seedVersion("seeded", {}, Object.fromEntries(files));
  const name = fake.lastFinalized as string;
  fake.live = [name];
  return name;
}

/** A build of `n` files, `/path` → hash, every hash in Hosting already. */
function buildOf(fake: FakeFirebase, n: number, changed = ""): Map<string, string> {
  const files = new Map<string, string>();
  for (let i = 0; i < n; i += 1) {
    const hash = `${changed}${String(i).padStart(8, "0")}`.padEnd(64, "a");
    files.set(`/fn-${i}/index.html`, hash);
    fake.blobs.set(hash, Buffer.from(""));
  }
  return files;
}

describe("the Hosting version listing leaves out Hosting's reserved /__/ namespace", () => {
  it("lists exactly the files Caelo named, though Hosting lists /__/firebase/init.js and init.json", async () => {
    const fake = new FakeFirebase(SITE);
    const files = buildOf(fake, 2031);
    const live = releaseLive(fake, files);
    // What Hosting answers: the build's 2,031 files and its own two.
    const raw = await callOf(fake)<{ files: { path: string }[] }>(
      `sites/${SITE}/versions/${live.split("/").pop()}/files?pageSize=10000`,
    );
    expect(raw.files.length).toBe(2033);
    expect(raw.files.map((f) => f.path)).toContain("/__/firebase/init.js");
    const listed = await listVersionFileMap(callOf(fake), SITE, live);
    expect(listed.size).toBe(2031);
    expect([...listed.keys()].some(isHostingReservedPath)).toBe(false);
    expect(listed).toEqual(files);
  });

  it("Publish live by clone: the copy of the live version is the build, and no /__/ path is named", async () => {
    const fake = new FakeFirebase(SITE);
    const before = buildOf(fake, 2031);
    const live = releaseLive(fake, before);
    // One page changed since live.
    const build = new Map(before);
    const hash = "c".repeat(64);
    fake.blobs.set(hash, Buffer.from(""));
    build.set("/fn-7/index.html", hash);

    const built = await buildFullVersion(depsOf(fake), {
      site: SITE,
      liveVersion: live,
      files: build,
      config: {},
      gzippedBytes: async () => Buffer.from(""),
    });
    expect(built.fallback).toBeNull();
    expect(built.route).toBe("clone");
    // Only the changed page: the reserved files are no removal.
    expect(built.populated).toBe(1);
    expect(built.removed).toBe(0);
    const version = fake.versions.get(built.versionName.split("/").pop() as string);
    expect(version?.status).toBe("FINALIZED");
    expect(Object.keys(version?.files ?? {}).some(isHostingReservedPath)).toBe(false);
  });

  it("Publish live without a live version names every file and checks it, the reserved files aside", async () => {
    const fake = new FakeFirebase(SITE);
    const build = buildOf(fake, 2031);
    const built = await buildFullVersion(depsOf(fake), {
      site: SITE,
      liveVersion: null,
      files: build,
      config: {},
      gzippedBytes: async () => Buffer.from(""),
    });
    expect(built.route).toBe("full");
    expect(built.populated).toBe(2031);
  });

  it("refuses to name a path in Hosting's reserved namespace", async () => {
    expect(() => assertNotHostingReserved("/__/firebase/init.js")).toThrow(/reserved namespace/);
    expect(() => assertNotHostingReserved("/__x/index.html")).not.toThrow();
    const fake = new FakeFirebase(SITE);
    const created = await callOf(fake)<{ name: string }>(`sites/${SITE}/versions`, {
      method: "POST",
      body: "{}",
    });
    await expect(
      populateVersionFiles({
        call: callOf(fake),
        site: SITE,
        versionId: created.name.split("/").pop() as string,
        files: Object.entries(HOSTING_RESERVED_LISTING),
      }),
    ).rejects.toThrow(/reserved namespace/);
  });
});
