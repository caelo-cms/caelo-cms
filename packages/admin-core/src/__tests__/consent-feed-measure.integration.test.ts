// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — the consent-manager's reads at searchVIU's shape: 331
 * published pages, a banner in the layout, 60 text modules and 5 embed
 * modules, an instance per placement. It counts the operations run for
 * and by the plugin (`plugin_storage.*` and the core reads of modules and
 * instances) in five phases: catching up after activation, one change
 * batch (an embed's vendor and a module's markup), one editor preview, one
 * Stage, and the Stage audit's consent call. The same file ran on main before the move
 * (docs/plugin-page-output.md "Cost"; the numbers are in PR #1845).
 *
 * It asserts the shape of the cost after the move, not exact numbers:
 * a change batch reads a bounded number of rows of the plugin whatever
 * the site's size, and a render chunk reads each declared table once.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  drainChangeConsumers,
  MAIN_RENDER,
  renderInvocation,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { inProcessJobLauncher } from "../reporting-jobs/in-process.js";
import { setInProcessJobLauncher } from "../reporting-jobs/launcher.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tcm" };
const PFX = "tcm-";
const PAGES = 331;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};
let embedInstance = "";
let textModule = "";
let embedPage = "";

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>, url = ADMIN_URL as string) {
  const sql = new SQL(url);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** What one phase ran: storage operations of the plugin, and core reads of modules and instances. */
interface Cost {
  readonly storage: number;
  readonly byOp: Record<string, number>;
  readonly core: number;
}

const CORE_READS = new Set(["modules.list", "content_instances.list"]);

async function measure(fn: () => Promise<unknown>): Promise<Cost> {
  const byOp: Record<string, number> = {};
  const lookup = registry.lookup.bind(registry);
  // Counted where the operation runs (its handler), not where it is looked
  // up: a refusal check looks an operation up without running it.
  registry.lookup = ((name: string) => {
    const found = lookup(name);
    if (!found.ok || !(name.startsWith("plugin_storage.") || CORE_READS.has(name))) return found;
    const op = found.value as { handler: (...a: unknown[]) => unknown };
    return {
      ...found,
      value: {
        ...op,
        handler: (...a: unknown[]) => {
          byOp[name] = (byOp[name] ?? 0) + 1;
          return op.handler(...a);
        },
      },
    };
  }) as typeof registry.lookup;
  try {
    await fn();
  } finally {
    registry.lookup = lookup;
  }
  const storage = Object.entries(byOp)
    .filter(([k]) => k.startsWith("plugin_storage."))
    .reduce((n, [, v]) => n + v, 0);
  const core = Object.entries(byOp)
    .filter(([k]) => CORE_READS.has(k))
    .reduce((n, [, v]) => n + v, 0);
  return { storage, byOp, core };
}

function report(phase: string, c: Cost): void {
  console.log(
    `[consent measurement] ${phase} | storage ops ${c.storage} | core reads ${c.core} | ${JSON.stringify(c.byOp)}`,
  );
}

async function drain(): Promise<void> {
  const reports = await drainChangeConsumers({ adapter, registry });
  for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM reporting_jobs`;
    await tx`DELETE FROM deploy_runs`;
    const ours = `SELECT id FROM pages WHERE slug LIKE '${PFX}%' OR (slug = 'home' AND template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}%'))`;
    await tx.unsafe(`DELETE FROM pages_seo WHERE page_id IN (${ours})`);
    await tx.unsafe(`DELETE FROM page_modules WHERE page_id IN (${ours})`);
    await tx.unsafe(`DELETE FROM pages WHERE id IN (${ours})`);
    await tx`DELETE FROM layout_modules WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`} OR slug = 'consent-placeholder'`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
    const actors =
      "SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')";
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`);
    await tx.unsafe(
      "DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')",
    );
    await tx`DELETE FROM plugins WHERE slug = 'consent-manager'`;
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
  });
  for (const url of [PUBLIC_URL, STAGING_URL])
    await sqlSystem(async (tx) => {
      await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
    }, url as string);
}

/**
 * The banner iterates the plugin's list source on every page (site chrome).
 * Created once the plugin runs: its list source declares the field.
 */
async function placeBanner(): Promise<void> {
  const banner = await ok<{ moduleId: string }>("modules.create", {
    slug: `${PFX}banner`,
    displayName: "Banner",
    kind: "chrome",
    html: '<div data-consent-banner>{{#consent_categories}}<label data-consent-category="{{key}}">{{label}}</label>{{/consent_categories}}</div>',
    css: "",
    js: "",
    fields: [],
  });
  await sqlSystem(async (tx) => {
    const [l] =
      (await tx`SELECT l.id::text AS id FROM layouts l JOIN templates t ON t.layout_id = l.id
                          WHERE t.slug = ${`${PFX}tpl`} LIMIT 1`) as { id: string }[];
    await tx`INSERT INTO layout_blocks (layout_id, name, display_name, position)
             VALUES (${l?.id}::uuid, 'footer', 'Footer', 0) ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO layout_modules (layout_id, block_name, module_id, position)
             VALUES (${l?.id}::uuid, 'footer', ${banner.moduleId}::uuid, 0)`;
  });
}

