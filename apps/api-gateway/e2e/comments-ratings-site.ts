// SPDX-License-Identifier: MPL-2.0

/**
 * Browser-E2E fixture for epic #1893: a generated page with the comments
 * section and the rating, served the way production serves it — one
 * origin, static files from the build, `/api/*` routed to the real API
 * gateway.
 *
 * Steps, in one Bun process (Playwright runs under Node and cannot):
 *
 *   1. Admin side (admin_role): activate consent-manager (ratings requires
 *      it), comments and ratings as an explicit hand-off (`testPlugins`),
 *      copy both plugins' module templates onto one published page, seed
 *      one approved comment and the page's rating as collected data, and
 *      run the real static generator: the page data is rendered into the
 *      page and the plugins' runtimes are linked as on a live build.
 *      Release the main line as a Stage plus Publish live does.
 *   2. Gateway side (public_role only, no cms_admin login, #635): the
 *      dispatch-only plugin host and `handleRequest`.
 *   3. Serve both on one port and print `READY <port> <pagePath>`.
 *
 * `GET /__e2e/waiting` answers what waits to be collected from the live
 * site (comments and votes in the outside twins, read with the admin's
 * login), so the spec can check what a visitor sent. SIGTERM restores what
 * it changed.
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
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  bootstrapDispatchOnly,
  localBuildPluginServices,
  registerGatewayOperations,
  releaseManifestDigest,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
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
  requestId: "e2e-1893-comments-ratings-site",
};
const PLUGINS = [consentPlugin, commentsPlugin, ratingsPlugin];
const PFX = `e2e1893cr-${Date.now().toString(36)}`;
const PAGE_PATH = `/${PFX}-page`;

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

interface PluginState {
  slug: string;
  status: string;
  approved_capabilities: string[] | null;
  approved_manifest_digest: string | null;
}

const before = await asSystem(ADMIN_URL, async (tx) => {
  const plugins = (await tx`
    SELECT slug, status, approved_capabilities, approved_manifest_digest FROM plugins
    WHERE slug IN ('consent-manager', 'comments', 'ratings')`) as PluginState[];
  const [site] =
    (await tx`SELECT site_language, site_base_url FROM site_defaults WHERE id = 1`) as {
      site_language: string | null;
      site_base_url: string | null;
    }[];
  if (!site?.site_language) await tx`UPDATE site_defaults SET site_language = 'en' WHERE id = 1`;
  if (!site?.site_base_url) {
    await tx`UPDATE site_defaults SET site_base_url = 'http://localhost' WHERE id = 1`;
  }
  const [settings] = (await tx`SELECT captcha_pow_target_prefix AS p FROM site_settings`) as {
    p: string;
  }[];
  return {
    plugins,
    siteLanguage: site?.site_language ?? null,
    siteBaseUrl: site?.site_base_url ?? null,
    powPrefix: settings?.p ?? "000fff",
  };
});

const ids: Record<string, string> = {};
/** The build's run: the generator records the page-data region templates under it. */
const build = { targetId: "", runId: "" };

