// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 review — a self-hosted Publish live of the build that is live
 * already builds its new overlay aside: a copy that fails halfway leaves the
 * live build's archive (what a rollback restores) and `current/` as they
 * were.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  root = await mkdtemp(join(tmpdir(), "caelo-self-hosted-overlay-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("selfHostedStaticPublisher.promoteToProduction — the overlay", () => {
  it("a Publish live of the live build that fails halfway leaves its archive and current/ as they were", async () => {
    const staged = join(root, STAGING.outDir, "builds", "r1");
    await mkdir(join(staged, "about"), { recursive: true });
    await writeFile(join(staged, "index.html"), "<p>home</p>");
    await writeFile(join(staged, "about", "index.html"), "<p>about</p>");
    await writeFile(join(staged, "robots.txt"), "User-agent: *\nDisallow: /\n");
    await writeFile(
      join(staged, "routing-manifest.json"),
      JSON.stringify({ env: "staging", envNoindexInHtml: false }),
    );
    const promote = () =>
      selfHostedStaticPublisher.promoteToProduction({
        sourceRunId: "r1",
        sourceBuildDir: staged,
        sourceLocation: null,
        fromTarget: STAGING,
        toTarget: PRODUCTION,
        siteBaseUrl: "https://example.com",
        robotsRules: [],
      });
    const first = await promote();
    const archive = join(root, PRODUCTION.outDir, "builds", first.destinationBuildId);
    // The second overlay fails halfway, on a directory it cannot read.
    await chmod(join(staged, "about"), 0o000);
    try {
      await expect(promote()).rejects.toThrow();
    } finally {
      await chmod(join(staged, "about"), 0o755);
    }
    expect(await readFile(join(archive, "about", "index.html"), "utf8")).toBe("<p>about</p>");
    expect(await readFile(join(archive, "robots.txt"), "utf8")).toContain("Allow: /");
    const current = join(root, PRODUCTION.outDir, "current");
    expect(await readFile(join(current, "about", "index.html"), "utf8")).toBe("<p>about</p>");
    // No half-built overlay is left behind.
    const builds = await readdir(join(root, PRODUCTION.outDir, "builds"));
    expect(builds).toEqual([first.destinationBuildId]);
  });
});
