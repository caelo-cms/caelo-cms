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

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, extname, join, sep } from "node:path";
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

/** Every `package.json` {@link packageOf} read: their stats vouch for the versions a cached digest holds. */
const manifestsRead = new Set<string>();

/** The name and version of the installed package `file` belongs to. */
function packageOf(file: string): string {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    manifestsRead.add(manifest);
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
    if (pkg.name) return `${pkg.name}@${pkg.version ?? ""}`;
  }
  return file;
}

/**
 * The files the walk reads as code and scans for imports. Any other file an
 * import names (JSON, WebAssembly, a native addon, a stylesheet) is data:
 * its bytes are in the digest, and it is never scanned.
 */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/** Whether the walk scans `url` for imports ({@link CODE_EXTENSIONS}). */
export function isCode(url: string): boolean {
  return CODE_EXTENSIONS.has(extname(new URL(url).pathname));
}

/**
 * Resolve an import of the facts code with Bun's resolver, as the module
 * was loaded: a relative one or a package of this repository is its file (a
 * `.js` specifier of TypeScript source is its `.ts` file, a directory its
 * index), an installed package is its name and version, a builtin is
 * nothing. A static import that does not resolve is a Caelo bug (the module
 * loaded with it); a dynamic one never loaded, so it is no code that runs.
 */
function resolveImport(imp: CodeImport, from: string): ResolvedImport {
  const { specifier } = imp;
  if (
    specifier.startsWith("node:") ||
    specifier === "bun" ||
    specifier.startsWith("bun:") ||
    BUILTINS.has(specifier)
  ) {
    return null;
  }
  let path: string;
  try {
    path = Bun.resolveSync(specifier, dirname(fileURLToPath(from)));
  } catch (e) {
    if (imp.dynamic) return null;
    throw new Error(
      `the facts code imports ${specifier} from ${from}, which does not resolve (${e instanceof Error ? e.message : String(e)}): the audit cannot tell which facts it may keep. A Caelo bug: report it with bug_report.`,
    );
  }
  return path.includes(`${sep}node_modules${sep}`)
    ? { pkg: packageOf(path) }
    : { file: pathToFileURL(path).href };
}

/** A file as the walk reads it: code as text, data byte for byte (latin1 maps each byte to one unit). */
function readSource(url: string): string {
  return readFileSync(fileURLToPath(url), isCode(url) ? "utf8" : "latin1");
}

/** The source at `entries` and everything they import, hashed in the order the walk meets it. */
function walkCode(
  entries: readonly string[],
  read: (url: string) => string,
  resolve: (imp: CodeImport, from: string) => ResolvedImport,
): { hash: ReturnType<typeof createHash>; files: string[]; packages: string[] } {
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
    if (!isCode(url)) continue;
    for (const imp of importsOf(url, source)) {
      const to = resolve(imp, url);
      if (to === null) continue;
      if ("file" in to) queue.push(to.file);
      else packages.add(to.pkg);
    }
  }
  const sorted = [...packages].sort();
  hash.update(sorted.join("\u0000"));
  return { hash, files, packages: sorted };
}

/**
 * The digest of the source at `entries` and of every module they import,
 * transitively, in the order the walk meets them, with every installed
 * package they import by name and version. A file that is not code
 * ({@link isCode}) is hashed and not scanned. Exported for tests, which
 * hand it files of their own through `read` and `resolve`.
 */
export function codeDigestOf(
  entries: readonly string[],
  read: (url: string) => string = readSource,
  resolve: (imp: CodeImport, from: string) => ResolvedImport = resolveImport,
): { digest: string; files: string[]; packages: string[] } {
  const { hash, files, packages } = walkCode(entries, read, resolve);
  for (const f of FACTS_ENTRIES) hash.update(f.toString());
  return { digest: hash.digest("hex"), files, packages };
}

/**
 * Epic #1872 — the digest of the files at `entries` and of everything they
 * import, as they lie on disk, and nothing of the running process (not the
 * entry points' own text, which a bundle changes). Two processes that walk
 * the same source files get the same digest, whichever of them runs that
 * source and whichever runs a bundle of it: the Stage pipeline's
 * coordinator and its shards compare it (stage-facts/consumer.ts).
 */
