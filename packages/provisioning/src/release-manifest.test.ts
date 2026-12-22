// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { INFRA_CONTRACT_VERSION } from "./infra-contract.js";
import {
  isInfraContractPath,
  isRollConfigPath,
  RELEASE_DIRECT_FROM_VERSION,
  RELEASE_MIN_FROM_VERSION,
  ROLL_CONFIG_PATHS,
  ROLL_IMPORTS_NOT_CONFIG,
  ROLL_WALK_ENTRIES,
} from "./release-contract.js";
import {
  assessAutoInstall,
  channelForVersion,
  compareImageDigests,
  compareSemver,
  fetchVerifiedReleaseManifest,
  RELEASE_MANIFEST_ARTIFACT_TYPE,
  RELEASE_MANIFEST_MEDIA_TYPE,
  RELEASE_OIDC_ISSUER,
  type ReleaseManifest,
  type ReleaseManifestDeps,
  ReleaseManifestSchema,
  releaseManifestSignerIdentity,
  SIGSTORE_BUNDLE_MEDIA_TYPE,
} from "./release-manifest.js";

const d = (c: string) => `sha256:${c.repeat(64)}`;

const MANIFEST: ReleaseManifest = {
  manifestVersion: 1,
  version: "0.11.0",
  channel: "stable",
  digests: { admin: d("a"), gateway: d("b"), ops: d("c") },
  minFromVersion: "0.10.0",
  infraContractVersion: 1,
  migrations: {
    contract: false,
    head: "0262_tool_approval_branch",
    lastContractVersion: "0.10.42",
  },
  security: false,
  advisories: [],
};

const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const enc = (s: string) => new TextEncoder().encode(s);

interface Fixture {
  manifestBody?: string;
  bundleBody?: string;
  artifactType?: string;
  /** Serve this instead of the real manifest blob (digest stays the original). */
  tamperManifestBlob?: string;
  manifestStatus?: number;
  cosignExit?: number;
  dropBundleLayer?: boolean;
}

/** An in-memory OCI registry + cosign stub. Records every cosign call. */
function fixture(f: Fixture = {}) {
  const manifestBytes = enc(f.manifestBody ?? JSON.stringify(MANIFEST));
  const bundleBytes = enc(
    f.bundleBody ?? '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}',
  );
  const layers = [
    { mediaType: RELEASE_MANIFEST_MEDIA_TYPE, digest: sha(manifestBytes) },
    ...(f.dropBundleLayer
      ? []
      : [{ mediaType: SIGSTORE_BUNDLE_MEDIA_TYPE, digest: sha(bundleBytes) }]),
  ];
  const blobs = new Map<string, Uint8Array>([
    [sha(manifestBytes), f.tamperManifestBlob ? enc(f.tamperManifestBlob) : manifestBytes],
    [sha(bundleBytes), bundleBytes],
  ]);
  const urls: string[] = [];
  const cosignCalls: (readonly string[])[] = [];
  const deps: ReleaseManifestDeps = {
    registry: "registry.test",
    repository: "caelo/release-manifest",
    fetch: async (url) => {
      urls.push(url);
      const m = /\/v2\/caelo\/release-manifest\/(manifests|blobs)\/(.+)$/.exec(url);
      if (!m) return new Response("", { status: 404 });
      if (m[1] === "manifests") {
        if (f.manifestStatus) return new Response("", { status: f.manifestStatus });
        return Response.json({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          artifactType: f.artifactType ?? RELEASE_MANIFEST_ARTIFACT_TYPE,
          layers,
        });
      }
      const blob = blobs.get(m[2] ?? "");
      return blob ? new Response(blob) : new Response("", { status: 404 });
    },
    cosign: async (args) => {
      cosignCalls.push(args);
      return { exitCode: f.cosignExit ?? 0, stderr: f.cosignExit ? "no matching signatures" : "" };
    },
  };
  return { deps, urls, cosignCalls };
}