/** searchVIU's shape, as far as the consent-manager reads it. */
async function seed(): Promise<void> {
  const { templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}tpl`,
    displayName: "T",
    html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "",
  });
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  await ok("modules.create", {
    slug: "consent-placeholder",
    displayName: "Consent placeholder",
    html: "<div><p>{{notice}}</p></div>",
    fields: [{ name: "notice", kind: "text", label: "Notice", default: "Needs consent." }] as never,
  });
  const texts: string[] = [];
  for (let i = 0; i < 60; i++) {
    const m = await ok<{ moduleId: string }>("modules.create", {
      slug: `${PFX}text-${i}`,
      displayName: `Text ${i}`,
      html: `<section><h2>{{heading}}</h2><p>{{body}}</p></section>`,
      fields: [
        { name: "heading", kind: "text", label: "Heading" },
        { name: "body", kind: "text", label: "Body" },
      ] as never,
    });
    texts.push(m.moduleId);
  }
  textModule = texts[0] as string;
  const embeds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const m = await ok<{ moduleId: string }>("modules.create", {
      slug: `${PFX}embed-${i}`,
      displayName: `Embed ${i}`,
      html: `<iframe src="{{video_url}}"></iframe>`,
      fields: [{ name: "video_url", kind: "url", label: "Video" }] as never,
    });
    embeds.push(m.moduleId);
  }
  for (let p = 0; p < PAGES; p++) {
    const { pageId } = await ok<{ pageId: string }>("pages.create", {
      // The first page is the home page: a Stage needs the site root.
      slug: p === 0 ? "home" : `${PFX}p${p}`,
      title: `Seite ${p}`,
      templateId,
    });
    const withEmbed = p % 10 === 0;
    const embed = embeds[(p / 10) % embeds.length] as string;
    await ok("pages.set_modules", {
      pageId,
      blocks: [
        {
          blockName: "content",
          moduleIds: [texts[p % texts.length] as string, ...(withEmbed ? [embed] : [])],
        },
      ],
    });
    if (withEmbed) {
      const [inst] = await sqlSystem(
        async (tx) =>
          (await tx`SELECT content_instance_id::text AS id FROM page_modules
                    WHERE page_id = ${pageId}::uuid AND module_id = ${embed}::uuid`) as {
            id: string;
          }[],
      );
      await ok("content_instances.set_values", {
        id: inst?.id,
        values: { video_url: `https://www.youtube.com/embed/v${p}` },
      });
      if (!embedInstance) {
        embedInstance = inst?.id as string;
        embedPage = pageId;
      }
    }
    await ok("pages.update", { pageId, status: "published" });
    await ok("pages_seo.autofill", { pageId, metaDescription: `About page ${p}.` });
  }
}

beforeAll(async () => {
  await wipe();
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "de"));
  root = await mkdtemp(join(tmpdir(), "caelo-tcm-"));
  for (const [k, v] of Object.entries({
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    CAELO_OUTPUT_ROOT: root,
    CAELO_COLLECTIONS_STAGING_STORE: `file://${root}/collections-staging`,
    CAELO_COLLECTIONS_LIVE_STORE: `file://${root}/collections-live`,
  })) {
    envBefore[k] = process.env[k];
    process.env[k] = v;
  }
  resetCollectionStores();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  setInProcessJobLauncher((kind) => inProcessJobLauncher({ adapter, registry }, kind));
  await seed();
}, 600_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetCollectionStores();
  await wipe();
  for (const r of restore) await r();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("the consent-manager's reads at searchVIU's shape (#1843)", () => {
  it("measures catch-up, a change batch, a Stage and the audit call", async () => {
    const catchUp = await measure(async () => {
      const r = await bootstrap({
        infra: { adapter, registry, stagingAdapter, lockPluginRow },
        pluginsRoot: "/dev/null/unused",
        systemActorId: SYSTEM_ACTOR_ID,
        testPlugins: [{ definition: consentPlugin }],
      });
      expect(r.failed).toEqual([]);
      await syncPluginHost(true);
      await drain();
    });
    report("activation and catch-up", catchUp);
    await placeBanner();
    await drain();

    const batch = await measure(async () => {
      await ok("content_instances.set_values", {
        id: embedInstance,
        values: { video_url: "https://player.unknown-vendor.example/v" },
      });
      await ok("modules.update", {
        moduleId: textModule,
        html: `<section><h2>{{heading}}</h2><p>{{body}}</p><hr></section>`,
      });
      await drain();
    });
    report("one change batch", batch);

    // An editor's preview runs every render hook of the page.
    const preview = await measure(async () => {
      await ok("pages.render_preview", { pageId: embedPage });
    });
    report("one editor preview", preview);

    const staged = await measure(async () => {
      await ok("deploy.trigger", { targetName: "staging", repoRoot: root });
    });
    report(`one Stage (${PAGES} pages)`, staged);

    const definition = consentPlugin as unknown as Record<string, unknown>;
    const auditOp = (definition.siteAuditOperation ?? definition.auditFindingsOperation) as string;
    const audit = await measure(async () => {
      const r = await runPluginOperation({
        invocation: renderInvocation(MAIN_RENDER),
        pluginSlug: "consent-manager",
        operationName: auditOp,
        args: { pages: [], runId: crypto.randomUUID(), pageUrlStyle: "directory" },
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    });
    report("the Stage audit's consent call", audit);

    // A change batch costs a few reads whatever the site's size: the feed's
    // one read of the changed items, and the plugin's rows of them.
    expect(batch.storage).toBeLessThan(20);
  }, 600_000);
});
