// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the kept content objects name the code that read them
 * (`CONTENT_READ_CODE` in `content.ts`): the SHA-256 of the files that
 * decide what a content object holds. A Stage renders a page from its kept
 * object only while that code is this release's; another code reads the
 * page again.
 *
 * The files: the object's shape and version (`content-format.ts`), the
 * content read (`chunk-read.ts`, `content.ts`), the SEO rows statement
 * (`seo-rows.ts`), the load of nested instances (`nested-modules-pass.ts`)
 * and what counts as a nested reference (`@caelo-cms/shared`
 * `nested-module-render.ts`). A change to any of them fails this test until
 * the constant is the computed value; the cost of recording a new value is
 * one Stage that reads every page's content again.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONTENT_READ_CODE } from "./content.js";

const ROOT = resolve(import.meta.dir, "../../../..");
const FORMAT_FILE = "apps/static-generator/src/pipeline/content-format.ts";
const FILES = [
  FORMAT_FILE,
  "apps/static-generator/src/pipeline/chunk-read.ts",
  "apps/static-generator/src/pipeline/content.ts",
  "apps/static-generator/src/seo-rows.ts",
  "apps/static-generator/src/nested-modules-pass.ts",
  "packages/shared/src/nested-module-render.ts",
] as const;
/** The constant itself is left out of its own digest. */
const STAMPED = /export const CONTENT_READ_CODE =\s*"[0-9a-f]*";/;

const read = (file: string): string => readFileSync(resolve(ROOT, file), "utf8");

describe("the content read's code", () => {
  it("is the SHA-256 of the files that decide what a content object holds", () => {
    const hash = createHash("sha256");
    for (const file of FILES) {
      hash.update(`${file}\u0000`);
      hash.update(read(file).replace(STAMPED, ""));
      hash.update("\u0000");
    }
    expect(CONTENT_READ_CODE).toBe(hash.digest("hex"));
  });

  // The coordinator reuses a kept object on the code alone, so whatever
  // decides whether the object parses must be covered by it: a version or
  // a schema the code does not cover could change while the code stays,
  // and the next Stage would fail on every kept object instead of reading
  // the pages again (a run format bump did exactly that).
  it("covers the content object's whole shape and version", () => {
    const format = read(FORMAT_FILE);
    expect(format).toMatch(/export const chunkContentSchema = z/);
    expect(format).toMatch(/v: z\.literal\(CONTENT_FORMAT\)/);
    // Nothing of the shape comes from a file the code does not cover.
    expect([...format.matchAll(/from "([^"]+)"/g)].map((m) => m[1])).toEqual(["zod"]);
    expect(read("apps/static-generator/src/pipeline/formats.ts")).not.toMatch(
      /export const (chunkContentSchema|contentPageSchema)\b|CONTENT_FORMAT/,
    );
  });
});