describe("fetchVerifiedReleaseManifest", () => {
  it("returns the manifest when signature, schema and version check out", async () => {
    const { deps, urls } = fixture();
    const r = await fetchVerifiedReleaseManifest("0.11.0", deps);
    expect(r).toEqual({ ok: true, manifest: MANIFEST });
    expect(urls[0]).toBe("https://registry.test/v2/caelo/release-manifest/manifests/0.11.0");
  });

  it("pins cosign to release.yml on the exact tag", async () => {
    const { deps, cosignCalls } = fixture();
    await fetchVerifiedReleaseManifest("0.11.0", deps);
    expect(cosignCalls).toHaveLength(1);
    const args = cosignCalls[0] ?? [];
    expect(args[0]).toBe("verify-blob");
    expect(args).toContain("--bundle");
    const id = args[args.indexOf("--certificate-identity") + 1];
    expect(id).toBe(
      "https://github.com/caelo-cms/caelo-cms/.github/workflows/release.yml@refs/tags/v0.11.0",
    );
    expect(args[args.indexOf("--certificate-oidc-issuer") + 1]).toBe(RELEASE_OIDC_ISSUER);
    // An identity regexp would accept other refs; only the exact flag is used.
    expect(args).not.toContain("--certificate-identity-regexp");
  });

  it("refuses when cosign rejects the signature", async () => {
    const { deps } = fixture({ cosignExit: 1 });
    const r = await fetchVerifiedReleaseManifest("0.11.0", deps);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("signature");
      expect(r.error.message).toContain(releaseManifestSignerIdentity("0.11.0"));
    }
  });

  it("refuses a blob whose bytes do not match its digest, before calling cosign", async () => {
    const tampered = JSON.stringify({ ...MANIFEST, security: true, advisories: [] });
    const { deps, cosignCalls } = fixture({ tamperManifestBlob: tampered });
    const r = await fetchVerifiedReleaseManifest("0.11.0", deps);
    expect(r.ok ? null : r.error.code).toBe("blob-digest");
    expect(cosignCalls).toHaveLength(0);
  });

  it("refuses a signed manifest that describes another version (replay)", async () => {
    const { deps } = fixture({ manifestBody: JSON.stringify({ ...MANIFEST, version: "0.9.0" }) });
    const r = await fetchVerifiedReleaseManifest("0.11.0", deps);
    expect(r.ok ? null : r.error.code).toBe("version-mismatch");
  });

  it("refuses a manifest that fails the schema", async () => {
    const bad = { ...MANIFEST, digests: { admin: "sha256:nope", gateway: d("b"), ops: d("c") } };
    const { deps } = fixture({ manifestBody: JSON.stringify(bad) });
    const r = await fetchVerifiedReleaseManifest("0.11.0", deps);
    expect(r.ok ? null : r.error.code).toBe("schema");
  });

  it("refuses an artifact of the wrong type or without the bundle layer", async () => {
    const wrongType = await fetchVerifiedReleaseManifest(
      "0.11.0",
      fixture({ artifactType: "application/vnd.oci.image.config.v1+json" }).deps,
    );
    expect(wrongType.ok ? null : wrongType.error.code).toBe("artifact-shape");
    const noBundle = await fetchVerifiedReleaseManifest(
      "0.11.0",
      fixture({ dropBundleLayer: true }).deps,
    );
    expect(noBundle.ok ? null : noBundle.error.code).toBe("artifact-shape");
  });

  it("reports a missing manifest as a registry error with a next step", async () => {
    const r = await fetchVerifiedReleaseManifest("0.11.0", fixture({ manifestStatus: 404 }).deps);
    expect(r.ok ? null : r.error.code).toBe("registry");
    expect(r.ok ? "" : r.error.message).toContain("HTTP 404");
  });

  it("regression #865: a missing manifest or blob (404) is not transient — a retry cannot find it", async () => {
    const missing = await fetchVerifiedReleaseManifest(
      "0.11.0",
      fixture({ manifestStatus: 404 }).deps,
    );
    expect(missing.ok ? null : missing.error).toMatchObject({ code: "registry" });
    expect(missing.ok ? null : missing.error.transient).toBeUndefined();
    const { deps } = fixture();
    const noBlob = await fetchVerifiedReleaseManifest("0.11.0", {
      ...deps,
      fetch: async (url, init) =>
        url.includes("/blobs/") ? new Response("", { status: 404 }) : deps.fetch(url, init),
    });
    expect(noBlob.ok ? null : noBlob.error.code).toBe("registry");
    expect(noBlob.ok ? null : noBlob.error.transient).toBeUndefined();
  });

  it("regression #865: 5xx, 429 and network failures are transient", async () => {
    for (const status of [500, 503, 429]) {
      const r = await fetchVerifiedReleaseManifest(
        "0.11.0",
        fixture({ manifestStatus: status }).deps,
      );
      expect(r.ok ? null : r.error).toMatchObject({ code: "registry", transient: true });
    }
    const { deps } = fixture();
    const blob503 = await fetchVerifiedReleaseManifest("0.11.0", {
      ...deps,
      fetch: async (url, init) =>
        url.includes("/blobs/") ? new Response("", { status: 503 }) : deps.fetch(url, init),
    });
    expect(blob503.ok ? null : blob503.error).toMatchObject({ code: "registry", transient: true });
    const down = await fetchVerifiedReleaseManifest("0.11.0", {
      ...deps,
      fetch: async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      },
    });
    expect(down.ok ? null : down.error).toMatchObject({ code: "registry", transient: true });
    expect(down.ok ? "" : down.error.message).toContain("ECONNRESET");
  });

  it("rejects a non-SemVer version without touching the network", async () => {
    const { deps, urls } = fixture();
    const r = await fetchVerifiedReleaseManifest("v0.11.0", deps);
    expect(r.ok ? null : r.error.code).toBe("schema");
    expect(urls).toHaveLength(0);
  });
});

