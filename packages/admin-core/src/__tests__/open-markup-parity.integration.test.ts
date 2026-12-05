// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D1 / D2 — the editor preview and a Stage's build refuse exactly the
 * same plugin values, and what the build keeps stands where a browser reads
 * plain content: real Postgres, the real Deno sandbox, a runtime-installed
 * plugin that gives every placement of every page (layout chrome before the
 * body, page modules, a footer after it) a value of its own.
 *
 * - A part that ends outside content refuses the values after it and keeps
 *   those before it, its own included (`<p>{{body}}</p><textarea>`, the
 *   case the #1929 review found the preview refusing and the build keeping).
 * - A module nested in a placement that ends outside content refuses the
 *   placement's own values too.
 * - A core value that breaks the markup around it is reported by both.
 * - The built page, read whole with parse5 (scripting on and off), holds
 *   every kept value in plain content and no refused one; a second build,
 *   answered from the stored check verdicts, writes the same bytes.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap, localBuildPluginServices, resetPluginHost } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { generateSite, pageOutputPath, storeVerdicts } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";
import { externalPluginFlow, FLOW_SYSTEM } from "./_external-plugin-flow.js";

let adapter: DatabaseAdapter;
let buildAdapter: DatabaseAdapter;
let pluginsRoot: string;
let siteRoot: string;
const registry = new OperationRegistry();
const SLUG = "parity-probe";
const PFX = "t1875par";
const flow = externalPluginFlow({ adapter: () => adapter, registry, prefix: PFX, schemas: [] });

const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {},
  operations: ["variants"],
  hasContentVariants: true,
  requestedCapabilities: ["content_variants"],
  capabilityReasons: { content_variants: "A value of its own for every placement" },
};
// Every placement of every page gets a paragraph naming its page and place
// (its other values, a nested module's reference among them, stay).
const source = `export default {slug:"${SLUG}",version:"1.0.0",tier:2,
  contentVariantsOperation: "variants",
  operations:{
    variants: async (ctx, { pages }) => {
      const resolutions = {};
      for (const page of pages) {
        const own = {};
        for (const p of page.placements) {
          if (!p.fields.some((f) => f.name === "body")) continue;
          own[p.key] = { values: { ...p.values, body: "<p>PV-" + page.pageId.slice(0, 8) + "-" + p.key.replaceAll(":", "-") + "</p>" } };
        }
        resolutions[page.pageId] = own;
      }
      return { resolutions };
    },
  }};`;

const body = [{ name: "body", kind: "richtext", label: "Body" }];
let templateId = "";
let settingsBefore: { site_base_url: string | null; site_language: string | null } | null = null;
const pages: Record<string, string> = {};

/** A page of `modules` (content block, in order), published. */
async function page(slug: string, modules: unknown[]): Promise<string> {
  const { pageId } = (await flow.call("pages.build_page", {
    page: { slug: `${PFX}-${slug}`, title: slug, templateId, pageType: "home" },
    modules,
  })) as { pageId: string };
  await flow.call("pages.set_status_many", { pageIds: [pageId], status: "published" });
  return pageId;
}

