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
 * every module it imports, transitively, read from where this process
 * loaded it, and the name and version of every installed package among
 * them. From TypeScript source (tests, development, a job run from the
 * repository) that is the `.ts` files and the workspace packages' files
 * (`@caelo-cms/shared`, `@caelo-cms/plugin-host`, walked like the rest);
 * from the admin's bundle it is the chunk files, whose relative imports
 * are the other chunks. Either way the digest changes with any change to
 * the code a facts step runs, a private helper included, and with more
 * than that (a comment, a neighbour in the same chunk): a change it did not
 * need to see costs one audit that reads every page again, never a wrong
 * finding. `AUDIT_FACTS_EPOCH` (page-facts-pipeline.ts) remains a manual
 * override. The modules below are imported for their facts steps, so the
 * walk starts at every check that takes facts, in source and bundle alike.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, sep } from "node:path";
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

/**
 * Import scanners by loader (Bun's own: no syntax tree is built). Made on
 * first use: the admin's build imports this module under Node, where only
 * an audit, never an import, may need Bun.
 */
let scanners: { readonly ts: Bun.Transpiler; readonly js: Bun.Transpiler } | null = null;

/** An import of the facts code as the walk takes it. */
export interface CodeImport {
  readonly specifier: string;
  /** Loaded with its module (a static import or re-export), or on demand. */
  readonly dynamic: boolean;
}

/**
 * What a module imports for its code: static imports, re-exports and
 * dynamic imports of a string, not type-only ones. Scanned by Bun's
 * transpiler, so an import in a comment or a string is not one. A parser
 * that builds a syntax tree held 700 MB for one 8.6 MB chunk of the
 * admin's bundle; the scan holds none.
 */
function importsOf(url: string, source: string): CodeImport[] {
  scanners ??= {
    ts: new Bun.Transpiler({ loader: "ts" }),
    js: new Bun.Transpiler({ loader: "js" }),
  };
  const scanner = url.endsWith(".ts") ? scanners.ts : scanners.js;
  try {
    return scanner
      .scanImports(source)
      .map((i) => ({ specifier: i.path, dynamic: i.kind === "dynamic-import" }));
  } catch (e) {
    throw new Error(
      `the facts code at ${url} does not parse (${e instanceof Error ? e.message : String(e)}): the audit cannot tell which facts it may keep. A Caelo bug: report it with bug_report.`,
    );
  }
}

/** Where an import leads: a file walked, an installed package by version, or nothing (a builtin). */
export type ResolvedImport = { readonly file: string } | { readonly pkg: string } | null;

const BUILTINS = new Set(builtinModules);

/** The name and version of the installed package `file` belongs to. */
function packageOf(file: string): string {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
    if (pkg.name) return `${pkg.name}@${pkg.version ?? ""}`;
  }
  return file;
}

/**
 * Resolve an import of the facts code. A relative one is its file (a `.js`
 * specifier of TypeScript source is its `.ts` file); a package of this
 * repository is its entry file, walked like the rest; an installed package
 * is its name and version; a builtin is nothing. A static import that does
 * not resolve is a Caelo bug (the module loaded with it); a dynamic one of
 * a package not installed never loads, so it is no code that runs.
 */
function resolveImport(imp: CodeImport, from: string): ResolvedImport {
  const { specifier } = imp;
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const path = fileURLToPath(new URL(specifier, from));
    if (existsSync(path)) return { file: pathToFileURL(path).href };
    if (path.endsWith(".js") && existsSync(`${path.slice(0, -3)}.ts`)) {
      return { file: pathToFileURL(`${path.slice(0, -3)}.ts`).href };
    }
  } else {
    if (
      specifier.startsWith("node:") ||
      specifier === "bun" ||
      specifier.startsWith("bun:") ||
      BUILTINS.has(specifier)
    ) {
      return null;
    }
    let path: string | null = null;
    try {
      path = Bun.resolveSync(specifier, dirname(fileURLToPath(from)));
    } catch {
      if (imp.dynamic) return null;
    }
    if (path !== null) {
      return path.includes(`${sep}node_modules${sep}`)
        ? { pkg: packageOf(path) }
        : { file: pathToFileURL(path).href };
    }
  }
  throw new Error(
    `the facts code imports ${specifier} from ${from}, which is not there: the audit cannot tell which facts it may keep. A Caelo bug: report it with bug_report.`,
  );
}

/**
 * The digest of the source at `entries` and of every module they import,
 * transitively, in the order the walk meets them, with every installed
 * package they import by name and version. Exported for tests, which hand
 * it files of their own through `read` and `resolve`.
 */
export function codeDigestOf(
  entries: readonly string[],
  read: (url: string) => string = (url) => readFileSync(fileURLToPath(url), "utf8"),
  resolve: (imp: CodeImport, from: string) => ResolvedImport = resolveImport,
): { digest: string; files: string[]; packages: string[] } {
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const files: string[] = [];
  const packages = new Set<string>();
  const queue = [...entries];
  for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
    if (seen.has(url)) continue;
    seen.add(url);
    files.push(url);
    const source = read(url);
    hash.update(`${source.length}\u0000${source}`);
    for (const imp of importsOf(url, source)) {
      const to = resolve(imp, url);
      if (to === null) continue;
      if ("file" in to) queue.push(to.file);
      else packages.add(to.pkg);
    }
  }
  const sorted = [...packages].sort();
  hash.update(sorted.join("\u0000"));
  for (const f of FACTS_ENTRIES) hash.update(f.toString());
  return { digest: hash.digest("hex"), files, packages: sorted };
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