describe("ReleaseManifestSchema", () => {
  it("accepts the canonical fixture and rejects a non-GHSA advisory", () => {
    expect(ReleaseManifestSchema.safeParse(MANIFEST).success).toBe(true);
    const cve = { ...MANIFEST, security: true, advisories: ["CVE-2026-1234"] };
    expect(ReleaseManifestSchema.safeParse(cve).success).toBe(false);
    const ghsa = { ...MANIFEST, security: true, advisories: ["GHSA-2c2m-4x8q-wx9f"] };
    expect(ReleaseManifestSchema.safeParse(ghsa).success).toBe(true);
  });

  it("#1025: platformDigests is optional, and must name all three images when present", () => {
    // The canonical fixture has none: manifests signed before the field stay valid.
    expect("platformDigests" in MANIFEST).toBe(false);
    const platformDigests = { admin: d("1"), gateway: d("2"), ops: d("3") };
    const parsed = ReleaseManifestSchema.safeParse({ ...MANIFEST, platformDigests });
    expect(parsed.success && parsed.data.platformDigests).toEqual(platformDigests);
    const partial = { ...MANIFEST, platformDigests: { admin: d("1"), gateway: d("2") } };
    expect(ReleaseManifestSchema.safeParse(partial).success).toBe(false);
  });

  it("#1328: mcp-auth-proxy is optional (older signed manifests lack it) and checked when present", () => {
    // The canonical fixture is a pre-#1328 manifest: it names no proxy image.
    expect("mcp-auth-proxy" in MANIFEST.digests).toBe(false);
    const digests = { ...MANIFEST.digests, "mcp-auth-proxy": d("4") };
    const platformDigests = {
      admin: d("1"),
      gateway: d("2"),
      ops: d("3"),
      "mcp-auth-proxy": d("5"),
    };
    const parsed = ReleaseManifestSchema.safeParse({ ...MANIFEST, digests, platformDigests });
    expect(parsed.success && parsed.data.digests["mcp-auth-proxy"]).toBe(d("4"));
    expect(parsed.success && parsed.data.platformDigests?.["mcp-auth-proxy"]).toBe(d("5"));
    const bad = { ...MANIFEST, digests: { ...MANIFEST.digests, "mcp-auth-proxy": "sha256:nope" } };
    expect(ReleaseManifestSchema.safeParse(bad).success).toBe(false);
  });

  it("#1894: plugins is optional, checked when present, and a reader without the field still parses", () => {
    // The canonical fixture predates the field.
    expect("plugins" in MANIFEST).toBe(false);
    const plugins = [
      {
        slug: "forms",
        version: "2.1.0",
        manifestDigest: "a".repeat(64),
        // A field this reader's plugin SDK may not know stays as it is.
        manifest: { slug: "forms", version: "2.1.0", tier: 1, tables: { entries: {} } },
      },
    ];
    const parsed = ReleaseManifestSchema.safeParse({ ...MANIFEST, plugins });
    expect(parsed.success && parsed.data.plugins).toEqual(plugins);
    const badDigest = [{ ...plugins[0], manifestDigest: `sha256:${"a".repeat(64)}` }];
    expect(ReleaseManifestSchema.safeParse({ ...MANIFEST, plugins: badDigest }).success).toBe(
      false,
    );
    // A release before #1894 reads the new manifest: it drops the key and
    // installs as before (manifestVersion stays 1).
    const older = ReleaseManifestSchema.omit({ plugins: true });
    const read = older.safeParse({ ...MANIFEST, plugins });
    expect(read.success).toBe(true);
    expect(read.success && "plugins" in read.data).toBe(false);
  });
});