async function restore(): Promise<void> {
  for (const [slug, table] of [
    ["comments", "comments"],
    ["ratings", "ratings"],
  ] as const) {
    const id = ids[slug];
    if (!id) continue;
    for (const url of [PUBLIC_ADMIN_URL, required("PUBLIC_STAGING_ADMIN_DATABASE_URL")])
      await asSystem(url, (tx) => tx.unsafe(`DELETE FROM plugin_${slug}.${table}`), id);
  }
  await asSystem(ADMIN_URL, async (tx) => {
    if (ids.comments) {
      await tx`SELECT set_config('caelo.plugin_id', ${ids.comments}, true)`;
      await tx.unsafe(`DELETE FROM plugin_comments.comments WHERE author_name LIKE '${PFX}%'`);
    }
    if (ids.ratings) {
      await tx`SELECT set_config('caelo.plugin_id', ${ids.ratings}, true)`;
      await tx.unsafe(
        `DELETE FROM plugin_ratings.rating_aggregates WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}%')`,
      );
    }
    if (build.runId) {
      await tx`DELETE FROM deploy_source_templates WHERE run_id = ${build.runId}::uuid`;
      await tx`DELETE FROM deploy_runs WHERE id = ${build.runId}::uuid`;
    }
    if (build.targetId) await tx`DELETE FROM deploy_targets WHERE id = ${build.targetId}::uuid`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
    for (const p of PLUGINS) {
      const prev = before.plugins.find((b) => b.slug === p.slug);
      const caps = JSON.stringify(prev?.approved_capabilities ?? null);
      await tx`UPDATE plugins SET status = ${prev?.status ?? "awaiting_activation"},
        approved_capabilities = CASE WHEN (${caps}::text)::jsonb = 'null'::jsonb THEN NULL
          ELSE ARRAY(SELECT jsonb_array_elements_text((${caps}::text)::jsonb)) END,
        approved_manifest_digest = ${prev?.approved_manifest_digest ?? null}
        WHERE slug = ${p.slug}`;
    }
    await tx`UPDATE site_defaults SET site_language = ${before.siteLanguage}, site_base_url = ${before.siteBaseUrl} WHERE id = 1`;
    await tx`UPDATE site_settings SET captcha_pow_target_prefix = ${before.powPrefix}`;
  });
}

/** The Owner activates each plugin and approves what it asks for (#1332). */
async function activate(): Promise<void> {
  for (const p of PLUGINS) {
    const manifest = manifestFromDefinition(p);
    ids[p.slug] = await asSystem(ADMIN_URL, async (tx) => {
      await tx`UPDATE plugins SET status = 'active',
        approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
          (${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
        approved_manifest_digest = ${releaseManifestDigest(manifest)}
        WHERE slug = ${p.slug}`;
      const [row] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${p.slug}`) as {
        id: string;
      }[];
      return row?.id ?? "";
    });
  }
}

async function ok<T>(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  op: string,
  input: unknown,
): Promise<T> {
  const r = await execute(registry, adapter, SYSTEM, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Steps 1 and 2; returns the build directory and the gateway's adapter. */
async function prepare(): Promise<{ buildDir: string; gatewayAdapter: DatabaseAdapter }> {
  const adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  await activate();
  const report = await bootstrap({
    infra: { adapter: adminAdapter, registry, stagingAdapter: STAGING_ADAPTER },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (report.loaded.length !== PLUGINS.length) {
    throw new Error(`the plugins did not load: ${JSON.stringify(report)}`);
  }
  await activate();

  const { templateId } = await ok<{ templateId: string }>(
    registry,
    adminAdapter,
    "templates.create",
    {
      pageType: "home",
      slug: `${PFX}-tpl`,
      displayName: `${PFX} TPL`,
      html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    },
  );
  await ok(registry, adminAdapter, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  // The AI's step: copy each plugin's template. The comment date shows as
  // ISO until core formats a declared source's date (see the plugin's README).
  const copy = async (plugin: string, template: string) =>
    (
      await ok<{ moduleId: string }>(
        registry,
        adminAdapter,
        "modules.insert_from_plugin_template",
        {
          plugin,
          template,
          displayName: `${PFX} ${plugin}`,
        },
      )
    ).moduleId;
  const commentsModule = await copy("comments", "comment-section");
  await ok(registry, adminAdapter, "modules.update", {
    moduleId: commentsModule,
    html: (commentsPlugin.moduleTemplates?.[0]?.html ?? "").replace(
      "{{submitted_at.formatted}}",
      "{{submitted_at}}",
    ),
  });
  const ratingModule = await copy("ratings", "page-rating");
  const { pageId } = await ok<{ pageId: string }>(registry, adminAdapter, "pages.build_page", {
    page: { slug: `${PFX}-page`, title: `${PFX} Recipe`, templateId, status: "published" },
    modules: [
      { blockName: "content", moduleId: ratingModule },
      { blockName: "content", moduleId: commentsModule },
    ],
  });

  // Collected data: one approved comment and the page's rating.
  await asSystem(
    ADMIN_URL,
    (tx) => tx`
      INSERT INTO plugin_comments.comments (page_id, author_name, content, status, environment)
      VALUES (${pageId}::uuid, ${`${PFX} Ada`}, 'Lovely recipe.', 'approved', 'live')`,
    ids.comments,
  );
  await asSystem(
    ADMIN_URL,
    (tx) => tx`
      INSERT INTO plugin_ratings.rating_aggregates
        (page_id, count, sum, average, average_whole, average_tenth, half_stars)
      VALUES (${pageId}::uuid, 4, 17, 425, 4, 3, 9)`,
    ids.ratings,
  );

  Object.assign(
    build,
    await asSystem(ADMIN_URL, async (tx) => {
      const [t] = (await tx`
        INSERT INTO deploy_targets (env, name, out_dir) VALUES ('staging', ${`${PFX}-target`}, '/tmp/e2e-1893')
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
            id: "00000000-0000-0000-0000-000000001893",
            name: "dev",
            env: "dev",
            outDir: "out",
            baseUrl: "http://localhost",
            robotsDefault: "noindex",
          },
          runId: build.runId,
          repoRoot: root,
          changedPageIds: [pageId],
          syncCurrent: false,
        }),
      { holder: "static-generator.build" },
    )
    .finally(() => buildAdapter.close());
  await releaseProjectionForTests(adminAdapter, STAGING_ADAPTER, undefined, "as-loaded");
  resetPluginHost();
  await adminAdapter.close();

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
  registerGatewayOperations(gatewayRegistry);
  setGatewayAdapter(gatewayAdapter);
  invalidateGatewaySettings();
  const gatewayReport = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry: gatewayRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (gatewayReport.loaded.length !== PLUGINS.length) {
    throw new Error(`the gateway did not attach the plugins: ${JSON.stringify(gatewayReport)}`);
  }
  return { buildDir: built.buildDir, gatewayAdapter };
}

