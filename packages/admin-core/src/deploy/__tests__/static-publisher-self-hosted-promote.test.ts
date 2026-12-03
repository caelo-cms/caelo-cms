// SPDX-License-Identifier: MPL-2.0

/**
 * #1884 — the self-hosted Publish live names the staged build's files, it
 * does not copy them: its overlay and `current/` are hard links to the
 * staged build, only robots.txt and the routing manifest are written anew,
 * and no build directory is written into once complete. A rollback after
 * such a Publish live restores the earlier live state.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { selfHostedStaticPublisher } from "../static-publisher-self-hosted.js";

let root: string;
const STAGING: DeployTarget = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "https://example.com",
  robotsDefault: "noindex",
};
const PRODUCTION: DeployTarget = {
  ...STAGING,
  id: "00000000-0000-0000-0000-000000000002",
  name: "production",
  env: "production",
  outDir: "output/production",
  robotsDefault: "index",
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "caelo-self-hosted-promote-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A staged build as the generator writes it. */
async function stagedBuild(runId: string, about: string): Promise<string> {
  const dir = join(root, STAGING.outDir, "builds", runId);
  await mkdir(join(dir, "about"), { recursive: true });
  await writeFile(join(dir, "index.html"), "<p>home</p>");
  await writeFile(join(dir, "about", "index.html"), about);
  await writeFile(join(dir, "robots.txt"), "User-agent: *\nDisallow: /\n");
  await writeFile(
    join(dir, "routing-manifest.json"),
    JSON.stringify({ env: "staging", envNoindexInHtml: false }),
  );
  return dir;
}

async function promote(sourceBuildDir: string, runId: string) {
  return selfHostedStaticPublisher.promoteToProduction({
    sourceRunId: runId,
    sourceBuildDir,
    sourceLocation: null,
    fromTarget: STAGING,
    toTarget: PRODUCTION,
    siteBaseUrl: "https://example.com",
    robotsRules: [],
  });
}

const current = (rel: string) => join(root, PRODUCTION.outDir, "current", rel);
const inode = async (path: string) => (await stat(path)).ino;

describe("selfHostedStaticPublisher.promoteToProduction — by links (#1884)", () => {
  it("names the staged files in current/ without copying them; only the per-target files are new", async () => {
    const staged = await stagedBuild("r1", "<p>about 1</p>");
    await promote(staged, "r1");
    expect(await inode(current("about/index.html"))).toBe(
      await inode(join(staged, "about", "index.html")),
    );
    expect(await readFile(current("robots.txt"), "utf8")).toContain("Allow: /");
    // The staged build keeps staging's robots.txt.
    expect(await readFile(join(staged, "robots.txt"), "utf8")).toContain("Disallow: /");
    const manifest = JSON.parse(await readFile(current("routing-manifest.json"), "utf8"));
    expect(manifest.env).toBe("production");
  });

  it("a second Publish live leaves the first build's files as they were, and a rollback restores them", async () => {
    const first = await stagedBuild("r1", "<p>about 1</p>");
    const one = await promote(first, "r1");
    const second = await stagedBuild("r2", "<p>about 2</p>");
    await promote(second, "r2");
    expect(await readFile(current("about/index.html"), "utf8")).toBe("<p>about 2</p>");
    expect(await readFile(join(first, "about", "index.html"), "utf8")).toBe("<p>about 1</p>");
    const overlay = join(root, PRODUCTION.outDir, "builds", one.destinationBuildId);
    expect(await readFile(join(overlay, "about", "index.html"), "utf8")).toBe("<p>about 1</p>");

    await selfHostedStaticPublisher.rollback({
      targetBuildId: one.destinationBuildId,
      sourceBuildDir: overlay,
      target: PRODUCTION,
      siteBaseUrl: "https://example.com",
      robotsRules: [],
      sourceLocation: null,
    });
    expect(await readFile(current("about/index.html"), "utf8")).toBe("<p>about 1</p>");
    expect(await readFile(current("robots.txt"), "utf8")).toContain("Allow: /");
    // The build rolled away from is untouched too.
    expect(await readFile(join(second, "about", "index.html"), "utf8")).toBe("<p>about 2</p>");
  });

  it("publishing the same staged build again replaces its overlay instead of rewriting it", async () => {
    const staged = await stagedBuild("r1", "<p>about 1</p>");
    await promote(staged, "r1");
    const before = await inode(current("robots.txt"));
    await promote(staged, "r1");
    expect(await inode(current("robots.txt"))).not.toBe(before);
    expect(await readFile(current("robots.txt"), "utf8")).toContain("Allow: /");
    expect(await readFile(join(staged, "robots.txt"), "utf8")).toContain("Disallow: /");
  });
});