describe("compareImageDigests", () => {
  it("is empty when every resolved digest matches", () => {
    expect(compareImageDigests(MANIFEST, { admin: d("a"), gateway: d("b"), ops: d("c") })).toEqual(
      [],
    );
  });

  it("names each mismatching or unresolved image, ignores absent ones", () => {
    expect(compareImageDigests(MANIFEST, { admin: d("f"), gateway: null })).toEqual([
      { image: "admin", form: "index", expected: d("a"), actual: d("f") },
      { image: "gateway", form: "index", expected: d("b"), actual: null },
    ]);
  });

  it("#1025: compares the linux/amd64 platform digests the manifest signs", () => {
    const withPlatform = {
      ...MANIFEST,
      platformDigests: { admin: d("1"), gateway: d("2"), ops: d("3") },
    };
    expect(compareImageDigests(withPlatform, {}, { admin: d("1"), ops: d("3") })).toEqual([]);
    expect(compareImageDigests(withPlatform, {}, { gateway: d("9") })).toEqual([
      { image: "gateway", form: "platform", expected: d("2"), actual: d("9") },
    ]);
    // A manifest without the field cannot vouch for a platform digest.
    expect(compareImageDigests(MANIFEST, {}, { admin: d("1") })).toEqual([
      { image: "admin", form: "platform", expected: null, actual: d("1") },
    ]);
  });

  it("#1328: a resolved image the manifest does not sign (a pre-proxy release) never matches", () => {
    expect(compareImageDigests(MANIFEST, { "mcp-auth-proxy": d("4") })).toEqual([
      { image: "mcp-auth-proxy", form: "index", expected: null, actual: d("4") },
    ]);
    const signed = { ...MANIFEST, digests: { ...MANIFEST.digests, "mcp-auth-proxy": d("4") } };
    expect(compareImageDigests(signed, { "mcp-auth-proxy": d("4") })).toEqual([]);
  });
});

describe("assessAutoInstall", () => {
  const installed = { version: "0.10.43", infraContractVersion: 1 };

  it("auto-installs an expand-only release with the same infra contract", () => {
    expect(assessAutoInstall(MANIFEST, installed)).toEqual({
      mode: "auto",
      kind: "normal",
      reasons: [],
    });
    const advisories = ["GHSA-abcd-efgh-jkmp"];
    expect(assessAutoInstall({ ...MANIFEST, security: true, advisories }, installed).kind).toBe(
      "security",
    );
  });

  it("counts security only with a published advisory behind it (#696 decision 2)", () => {
    expect(assessAutoInstall({ ...MANIFEST, security: true }, installed).kind).toBe("normal");
  });

  it("downgrades a security release with contract migrations to manual", () => {
    const m = {
      ...MANIFEST,
      security: true,
      migrations: { contract: true, head: "x", lastContractVersion: "0.11.0" },
    };
    const a = assessAutoInstall(m, installed);
    expect(a.mode).toBe("manual");
    expect(a.kind).toBe("normal");
  });

  it("makes skipping a contract release manual, but not upgrading past it from after it", () => {
    const m = {
      ...MANIFEST,
      migrations: { ...MANIFEST.migrations, lastContractVersion: "0.10.50" },
    };
    const skipped = assessAutoInstall(m, installed);
    expect(skipped.mode).toBe("manual");
    expect(skipped.reasons[0]).toContain("skips v0.10.50");
    expect(assessAutoInstall(m, { ...installed, version: "0.10.50" }).mode).toBe("auto");
  });

  it("downgrades an infra contract bump to manual, also when skipped releases carried it", () => {
    const a = assessAutoInstall(
      { ...MANIFEST, security: true, infraContractVersion: 3 },
      installed,
    );
    expect(a.mode).toBe("manual");
    expect(a.reasons[0]).toContain("1 → 3");
    expect(a.reasons[0]).toContain("public_role out of the Cloud SQL superuser group (#633)");
  });

  it("names both pending infrastructure steps for a 2 → 4 bump (#633, #587)", () => {
    const a = assessAutoInstall(
      { ...MANIFEST, infraContractVersion: 4 },
      { ...installed, infraContractVersion: 2 },
    );
    expect(a.mode).toBe("manual");
    expect(a.reasons[0]).toContain(
      "2 → 4: public_role out of the Cloud SQL superuser group (#633); the admin's permission to serve redirects from the load balancer (#587)",
    );
  });

  it("refuses downgrades, re-installs and versions below minFromVersion", () => {
    expect(assessAutoInstall(MANIFEST, { ...installed, version: "0.11.0" }).mode).toBe("refused");
    expect(assessAutoInstall(MANIFEST, { ...installed, version: "0.12.0" }).mode).toBe("refused");
    expect(assessAutoInstall(MANIFEST, { ...installed, version: "0.9.9" }).mode).toBe("refused");
  });
});