const placed = (
  name: string,
  html: string,
  values: Record<string, unknown> = { body: "<em>core</em>" },
) => ({
  blockName: "content",
  displayName: `${PFX} ${name}`,
  description: "A module of the parity test.",
  kind: "content",
  html,
  fields: body,
  content: { source: "inline", values },
});

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  buildAdapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  registerAdminOps(registry);
  await flow.dropRows();
  pluginsRoot = await mkdtemp(join(tmpdir(), "caelo-parity-plugins-"));
  siteRoot = await mkdtemp(join(tmpdir(), "caelo-parity-site-"));
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: FLOW_SYSTEM.actorId,
  });
  await flow.install(manifest, source);

  const { layoutId } = (await flow.call("layouts.create", {
    slug: `${PFX}-layout`,
    displayName: `${PFX} layout`,
    html: '<body><header><caelo-slot name="chrome"></caelo-slot></header><main><caelo-slot name="content"></caelo-slot></main><footer><caelo-slot name="footer"></caelo-slot></footer></body>',
    css: "",
    blocks: [
      { name: "chrome", displayName: "Chrome", position: 0 },
      { name: "content", displayName: "Content", position: 1 },
      { name: "footer", displayName: "Footer", position: 2 },
    ],
  })) as { layoutId: string };
  for (const block of ["chrome", "footer"]) {
    const { moduleId } = (await flow.call("modules.create", {
      slug: `${PFX}-${block}`,
      displayName: `${PFX} ${block}`,
      description: "Chrome of the parity test.",
      html: `<div class="${block}">{{body}}</div>`,
      css: "",
      fields: [{ ...body[0], default: "<p>chrome</p>" }],
    })) as { moduleId: string };
    await flow.call("layout_modules.set", { layoutId, blockName: block, moduleIds: [moduleId] });
  }
  templateId = (
    (await flow.call("templates.create", {
      pageType: "home",
      slug: `${PFX}-tpl`,
      displayName: `${PFX} template`,
      html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
      css: "",
      layoutId,
    })) as { templateId: string }
  ).templateId;
  await flow.call("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });

  pages.closed = await page("closed", [
    placed("a", '<div class="a">{{body}}</div>'),
    placed("b", '<div class="b">{{body}}</div>'),
  ]);
  // The #1929 review's case: the module's own value stands before its <textarea>.
  pages.open = await page("open", [
    placed("c", '<div class="c">{{body}}</div>'),
    placed("open", '<div class="o">{{body}}</div><textarea>'),
    placed("d", '<div class="d">{{body}}</div>'),
  ]);
  pages.script = await page("script", [
    placed("s", '<div class="s">{{body}}</div><script>var a="'),
  ]);
  pages.nested = await page("nested", [
    {
      ref: "kid",
      displayName: `${PFX} kid`,
      description: "Leaves a noscript open.",
      kind: "content",
      html: "<noscript>",
      fields: [],
      content: { source: "inline", values: {} },
    },
    {
      blockName: "content",
      displayName: `${PFX} parent`,
      description: "Nests the open module.",
      kind: "content",
      html: '<div class="p">{{>child}}{{body}}</div>',
      fields: [{ name: "child", kind: "module", label: "Child" }, ...body],
      content: { source: "inline", values: { child: { $ref: "kid" }, body: "<em>core</em>" } },
    },
  ]);
  // A core field the probe leaves alone (it answers `body` fields only).
  pages.breaking = await page("breaking", [
    {
      ...placed("x", '<div class="x">{{note}}</div>', { note: "<em>core</em>" }),
      fields: [{ name: "note", kind: "richtext", label: "Note" }],
    },
  ]);
  // A value stored before the write check refused such values (#1748).
  const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
  await sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    const before =
      (await tx`SELECT site_base_url, site_language FROM site_defaults WHERE id = 1`) as {
        site_base_url: string | null;
        site_language: string | null;
      }[];
    settingsBefore = before[0] ?? null;
    await tx`UPDATE site_defaults SET site_base_url = 'https://parity.example', site_language = 'en' WHERE id = 1`;
    await tx`UPDATE content_instances SET values = jsonb_build_object('note', '<p>a <!-- b</p>')
             WHERE id IN (SELECT content_instance_id FROM page_modules WHERE page_id = ${pages.breaking}::uuid)`;
  });
  await sql.end();
  await flow.call("pages.set_home_page", { pageId: pages.closed });
}, 240_000);

afterAll(async () => {
  resetPluginHost();
  if (settingsBefore) {
    const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`UPDATE site_defaults SET site_base_url = ${settingsBefore?.site_base_url ?? null}, site_language = ${settingsBefore?.site_language ?? null} WHERE id = 1`;
    });
    await sql.end();
  }
  await flow.dropRows();
  await rm(pluginsRoot, { recursive: true, force: true });
  await rm(siteRoot, { recursive: true, force: true });
  await adapter.close();
  await buildAdapter.close();
});

/** The refusals and core-value problems among `markers`, sorted. */
const decisions = (markers: readonly string[]): string[] =>
  [
    ...new Set(
      markers.filter(
        (m) => m.startsWith("plugin-value-refused:") || m.startsWith("value-breaks-markup:"),
      ),
    ),
  ].sort();

/** The PV markers a page holds in plain HTML element content, read whole as a browser reads it. */
function inContent(html: string): { readonly plain: Set<string>; readonly elsewhere: Set<string> } {
  const plain = new Set<string>();
  const elsewhere = new Set<string>();
  const RAW = new Set([
    "noscript",
    "textarea",
    "script",
    "style",
    "title",
    "xmp",
    "iframe",
    "noembed",
    "noframes",
    "plaintext",
    "select",
    "template",
    "option",
  ]);
  for (const scripting of [true, false]) {
    const walk = (node: DefaultTreeAdapterTypes.Node, ok: boolean): void => {
      const text =
        node.nodeName === "#text"
          ? (node as DefaultTreeAdapterTypes.TextNode).value
          : node.nodeName === "#comment"
            ? (node as DefaultTreeAdapterTypes.CommentNode).data
            : null;
      if (text !== null) {
        for (const m of text.matchAll(/PV-[0-9a-f]{8}-[a-z]+-[a-z]+-\d+/g)) {
          const parent = node.parentNode as DefaultTreeAdapterTypes.Element | null;
          if (ok && node.nodeName === "#text" && parent?.tagName === "p") plain.add(m[0]);
          else elsewhere.add(m[0]);
        }
        return;
      }
      const el = node as DefaultTreeAdapterTypes.Element;
      const html5 = !el.namespaceURI || el.namespaceURI === "http://www.w3.org/1999/xhtml";
      const here = ok && html5 && !(el.tagName && RAW.has(el.tagName));
      const kids =
        "content" in el && el.content
          ? el.content.childNodes
          : ((el as unknown as { childNodes?: DefaultTreeAdapterTypes.Node[] }).childNodes ?? []);
      for (const k of kids) walk(k, here);
    };
    walk(parse(html, { scriptingEnabled: scripting }), true);
  }
  for (const m of elsewhere) plain.delete(m);
  return { plain, elsewhere };
}

