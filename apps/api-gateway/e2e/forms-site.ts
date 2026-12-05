// SPDX-License-Identifier: MPL-2.0

/**
 * Browser-E2E fixture for #1829: a generated page with a form, served the
 * way production serves it — one origin, static files from the build,
 * `/api/*` routed to the real API gateway.
 *
 * Steps, in one Bun process (Playwright runs under Node and cannot):
 *
 *   1. Admin side (admin_role): activate the forms plugin as an explicit
 *      hand-off (`testPlugins`), write the form module the way the
 *      forms-setup skill teaches, register its fields with `save_forms`,
 *      put it on one published page and run the real static generator —
 *      the plugin's runtime is linked exactly as on a live build. The build
 *      renders every page of the site (#1812); see consent-site.ts. Release
 *      the main line as a Stage plus Publish live does, so the gateway
 *      knows the form's fields.
 *   2. Gateway side (public_role only, no cms_admin login, #635): the
 *      dispatch-only plugin host and `handleRequest`.
 *   3. Serve both on one port and print `READY <port> <pagePath>`.
 *
 * `GET /__e2e/submissions` answers what waits to be collected (cms_public,
 * read with the admin's login), so the spec can check what a visitor sent.
 * SIGTERM restores what it changed: the plugin's previous status, the
 * site language and base URL, the seeded page and module.
 *
 * Env: ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL, PUBLIC_DATABASE_URL,
 * PUBLIC_STAGING_ADMIN_DATABASE_URL.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import {
  publishProjectionOnce,
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  bootstrap,
  bootstrapDispatchOnly,
  localBuildPluginServices,
  releaseManifestDigest,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { manifestFromDefinition } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { generateSite } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { trustedProxyHopsFromEnv } from "../src/client-ip.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "../src/server.js";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const STAGING_ADAPTER = stagingPublicAdapter(required("PUBLIC_STAGING_ADMIN_DATABASE_URL"));
const ADMIN_URL = required("ADMIN_DATABASE_URL");
const PUBLIC_ADMIN_URL = required("PUBLIC_ADMIN_DATABASE_URL");
// Refuse to start without the topology, as the gateway itself does.
trustedProxyHopsFromEnv(process.env);
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "e2e-1829-forms-site",
};
const SLUG = formsPlugin.slug;
const PFX = `e2e1829-${Date.now().toString(36)}`;
const PAGE_PATH = `/${PFX}-page`;

/**
 * The form as the forms-setup skill teaches it, worded literally here (the
 * site texts are the skill's concern, not the runtime's).
 */
const FORM_HTML = `<section class="enquiry">
  <h2>Ask us</h2>
  <form data-caelo-form="enquiry" data-page-id="{{page.id}}" hidden>
    <label>Name <input name="name" required autocomplete="name"></label>
    <label>Email <input type="email" name="email" required autocomplete="email"></label>
    <label>Topic <select name="enquiry_type" required data-form-prefill="type">
      <option value="">Please choose</option>
      <option value="sales">Sales</option>
      <option value="support">Support</option>
    </select></label>
    <label><input type="checkbox" name="privacy" required> I agree to the privacy policy</label>
    <label>Message <textarea name="message" required rows="5"></textarea></label>
    <button type="submit">Send</button>
    <p data-form-status role="status" aria-live="polite"><span data-form-busy hidden>Sending your message…</span><span data-form-sent hidden>Thanks, we will answer soon.</span><span data-form-error hidden>Sending failed, please try again.</span></p>
  </form>
</section>`;