describe("compareSemver / channelForVersion", () => {
  it("orders releases and pre-releases per SemVer", () => {
    expect(compareSemver("0.10.43", "0.10.9")).toBeGreaterThan(0);
    expect(compareSemver("0.11.0-rc.1", "0.11.0")).toBeLessThan(0);
    expect(compareSemver("0.11.0-rc.2", "0.11.0-rc.10")).toBeLessThan(0);
    expect(compareSemver("0.11.0-beta.1", "0.11.0-rc.1")).toBeLessThan(0);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(() => compareSemver("v1.0.0", "1.0.0")).toThrow();
  });

  it("maps versions to channels", () => {
    expect(channelForVersion("0.11.0")).toBe("stable");
    expect(channelForVersion("0.11.0-rc.1")).toBe("rc");
    expect(channelForVersion("0.11.0-nightly.1")).toBeNull();
  });
});

describe("release-contract", () => {
  it("watches the stacks and converge sources, not their tests", () => {
    expect(isInfraContractPath("packages/provisioning/stacks/gcp/index.ts")).toBe(true);
    expect(isInfraContractPath("packages/provisioning/src/stack-converge.ts")).toBe(true);
    expect(isInfraContractPath("packages/provisioning/src/upgrade/converge.ts")).toBe(true);
    expect(isInfraContractPath("packages/provisioning/src/upgrader-setup.ts")).toBe(true);
    expect(isInfraContractPath("packages/provisioning/src/stack-converge.test.ts")).toBe(false);
    expect(isInfraContractPath("packages/provisioning/stacks/gcp/README.md")).toBe(false);
    expect(isInfraContractPath("packages/provisioning/src/cli.ts")).toBe(false);
  });

  it("installs directly only from the release with the plugin pre-approval (epic #1893, #1894)", () => {
    // Every shipped plugin's manifest changes with manifest format 2; an
    // install below 0.12.25 cannot approve them before the update and would
    // stop those plugins on the live site. It passes through a stepping
    // stone first (#1993).
    expect(RELEASE_DIRECT_FROM_VERSION).toBe("0.12.25");
  });

  it("every job's stage 1 takes the request from the first in-product release (#1993)", () => {
    // Older stage 1s read minFromVersion as the direct floor and refuse
    // below it before this release's code runs: the v0.12.29 dead end.
    expect(RELEASE_MIN_FROM_VERSION).toBe("0.10.0");
  });

  it("lists every module a roll's code reaches as a roll file or says why it is not one (#1993)", () => {
    const repo = resolve(import.meta.dir, "../../..");
    const { reached, unresolved } = rollImports(repo, ROLL_WALK_ENTRIES);
    // A name or file the walk could not follow could hide a roll file.
    expect(unresolved).toEqual([]);
    // The walk itself works: it reaches the budget's shared half and the
    // contract's helpers.
    expect(reached).toContain("packages/shared/src/pool-budget.ts");
    expect(reached).toContain("packages/provisioning/src/reporting-job-catalog.ts");
    const unlisted = reached.filter(
      (path) => !ROLL_CONFIG_PATHS.includes(path) && !(path in ROLL_IMPORTS_NOT_CONFIG),
    );
    // A module here can change what a roll applies without anyone being
    // told: add it to ROLL_CONFIG_PATHS, or to ROLL_IMPORTS_NOT_CONFIG with
    // the reason it decides nothing a roll applies.
    expect(unlisted).toEqual([]);
    for (const path of [...ROLL_CONFIG_PATHS, ...Object.keys(ROLL_IMPORTS_NOT_CONFIG)]) {
      expect(existsSync(join(repo, path))).toBe(true);
    }
    for (const path of Object.keys(ROLL_IMPORTS_NOT_CONFIG)) {
      // Stale entries go: an allowlisted module app-roll no longer reaches
      // says nothing.
      expect(reached).toContain(path);
      expect(ROLL_CONFIG_PATHS).not.toContain(path);
    }
    expect(isRollConfigPath("packages/provisioning/src/collection-stores.ts")).toBe(true);
    expect(isRollConfigPath("packages/provisioning/src/collection-stores.test.ts")).toBe(false);
  });

  it("keeps INFRA_CONTRACT_VERSION a literal the release scripts can read from a past tag", () => {
    // scripts/release-manifest.ts reads the previous tag's value with a
    // regex over `git show <tag>:<file>`, so it must stay a plain literal.
    const src = readFileSync(new URL("./infra-contract.ts", import.meta.url), "utf8");
    expect(src).toMatch(
      new RegExp(`export const INFRA_CONTRACT_VERSION = ${INFRA_CONTRACT_VERSION};`),
    );
  });
});

