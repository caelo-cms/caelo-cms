// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1926 — the kept reference check says which code wrote its
 * records (`REFERENCE_CHECK_CODE` in `reference-records.ts`, part of the
 * state's fingerprint): the SHA-256 of every source file in the import
 * closure of `reference-records.ts` (into `@caelo-cms/shared` and the
 * static generator too, following each imported name to the file that
 * defines it) and of the versions of the third-party packages it imports.
 * A change to the scan, the canonicaliser, the walkers, the loaders or the
 * planning is a new fingerprint, so records an older check wrote are
 * written again.
 *
 * Third review of #1926 — what the digest leaves out, and why:
 * - The other workspace packages (`query-api`, `plugin-host`,
 *   `plugin-sdk`, `plugin-sandbox`, …) are opaque: they carry the
 *   database plumbing and the plugin runtime. What plugins contribute to
 *   the findings is held elsewhere: the fingerprint's `plugins` part (each
 *   reference plugin's id, slug and version), the digest of the values
 *   their link locations hold (`plugin_digest`) and of the languages and
 *   groups the link-resolve answers give (`variants_digest`). Following
 *   them would make every change there a new fingerprint.
 * - Workspace package versions and `CAELO_VERSION`: `scripts/release.ts`
 *   stamps them on the tag commit, where this test runs again (the
 *   release workflow's fallback `bun run test`). The release is its own
 *   part of the fingerprint already.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { REFERENCE_CHECK_CODE } from "./reference-records.js";

const ROOT = resolve(import.meta.dir, "../../../..");
/** The workspace packages the closure follows into (every other one is opaque). */
const WORKSPACE: Readonly<Record<string, string>> = {
  "@caelo-cms/shared": "packages/shared/src",
  "@caelo-cms/static-generator": "apps/static-generator/src",
};
/** Workspace packages: never followed beyond {@link WORKSPACE}, their versions never hashed. */
const OPAQUE = /^@caelo-cms\//;
/**
 * Lines a commit stamps without changing the check: the fingerprint itself
 * (left out of its own digest) and the release version (a release stamps it).
 */
const STAMPED = [
  /export const REFERENCE_CHECK_CODE =\s*"[0-9a-f]*";/,
  /export const CAELO_VERSION = "[^"]*";/,
];

const scanner = new Bun.Transpiler({ loader: "ts" });

function sourceOf(file: string): string {
  return readFileSync(file, "utf8");
}

/** The names a module declares as exports, types included (the transpiler drops those). */
function declaredExports(code: string): string[] {
  const out = new Set(scanner.scan(code).exports);
  for (const m of code.matchAll(
    /export\s+(?:declare\s+)?(?:type|interface|const|let|var|enum|class|abstract\s+class|function|async\s+function)\s*\*?\s*([A-Za-z0-9_$]+)/g,
  ))
    out.add(m[1] as string);
  return [...out];
}

/** A `./x.js` import of `from` as the `.ts` file it is. */
function relativeFile(from: string, spec: string): string {
  const base = resolve(dirname(from), spec);
  for (const f of [base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")])
    if (existsSync(f)) return f;
  throw new Error(`${relative(ROOT, from)} imports ${spec}, which is no file`);
}

/** Each name a module exports, with the file that defines it (re-exports followed). */
function collectExports(file: string, out: Map<string, string>, seen: Set<string>): void {
  if (seen.has(file)) return;
  seen.add(file);
  const code = sourceOf(file);
  for (const m of code.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"([^"]+)"/g)) {
    const from = m[2] as string;
    // A name another package defines counts as that package.
    const at = from.startsWith(".") ? relativeFile(file, from) : `bare:${from}`;
    for (const part of (m[1] as string).split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name && !out.has(name)) out.set(name, at);
    }
  }
  for (const name of declaredExports(code)) if (!out.has(name)) out.set(name, file);
  for (const m of code.matchAll(/export\s+\*\s+from\s*"([^"]+)"/g)) {
    const from = m[1] as string;
    if (from.startsWith(".")) collectExports(relativeFile(file, from), out, seen);
  }
}

const exportMaps = new Map<string, Map<string, string>>();

