// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the kept content objects name the code that read them
 * (`CONTENT_READ_CODE` in `content.ts`): the SHA-256 of the files that
 * decide what a content object holds. A Stage renders a page from its kept
 * object only while that code is this release's; another code reads the
 * page again.
 *
 * The files: the content read and the object's shape (`chunk-read.ts`,
 * `content.ts`), the SEO rows statement (`seo-rows.ts`), the load of nested
 * instances (`nested-modules-pass.ts`) and what counts as a nested
 * reference (`@caelo-cms/shared` `nested-module-render.ts`). A change to
 * any of them fails this test until the constant is the computed value;
 * the cost of recording a new value is one Stage that reads every page's
 * content again.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONTENT_READ_CODE } from "./content.js";

const ROOT = resolve(import.meta.dir, "../../../..");
const FILES = [
  "apps/static-generator/src/pipeline/chunk-read.ts",
  "apps/static-generator/src/pipeline/content.ts",
  "apps/static-generator/src/seo-rows.ts",
  "apps/static-generator/src/nested-modules-pass.ts",
  "packages/shared/src/nested-module-render.ts",
] as const;
/** The constant itself is left out of its own digest. */
const STAMPED = /export const CONTENT_READ_CODE =\s*"[0-9a-f]*";/;

describe("the content read's code", () => {
  it("is the SHA-256 of the files that decide what a content object holds", () => {
    const hash = createHash("sha256");
    for (const file of FILES) {
      hash.update(`${file}\u0000`);
      hash.update(readFileSync(resolve(ROOT, file), "utf8").replace(STAMPED, ""));
      hash.update("\u0000");
    }
    expect(CONTENT_READ_CODE).toBe(hash.digest("hex"));
  });
});
