// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 review — the code of the facts steps, as this process runs it.
 *
 * Kept facts stand for the facts of a page only while the code that took
 * them is the code that would take them now. A release takes every page's
 * facts again (`CAELO_VERSION` is in the key), but off a release tag the
 * version is `0.0.0`, so a facts step changed in development or in a build
 * of a branch would reuse facts of its older self. The key therefore also
 * holds a digest of the facts code itself: the source of this module and of
 * every module it imports by a relative path, transitively, read from where
 * this process loaded it. From TypeScript source (tests, development, a job
 * run from the repository) that is the `.ts` files; from the admin's
 * bundle it is the chunk files, whose relative imports are the other
 * chunks. Either way the digest changes with any change to the code a
 * facts step runs, a private helper included, and with more than that (a
 * comment, a neighbour in the same chunk): a change it did not need to see
 * costs one audit that reads every page again, never a wrong finding.
 *
 * Not seen: packages imported by name (`@caelo-cms/shared`, htmlparser2,
 * oxc-parser) when running from source; a release brings their changes,
 * and `AUDIT_FACTS_EPOCH` (page-facts-pipeline.ts) remains the manual
 * override for a change between releases. The modules below are imported
 * for their facts steps, so the walk starts at every check that takes
 * facts, in source and bundle alike.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { linkFacts } from "./links.js";
import { joinFacts, splitFacts } from "./page-facts-parts.js";
import { structurePageFacts } from "./structure.js";
import { prepareStructure } from "./structure-analysis.js";
import { structuredDataFacts } from "./structured-data.js";

/**
 * The entry points of the facts steps. Their bindings keep this module's
 * imports of the checks' modules real, so a bundler keeps the edge the walk
 * follows; their source is in the digest too.
 */
const FACTS_ENTRIES: readonly ((...args: never[]) => unknown)[] = [
  linkFacts,
  structurePageFacts,
  prepareStructure,
  structuredDataFacts,
  splitFacts,
  joinFacts,
];

/** Import scanners by loader (Bun's own: no syntax tree is built). */
const scanners = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  js: new Bun.Transpiler({ loader: "js" }),
};

/**
 * The relative modules `source` imports for their code: static imports,
 * re-exports and dynamic imports of a string, not type-only ones. Scanned
 * by Bun's transpiler, so an import in a comment or a string is not one.
 * A parser that builds a syntax tree held 700 MB for one 8.6 MB chunk of
 * the admin's bundle; the scan holds none.
 */
function relativeImports(url: string, source: string): string[] {
  const scanner = url.endsWith(".ts") ? scanners.ts : scanners.js;
  let found: { path: string }[];
  try {
    found = scanner.scanImports(source);
  } catch (e) {
    throw new Error(
      `the facts code at ${url} does not parse (${e instanceof Error ? e.message : String(e)}): the audit cannot tell which facts it may keep. A Caelo bug: report it with bug_report.`,
    );
  }
  return found.map((i) => i.path).filter((p) => p.startsWith("./") || p.startsWith("../"));
}

/** The file a relative import names: a `.js` specifier of TypeScript source is its `.ts` file. */
function resolveImport(specifier: string, from: string): string {
  const path = fileURLToPath(new URL(specifier, from));
  if (existsSync(path)) return pathToFileURL(path).href;
  if (path.endsWith(".js") && existsSync(`${path.slice(0, -3)}.ts`)) {
    return pathToFileURL(`${path.slice(0, -3)}.ts`).href;
  }
  throw new Error(
    `the facts code imports ${specifier} from ${from}, which is not there: the audit cannot tell which facts it may keep. A Caelo bug: report it with bug_report.`,
  );
}

/**
 * The digest of the source at `entries` and of every module they import by a
 * relative path, transitively, in the order the walk meets them. Exported
 * for tests, which hand it files of their own through `read`.
 */
export function codeDigestOf(
  entries: readonly string[],
  read: (url: string) => string = (url) => readFileSync(fileURLToPath(url), "utf8"),
  resolve: (specifier: string, from: string) => string = resolveImport,
): { digest: string; files: string[] } {
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const files: string[] = [];
  const queue = [...entries];
  for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
    if (seen.has(url)) continue;
    seen.add(url);
    files.push(url);
    const source = read(url);
    hash.update(`${source.length}\u0000${source}`);
    for (const specifier of relativeImports(url, source)) queue.push(resolve(specifier, url));
  }
  for (const f of FACTS_ENTRIES) hash.update(f.toString());
  return { digest: hash.digest("hex"), files };
}

let identity: string | null = null;

/**
 * The digest of the facts code this process runs (see the file comment),
 * taken once per process.
 *
 * @param pipelineUrl - the pipeline's own module URL: its key and its
 *   facts step are facts code too.
 */
export function factsCodeIdentity(pipelineUrl: string): string {
  identity ??= codeDigestOf([import.meta.url, pipelineUrl]).digest;
  return identity;
}
