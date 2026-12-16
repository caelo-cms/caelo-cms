// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 review — what kept facts are kept under.
 *
 * The key of a page's facts holds everything they are a function of besides
 * their noted dependencies: the facts code (its digest as this process runs
 * it, page-facts-code.ts), Caelo's release, the manual override, the checks
 * that take facts, the file, the page's path and URL path, and the 404 flag.
 * These tests pin each of them in the key, and that the digest of the code
 * moves with the code it walks to.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CAELO_VERSION } from "@caelo-cms/shared";
import type { PageCheck } from "../check.js";
import {
  cachedSourceDigestOf,
  codeDigestOf,
  factsCodeIdentity,
  isCode,
  sourceDigestOf,
} from "../page-facts-code.js";
import {
  AUDIT_FACTS_EPOCH,
  assertPlainJson,
  collectPageFacts,
  factsKey,
  factsVersion,
  htmlHash,
} from "../page-facts-pipeline.js";

describe("the digest of the facts code", () => {
  /**
   * A tree of modules in memory, walked like the real one; a bare import is
   * an installed package at the version `versions` gives.
   */
  function digest(
    files: Record<string, string>,
    versions: Record<string, string> = { htmlparser2: "12.0.0" },
  ): { digest: string; files: string[]; packages: string[] } {
    return codeDigestOf(
      ["mem:/entry.ts"],
      (url) => {
        const text = files[url.slice("mem:/".length)];
        if (text === undefined) throw new Error(`no ${url}`);
        return text;
      },
      ({ specifier }) => {
        if (specifier.startsWith("node:")) return null;
        if (!specifier.startsWith(".")) return { pkg: `${specifier}@${versions[specifier]}` };
        const name = specifier.replace(/^\.\//, "").replace(/\.js$/, ".ts");
        if (!(name in files))
          throw new Error(`the facts code imports ${specifier}, which is not there`);
        return { file: `mem:/${name}` };
      },
    );
  }
  const tree = {
    "entry.ts": 'import { a } from "./helper.js";\nexport const f = () => a();',
    "helper.ts":
      'import "./deep.js";\nexport function a() { return 1; }\nfunction privateHelper() { return 2; }',
    "deep.ts":
      'import { Parser } from "htmlparser2";\nimport { createHash } from "node:crypto";\nexport const d = 1;',
    "unrelated.ts": "export const u = 1;",
  };

  it("follows relative imports transitively", () => {
    expect(digest(tree).files).toEqual(["mem:/entry.ts", "mem:/helper.ts", "mem:/deep.ts"]);
  });

  it("moves with a private helper of an imported module, and only with the code it walks to", () => {
    const base = digest(tree).digest;
    expect(
      digest({ ...tree, "helper.ts": tree["helper.ts"].replace("return 2", "return 3") }).digest,
    ).not.toBe(base);
    expect(
      digest({ ...tree, "deep.ts": tree["deep.ts"].replace("d = 1", "d = 2") }).digest,
    ).not.toBe(base);
    expect(digest({ ...tree, "unrelated.ts": "export const u = 2;" }).digest).toBe(base);
  });

  it("holds every installed package by name and version", () => {
    expect(digest(tree).packages).toEqual(["htmlparser2@12.0.0"]);
    expect(digest(tree, { htmlparser2: "12.0.1" }).digest).not.toBe(digest(tree).digest);
  });

  it("does not follow an import in a comment, a string or a type-only import", () => {
    const files = {
      ...tree,
      "entry.ts": `${tree["entry.ts"]}\n// import { x } from "./gone.js";\nconst s = 'import "./gone.js"';\nimport type { T } from "./gone.js";`,
    };
    expect(digest(files).files).toEqual(["mem:/entry.ts", "mem:/helper.ts", "mem:/deep.ts"]);
  });

  it("refuses a code import it cannot find", () => {
    expect(() => digest({ ...tree, "entry.ts": 'import "./gone.js";' })).toThrow(/not there/);
  });

  it("on disk: a directory import is its index, data is hashed and not scanned, a dynamic import never loaded is skipped", () => {
    // Real path: the resolver names files by it (macOS: /private/var/…).
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "t1885-code-"));
    try {
      mkdirSync(join(dir, "lib"));
      writeFileSync(
        join(dir, "entry.ts"),
        'import "./lib";\nimport data from "./data.json";\nexport const load = () => import("./gone.js");\nexport const d = data;',
      );
      writeFileSync(join(dir, "lib", "index.ts"), "export const y = 2;");
      // Looks like an import, but JSON is data: never scanned.
      writeFileSync(join(dir, "data.json"), '{"a": "import \\"./nothing.js\\""}');
      const entry = pathToFileURL(join(dir, "entry.ts")).href;
      const walked = codeDigestOf([entry]);
      expect(walked.files.map((f) => f.slice(pathToFileURL(dir).href.length))).toEqual([
        "/entry.ts",
        "/lib/index.ts",
        "/data.json",
      ]);
      writeFileSync(join(dir, "data.json"), '{"a": 2}');
      expect(codeDigestOf([entry]).digest).not.toBe(walked.digest);
      expect(isCode(entry)).toBe(true);
      expect(isCode(pathToFileURL(join(dir, "data.json")).href)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is taken once per checkout: a later process takes the kept walk while every file it read stats the same", () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "t1872-code-cache-"));
    const cache = join(dir, "cache");
    try {
      mkdirSync(join(dir, "src"));
      writeFileSync(
        join(dir, "src", "entry.ts"),
        'import { b } from "./b.js";\nexport const a = b;',
      );
      writeFileSync(join(dir, "src", "b.ts"), "export const b = 1;");
      const entry = pathToFileURL(join(dir, "src", "entry.ts")).href;
      const walked = cachedSourceDigestOf([entry], cache);
      expect(walked).toBe(sourceDigestOf([entry]));
      expect(readdirSync(cache)).toHaveLength(1);
      // The kept walk answers; a file whose source changed walks again.
      expect(cachedSourceDigestOf([entry], cache)).toBe(walked);
      writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;");
      const later = new Date(Date.now() + 5_000);
      utimesSync(join(dir, "src", "b.ts"), later, later);
      const changed = cachedSourceDigestOf([entry], cache);
      expect(changed).not.toBe(walked);
      expect(changed).toBe(sourceDigestOf([entry]));
      // A file added beside the walked ones can change what an import
      // resolves to: its directory's time moves, and the walk is taken again.
      writeFileSync(join(dir, "src", "b.js"), "export const b = 3;");
      const added = new Date(Date.now() + 10_000);
      utimesSync(join(dir, "src"), added, added);
      expect(cachedSourceDigestOf([entry], cache)).toBe(sourceDigestOf([entry]));
      // A cache it cannot write costs the walk, never a wrong digest.
      expect(cachedSourceDigestOf([entry], join(dir, "src", "b.ts", "no-dir"))).toBe(
        sourceDigestOf([entry]),
      );
      expect(cachedSourceDigestOf([entry], null)).toBe(sourceDigestOf([entry]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("walks every module of the core facts steps as this process runs them", () => {
    const pipeline = new URL("../page-facts-pipeline.ts", import.meta.url).href;
    const code = new URL("../page-facts-code.ts", import.meta.url).href;
    const walked = codeDigestOf([code, pipeline]);
    const names = walked.files.map((f) => f.split("/").pop()?.replace(/\.js$/, ".ts"));
    expect(walked.packages).toContainEqual(expect.stringMatching(/^htmlparser2@\d/));
    for (const m of [
      "page-facts-pipeline.ts",
      "page-facts-parts.ts",
      "links.ts",
      "links-analysis.ts",
      "structure.ts",
      "structure-analysis.ts",
      "structure-js.ts",
      "module-js-analysis.ts",
      "structure-listing.ts",
      "structure-listing-links.ts",
      "structure-weight-analysis.ts",
      "structured-data.ts",
      "page-facts.ts",
      // The workspace packages the facts steps import by name, walked too.
      "site-urls.ts",
      "json-ld.ts",
    ]) {
      expect(names).toContain(m);
    }
    expect(factsCodeIdentity(pipeline)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("factsKey", () => {
  const page = { path: "/a", url: "http://127.0.0.1:4100/a/?x=1" };

  it("is the digest of the version, the checks, the file, the path, the URL path and the 404 flag", () => {
    const expected = createHash("sha256")
      .update(JSON.stringify(["V", ["links", "structure"], "H", "/a", "/a/?x=1", false]))
      .digest("hex");
    expect(factsKey(["structure", "links"], page, "H", "V")).toBe(expected);
  });

  it("changes with each of them, and not with the origin the audit serves on", () => {
    const base = factsKey(["links"], page, "H", "V");
    const others = [
      factsKey(["links"], page, "H", "V2"),
      factsKey(["links", "structure"], page, "H", "V"),
      factsKey(["links"], page, "H2", "V"),
      factsKey(["links"], { ...page, path: "/b" }, "H", "V"),
      factsKey(["links"], { ...page, url: "http://127.0.0.1:4100/b/?x=1" }, "H", "V"),
      factsKey(["links"], { ...page, url: "http://127.0.0.1:4100/a/?x=2" }, "H", "V"),
      factsKey(["links"], { ...page, notFoundPage: true }, "H", "V"),
    ];
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
    expect(factsKey(["links"], { ...page, url: "http://127.0.0.1:4200/a/?x=1" }, "H", "V")).toBe(
      base,
    );
  });

  it("is taken with the override, the release and the code's digest by default", () => {
    const code = factsCodeIdentity(new URL("../page-facts-pipeline.ts", import.meta.url).href);
    expect(factsVersion()).toBe(`${AUDIT_FACTS_EPOCH}/${CAELO_VERSION}/${code}`);
    expect(factsKey(["links"], page, "H")).toBe(factsKey(["links"], page, "H", factsVersion()));
  });
});

/** [1, <hole>, 3]. */
function holed(): unknown[] {
  const a: unknown[] = [1];
  a[2] = 3;
  return a;
}

describe("facts are plain JSON", () => {
  it("accepts what JSON gives back unchanged", () => {
    expect(() =>
      assertPlainJson({ a: [1, "b", null, true, { c: [] }], d: Object.create(null) }, "x"),
    ).not.toThrow();
  });

  it.each([
    [new Set([1]), /Set/],
    [{ a: undefined }, /undefined field 'a'/],
    [[Number.NaN], /NaN/],
    [{ when: new Date(0) }, /Date/],
    [holed(), /hole/],
    [{ f: () => 1 }, /function/],
  ])("refuses %p", (value, message) => {
    expect(() => assertPlainJson(value, "the facts")).toThrow(message);
  });

  it("a facts step that takes a Set fails its check instead of keeping facts JSON would change", async () => {
    const html = "<p>x</p>";
    const check: PageCheck = {
      id: "sets",
      title: "sets",
      scope: "page",
      facts: {
        prepare: async () => ({ extract: () => ({ seen: new Set(["a"]) }), digest: () => "" }),
      },
      run: () => [],
    };
    const r = await collectPageFacts(
      [check],
      [
        {
          pageId: "00000000-0000-4000-8000-000000000001",
          path: "/",
          url: "http://s.test/",
          outputHash: htmlHash(html),
        },
      ],
      { store: null, fetcher: (async () => new Response(html)) as unknown as typeof fetch },
    );
    expect(r.checkErrors).toEqual([
      { checkId: "sets", message: expect.stringContaining("which JSON does not keep") },
    ]);
  });
});
