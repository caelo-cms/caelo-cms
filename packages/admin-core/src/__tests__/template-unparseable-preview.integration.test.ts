// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 review — a module template Mustache cannot parse (an unclosed
 * section) renders as a `caelo:missing` comment instead of stopping the
 * render. The editor preview must say so wherever the module stands, as the
 * Stage reports it and Publish live refuses it: a page module and a layout
 * module each land in the preview's `missingSlots`, and inspect_page_render
 * names the next step.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, TEMPLATE_UNPARSEABLE } from "@caelo-cms/shared";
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
  requestId: "t1875-unparseable",
};
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000a1a",
  actorKind: "ai",
  requestId: "t1875-unparseable-ai",
};
const PFX = "t1875u";
/** A section opened and never closed. */
const UNCLOSED = '<section class="broken">{{#items}}<p>{{label}}</p></section>';

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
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
      `DELETE FROM layout_modules WHERE layout_id IN (SELECT id FROM layouts WHERE slug LIKE '${PFX}-%')`,
    );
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

/** A template whose layout's header holds `headerHtml` (a module of its own). */
async function templateWithHeader(name: string, headerHtml: string): Promise<string> {
  const { layoutId } = await sysOp<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}-${name}-layout`,
    displayName: `${PFX} ${name} layout`,
    html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>',
    css: "",
    blocks: [
      { name: "header", displayName: "Header", position: 0 },
      { name: "content", displayName: "Content", position: 1 },
    ],
  });
  const header = await sysOp<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-${name}-header`,
    displayName: `${PFX} ${name} header`,
    description: "The site header.",
    kind: "chrome",
    html: headerHtml,
    fields: [{ name: "items", kind: "list", label: "Items", listType: "links" }],
  });
  await sysOp("layout_modules.set", {
    layoutId,
    blockName: "header",
    moduleIds: [header.moduleId],
  });
  const { templateId } = await sysOp<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-${name}-tpl`,
    displayName: `${PFX} ${name}`,
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId,
  });
  await sysOp("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  return templateId;
}

async function page(name: string, templateId: string, bodyHtml: string): Promise<string> {
  const built = await sysOp<{ pageId: string }>("pages.build_page", {
    page: { slug: `${PFX}-${name}`, title: `Page ${name}`, templateId },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} ${name} body`,
        description: "The page body.",
        kind: "content",
        html: bodyHtml,
        fields: [{ name: "items", kind: "list", label: "Items", listType: "links" }],
        content: { source: "inline", values: { items: [] } },
      },
    ],
  });
  return built.pageId;
}

async function preview(pageId: string): Promise<{ html: string; missingSlots: string[] }> {
  return sysOp("pages.render_preview", { pageId });
}

const unparseable = (slots: readonly string[]) =>
  slots.filter((m) => m.startsWith(`${TEMPLATE_UNPARSEABLE}:`));

beforeAll(async () => {
  await cleanup();
  restoreLanguage = await pinSiteLanguage(ADMIN_URL, "en");
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
}, 60_000);

afterAll(async () => {
  await cleanup();
  await restoreLanguage?.();
  await adapter.close();
});

describe("an unparseable module template in the editor preview (#1875)", () => {
  it("a page module: flagged in missingSlots, its spot a caelo:missing comment", async () => {
    const templateId = await templateWithHeader("page", "<header>Site</header>");
    const pageId = await page("page", templateId, UNCLOSED);
    const r = await preview(pageId);
    expect(unparseable(r.missingSlots)).toHaveLength(1);
    expect(unparseable(r.missingSlots)[0]).toContain("items");
    expect(r.html).toContain(`<!-- caelo:missing reason=${TEMPLATE_UNPARSEABLE} -->`);
    expect(r.html).not.toContain('class="broken"');
  }, 60_000);

  it("a layout module: flagged in missingSlots too", async () => {
    const templateId = await templateWithHeader("layout", UNCLOSED);
    const pageId = await page("layout", templateId, "<p>Body</p>");
    const r = await preview(pageId);
    expect(unparseable(r.missingSlots)).toHaveLength(1);
    expect(r.html).toContain(">Body</p>");
    expect(r.html).toContain(`<!-- caelo:missing reason=${TEMPLATE_UNPARSEABLE} -->`);
  }, 60_000);

  it("inspect_page_render names it with the next step", async () => {
    const templateId = await templateWithHeader("inspect", "<header>Site</header>");
    const pageId = await page("inspect", templateId, UNCLOSED);
    const tools = new ToolRegistry();
    tools.register(inspectPageRenderTool);
    const r = await tools.dispatch("inspect_page_render", { pageId }, AI, { adapter, registry });
    if (!r.ok) throw new Error(r.content);
    const summary = JSON.parse(r.content) as {
      slots: { missing: string[]; nextSteps?: Record<string, string> };
    };
    const marker = unparseable(summary.slots.missing)[0] as string;
    expect(marker).toBeDefined();
    expect(summary.slots.nextSteps?.[marker]).toContain("Publishing is blocked until it is fixed.");
  }, 60_000);
});
