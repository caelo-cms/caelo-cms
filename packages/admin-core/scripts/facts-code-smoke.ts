// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 review — the digest of the facts code is taken in the image without
 * a throw, both ways the image runs an audit.
 *
 * Every audit puts the digest of the facts code in its key
 * (`quality/checks/page-facts-code.ts`): it walks the facts modules' imports
 * where the process loaded them. A walk that throws in the image (an import
 * that does not resolve, a file it cannot read) fails every audit of that
 * install, so CI takes it in the built admin image:
 *
 *   - as a reporting job runs it, from the TypeScript source the image
 *     carries (`job-entry.ts`): `factsVersion()` itself;
 *   - as the admin runs it (self-hosted audits run in the admin's process),
 *     from the built server's chunks: the walk from every chunk that holds
 *     the facts code, which is what `import.meta.url` names there.
 *
 *   bun --bun packages/admin-core/scripts/facts-code-smoke.ts apps/admin/build/server/chunks
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { codeDigestOf } from "../src/quality/checks/page-facts-code.js";
import { factsVersion } from "../src/quality/checks/page-facts-pipeline.js";

/** Text only the facts code module carries (its error message). */
const MARKER = "the audit cannot tell which facts it may keep";

const chunksDir = process.argv[2];
if (!chunksDir) throw new Error("usage: facts-code-smoke.ts <the built server's chunks directory>");

const fromSource = factsVersion();
console.log(`facts code from source (the reporting job): ${fromSource}`);

const dir = resolve(chunksDir);
const chunks = readdirSync(dir)
  .filter((f) => f.endsWith(".js"))
  .map((f) => join(dir, f))
  .filter((f) => readFileSync(f, "utf8").includes(MARKER));
if (chunks.length === 0) {
  throw new Error(`no chunk in ${dir} holds the facts code (looked for "${MARKER}")`);
}
const fromBundle = codeDigestOf(chunks.map((f) => pathToFileURL(f).href));
console.log(
  `facts code from the bundle (the admin): ${fromBundle.digest}, ${fromBundle.files.length} files, ${fromBundle.packages.length} packages`,
);
