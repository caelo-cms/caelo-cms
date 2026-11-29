// SPDX-License-Identifier: MPL-2.0

/**
 * #1818 — the editor preview names the module that keeps a page from
 * ending in plain HTML content, nested modules included.
 *
 * On searchVIU (v0.12.19) a nested form-field module had two attribute
 * sections side by side in its `<input>`. The page refused every plugin
 * value on it (`context-open-markup`), and `inspect_page_render`'s summary
 * named no module: it lists `endsOutsideContent` only for the modules
 * placed on the page. Real Postgres, the real preview op and tool: the
 * reported module now ends in content, and a nested module that does not
 * is named with the module it sits in and the markup to rewrite.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { ToolRegistry } from "../ai/tools/dispatch.js";
import { inspectPageRenderTool } from "../ai/tools/inspect-page-render.js";
import { registerAdminOps } from "../register.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1818",
};
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000a1a",
  actorKind: "ai",
  requestId: "t1818-ai",
};
const PFX = "t1818";

/** The reported form-field module (module 041427a9), verbatim. */
const FIELD_HTML = `<div class="tool-field"><label for="{{field_id}}">{{label}}</label><input id="{{field_id}}" type="{{input_type}}"{{#required}} required{{/required}}{{#placeholder}} placeholder="{{placeholder}}"{{/placeholder}}></div>`;
/** A field module that does leave markup open: without `r`, `<buttonclick="…">`. */
const OPEN_HTML = `<div><button{{#r}} on{{/r}}{{#p}}click="{{label}}"{{/p}}>x</button></div>`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let templateId = "";
let restoreLanguage: (() => Promise<void>) | null = null;

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function cleanup(): Promise<void> {
  await sqlSystem(async (tx) => {
    await tx.unsafe(
      `DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM pages WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE '${PFX} %')`,
    );
    await tx.unsafe(`DELETE FROM modules WHERE display_name LIKE '${PFX} %'`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(`DELETE FROM layouts WHERE slug LIKE '${PFX}-%'`);
  });
}

async function sysOp<T>(name: string, args: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, args);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** A page whose tool module embeds a field module built from `fieldHtml`. */
async function toolPage(slug: string, fieldHtml: string): Promise<string> {
  const built = await sysOp<{ pageId: string }>("pages.build_page", {
    page: { slug: `${PFX}-${slug}`, title: `Tool ${slug}`, templateId },
    modules: [
      {
        ref: "field",
        displayName: `${PFX} Eingabefeld ${slug}`,
        description: "One input of the SEO check form.",
        kind: "content",
        html: fieldHtml,
        fields: [
          { name: "field_id", kind: "text", label: "Id" },
          { name: "label", kind: "text", label: "Label" },
          { name: "input_type", kind: "text", label: "Type" },
          { name: "required", kind: "boolean", label: "Required" },
          { name: "placeholder", kind: "text", label: "Placeholder" },
          { name: "r", kind: "boolean", label: "R" },
          { name: "p", kind: "boolean", label: "P" },
        ],
        content: {
          source: "inline",
          values: {
            field_id: "domain",
            label: "Domain",
            input_type: "url",
            required: true,
            placeholder: "Ihre Domain",
            r: true,
            p: true,
          },
        },
      },
      {
        blockName: "content",
        displayName: `${PFX} SEO-Check ${slug}`,
        description: "The SEO check form.",
        kind: "content",
        html: '<section class="tool">{{>field}}</section>',
        fields: [{ name: "field", kind: "module", label: "Field" }],
        content: { source: "inline", values: { field: { $ref: "field" } } },
      },
    ],
  });
  return built.pageId;
}

interface Summary {
  modules: { slug: string; endsOutsideContent?: string }[];
  markupLeftOpen?: {
    part: string;
    moduleId: string | null;
    slug: string | null;
    nestedIn?: string;
    endsOutsideContent: string;
  }[];
}

async function inspect(pageId: string): Promise<Summary> {
  const tools = new ToolRegistry();
  tools.register(inspectPageRenderTool);
  const r = await tools.dispatch("inspect_page_render", { pageId }, AI, { adapter, registry });
  if (!r.ok) throw new Error(r.content);
  return JSON.parse(r.content) as Summary;
}

beforeAll(async () => {
  await cleanup();
  restoreLanguage = await pinSiteLanguage(ADMIN_URL, "de");
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const { layoutId } = await sysOp<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}-layout`,
    displayName: "T1818 layout",
    html: '<body><caelo-slot name="content"></caelo-slot></body>',
    css: "",
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  templateId = (
    await sysOp<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${PFX}-tpl`,
      displayName: "T1818",
      html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
      css: "",
      layoutId,
    })
  ).templateId;
  await sysOp("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
}, 60_000);

afterAll(async () => {
  await cleanup();
  await restoreLanguage?.();
  await adapter.close();
});

describe("#1818 — the module that keeps a page from ending in content", () => {
  it("reads the reported form-field module as ending in content", async () => {
    const pageId = await toolPage("input", FIELD_HTML);
    const preview = await sysOp<{ html: string; markupLeftOpen: unknown[] }>(
      "pages.render_preview",
      { pageId },
    );
    expect(preview.markupLeftOpen).toEqual([]);
    expect(preview.html).toContain(
      '<input id="domain" type="url" required placeholder="Ihre Domain">',
    );
    expect((await inspect(pageId)).markupLeftOpen).toBeUndefined();
  }, 60_000);

  it("names a nested module that does not, with the module it sits in and the markup", async () => {
    const pageId = await toolPage("open", OPEN_HTML);
    const summary = await inspect(pageId);
    // The placed module ends in content; only the nested one does not.
    expect(summary.modules.map((m) => m.endsOutsideContent)).toEqual([undefined]);
    const placed = summary.modules[0]?.slug as string;
    expect(summary.markupLeftOpen).toEqual([
      {
        part: "module",
        moduleId: expect.any(String),
        slug: expect.stringContaining("eingabefeld-open"),
        nestedIn: placed,
        endsOutsideContent: '{{#r}} on{{/r}}{{#p}}click="{{label}}"{{/p}}>x</button></div>',
      },
    ]);
  }, 60_000);
});