async function asSystem<T>(url: string, fn: (tx: SQL) => Promise<T>, plugin?: string): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (plugin) await tx`SELECT set_config('caelo.plugin_id', ${plugin}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

const before = await asSystem(ADMIN_URL, async (tx) => {
  const [plugin] = (await tx`
    SELECT status, approved_capabilities, approved_manifest_digest FROM plugins WHERE slug = ${SLUG}`) as {
    status: string;
    approved_capabilities: string[] | null;
    approved_manifest_digest: string | null;
  }[];
  const [site] =
    (await tx`SELECT site_language, site_base_url FROM site_defaults WHERE id = 1`) as {
      site_language: string | null;
      site_base_url: string | null;
    }[];
  // A build needs both (<html lang>, canonical origin).
  if (!site?.site_language) await tx`UPDATE site_defaults SET site_language = 'en' WHERE id = 1`;
  if (!site?.site_base_url) {
    await tx`UPDATE site_defaults SET site_base_url = 'http://localhost' WHERE id = 1`;
  }
  const [settings] = (await tx`SELECT captcha_pow_target_prefix AS p FROM site_settings`) as {
    p: string;
  }[];
  return {
    plugin: plugin ?? null,
    siteLanguage: site?.site_language ?? null,
    siteBaseUrl: site?.site_base_url ?? null,
    powPrefix: settings?.p ?? "000fff",
  };
});

let pluginId = "";

/**
 * The build's run. The generator records the page-data region templates of
 * every page it builds under its run (a whole-site build includes the pages
 * other specs left), so the build needs a real `deploy_runs` row, as every
 * build has; deleting the run deletes what it recorded.
 */
const build = { targetId: "", runId: "" };

async function restore(): Promise<void> {
  if (pluginId) {
    await asSystem(
      PUBLIC_ADMIN_URL,
      async (tx) => {
        await tx.unsafe("DELETE FROM plugin_forms.form_submissions");
      },
      pluginId,
    );
  }
  await asSystem(ADMIN_URL, async (tx) => {
    if (build.runId) await tx`DELETE FROM deploy_runs WHERE id = ${build.runId}::uuid`;
    if (build.targetId) await tx`DELETE FROM deploy_targets WHERE id = ${build.targetId}::uuid`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
    if (pluginId) {
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      await tx.unsafe("DELETE FROM plugin_forms.forms WHERE slug = 'enquiry'");
    }
    const approved = JSON.stringify(before.plugin?.approved_capabilities ?? null);
    await tx`UPDATE plugins SET status = ${before.plugin?.status ?? "awaiting_activation"},
      approved_capabilities = CASE WHEN (${approved}::text)::jsonb = 'null'::jsonb THEN NULL
        ELSE ARRAY(SELECT jsonb_array_elements_text((${approved}::text)::jsonb)) END,
      approved_manifest_digest = ${before.plugin?.approved_manifest_digest ?? null}
      WHERE slug = ${SLUG}`;
    await tx`UPDATE site_defaults SET site_language = ${before.siteLanguage}, site_base_url = ${before.siteBaseUrl} WHERE id = 1`;
    await tx`UPDATE site_settings SET captcha_pow_target_prefix = ${before.powPrefix}`;
  });
}

/** Steps 1 and 2; returns the build directory and the gateway's adapter. */
async function prepare(): Promise<{ buildDir: string; gatewayAdapter: DatabaseAdapter }> {
  // --- 1. Admin side: plugin, form, page, build. ---
  const adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  const adminRegistry = new OperationRegistry();
  registerAdminOps(adminRegistry);
  // The Owner activates this build and approves what it asks for (#1332).
  // An existing row keeps its status on load (discovery never promotes), so
  // switch it on first; a row the load creates gets the same after it.
  const manifest = manifestFromDefinition(formsPlugin);
  const activate = () =>
    asSystem(ADMIN_URL, async (tx) => {
      await tx`UPDATE plugins SET status = 'active',
        approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
          (${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
        approved_manifest_digest = ${releaseManifestDigest(manifest)}
        WHERE slug = ${SLUG}`;
      const [row] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as {
        id: string;
      }[];
      return row?.id ?? "";
    });
  await activate();
  const adminReport = await bootstrap({
    infra: { adapter: adminAdapter, registry: adminRegistry, stagingAdapter: STAGING_ADAPTER },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: [{ definition: formsPlugin }],
  });
  if (adminReport.loaded.length !== 1) {
    throw new Error(`forms did not load: ${JSON.stringify(adminReport)}`);
  }
  pluginId = await activate();

  // The AI's steps: the form module, then its fields registered.
  const created = await execute(adminRegistry, adminAdapter, SYSTEM, "modules.create", {
    slug: `${PFX}-enquiry-form`,
    displayName: `${PFX} Enquiry form`,
    description: "The enquiry form visitors send.",
    kind: "cta",
    html: FORM_HTML,
  });
  if (!created.ok) throw new Error(`module: ${JSON.stringify(created.error)}`);
  const moduleId = (created.value as { moduleId: string }).moduleId;
  const saved = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM.actorId },
    pluginSlug: SLUG,
    operationName: "save_forms",
    args: { moduleIds: [moduleId] },
  });
  if (!saved.ok) throw new Error(`save_forms: ${saved.error.message}`);

  const tpl = await execute(adminRegistry, adminAdapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  if (!tpl.ok) throw new Error(`template: ${JSON.stringify(tpl.error)}`);
  const templateId = (tpl.value as { templateId: string }).templateId;
  const blocks = await execute(adminRegistry, adminAdapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  if (!blocks.ok) throw new Error(`template blocks: ${JSON.stringify(blocks.error)}`);
  const page = await execute(adminRegistry, adminAdapter, SYSTEM, "pages.build_page", {
    page: { slug: `${PFX}-page`, title: `${PFX} Enquiry`, templateId, status: "published" },
    modules: [{ blockName: "content", moduleId }],
  });
  if (!page.ok) throw new Error(`page: ${JSON.stringify(page.error)}`);

  // The build on a pool of its own, as in production (consent-site.ts).
  Object.assign(
    build,
    await asSystem(ADMIN_URL, async (tx) => {
      const [t] = (await tx`
        INSERT INTO deploy_targets (env, name, out_dir) VALUES ('staging', ${`${PFX}-target`}, '/tmp/e2e-1829')
        RETURNING id::text AS id`) as { id: string }[];
      const [r] = (await tx`
        INSERT INTO deploy_runs (target_id, actor_id, status, started_at)
        VALUES (${t?.id}::uuid, ${SYSTEM.actorId}::uuid, 'running', now())
        RETURNING id::text AS id`) as { id: string }[];
      return { targetId: t?.id ?? "", runId: r?.id ?? "" };
    }),
  );
  const buildAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  const built = await buildAdapter
    .withAdminTransaction(
      SYSTEM,
      (tx) =>
        generateSite({
          publishAt: new Date().toISOString(),
          tx,
          plugins: localBuildPluginServices,
          target: {
            id: "00000000-0000-0000-0000-000000001829",
            name: "dev",
            env: "dev",
            outDir: "out",
            baseUrl: "http://localhost",
            robotsDefault: "noindex",
          },
          runId: build.runId,
          repoRoot: root,
          syncCurrent: false,
        }),
      { holder: "static-generator.build" },
    )
    .finally(() => buildAdapter.close());
  // What the whole-site build cost, for the Playwright job's log (#1812).
  console.error(
    `[forms-site] built ${built.pageCount} page(s), ${built.fileCount} file(s) in ${built.durationMs} ms`,
  );
  // A Stage plus Publish live: the plugin registry and the form's fields
  // reach the gateway. `as-loaded`, as a Stage freezes.
  await releaseProjectionForTests(adminAdapter, STAGING_ADAPTER, undefined, "as-loaded");
  resetPluginHost();
  await adminAdapter.close();

  // --- 2. Gateway side: production identity (no cms_admin login, #635). ---
  const urls = gatewayDatabaseUrls({
    PUBLIC_DATABASE_URL: required("PUBLIC_DATABASE_URL"),
    CAELO_GATEWAY_ENVIRONMENT: "live",
  });
  const gatewayAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: urls.public,
    expectedRoles: GATEWAY_DATABASE_ROLES,
  });
  await gatewayAdapter.verifyRoles();
  const gatewayRegistry = new OperationRegistry();
  setGatewayAdapter(gatewayAdapter);
  invalidateGatewaySettings();
  const gatewayReport = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry: gatewayRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: [{ definition: formsPlugin }],
  });
  if (gatewayReport.loaded.length !== 1) {
    throw new Error(`gateway did not attach forms: ${JSON.stringify(gatewayReport)}`);
  }
  return { buildDir: built.buildDir, gatewayAdapter };
}

const root = mkdtempSync(join(tmpdir(), "caelo-e2e-1829-"));
let prepared: Awaited<ReturnType<typeof prepare>>;
try {
  prepared = await prepare();
} catch (e) {
  await restore();
  rmSync(root, { recursive: true, force: true });
  throw e;
}
const { buildDir, gatewayAdapter } = prepared;

// --- 3. One origin: static build + the LB's `/api/*` → gateway rule. ---
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

async function serveStatic(pathname: string): Promise<Response> {
  const rel = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
  const file = normalize(join(buildDir, rel));
  if (!file.startsWith(buildDir + sep)) return new Response(null, { status: 404 });
  const f = Bun.file(file);
  if (!(await f.exists())) return new Response(null, { status: 404 });
  return new Response(f, {
    headers: { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" },
  });
}

/**
 * What waits to be collected from the live site: the spec reads it to see
 * what a visitor sent (the admin collects it into the inbox, epic #1893).
 */
async function submissions(): Promise<Response> {
  const rows = await asSystem(
    PUBLIC_ADMIN_URL,
    async (tx) =>
      (await tx.unsafe(
        "SELECT form_slug, page_id, data FROM plugin_forms.form_submissions ORDER BY created_at",
      )) as unknown[],
    pluginId,
  );
  return Response.json(rows);
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req, srv) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/__e2e/submissions") return submissions();
    if (!pathname.startsWith("/api/")) return serveStatic(pathname);
    return handleRequest(req, { peerAddress: srv.requestIP(req)?.address ?? null });
  },
});

// #1326 — plugin posts only from a live site origin the admin published.
try {
  await asSystem(ADMIN_URL, async (tx) => {
    await tx`UPDATE site_defaults SET site_base_url = ${`http://127.0.0.1:${server.port}`} WHERE id = 1`;
    // A cheap proof of work, as the other browser fixtures use: at the
    // production difficulty (24 bits) a CI browser took 3 to over 30 s to
    // solve it, and the test's 30 s wait for the thanks timed out.
    await tx`UPDATE site_settings SET captcha_pow_target_prefix = '00'`;
  });
  const publisher = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  await publishProjectionOnce(publisher, STAGING_ADAPTER).finally(() => publisher.close());
  invalidateGatewaySettings();
} catch (e) {
  server.stop(true);
  await gatewayAdapter.close();
  await restore();
  rmSync(root, { recursive: true, force: true });
  throw e;
}

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.stop(true);
  await gatewayAdapter.close();
  await restore();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

console.log(`READY ${server.port} ${PAGE_PATH}/`);
