// SPDX-License-Identifier: MPL-2.0

/**
 * Browser-E2E fixture for #677: a generated site with the consent banner,
 * served the way production serves it — one origin, static files from the
 * build, `/api/*` routed to the real API gateway.
 *
 * Steps, in one Bun process (Playwright runs under Node and cannot):
 *
 *   1. Admin side (admin_role): activate the consent-manager plugin as an
 *      explicit hand-off (`testPlugins`) — with `CONSENT_SITE_RATINGS=1`
 *      also the ratings plugin, which declares the `visitor_id` purpose
 *      (`functional`) and so is what makes the gateway store a visitor
 *      id at all — seed one published page whose
 *      module is a consent banner, and run the real static generator — the
 *      plugin's runtime is injected exactly as on a live build. A build
 *      renders every page of the site (#1812), so it builds the pages other
 *      specs left too; the browser spec runs in its own Playwright project
 *      after the others, and `MEDIA_ROOT_DIR` names the admin's media store.
 *   2. Gateway side (public_role only, no cms_admin login, #635): the
 *      dispatch-only plugin host and `handleRequest`.
 *   3. Serve both on one port and print `READY <port> <pagePath>`. With
 *      `CONSENT_SITE_FIREBASE_REWRITE=1` the `/api/*` route behaves like a
 *      Firebase Hosting rewrite (#1343): it forwards no cookie but
 *      `__session` to the gateway.
 *
 * SIGTERM restores what it changed: the plugins' previous status, the site
 * language, and the seeded page.
 *
 * Env: ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL,
 * PUBLIC_DATABASE_URL, optional CONSENT_SITE_RATINGS=1,
 * CONSENT_SITE_FIREBASE_REWRITE=1.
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
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  bootstrapDispatchOnly,
  localBuildPluginServices,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, SESSION_COOKIE_NAME } from "@caelo-cms/shared";
import { generateSite, pageOutputPath } from "@caelo-cms/static-generator";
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

/** #1329 — the admin's adapter on the staging twin of cms_public. */
const STAGING_ADAPTER = stagingPublicAdapter(required("PUBLIC_STAGING_ADMIN_DATABASE_URL"));

const ADMIN_URL = required("ADMIN_DATABASE_URL");
const PUBLIC_ADMIN_URL = required("PUBLIC_ADMIN_DATABASE_URL");
// Refuse to start without the topology, as the gateway itself does.
trustedProxyHopsFromEnv(process.env);
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "e2e-677-consent-site",
};
const WITH_RATINGS = process.env.CONSENT_SITE_RATINGS === "1";
// Consent-manager first: ratings requires it.
const PLUGINS = WITH_RATINGS ? [consentPlugin, ratingsPlugin] : [consentPlugin];
const SLUGS = PLUGINS.map((p) => p.slug);
const PFX = `e2e677-${Date.now().toString(36)}`;
const PAGE_PATH = `/${PFX}-page`;
/**
 * An analytics tag, so the banner offers analytics at all: a category
 * nothing on the site uses is not offered and cannot be granted. Inline
 * and network-free; it marks the window so the spec can see it ran.
 */
const ANALYTICS_TAG = `${PFX} stats`;

/** The banner as the AI authors one: the runtime binds to the attributes. */
const BANNER_HTML = `<section data-consent-banner aria-label="Cookie consent">
  <p>We use cookies.</p>
  <label><input type="checkbox" data-consent-category="functional"> Functional</label>
  <label><input type="checkbox" data-consent-category="analytics"> Analytics</label>
  <button type="button" data-consent-save>Save choice</button>
  <button type="button" data-consent-accept-all>Accept all</button>
  <button type="button" data-consent-reject-all>Reject all</button>
</section>
<p><a href="#" data-consent-open>Cookie settings</a></p>`;

async function asSystem<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