/**
 * A Stage's build as the generator runs it: its own connection (the
 * generator is a process of its own, and the admin answers its plugin calls
 * outside any transaction), then the verdicts in a short transaction.
 */
async function build(runId: string) {
  const result = await buildAdapter.withAdminTransaction(FLOW_SYSTEM, (tx) =>
    generateSite({
      publishAt: "2026-12-01T00:00:00.000Z",
      tx,
      plugins: localBuildPluginServices,
      target: {
        id: "00000000-0000-0000-0000-0000000000b9",
        name: "staging",
        env: "staging",
        outDir: "out",
        baseUrl: "https://parity.example",
        robotsDefault: "noindex",
      },
      runId,
      repoRoot: siteRoot,
      retainBuilds: 5,
    }),
  );
  await storeVerdicts((fn) => buildAdapter.withAdminTransaction(FLOW_SYSTEM, fn), result.verdicts);
  return result;
}

const pathOf = async (pageId: string): Promise<string> =>
  ((await flow.call("pages.get", { pageId })) as { page: { currentPath: string } }).page
    .currentPath;

describe("#1875 D1/D2: preview and build refuse the same plugin values", () => {
  it("refuses exactly the same values, keeps the ones before an open part, and the build reads clean", async () => {
    const first = await build(`${PFX}-1`);
    const second = await build(`${PFX}-2`);
    for (const [name, pageId] of Object.entries(pages)) {
      const preview = await flow.preview(pageId);
      const built = decisions(
        first.renderFailures.filter((f) => f.pageId === pageId).map((f) => f.reason),
      );
      expect({ name, decisions: decisions(preview.missingSlots) }).toEqual({
        name,
        decisions: built,
      });
      const file = join(
        siteRoot,
        "out",
        "builds",
        `${PFX}-1`,
        pageOutputPath(await pathOf(pageId)),
      );
      const html = readFileSync(file, "utf8");
      const again = readFileSync(
        join(siteRoot, "out", "builds", `${PFX}-2`, pageOutputPath(await pathOf(pageId))),
        "utf8",
      );
      expect(again).toBe(html);
      const read = inContent(html);
      // Every value the build kept stands in plain content; a refused one stays raw.
      expect({ name, elsewhere: [...read.elsewhere] }).toEqual({ name, elsewhere: [] });
      const id8 = pageId.slice(0, 8);
      const kept = (key: string) => read.plain.has(`PV-${id8}-${key}`);
      if (name === "closed") {
        expect(built).toEqual([]);
        expect(
          ["layout-chrome-0", "page-content-0", "page-content-1", "layout-footer-0"].every(kept),
        ).toBe(true);
      }
      if (name === "open") {
        // Before the <textarea>: the chrome, the first module and the open module's own value.
        expect(["layout-chrome-0", "page-content-0", "page-content-1"].every(kept)).toBe(true);
        // After it: refused for the open markup.
        expect(built.some((m) => m.includes(".page:content:2/body:context-open-markup"))).toBe(
          true,
        );
        expect(built.some((m) => m.includes(".layout:footer:0/body:context-open-markup"))).toBe(
          true,
        );
        expect(kept("page-content-2") || kept("layout-footer-0")).toBe(false);
      }
      if (name === "nested") {
        // The module nested in the placement leaves a <noscript> open: its own value goes too.
        expect(kept("layout-chrome-0")).toBe(true);
        expect(built.some((m) => m.includes(".page:content:0/body:context-open-markup"))).toBe(
          true,
        );
      }
      if (name === "breaking") {
        expect(built.some((m) => m.startsWith("value-breaks-markup:note:"))).toBe(true);
      }
    }
    expect(second.renderFailures.map((f) => f.reason).sort()).toEqual(
      first.renderFailures.map((f) => f.reason).sort(),
    );
  }, 240_000);
});