/** Each name a workspace package's index exports, with the file that defines it. */
function exportsOf(pkg: string): Map<string, string> {
  const known = exportMaps.get(pkg);
  if (known) return known;
  const out = new Map<string, string>();
  collectExports(join(ROOT, WORKSPACE[pkg] as string, "index.ts"), out, new Set());
  exportMaps.set(pkg, out);
  return out;
}

/** The names a file imports from `spec` (values and types). */
function namesImported(code: string, spec: string): string[] {
  const escaped = spec.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const out: string[] = [];
  for (const m of code.matchAll(
    new RegExp(`import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*"${escaped}"`, "g"),
  )) {
    for (const part of (m[1] as string).split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name) out.push(name);
    }
  }
  return out;
}

/** The check's source files and the other packages it imports. */
function checkClosure(): { files: string[]; packages: Map<string, string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    const code = sourceOf(file);
    for (const imp of scanner.scanImports(code)) {
      const spec = imp.path;
      if (spec.startsWith(".")) visit(relativeFile(file, spec));
      else if (spec in WORKSPACE) {
        const map = exportsOf(spec);
        for (const name of namesImported(code, spec)) {
          const at = map.get(name);
          if (at === undefined)
            throw new Error(`${relative(ROOT, file)} imports ${name} from ${spec}: not exported`);
          if (at.startsWith("bare:")) {
            const pkg = at.slice("bare:".length);
            if (!OPAQUE.test(pkg)) bare.add(pkg);
          } else visit(at);
        }
      } else if (!spec.startsWith("node:") && spec !== "bun" && !OPAQUE.test(spec)) {
        bare.add(
          spec.startsWith("@")
            ? spec.split("/").slice(0, 2).join("/")
            : (spec.split("/")[0] as string),
        );
      }
    }
  };
  visit(join(import.meta.dir, "reference-records.ts"));
  const packages = new Map<string, string>();
  for (const name of [...bare].sort()) {
    const file = join(ROOT, "node_modules", name, "package.json");
    packages.set(name, (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version);
  }
  return { files: [...files].map((f) => relative(ROOT, f)).sort(), packages };
}

/** The digest of the closure, its files read through `read` (a release stamps some of them). */
function closureDigest(read: (file: string) => string): string {
  const { files, packages } = checkClosure();
  const hasher = new Bun.CryptoHasher("sha256");
  for (const f of files) {
    hasher.update(`${f}\u0000`);
    hasher.update(STAMPED.reduce((code, line) => code.replace(line, ""), read(join(ROOT, f))));
  }
  for (const [pkg, version] of packages) hasher.update(`\u0000${pkg}@${version}`);
  return hasher.digest("hex");
}

describe("review of #1926 — the reference check's code fingerprint", () => {
  it("is the SHA-256 of the check's import closure and the packages it imports", () => {
    const { files, packages } = checkClosure();
    // The closure reaches past this directory: the canonicaliser, the link
    // index, the list walkers, the loaders.
    expect(files).toContain("packages/shared/src/link-canonicalise.ts");
    expect(files).toContain("packages/shared/src/link-refs.ts");
    expect(files).toContain("packages/admin-core/src/links/reference-integrity.ts");
    expect(files).toContain("packages/admin-core/src/links/reference-sources.ts");
    // Opaque packages stay out, and no workspace version is hashed.
    expect(files.filter((f) => /^packages\/(query-api|plugin-host|plugin-sdk)\//.test(f))).toEqual(
      [],
    );
    expect([...packages.keys()].filter((p) => OPAQUE.test(p))).toEqual([]);
    // A change to the check's code is a new fingerprint: record the computed
    // value in reference-records.ts.
    expect(REFERENCE_CHECK_CODE).toBe(closureDigest(sourceOf));
  });

  it("is the same on a release commit, which stamps the version (third review of #1926)", () => {
    expect(checkClosure().files).toContain("packages/shared/src/version.ts");
    const stamped = (file: string): string =>
      file.endsWith("packages/shared/src/version.ts")
        ? sourceOf(file).replace(/CAELO_VERSION = "[^"]*"/, 'CAELO_VERSION = "9.9.9"')
        : sourceOf(file);
    expect(stamped(join(ROOT, "packages/shared/src/version.ts"))).toContain('"9.9.9"');
    expect(closureDigest(stamped)).toBe(closureDigest(sourceOf));
  });
});