const before = await asSystem(async (tx) => {
  const plugins = (await tx`
    SELECT slug, status, approved_capabilities FROM plugins WHERE slug IN ${tx(SLUGS)}`) as {
    slug: string;
    status: string;
    approved_capabilities: string[] | null;
  }[];
  const [site] =
    (await tx`SELECT site_language, site_base_url FROM site_defaults WHERE id = 1`) as {
      site_language: string | null;
      site_base_url: string | null;
    }[];
  // An existing row keeps its status on load (discovery never promotes);
  // this fixture is the Owner turning them on for the test — dependency
  // first, in one transaction.
  for (const plugin of plugins) {
    // Activating approves what the manifest asks for (#1267), as
    // plugins.activate does.
    if (plugin.status !== "active") {
      await tx`UPDATE plugins SET status = 'active', approved_capabilities = ARRAY(
        SELECT jsonb_array_elements_text(manifest_json -> 'requestedCapabilities'))
        WHERE slug = ${plugin.slug}`;
    }
  }
  // A build needs both (<html lang>, canonical origin).
  if (!site?.site_language) await tx`UPDATE site_defaults SET site_language = 'en' WHERE id = 1`;
  if (!site?.site_base_url) {
    await tx`UPDATE site_defaults SET site_base_url = 'http://localhost' WHERE id = 1`;
  }
  return {
    pluginStatus: new Map(plugins.map((p) => [p.slug, p.status])),
    pluginApproved: new Map(plugins.map((p) => [p.slug, p.approved_capabilities])),
    siteLanguage: site?.site_language ?? null,
    siteBaseUrl: site?.site_base_url ?? null,
  };
});

/**
 * The build's run. The generator records the page-data region templates of
 * every page it builds under its run (ratings' summary here), so the build
 * needs a real `deploy_runs` row, as every build has; deleting the run
 * deletes what it recorded.
 */
const build = { targetId: "", runId: "" };