/**
 * The repo-relative modules `entries` reach through runtime imports
 * (`import type` is erased, so it changes nothing a roll applies): relative
 * imports, and named imports from `@caelo-cms/shared` resolved through the
 * package's index (its `export *` and `export { } from` re-exports, and
 * local `export { }` lists) to the file that exports each name. A relative
 * import that names no file and a shared name no file exports land in
 * `unresolved`: the walk would otherwise miss what they reach.
 */
function rollImports(
  repo: string,
  entries: readonly string[],
): { readonly reached: string[]; readonly unresolved: string[] } {
  const unresolved: string[] = [];
  const sourceOf = (from: string, spec: string): string | null => {
    const base = resolve(dirname(from), spec.replace(/\.js$/, ""));
    for (const path of [`${base}.ts`, join(base, "index.ts")]) {
      if (existsSync(path)) return path;
    }
    return null;
  };
  const exporter = (file: string, name: string, seen: Set<string>): string | null => {
    if (seen.has(file)) return null;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const declared = new RegExp(
      `export (?:async )?(?:function\\*?|const|class|let|enum) ${name}\\b`,
    );
    if (declared.test(text)) return file;
    for (const m of text.matchAll(/export\s*\{([^}]*)\}\s*(?:from\s*"([^"]+)")?\s*;/g)) {
      const names = (m[1] as string).split(",").map((part) => part.trim().replace(/^type\s+/, ""));
      const hit = names.find((part) => (part.split(/\s+as\s+/).at(-1) as string) === name);
      if (!hit) continue;
      if (!m[2]) return file;
      const next = sourceOf(file, m[2]);
      const original = hit.split(/\s+as\s+/)[0] as string;
      return next ? exporter(next, original, seen) : null;
    }
    for (const m of text.matchAll(/export \* from "([^"]+)";/g)) {
      const next = sourceOf(file, m[1] as string);
      const found = next ? exporter(next, name, seen) : null;
      if (found) return found;
    }
    return null;
  };
  const sharedIndex = join(repo, "packages/shared/src/index.ts");
  const seen = new Set<string>();
  const queue = entries.map((entry) => join(repo, entry));
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/^import\s+(type\s+)?([\s\S]*?)\s+from\s+"([^"]+)";/gm)) {
      if (m[1]) continue;
      const spec = m[3] as string;
      if (spec.startsWith(".")) {
        const path = sourceOf(file, spec);
        if (path) queue.push(path);
        else unresolved.push(`${relative(repo, file)}: ${spec}`);
      } else if (spec === "@caelo-cms/shared") {
        const names = (m[2] as string)
          .replace(/[{}]/g, "")
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part !== "" && !part.startsWith("type "));
        for (const name of names) {
          const original = name.split(/\s+as\s+/)[0] as string;
          const found = exporter(sharedIndex, original, new Set());
          if (found) queue.push(found);
          else unresolved.push(`${relative(repo, file)}: @caelo-cms/shared ${original}`);
        }
      }
    }
  }
  return { reached: [...seen].map((file) => relative(repo, file)).sort(), unresolved };
}
