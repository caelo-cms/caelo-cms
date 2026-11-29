// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 (C) — a section over no field of the module, standing inside a tag,
 * is refused where it is authored. The engine writes such a section's tags
 * into the tag as text (`field-not-declared`), so
 * `<noscript{{#cls}} class="x"{{/cls}}>` is no `<noscript>` to a browser,
 * and a plugin's link the module's reading put in raw text becomes a live
 * element. The render-time verification refuses that value; the write is
 * refused before it gets there, with the field to declare. Real Postgres.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const TS = Date.now().toString(36);
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1822",
};
const C_HTML = '<noscript{{#cls}} class="x"{{/cls}}><a href="{{link}}">{{label}}</a></noscript>';
const FIELDS = [
  { name: "link", kind: "link", label: "Link" },
  { name: "label", kind: "text", label: "Label" },
];

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

beforeAll(() => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
});

afterAll(async () => {
  await adapter.close();
});

const message = (r: { ok: boolean; error?: unknown }) =>
  r.ok ? "" : String((r.error as { message?: string }).message ?? "");

describe("#1822 (C) — an undeclared section inside a tag is refused at write", () => {
  it("modules.create refuses it and names the field to declare", async () => {
    const r = await execute(registry, adapter, AI, "modules.create", {
      slug: `t1822-c-${TS}`,
      displayName: "C",
      html: C_HTML,
      fields: FIELDS,
    });
    expect(r.ok).toBe(false);
    expect(message(r)).toContain("nothing was saved");
    expect(message(r)).toContain("{{#cls}}…{{/cls}} stands inside a tag");
    expect(message(r)).toContain("Declare a field `cls`");
  });

  it("modules.create keeps it once `cls` is a field, and in text content", async () => {
    const declared = await execute(registry, adapter, AI, "modules.create", {
      slug: `t1822-c-declared-${TS}`,
      displayName: "C declared",
      html: C_HTML,
      fields: [...FIELDS, { name: "cls", kind: "boolean", label: "Class" }],
    });
    expect(declared.ok).toBe(true);
    // A code sample: literal Mustache in text stays text.
    const sample = await execute(registry, adapter, AI, "modules.create", {
      slug: `t1822-c-sample-${TS}`,
      displayName: "C sample",
      html: "<pre><code>{{#items}}&lt;li&gt;{{/items}}</code></pre><p>{{label}}</p>",
      fields: [{ name: "label", kind: "text", label: "Label" }],
    });
    expect(sample.ok).toBe(true);
  });

  it("modules.update refuses it in a changed template", async () => {
    const created = await execute(registry, adapter, AI, "modules.create", {
      slug: `t1822-c-update-${TS}`,
      displayName: "C update",
      html: '<noscript><a href="{{link}}">{{label}}</a></noscript>',
      fields: FIELDS,
    });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const { moduleId } = created.value as { moduleId: string };
    const r = await execute(registry, adapter, AI, "modules.update", { moduleId, html: C_HTML });
    expect(r.ok).toBe(false);
    expect(message(r)).toContain("Declare a field `cls`");
  });
});