export function sourceDigestOf(entries: readonly string[]): string {
  return walkCode(entries, readSource, resolveImport).hash.digest("hex");
}

/** What {@link cachedSourceDigestOf} keeps of a walk: the digest and what vouches for it. */
interface DigestCacheFile {
  readonly v: 1;
  readonly entries: readonly string[];
  readonly digest: string;
  /** Every file the walk read (code, data, the installed packages' manifests): path, size, mtime. */
  readonly files: readonly (readonly [string, number, number])[];
  /** Every directory a walked file lies in: path, mtime (a file added there changes it). */
  readonly dirs: readonly (readonly [string, number])[];
}

/** Whether every file and directory a cached walk read still has the size and time it had. */
function cacheHolds(cached: DigestCacheFile): boolean {
  try {
    for (const [path, size, mtime] of cached.files) {
      const st = statSync(path);
      if (st.size !== size || st.mtimeMs !== mtime) return false;
    }
    for (const [path, mtime] of cached.dirs) {
      if (statSync(path).mtimeMs !== mtime) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Epic #1872 — {@link sourceDigestOf}, taken once per checkout instead of
 * once per process.
 *
 * Off a release tag every process that takes the Stage pipeline's facts
 * walks the facts code: the coordinator and every shard, about 550 files
 * at 0.3 to 1.6 s, on the critical path of a Stage of one page, which no
 * release pays (a release's version names its code). So the walk is kept
 * in `cacheDir` with the size and modification time of every file it read
 * and of every directory those lie in. A process whose files all still
 * stat the same takes the kept digest (about 2 ms); anything else, a file
 * changed, added beside one, removed or a package upgraded, walks again
 * and keeps the new walk. Each process still checks its own files: the
 * coordinator and its shards agree only when both run the same code.
 *
 * A cache that cannot be read or written (a read-only checkout) costs the
 * walk, never a wrong digest.
 *
 * @param cacheDir - where the walk is kept; null: walk every time.
 */
export function cachedSourceDigestOf(entries: readonly string[], cacheDir: string | null): string {
  const key = createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
  const file = cacheDir === null ? null : join(cacheDir, `facts-code-${key}.json`);
  if (file !== null) {
    try {
      const cached = JSON.parse(readFileSync(file, "utf8")) as DigestCacheFile;
      if (
        cached.v === 1 &&
        JSON.stringify(cached.entries) === JSON.stringify(entries) &&
        cacheHolds(cached)
      ) {
        return cached.digest;
      }
    } catch {
      // No cache, or not one this code wrote: walk.
    }
  }
  manifestsRead.clear();
  const walked = walkCode(entries, readSource, resolveImport);
  const digest = walked.hash.digest("hex");
  if (file === null) return digest;
  const paths = [...walked.files.map((url) => fileURLToPath(url)), ...manifestsRead];
  try {
    const files = paths.map((path) => {
      const st = statSync(path);
      return [path, st.size, st.mtimeMs] as const;
    });
    const dirs = [...new Set(paths.map((path) => dirname(path)))].map(
      (dir) => [dir, statSync(dir).mtimeMs] as const,
    );
    const cache: DigestCacheFile = { v: 1, entries: [...entries], digest, files, dirs };
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(cache));
    renameSync(tmp, file);
  } catch {
    // A checkout the process may not write to: the next process walks too.
  }
  return digest;
}

const identities = new Map<string, string>();

/**
 * The digest of the facts code this process runs (see the file comment),
 * taken once per process and caller.
 *
 * @param pipelineUrl - the module URL of what takes the facts (the audit's
 *   pipeline, the Stage pipeline's consumer): its key and its facts step
 *   are facts code too.
 */
export function factsCodeIdentity(pipelineUrl: string): string {
  let identity = identities.get(pipelineUrl);
  if (identity === undefined) {
    identity = codeDigestOf([import.meta.url, pipelineUrl]).digest;
    identities.set(pipelineUrl, identity);
  }
  return identity;
}