const root = mkdtempSync(join(tmpdir(), "caelo-e2e-1893-cr-"));
let prepared: Awaited<ReturnType<typeof prepare>>;
try {
  prepared = await prepare();
} catch (e) {
  await restore();
  rmSync(root, { recursive: true, force: true });
  throw e;
}
const { buildDir, gatewayAdapter } = prepared;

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

/** What waits to be collected from the live site: the comments and votes visitors sent. */
async function waiting(): Promise<Response> {
  const comments = await asSystem(
    PUBLIC_ADMIN_URL,
    (tx) => tx`SELECT page_id::text AS page_id, author_name, content FROM plugin_comments.comments`,
    ids.comments,
  );
  const votes = await asSystem(
    PUBLIC_ADMIN_URL,
    (tx) => tx`SELECT page_id::text AS page_id, score FROM plugin_ratings.ratings`,
    ids.ratings,
  );
  return Response.json({ comments, votes });
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req, srv) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/__e2e/waiting") return waiting();
    if (!pathname.startsWith("/api/")) return serveStatic(pathname);
    return handleRequest(req, { peerAddress: srv.requestIP(req)?.address ?? null });
  },
});

// #1326 — plugin posts only from a live site origin the admin published.
try {
  await asSystem(ADMIN_URL, async (tx) => {
    await tx`UPDATE site_defaults SET site_base_url = ${`http://127.0.0.1:${server.port}`} WHERE id = 1`;
    // A cheap proof of work, as the other browser fixtures use.
    await tx`UPDATE site_settings SET captcha_pow_target_prefix = '00'`;
  });
  const publisher = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  await publishProjectionOnce(publisher, STAGING_ADAPTER, { comments: false }).finally(() =>
    publisher.close(),
  );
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
