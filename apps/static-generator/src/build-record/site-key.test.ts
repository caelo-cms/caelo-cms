// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1881) — what moves the site key: a release with the same
 * render epoch keeps every page; a plugin's new version or newly approved
 * manifest builds every page.
 */

import { describe, expect, it } from "bun:test";
import { renderCodeFiles, renderCodeIdentity } from "./code-identity.js";
import { RENDER_EPOCH, siteKeyOf } from "./site-key.js";

const inputs = (active: unknown[]) => ({
  target: { pageUrlStyle: "directory", baseUrl: "https://staging.example.com" },
  settings: { language: "en" },
  theme: { theme: { id: "t" }, fonts: null },
  plugins: { assets: "a", lists: [], dormant: [], overlays: false, active },
  media: { formats: ["webp"] },
});

const seo = { slug: "seo", version: "1.0.0", approved: "sha256:aaa" };

describe("the site key (#1881)", () => {
  it("is the same for the same inputs: a release that keeps the epoch keeps every page", () => {
    expect(siteKeyOf(inputs([seo]))).toEqual(siteKeyOf(inputs([seo])));
    expect(siteKeyOf(inputs([seo])).parts.epoch).toBe(String(RENDER_EPOCH));
  });

  it("moves its plugins part on a plugin's new version or newly approved manifest", () => {
    const before = siteKeyOf(inputs([seo]));
    for (const changed of [
      { ...seo, version: "1.1.0" },
      { ...seo, approved: "sha256:bbb" },
    ]) {
      const after = siteKeyOf(inputs([changed]));
      expect(after.key).not.toBe(before.key);
      expect(Object.keys(after.parts).filter((p) => after.parts[p] !== before.parts[p])).toEqual([
        "plugins",
      ]);
    }
  });

  it("moves on a new release and on other render code, whatever the epoch (review of #1927)", () => {
    const at = (release: string, identity: string) =>
      siteKeyOf(inputs([seo]), { release, identity });
    const base = at("0.13.0", "code-a");
    for (const [moved, part] of [
      [at("0.13.1", "code-a"), "release"],
      [at("0.13.0", "code-b"), "code"],
    ] as const) {
      expect(moved.key).not.toBe(base.key);
      expect(Object.keys(moved.parts).filter((p) => moved.parts[p] !== base.parts[p])).toEqual([
        part,
      ]);
    }
  });

  it("digests every package the render runs, each with its files (review of #1927)", () => {
    const files = renderCodeFiles();
    for (const [name, count] of Object.entries(files))
      expect({ name, covered: count > 0 }).toEqual({ name, covered: true });
    expect(renderCodeIdentity()).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });
});