async function restore(): Promise<void> {
  await asSystem(async (tx) => {
    if (build.runId) await tx`DELETE FROM deploy_runs WHERE id = ${build.runId}::uuid`;
    if (build.targetId) await tx`DELETE FROM deploy_targets WHERE id = ${build.targetId}::uuid`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
    // Dependents first: ratings requires consent-manager.
    const [consent] =
      (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`) as {
        id: string;
      }[];
    if (consent) {
      await tx`SELECT set_config('caelo.plugin_id', ${consent.id}, true)`;
      await tx`DELETE FROM plugin_consent_manager.tags WHERE name = ${ANALYTICS_TAG}`;
    }
    for (const slug of [...SLUGS].reverse()) {
      const approved = JSON.stringify(before.pluginApproved.get(slug) ?? null);
      await tx`UPDATE plugins SET status = ${before.pluginStatus.get(slug) ?? "awaiting_activation"},
        approved_capabilities = CASE WHEN (${approved}::text)::jsonb = 'null'::jsonb THEN NULL
          ELSE ARRAY(SELECT jsonb_array_elements_text((${approved}::text)::jsonb)) END
        WHERE slug = ${slug}`;
    }
    await tx`UPDATE site_defaults SET site_language = ${before.siteLanguage}, site_base_url = ${before.siteBaseUrl} WHERE id = 1`;
  });
}

/** Steps 1 and 2; returns the build directory and the gateway's adapter. */
async function prepare(): Promise<{ buildDir: string; gatewayAdapter: DatabaseAdapter }> {
  // --- 1. Admin side: plugin, page, build. ---
  const adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  const adminRegistry = new OperationRegistry();
  registerAdminOps(adminRegistry);
  const adminReport = await bootstrap({
    infra: { adapter: adminAdapter, registry: adminRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (adminReport.loaded.length !== PLUGINS.length) {
    throw new Error(`${SLUGS.join(" + ")} did not load: ${JSON.stringify(adminReport)}`);
  }

  const tag = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM.actorId },
    pluginSlug: "consent-manager",
    operationName: "add_tag",
    args: {
      name: ANALYTICS_TAG,
      category: "analytics",
      inlineSnippet: "window.__caeloE2eAnalytics = true;",
    },
  });
  if (!tag.ok) throw new Error(`analytics tag: ${JSON.stringify(tag.error)}`);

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
    page: { slug: `${PFX}-page`, title: `${PFX} Consent`, templateId, status: "published" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Banner`,
        description: "The site's cookie consent banner.",
        kind: "utility",
        html: BANNER_HTML,
        fields: [],
        content: { source: "inline", values: {} },
      },
    ],
  });
  if (!page.ok) throw new Error(`page: ${JSON.stringify(page.error)}`);

  Object.assign(
    build,
    await asSystem(async (tx) => {
      const [t] = (await tx`
        INSERT INTO deploy_targets (env, name, out_dir) VALUES ('staging', ${`${PFX}-target`}, '/tmp/e2e-677')
        RETURNING id::text AS id`) as { id: string }[];
      const [r] = (await tx`
        INSERT INTO deploy_runs (target_id, actor_id, status, started_at)
        VALUES (${t?.id}::uuid, ${SYSTEM.actorId}::uuid, 'running', now())
        RETURNING id::text AS id`) as { id: string }[];
      return { targetId: t?.id ?? "", runId: r?.id ?? "" };
    }),
  );
  // The build gets an adapter (a pool) of its own, as in production: there
  // the generator subprocess holds its build transaction on its own pool
  // while the plugins answer in the admin's process on the admin's pool.
  // On one shared pool, every plugin storage read would be a nested
  // checkout of the build's transaction, which the pool guard refuses.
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
            id: "00000000-0000-0000-0000-000000000677",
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
      // Same holder as the generator CLI (pool-guard.ts long-transaction
      // allowlist, #1220).
      { holder: "static-generator.build" },
    )
    .finally(() => buildAdapter.close());
  // What the whole-site build cost, for the Playwright job's log (#1812).
  console.error(
    `[consent-site] built ${built.pageCount} page(s), ${built.fileCount} file(s) in ${built.durationMs} ms`,
  );
  // The admin publishes what the gateway serves from (#635). The plugin
  // registry is a release section (#1329): the live gateway attaches the
  // plugins of the state the live pointer names, which the admin's boot
  // froze before this fixture activated anything. So release the main line
  // as a Stage plus Publish live does. `as-loaded`, as a Stage freezes:
  // parallel specs may have activated plugins this process does not load.
  await releaseProjectionForTests(adminAdapter, STAGING_ADAPTER, undefined, "as-loaded");
  resetPluginHost();
  await adminAdapter.close();

  // --- 2. Gateway side: production identity (no cms_admin login, #635). ---
  const urls = gatewayDatabaseUrls({
    // Only the gateway's own login: it refuses an environment holding
    // admin_role credentials, which this process also has for step 1.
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
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (gatewayReport.loaded.length !== PLUGINS.length) {
    throw new Error(
      `gateway did not attach ${SLUGS.join(" + ")}: ${JSON.stringify(gatewayReport)}`,
    );
  }
  return { buildDir: built.buildDir, gatewayAdapter };
}

const root = mkdtempSync(join(tmpdir(), "caelo-e2e-677-"));
let prepared: Awaited<ReturnType<typeof prepare>>;
try {
  prepared = await prepare();
} catch (e) {
  // Leave the shared database as it was; the error is the test's failure.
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
  // Only files inside the build directory.
  if (!file.startsWith(buildDir + sep)) return new Response(null, { status: 404 });
  const f = Bun.file(file);
  if (!(await f.exists())) return new Response(null, { status: 404 });
  return new Response(f, {
    headers: { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" },
  });
}

const FIREBASE_REWRITE = process.env.CONSENT_SITE_FIREBASE_REWRITE === "1";

/**
 * What a Firebase Hosting `/api/**` rewrite does to the request: "Only the
 * specially-named `__session` cookie is permitted to pass through"
 * (docs/dev/firebase-hosting-behaviour.md, section 1). Headers pass.
 */
function asFirebaseRewrite(req: Request): Request {
  const kept = (req.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .filter((p) => p.slice(0, p.indexOf("=")).trim() === SESSION_COOKIE_NAME);
  const headers = new Headers(req.headers);
  if (kept.length > 0) headers.set("cookie", kept.join("; "));
  else headers.delete("cookie");
  return new Request(req, { headers });
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req, srv) => {
    const { pathname } = new URL(req.url);
    if (!pathname.startsWith("/api/")) return serveStatic(pathname);
    return handleRequest(FIREBASE_REWRITE ? asFirebaseRewrite(req) : req, {
      peerAddress: srv.requestIP(req)?.address ?? null,
    });
  },
});

// #1326 — the gateway takes plugin posts only from a live site origin the
// admin published. This origin is only known now that the server listens:
// make it the site's base URL (restore() puts the previous one back) and
// publish it.
try {
  await asSystem(async (tx) => {
    await tx`UPDATE site_defaults SET site_base_url = ${`http://127.0.0.1:${server.port}`} WHERE id = 1`;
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

const emitted = pageOutputPath(PAGE_PATH);
console.log(`READY ${server.port} ${PAGE_PATH}/ ${emitted}`);
