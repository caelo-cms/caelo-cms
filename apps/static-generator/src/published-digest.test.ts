// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 (decision 5) — Hosting's files are gzipped at level 6, in memory in
 * one call. The bytes are pinned: a Bun or zlib-ng upgrade that changes
 * them changes every file's Hosting hash (one full upload), and that must
 * be seen in review, not discovered on a live Stage.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { digestProfile, gzipHostingBytes, HOSTING_GZIP_LEVEL } from "./published-digest.js";

/** A page-shaped text of about 22 KB: head CSS, a header, repeated sections, a footer. */
function fixturePage(): Uint8Array {
  const css = Array.from(
    { length: 300 },
    (_, i) =>
      `.m__e${i}{margin:${i % 7}px;color:#${(i * 1234567).toString(16).slice(0, 6).padStart(6, "0")}}`,
  ).join("\n");
  const sections = Array.from(
    { length: 40 },
    (_, i) =>
      `<section class="copy"><h2>Part ${i} of the migration guide</h2><p>A site migration moves URLs, templates and content at once; every redirect, canonical and internal link has to land where search engines expect it. Paragraph ${i}.</p><a href="/news-${i}/">Read more</a></section>`,
  ).join("\n");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title><style>${css}</style></head><body><header><nav>${Array.from({ length: 30 }, (_, i) => `<a href="/t/${i}/">Topic ${i}</a>`).join("")}</nav></header><main>${sections}</main><footer><p>Copyright 2026</p></footer></body></html>`;
  return new TextEncoder().encode(html);
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("the hosting gzip (#1875)", () => {
  it("is level 6", () => {
    expect(HOSTING_GZIP_LEVEL).toBe(6);
  });

  it("gives these exact bytes for the fixture page (pinned: a change re-uploads every file)", () => {
    const page = fixturePage();
    const gz = gzipHostingBytes(page);
    expect(new Uint8Array(gunzipSync(gz))).toEqual(page);
    expect({ input: page.byteLength, size: gz.byteLength, sha256: sha(gz) }).toEqual(PINNED_PAGE);
  });

  it("names its profile by level and output (pinned)", async () => {
    expect(await digestProfile()).toBe(PINNED_PROFILE);
  });
});

const PINNED_PAGE = {
  input: 22330,
  size: 3460,
  sha256: "16af61057c7cc322cf24e48ee7842c79b089c995c364e66d226c55c9763c393d",
};
const PINNED_PROFILE = "gzip6-1b01536944bf9e47";
