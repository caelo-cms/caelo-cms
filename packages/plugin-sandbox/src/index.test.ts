// SPDX-License-Identifier: MPL-2.0

/**
 * Validator + schema emitter + manifest signature unit tests.
 * No DB; pure-function tier.
 */

import { describe, expect, it } from "bun:test";
import {
  isExternallyBrokered,
  PLUGIN_CAPABILITY_INFO,
  pluginCapability,
} from "@caelo-cms/plugin-sdk";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import {
  adminGrantTarget,
  generateManifestKeyPair,
  hostTablesFromSpec,
  privateReadColumns,
  publicGrantTargets,
  signManifest,
  validateManifest,
  validatePlugin,
  validateSource,
  verifyManifestSignature,
} from "./index.js";
import { adminTablesFromSpec, outsideTablesFromSpec } from "./tables-schema.js";

const LIVE_TARGET = publicGrantTargets(DEFAULT_INSTALL_NAMES.roles).live;
const ADMIN_TARGET = adminGrantTarget(DEFAULT_INSTALL_NAMES.roles);

const helloWorldManifest = {
  slug: "hello-world",
  version: "0.0.1",
  tier: 2,
  manifestFormat: 2,
  tables: {
    greetings: {
      description: "Greetings the editors write.",
      columns: { page_id: "string", locale: "string", message: "string" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: ["submit", "list"],
};

const helloWorldSource = `
import { definePlugin, defineComponent } from "@caelo-cms/plugin-sdk";

export default definePlugin({
  slug: "hello-world",
  version: "0.0.1",
  tier: 2,
  manifestFormat: 2,
  tables: {
    greetings: {
      description: "Greetings the editors write.",
      columns: { page_id: "string", locale: "string", message: "string" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: {
    submit: async ({ adminQuery }, data) => adminQuery.insert("greetings", data),
    list: async ({ adminQuery }, args) => adminQuery.list("greetings", args),
  },
  component: defineComponent({
    tag: "cms-hello-world",
    async mounted(host, { theme }) {
      const root = host.shadowRoot ?? host;
      root.innerHTML = "<p>Hello world</p>";
    },
  }),
});
`;

describe("validateManifest", () => {
  it("accepts a well-formed Tier 2 manifest", () => {
    const r = validateManifest(helloWorldManifest);
    expect(r.failures).toHaveLength(0);
    expect(r.manifest).not.toBeNull();
  });

  it("rejects Tier 2 manifests that declare requestedCapabilities", () => {
    const r = validateManifest({
      ...helloWorldManifest,
      requestedCapabilities: ["cms_admin"],
    });
    expect(r.failures.some((f) => f.kind === "manifest-tier2-cap-leak")).toBe(true);
  });

  it("a submission without grants is told which grant a field needs, and whether it exists (#1729)", () => {
    const hints = (extra: Record<string, unknown>) =>
      validateManifest({ ...helloWorldManifest, ...extra }).failures.map((f) => f.hint);
    // Brokered: request it and go through the installation review.
    expect(hints({ contributes: ["head"] }).join(" ")).toContain(
      "`contributes` needs the `head_contributions` grant",
    );
    // A part no runtime-installed plugin can have: says so, with what it may.
    expect(hints({ urlContributions: [{ slot: "full-path" }] }).join(" ")).toContain(
      'URL slot "full-path" is not available to runtime-installed plugins',
    );
    expect(hints({ urlContributions: [{ slot: "path-prefix" }] }).join(" ")).toContain(
      "declare `urlTables`",
    );
    // A capability still planned (none once all are brokered): says so, with the issue.
    for (const capability of pluginCapability.options.filter((c) => !isExternallyBrokered(c))) {
      expect(hints({ requestedCapabilities: [capability] }).join(" ")).toContain(
        `\`${capability}\` (${PLUGIN_CAPABILITY_INFO[capability].label}) is not available to runtime-installed plugins yet`,
      );
    }
    expect(hints({ requestedCapabilities: ["private_files"] }).join(" ")).toContain(
      "submit it with submit_plugin",
    );
  });

  it("rejects manifests missing required fields", () => {
    const r = validateManifest({ slug: "x" });
    expect(r.failures.some((f) => f.kind === "manifest-shape")).toBe(true);
  });
});

describe("validateSource", () => {
  it("accepts the hello-world source", () => {
    const failures = validateSource({ filename: "hello-world.ts", source: helloWorldSource });
    expect(failures).toHaveLength(0);
  });

  it("rejects fetch() calls", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      export default definePlugin({
        slug: "x", version: "1.0.0", tier: 2,
        manifestFormat: 2, tables: {}, operations: {
          run: async () => { await fetch("https://evil.com"); }
        }
      });
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-call" && f.snippet === "fetch")).toBe(true);
  });

  it("rejects globalThis.fetch calls", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      const r = await globalThis.fetch("/x");
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-call")).toBe(true);
  });

  it("rejects Deno.* references", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      const x = Deno.readTextFile("/etc/passwd");
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-deno-access")).toBe(true);
  });

  it("rejects dynamic import()", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      const m = await import("./other.js");
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-dynamic-import")).toBe(true);
  });

  it("rejects imports from non-allowlisted modules", () => {
    const src = `
      import fs from "node:fs";
      import { definePlugin } from "@caelo-cms/plugin-sdk";
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-import" && f.snippet === "node:fs")).toBe(
      true,
    );
  });

  it("relative imports stay forbidden by default (runtime-authored source is single-file)", () => {
    const src = `import { helper } from "./translation.js";`;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-import")).toBe(true);
  });

  it("allowRelativeImports permits same-package siblings but never traversal", () => {
    const ok = validateSource({
      filename: "p/dist/index.js",
      source: `import { helper } from "./translation.js";`,
      allowRelativeImports: true,
    });
    expect(ok).toEqual([]);
    for (const traversal of [
      `import x from "../outside.js";`,
      `import x from "./nested/../../escape.js";`,
      `import x from "./no-extension";`,
    ]) {
      const failures = validateSource({
        filename: "p/dist/index.js",
        source: traversal,
        allowRelativeImports: true,
      });
      expect(failures.some((f) => f.kind === "forbidden-import")).toBe(true);
    }
  });

  it("rejects raw SQL in template literals", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      const q = \`SELECT * FROM users WHERE id = 1\`;
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-sql-template")).toBe(true);
  });

  it("rejects eval()", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      eval("1+1");
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-eval")).toBe(true);
  });

  it("rejects new Function()", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      const f = new Function("return 1");
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-eval")).toBe(true);
  });

  it("rejects globalThis.x = ... assignments", () => {
    const src = `
      import { definePlugin } from "@caelo-cms/plugin-sdk";
      globalThis.x = 1;
    `;
    const failures = validateSource({ filename: "x.ts", source: src });
    expect(failures.some((f) => f.kind === "forbidden-globalthis-write")).toBe(true);
  });
});

describe("validatePlugin", () => {
  it("returns the manifest on full success", () => {
    const r = validatePlugin({ manifest: helloWorldManifest, source: helloWorldSource });
    expect(r.ok).toBe(true);
    expect(r.failures).toHaveLength(0);
    expect(r.manifest?.slug).toBe("hello-world");
  });

  it("aggregates manifest + source failures", () => {
    const r = validatePlugin({
      manifest: { ...helloWorldManifest, requestedCapabilities: ["cms_admin"] },
      source: `import f from "node:fs"; const x = Deno.x;`,
    });
    expect(r.ok).toBe(false);
    const kinds = r.failures.map((f) => f.kind);
    expect(kinds).toContain("manifest-tier2-cap-leak");
    expect(kinds).toContain("forbidden-import");
    expect(kinds).toContain("forbidden-deno-access");
  });
});

describe("manifest signing + verification", () => {
  it("round-trips a generated key pair against a manifest", async () => {
    const keys = await generateManifestKeyPair();
    const m = { ...helloWorldManifest, tier: 1 } as const;
    const { signatureHex } = await signManifest({
      manifest: m as never,
      privateKeyHex: keys.privateKeyHex,
    });
    const r = await verifyManifestSignature({
      manifest: m as never,
      signatureHex,
      publicKeyHex: keys.publicKeyHex,
    });
    expect(r.ok).toBe(true);
  });

  it("rejects a tampered manifest", async () => {
    const keys = await generateManifestKeyPair();
    const m = { ...helloWorldManifest, tier: 1 } as const;
    const { signatureHex } = await signManifest({
      manifest: m as never,
      privateKeyHex: keys.privateKeyHex,
    });
    const tampered = { ...m, version: "9.9.9" } as const;
    const r = await verifyManifestSignature({
      manifest: tampered as never,
      signatureHex,
      publicKeyHex: keys.publicKeyHex,
    });
    expect(r.ok).toBe(false);
  });

  it("rejects a wrong-length signature", async () => {
    const m = { ...helloWorldManifest, tier: 1 } as const;
    const r = await verifyManifestSignature({
      manifest: m as never,
      signatureHex: "00",
    });
    expect(r.ok).toBe(false);
  });

  it("refuses to verify a Tier 2 manifest", async () => {
    const r = await verifyManifestSignature({
      manifest: helloWorldManifest as never,
      signatureHex: "00".repeat(64),
    });
    expect(r.ok).toBe(false);
  });
});

describe("validateSource — host-filesystem escapes via the bundler (#473 review)", () => {
  const kinds = (source: string) => validateSource({ source, filename: "p.ts" }).map((f) => f.kind);

  it("rejects require() in every spelling", () => {
    expect(kinds('const s = require("/app/secrets/sa.json");')).toContain("forbidden-require");
    expect(kinds('const s = module.require("/etc/passwd");')).toContain("forbidden-require");
    expect(kinds('const s = globalThis.require("/etc/passwd");')).toContain("forbidden-require");
  });

  it("rejects import.meta", () => {
    expect(kinds("export const where = import.meta.url;")).toContain("forbidden-import-meta");
  });

  it("still accepts ordinary plugin code", () => {
    expect(
      kinds(
        'import { definePlugin } from "@caelo-cms/plugin-sdk"; export default definePlugin({} as never);',
      ),
    ).toEqual([]);
  });
});

describe("plugin storage host columns (docs/branch-aware-plugin-storage.md)", () => {
  const PID = "11111111-1111-4111-8111-111111111111";

  it("adds the host-owned branch + history columns to every host table of the admin schema", () => {
    const { sql } = hostTablesFromSpec({
      target: ADMIN_TARGET,
      pluginId: PID,
      slug: "probe",
      tables: { caelo_config: { id: "uuid", values: "jsonb" } },
      indexes: {},
    });
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS "plugin_probe"');
    expect(sql).toContain("FORCE  ROW LEVEL SECURITY");
    expect(sql).toContain(`USING (caelo_setting_is('caelo.plugin_id', '${PID}'))`);
    for (const col of [
      "caelo_chat_branch_id uuid NULL",
      "caelo_deleted_at timestamptz NULL",
      "caelo_version integer NOT NULL DEFAULT 1",
      "caelo_updated_at timestamptz NOT NULL DEFAULT now()",
    ]) {
      // In the CREATE for fresh tables and as an additive ALTER for existing ones.
      expect(sql).toContain(col);
      expect(sql).toContain(`ADD COLUMN IF NOT EXISTS ${col}`);
    }
  });
});

describe("private storage and the former gateway_role (#613, #635)", () => {
  const spec = {
    pluginId: "11111111-1111-4111-8111-111111111111",
    slug: "probe",
    tables: {
      settings: {
        description: "What the Owner set.",
        columns: { label: "string" },
        direction: { adminOnly: { draft: true } },
      },
    },
    sources: [],
  } as const;

  it("grants the public side nothing and revokes what the former gateway_role held", () => {
    const { sql } = adminTablesFromSpec({ ...spec, target: ADMIN_TARGET });
    expect(sql).not.toMatch(/GRANT [^;]*(gateway_role|public_role)/);
    expect(sql).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA "plugin_probe" FROM gateway_role;');
    expect(sql).toContain('REVOKE ALL ON SCHEMA "plugin_probe" FROM gateway_role;');
    expect(sql).toContain("IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gateway_role')");
  });

  it("privateReadColumns: id, declared, host columns, no duplicates", () => {
    expect(privateReadColumns({ id: "uuid", label: "string" })).toEqual([
      "id",
      "label",
      "caelo_chat_branch_id",
      "caelo_deleted_at",
      "caelo_version",
      "caelo_updated_at",
    ]);
  });
});

describe("identifiers past Postgres' 63-byte limit (#515 review)", () => {
  it("refuses them instead of letting Postgres truncate them into a shared name", () => {
    expect(() =>
      hostTablesFromSpec({
        target: ADMIN_TARGET,
        pluginId: "11111111-1111-4111-8111-111111111111",
        slug: "probe",
        tables: { [`t${"x".repeat(64)}`]: { body: "text" } },
        indexes: {},
      }),
    ).toThrow("63-byte");
  });
});

describe("security hardening — AST escapes and schema pluginId validation", () => {
  const kinds = (source: string) => validateSource({ source, filename: "p.ts" }).map((f) => f.kind);

  it("rejects .constructor access and computed .constructor access", () => {
    expect(kinds('const f = (() => {}).constructor("return 1");')).toContain("forbidden-eval");
    expect(kinds('const f = (() => {})["constructor"]("return 1");')).toContain("forbidden-eval");
    expect(kinds("const f = (() => {})[`constructor`]('return 1');")).toContain("forbidden-eval");
  });

  it("rejects optional chaining, parenthesized, and computed globalThis escapes", () => {
    expect(kinds('eval?.("1+1");')).toContain("forbidden-eval");
    expect(kinds('(eval)("1+1");')).toContain("forbidden-eval");
    expect(kinds('globalThis?.fetch?.("https://evil.com");')).toContain("forbidden-call");
    expect(kinds('globalThis["eval"]("1+1");')).toContain("forbidden-eval");
    expect(kinds('globalThis["Deno"].exit(1);')).toContain("forbidden-deno-access");
    expect(kinds('const k = "ev" + "al"; globalThis[k]("1+1");')).toContain("forbidden-call");
  });

  it("folds constant computed keys, so split spellings of .constructor/.eval are caught", () => {
    expect(kinds('const f = (() => {})["con" + "structor"]("return 1");')).toContain(
      "forbidden-eval",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder is plugin source under test
    expect(kinds('const f = (() => {})[`con${"struc"}tor`]("return 1");')).toContain(
      "forbidden-eval",
    );
    expect(kinds('globalThis["ev" + "al"]("1+1");')).toContain("forbidden-eval");
    expect(kinds("const F = f.constructor.constructor;")).toContain("forbidden-eval");
    expect(kinds('new ((0, f).constructor)("return 1");')).toContain("forbidden-eval");
  });

  it("rejects eval and Function referenced as values (sequence callee, aliases)", () => {
    expect(kinds('(0, eval)("1+1");')).toContain("forbidden-eval");
    expect(kinds('const e = eval; e("1+1");')).toContain("forbidden-eval");
    expect(kinds("const F = [Function][0];")).toContain("forbidden-eval");
    expect(kinds('(0, globalThis.eval)("1+1");')).toContain("forbidden-eval");
  });

  it("rejects the global object used as a value (aliasing)", () => {
    expect(kinds('const g = globalThis; g.eval("1+1");')).toContain("forbidden-globalthis-alias");
    expect(kinds('Reflect.get(globalThis, "eval");')).toContain("forbidden-globalthis-alias");
    expect(kinds('globalThis.globalThis.eval("1+1");')).toContain("forbidden-globalthis-alias");
    expect(kinds("const { fetch: f } = self;")).toContain("forbidden-globalthis-alias");
  });

  it("still accepts ordinary code near those rules", () => {
    const ok = [
      "const isPlain = (v) => v !== null && v.constructor === Object;",
      "const name = value.constructor.name;",
      "const isFn = (v) => v instanceof Function;",
      "const hasWindow = typeof window !== 'undefined';",
      "const m = globalThis.Math.max(1, 2);",
      "function f() { const self = this; return self.x; }",
      "const o = { eval: 1, constructor: 2 }; const v = o.eval;",
      "const k = 'a'; const v = obj[k];",
      "class A { eval() { return 1; } }",
    ];
    for (const source of ok) expect(kinds(source)).toEqual([]);
  });

  it("fails closed when AST nesting exceeds MAX_DEPTH (200)", () => {
    let deep = 'eval("1")';
    for (let i = 0; i < 210; i++) {
      deep = `[${deep}]`;
    }
    const failures = validateSource({ source: `const x = ${deep};`, filename: "deep.ts" });
    expect(failures.some((f) => f.kind === "parse-error")).toBe(true);
  });

  it("rejects a non-UUID pluginId in every emitter", () => {
    const pluginId = "not-a-uuid'); DROP TABLE users; --";
    const tables = {
      rows: {
        description: "Rows.",
        columns: { name: "string" },
        direction: { publish: { when: "now", columns: ["name"] } },
      },
    } as const;
    expect(() =>
      outsideTablesFromSpec({ target: LIVE_TARGET, pluginId, slug: "probe", tables }),
    ).toThrow("not a valid UUID");
    expect(() =>
      adminTablesFromSpec({ target: ADMIN_TARGET, pluginId, slug: "probe", tables, sources: [] }),
    ).toThrow("not a valid UUID");
    expect(() =>
      hostTablesFromSpec({
        target: ADMIN_TARGET,
        pluginId,
        slug: "probe",
        tables: { rows: { name: "string" } },
        indexes: {},
      }),
    ).toThrow("not a valid UUID");
  });
});
