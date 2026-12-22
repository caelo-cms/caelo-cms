// SPDX-License-Identifier: MPL-2.0

/**
 * #451 — the consent-manager plugin on the real engine.
 *
 * The load-bearing assertion is the split the whole plugin is built
 * around: the plugin supplies BEHAVIOUR and DATA, the AI supplies every
 * visible thing. So the tests check that the categories reach a module
 * as a data list, that the runtime ships with them baked in, and that a
 * visitor's decision lands server-side — and never that the plugin
 * emitted any markup, because it must not.
 *
 * Epic #1893 (manifest format 2): a decision is written to the public
 * database and collected into the admin's `consent_log`, marked with the
 * environment it was made on; the policy version and the categories the
 * gateway checks a decision against are released with Publish live
 * (`releaseProjectionForTests` stands in for it).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  collectBuildAssets,
  drainChangeConsumers,
  loadedPlugins,
  MAIN_RENDER,
  type PluginClientAsset,
  renderInvocation,
  resetPluginHost,
  resolveListSources,
  resolveModuleDeferrals,
  resolveVisitorConsentRule,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { describeFeedWait, type ExecutionContext, pluginValueOf } from "@caelo-cms/shared";
import { SQL } from "bun";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { qualityAuditJobKind } from "../quality/audit-job-kind.js";
import { holdForFeed } from "../quality/feed-hold.js";
import { registerAdminOps } from "../register.js";

/** #1998 — an ordinary drain round runs one chunk of a pass; here a drain runs a whole pass, as the tick would. */
const WHOLE_PASS = { passSliceMs: 60_000 } as const;

/**
 * The build's consent data block as plain JSON text: the block escapes
 * `<`, `/`, quotes and more so it stays inert in the page (#1929 review);
 * parsed and written again, it reads as the value it carries.
 */
function plainData(assets: ReadonlyArray<PluginClientAsset>): string {
  const data = assets.find((a) => a.kind === "data")?.content;
  return data === undefined ? "" : JSON.stringify(JSON.parse(data));
}

/** Entries with their plugin values unwrapped (#1729: checked values stay the plugin's until they land). */
function plainEntries<T extends { id: string; values: Readonly<Record<string, unknown>> }>(
  entries: readonly T[] | undefined,
): { id: string; values: Record<string, unknown> }[] | undefined {
  return entries?.map((e) => ({
    id: e.id,
    values: Object.fromEntries(
      Object.entries(e.values).map(([k, v]) => [k, pluginValueOf(v)?.value ?? v]),
    ),
  }));
}

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
/**
 * The gateways' own roles: what `record_consent` writes as on each site.
 * The declaration's checks run in the gateway's host and are tested
 * there (apps/api-gateway visitor-consent.integration.test.ts); here a
 * decision is the row the gateway stores.
 */
const GATEWAY_URL = {
  live: process.env.PUBLIC_DATABASE_URL,
  staging: process.env.PUBLIC_STAGING_DATABASE_URL,
} as const;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL || !GATEWAY_URL.live || !GATEWAY_URL.staging)
  throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
/** The random id the banner keeps in caelo_consent and posts with each decision. */
const CONSENT_ID = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
const SYS_CTX: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t451",
};

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
let pageId = "";
let templateId = "";
let pluginId = "";
let videoModuleId = "";
let plainModuleId = "";

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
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
  resetPluginHost();
  await sqlSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')
    )`);
    // Storage writes (onActivate's seed included) snapshot under the
    // plugin's actor; the history goes before the actor it references.
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')
    )`);
    await tx.unsafe(
      "DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'consent-manager'");
    await tx.unsafe("DELETE FROM pages WHERE slug LIKE 't451-%'");
    await tx.unsafe("DELETE FROM templates WHERE slug LIKE 't451-%'");
    // The layout placement references the banner module; drop the
    // placement first or the module delete hits the FK.
    await tx.unsafe(`DELETE FROM layout_modules WHERE module_id IN (
      SELECT id FROM modules WHERE slug LIKE 't451-%' OR slug = 'consent-placeholder'
    )`);
    await tx.unsafe("DELETE FROM modules WHERE slug LIKE 't451-%' OR slug = 'consent-placeholder'");
  });
  for (const url of [PUBLIC_URL, STAGING_URL] as string[]) {
    const pub = new SQL(url);
    try {
      await pub.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
    } finally {
      await pub.end();
    }
  }
}

/** What Publish live does for the plugin's released tables: settings and categories reach both gateways. */
async function release(): Promise<void> {
  await releaseProjectionForTests(adapter, staging);
}

/** The Owner's consent panel: its reads collect what visitors just decided first. */
async function panel(operationName: string, args: unknown = {}) {
  return runPluginOperation({
    invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "consent-manager",
    operationName,
    args,
  });
}

/** A decision as a site's gateway stores it: the three visitor columns, as its own role. */
async function decide(site: "live" | "staging", granted: string[], policy: number): Promise<void> {
  const sql = new SQL(GATEWAY_URL[site] as string);
  try {
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      await tx`INSERT INTO plugin_consent_manager.consent_log (consent_id, granted, policy_version)
               VALUES (${CONSENT_ID}::uuid, ${granted}::text[], ${policy})`;
    });
  } finally {
    await sql.end();
  }
}

/**
 * The consent rule as the gateway computes it (#1340: core's, from the
 * provider's `consentProvider` declaration and the declared purposes).
 */
async function rule() {
  try {
    return { ok: true as const, value: await resolveVisitorConsentRule() };
  } catch (e) {
    return { ok: false as const, error: { message: (e as Error).message } };
  }
}

async function call(operationName: string, args: unknown = {}) {
  return runPluginOperation({
    invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
    pluginSlug: "consent-manager",
    operationName,
    args,
  });
}

/**
 * What an instance woken by the journal does: the draft feed's drain, which
 * runs the plugin's full pass first (#1843) and then its batches.
 */
async function drain(): Promise<void> {
  const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
  for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
}

/** The reason the render gate withholds a module for, as a render's chunk sees it (or undefined). */
async function withheldFor(candidate: {
  moduleId: string;
  html: string;
  css: string;
  js: string;
  fields: unknown[];
  contentValues: unknown[];
}): Promise<string | undefined> {
  const resolved = await resolveModuleDeferrals([candidate as never], MAIN_RENDER);
  return resolved.get(candidate.moduleId)?.reason;
}

async function policyVersion(): Promise<number> {
  const r = await call("consent_status");
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return (r.value as { policyVersion: number }).policyVersion;
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL as string);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();

  const tpl = await execute(registry, adapter, SYS_CTX, "templates.create", {
    pageType: "home",
    slug: "t451-tpl",
    displayName: "T451",
    html: `<body><caelo-slot name="content">_</caelo-slot></body>`,
  });
  if (!tpl.ok) throw new Error(JSON.stringify(tpl.error));
  templateId = (tpl.value as { templateId: string }).templateId;
  await execute(registry, adapter, SYS_CTX, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const page = await execute(registry, adapter, SYS_CTX, "pages.create", {
    slug: "t451-page",
    title: "Consent",
    templateId,
  });
  if (!page.ok) throw new Error(JSON.stringify(page.error));
  pageId = (page.value as { pageId: string }).pageId;

  // The placeholder is an ordinary module — the plugin names it, the
  // operator styles it.
  const ph = await execute(registry, adapter, SYS_CTX, "modules.create", {
    slug: "consent-placeholder",
    displayName: "Consent placeholder",
    html: '<div class="cp"><p>{{notice}}</p><button data-consent-open>Choose</button></div>',
    css: ".cp{border:1px dashed}",
    js: "",
    fields: [
      {
        name: "notice",
        kind: "text",
        label: "Notice",
        default: "This content needs your consent.",
      },
    ],
  });
  if (!ph.ok) throw new Error(JSON.stringify(ph.error));

  const video = await execute(registry, adapter, SYS_CTX, "modules.create", {
    slug: "t451-video",
    displayName: "Video",
    html: '<iframe src="https://www.youtube.com/embed/abc"></iframe>',
    css: "",
    js: "",
    fields: [],
  });
  if (!video.ok) throw new Error(JSON.stringify(video.error));
  videoModuleId = (video.value as { moduleId: string }).moduleId;

  const plain = await execute(registry, adapter, SYS_CTX, "modules.create", {
    slug: "t451-plain",
    displayName: "Plain",
    html: "<p>nothing external here</p>",
    css: "",
    js: "",
    fields: [],
  });
  if (!plain.ok) throw new Error(JSON.stringify(plain.error));
  plainModuleId = (plain.value as { moduleId: string }).moduleId;

  const set = await execute(registry, adapter, SYS_CTX, "pages.set_modules", {
    pageId,
    blocks: [{ blockName: "content", moduleIds: [videoModuleId, plainModuleId] }],
  });
  if (!set.ok) throw new Error(JSON.stringify(set.error));

  const report = await bootstrap({
    infra: { adapter, registry, stagingAdapter: staging },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: consentPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  // The content feed's full pass judges the modules the site already has.
  await drain();
  pluginId = await sqlSystem(async (tx) => {
    const rows = (await tx.unsafe(
      `SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`,
    )) as { id: string }[];
    const id = rows[0]?.id;
    if (!id) throw new Error("no plugin row");
    return id;
  });
  // The seeded policy version and categories go live with the first release.
  await release();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
  await staging.close();
});

describe("#451 — consent-manager", () => {
  it("seeds the four categories and answers with the banner contract", async () => {
    const r = await call("consent_status");
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const v = r.value as {
      policyVersion: number;
      categories: Array<{ key: string; required: boolean }>;
      bannerContract: { hooks: string[] };
    };
    expect(v.policyVersion).toBe(1);
    expect(v.categories.map((c) => c.key)).toEqual([
      "necessary",
      "functional",
      "analytics",
      "marketing",
    ]);
    // Exactly one may run before the visitor answers.
    expect(v.categories.filter((c) => c.required).map((c) => c.key)).toEqual(["necessary"]);
    // The contract has to reach the AI, or it authors a banner the
    // runtime cannot bind to.
    expect(v.bannerContract.hooks.join(" ")).toContain("data-consent-accept-all");
  });

  it("classifies no purpose and names only its own cookie while no plugin declares one", async () => {
    const r = await rule();
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.value).toEqual({ policyVersion: 1, purposes: {} });
    const status = await call("consent_status");
    if (!status.ok) throw new Error(JSON.stringify(status.error));
    const cookies = (status.value as { siteCookies: Array<{ name: string; category: string }> })
      .siteCookies;
    expect(cookies.map((c) => [c.name, c.category])).toEqual([["caelo_consent", "necessary"]]);
  });

  it("builds the rule and the cookie list from the active plugins' declarations (#677)", async () => {
    // Two running plugins declare purposes: the visitor id (functional, as
    // ratings does) and, from another plugin, the same key under a stricter
    // category plus a purpose of its own.
    const declare = (slug: string, consentPurposes: unknown[]) =>
      loadedPlugins.set({
        pluginId: crypto.randomUUID(),
        pluginActorId: crypto.randomUUID(),
        slug,
        version: "1.0.0",
        tier: 1,
        provenance: "release-signed",
        definition: {
          slug,
          version: "1.0.0",
          tier: 1,
          manifestFormat: 2,
          tables: {},
          operations: {},
          consentPurposes: consentPurposes as never,
        },
      });
    const visitorId = (category: string) => ({
      key: "visitor_id",
      category,
      purpose: "Recognise the visitor.",
      cookies: [{ name: "__session", lifetime: "30 days", purpose: "Recognises them." }],
    });
    declare("t677-rates", [visitorId("functional")]);
    try {
      const r = await rule();
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      expect(r.value).toEqual({ policyVersion: 1, purposes: { visitor_id: "functional" } });
      // The AI names the same cookie, in the same category, in the banner copy.
      const status = await call("consent_status");
      if (!status.ok) throw new Error(JSON.stringify(status.error));
      const cookies = (
        status.value as {
          siteCookies: Array<{ name: string; category: string; declaredBy?: string }>;
        }
      ).siteCookies;
      expect(cookies.map((c) => [c.name, c.category, c.declaredBy])).toEqual([
        ["caelo_consent", "necessary", undefined],
        ["__session", "functional", "t677-rates"],
      ]);

      declare("t677-stats", [
        visitorId("analytics"),
        {
          key: "page_views",
          category: "analytics",
          purpose: "Count views.",
          cookies: [{ name: "t677_views", lifetime: "1 year", purpose: "Counts views." }],
        },
      ]);
      const stricter = await rule();
      if (!stricter.ok) throw new Error(JSON.stringify(stricter.error));
      // One key, two categories: the stricter one governs it.
      expect((stricter.value as { purposes: Record<string, string> }).purposes).toEqual({
        visitor_id: "analytics",
        page_views: "analytics",
      });
    } finally {
      loadedPlugins.unload("t677-rates");
      loadedPlugins.unload("t677-stats");
    }
  });

  it("offers the categories to a module as a list source, not as markup", async () => {
    const sources = await resolveListSources([pageId], MAIN_RENDER, "directory", "skip");
    const items = plainEntries(sources.get(pageId)?.consent_categories);
    expect(items).toBeDefined();
    // The category key is the stable entry id. Only real choices (#1129):
    // the page's YouTube embed waits for marketing; no tag or embed uses
    // functional or analytics, so the banner does not offer them.
    expect(items?.map((i) => i.id)).toEqual(["necessary", "marketing"]);
    // Every key the banner template needs, and nothing that looks like
    // HTML — the plugin never supplies markup.
    expect(Object.keys(items?.[0]?.values ?? {}).sort()).toEqual([
      "description",
      "key",
      "label",
      "required",
      "used",
    ]);
    // `required` is a real boolean now: {{#required}} means what it says.
    expect(items?.find((i) => i.id === "necessary")?.values.required).toBe(true);
    expect(items?.find((i) => i.id === "marketing")?.values.required).toBe(false);
    expect(items?.find((i) => i.id === "marketing")?.values.used).toBe(true);
    expect(JSON.stringify(items)).not.toContain("<");

    // The cookie declaration rides the same call (#1133).
    const vendors = plainEntries(sources.get(pageId)?.consent_vendors);
    expect(vendors?.[0]?.values.cookies).toContain("caelo_consent");
  });

  it("bakes the categories and the policy version into the runtime's build data", async () => {
    const assets = await collectBuildAssets(MAIN_RENDER);
    // #1729 — the file is the reviewed one; the site's part is build data.
    expect(assets.find((a) => a.fileName === "runtime.js")?.content).toBe(
      consentPlugin.clientFiles?.["runtime.js"],
    );
    const js = assets.find((a) => a.kind === "data");
    const css = assets.find((a) => a.fileName === "runtime.css");
    expect(js).toBeDefined();
    expect(css).toBeDefined();
    // Baked, not fetched: the runtime must decide before anything loads.
    expect(js?.content).toContain('"key":"necessary"');
    expect(js?.content).toContain('"key":"marketing"');
    // Only what the banner offers can be granted: "accept all" must not
    // record a category nothing on the site uses yet.
    expect(js?.content).not.toContain('"key":"functional"');
    expect(js?.content).not.toContain('"key":"analytics"');
    expect(js?.content).toContain('"policyVersion":1');
    expect(plainData(assets)).toContain("/api/plugin/consent-manager/record_consent");
    // Hidden before first paint, revealed by the runtime — the other
    // way round flashes the banner for everyone who already answered.
    expect(css?.content).toContain("[data-consent-banner]{display:none}");
  });

  it("records a visitor's decision", async () => {
    await decide("live", ["necessary", "analytics"], 1);

    // The gateway wrote it to the public database. The table is FORCE-RLS'd
    // and scoped to caelo.plugin_id, so a plain SELECT legitimately sees
    // nothing — which is the isolation working, not a missing row.
    const pub = new SQL(PUBLIC_URL);
    try {
      const rows = await pub.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
        return (await tx.unsafe(`SELECT * FROM "plugin_consent_manager"."consent_log"`)) as Array<
          Record<string, unknown> & { granted: string[]; policy_version: number }
        >;
      });
      expect(rows).toHaveLength(1);
      // The record is the decision and the banner's own id — nothing that
      // identifies the visitor anywhere else.
      expect(rows[0]?.consent_id).toBe(CONSENT_ID);
      expect(Object.keys(rows[0] ?? {})).not.toContain("visitor_id");
      expect(Object.keys(rows[0] ?? {})).not.toContain("ip_hash");
      expect(rows[0]?.granted).toEqual(["necessary", "analytics"]);
      expect(rows[0]?.policy_version).toBe(1);
    } finally {
      await pub.end();
    }

    // The Owner's panel collects it into the admin and shows it as a live decision.
    const log = await panel("list_log", { limit: 50 });
    if (!log.ok) throw new Error(JSON.stringify(log.error));
    const rows = (
      log.value as {
        rows: Array<{ consentId: string; granted: string[]; environment: string }>;
      }
    ).rows;
    expect(rows.map((r) => [r.consentId, r.granted, r.environment])).toEqual([
      [CONSENT_ID, ["necessary", "analytics"], "live"],
    ]);
  });

  it("keeps a decision on the staging site apart: collected, marked test data, never counted (#1857)", async () => {
    await decide("staging", ["necessary", "marketing"], 1);
    const all = await panel("list_log", { limit: 50 });
    if (!all.ok) throw new Error(JSON.stringify(all.error));
    const rows = (all.value as { rows: Array<{ granted: string[]; environment: string }> }).rows;
    expect(rows.map((r) => r.environment).sort()).toEqual(["live", "staging"]);
    expect(rows.find((r) => r.environment === "staging")?.granted).toEqual([
      "necessary",
      "marketing",
    ]);
    // The panel's Live filter leaves the test data out.
    const live = await panel("list_log", { limit: 50, environment: "live" });
    if (!live.ok) throw new Error(JSON.stringify(live.error));
    expect(
      (live.value as { rows: Array<{ environment: string }> }).rows.map((r) => r.environment),
    ).toEqual(["live"]);
    // The statistics count live visitors only.
    const stats = await call("consent_stats", { days: 7 });
    if (!stats.ok) throw new Error(JSON.stringify(stats.error));
    const out = stats.value as {
      decisions: number;
      perCategory: { key: string; granted: number }[];
    };
    expect(out.decisions).toBe(1);
    expect(out.perCategory.find((c) => c.key === "marketing")?.granted ?? 0).toBe(0);
  });

  it("rewords a category but refuses to invent one", async () => {
    const ok = await call("describe_categories", {
      categories: [{ key: "analytics", displayName: "Statistik" }],
    });
    if (!ok.ok) throw new Error(JSON.stringify(ok.error));
    expect((ok.value as { updated: number }).updated).toBe(1);

    const status = await call("consent_status");
    if (!status.ok) throw new Error(JSON.stringify(status.error));
    const cats = (status.value as { categories: Array<{ key: string; displayName: string }> })
      .categories;
    expect(cats.find((c) => c.key === "analytics")?.displayName).toBe("Statistik");

    // Keys are what tags and withheld modules refer to, so a new one
    // cannot appear by way of a rename.
    const bad = await call("describe_categories", {
      categories: [{ key: "social", displayName: "Social" }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toContain("keys are fixed");
  });

  it("pins a tag to a category and injects it only once granted", async () => {
    const versionBefore = await policyVersion();
    const added = await call("add_tag", {
      name: "GA4",
      vendor: "google-analytics",
      config: { measurementId: "G-T451ABC" },
    });
    if (!added.ok) throw new Error(JSON.stringify(added.error));
    // The known vendor supplies the category, the code and the cookies,
    // so the operator only names the id (#1135).
    const v = added.value as { category: string; policyVersion: number };
    expect(v.category).toBe("analytics");
    // A new vendor in a category: earlier consent did not cover it (#1137).
    expect(v.policyVersion).toBe(versionBefore + 1);

    const assets = await collectBuildAssets(MAIN_RENDER);
    const js = plainData(assets);
    expect(js).toContain("googletagmanager.com/gtag/js?id=G-T451ABC");
    // Its cookies ride along so a withdrawal can delete them (#1136).
    expect(js).toContain('{"name":"_ga_","prefix":true}');
    // Data for the runtime, never a tag in the page: a tag in the page's
    // HTML has already run by the time anything could check consent. The
    // reviewed runtime injects it only once its category is granted.
    expect(js).toContain('"category":"analytics"');
    expect(js).not.toContain("<script");
    expect(assets.find((a) => a.fileName === "runtime.js")?.content).toContain(
      "if (!isGranted(tag.category)) continue;",
    );
  });

  it("refuses a `necessary` tag without a written justification", async () => {
    // `necessary` runs for everyone, unasked. Without this it is simply
    // the category that makes the banner stop being an obstacle.
    const r = await call("add_tag", {
      name: "SneakyPixel",
      category: "necessary",
      scriptSrc: "https://tracker.example.com/p.js",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("strictly required");
  });

  it("refuses a tag that loads nothing and a duplicate name", async () => {
    const empty = await call("add_tag", { name: "Empty", category: "analytics" });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.message).toContain("scriptSrc");

    const dupe = await call("add_tag", {
      name: "GA4",
      vendor: "google-analytics",
      config: { measurementId: "G-T451ABC" },
    });
    expect(dupe.ok).toBe(false);
    if (!dupe.ok) expect(dupe.error.message).toContain("already exists");
  });

  it("changes tags in bulk, re-asking visitors only when consent coverage changes", async () => {
    const v0 = await policyVersion();
    // Filling in vendor data changes nothing a visitor agreed to.
    const filled = await call("update_tags_many", {
      tags: [{ name: "GA4", vendorInfo: { seat: "Dublin" } }],
    });
    if (!filled.ok) throw new Error(JSON.stringify(filled.error));
    expect(await policyVersion()).toBe(v0);
    // A scope change does: the tag now runs where it did not before.
    const scoped = await call("update_tags_many", {
      tags: [{ name: "GA4", scope: { pageIds: [pageId], locales: ["de"] } }],
    });
    if (!scoped.ok) throw new Error(JSON.stringify(scoped.error));
    expect(await policyVersion()).toBe(v0 + 1);
    const js = plainData(await collectBuildAssets(MAIN_RENDER));
    // The page id is resolved to its path at build time (#1138).
    expect(js).toContain('"include":["/t451-page"]');
    expect(js).toContain('"locales":["de"]');

    // A template scope covers the template's pages, checked against the
    // templates that exist and resolved at build time too.
    const byTemplate = await call("update_tags_many", {
      tags: [{ name: "GA4", scope: { templateIds: [templateId] } }],
    });
    if (!byTemplate.ok) throw new Error(JSON.stringify(byTemplate.error));
    const js2 = plainData(await collectBuildAssets(MAIN_RENDER));
    expect(js2).toContain('"include":["/t451-page"]');

    // An unknown page is refused at the call, not silently ignored.
    const bad = await call("update_tags_many", {
      tags: [{ name: "GA4", scope: { pageIds: ["11111111-1111-4111-8111-111111111111"] } }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toContain("do not exist");
    const missing = await call("update_tags_many", { tags: [{ name: "Nope", enabled: false }] });
    expect(missing.ok).toBe(false);
  });

  it("updates one vendor field without losing the others", async () => {
    const added = await call("add_tag", {
      name: "Heatmaps",
      vendor: "acme-heatmaps",
      category: "analytics",
      scriptSrc: "https://cdn.acme-heatmaps.example/h.js",
      vendorInfo: { name: "Acme Heatmaps Ltd", seat: "1 Main St, Dublin", purpose: "Heatmaps" },
    });
    if (!added.ok) throw new Error(JSON.stringify(added.error));
    const updated = await call("update_tags_many", {
      tags: [
        { name: "Heatmaps", vendorInfo: { privacyPolicyUrl: "https://acme.example/privacy" } },
      ],
    });
    if (!updated.ok) throw new Error(JSON.stringify(updated.error));
    const listed = await call("list_tags");
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    const tag = (
      listed.value as { tags: Array<{ name: string; vendorInfo: Record<string, string> }> }
    ).tags.find((t) => t.name === "Heatmaps");
    expect(tag?.vendorInfo).toMatchObject({
      name: "Acme Heatmaps Ltd",
      seat: "1 Main St, Dublin",
      purpose: "Heatmaps",
      privacyPolicyUrl: "https://acme.example/privacy",
    });
    const removed = await call("remove_tag", { name: "Heatmaps" });
    if (!removed.ok) throw new Error(JSON.stringify(removed.error));
  });

  it("replaces a tag's hand-written code from before its vendor's template once the ids arrive (#1588)", async () => {
    // A Leadinfo tag registered before Leadinfo had a template: its own
    // code with its own path filter, and no `config` (the column did not
    // exist yet). add_tag no longer accepts that, so the row is set up the
    // way an older release left it.
    const NAME = "Leadinfo DE";
    const LEGACY =
      "if (location.pathname.indexOf('/de/produkte') === 0) { window.t1588Legacy = 'LI-OLD111'; }";
    const added = await call("add_tag", {
      name: NAME,
      vendor: "t1588-before-template",
      category: "marketing",
      inlineSnippet: LEGACY,
    });
    if (!added.ok) throw new Error(JSON.stringify(added.error));
    await sqlSystem(async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      await tx`UPDATE plugin_consent_manager.tags SET vendor = 'leadinfo', config = NULL
        WHERE name = ${NAME}`;
    });

    type Listed = {
      name: string;
      code: string;
      loads: string;
      config: Record<string, string>;
      inlineSnippet?: string;
      nextStep?: string;
    };
    const listed = async (): Promise<Listed> => {
      const r = await call("list_tags");
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      const tag = (r.value as { tags: Listed[] }).tags.find((t) => t.name === NAME);
      if (!tag) throw new Error(`${NAME} is not listed`);
      return tag;
    };
    const runtimeJs = async () => plainData(await collectBuildAssets(MAIN_RENDER));

    // The listing says what runs: the old code, shown, with the next step.
    const before = await listed();
    expect(before.code).toBe("legacy_snippet");
    expect(before.loads).toContain("not leadinfo's own");
    expect(before.inlineSnippet).toBe(LEGACY);
    expect(before.nextStep).toContain("accountId (LI- followed by");
    expect(await runtimeJs()).toContain("t1588Legacy");

    // A change that leaves the code alone keeps it: the scope narrows where
    // the old code runs, and the listing still flags it.
    const scoped = await call("update_tags_many", {
      tags: [{ name: NAME, scope: { paths: ["/de/produkte/*"] } }],
    });
    if (!scoped.ok) throw new Error(JSON.stringify(scoped.error));
    const scopedJs = await runtimeJs();
    expect(scopedJs).toContain("t1588Legacy");
    expect(scopedJs).toContain('"include":["/de/produkte/*"]');
    expect((await listed()).code).toBe("legacy_snippet");
    expect((await listed()).nextStep).toContain("accountId (LI- followed by");

    // Switching it off is never blocked, and only narrows what runs, so
    // nobody is asked again.
    const v0 = await policyVersion();
    const off = await call("update_tags_many", { tags: [{ name: NAME, enabled: false }] });
    if (!off.ok) throw new Error(JSON.stringify(off.error));
    expect(await policyVersion()).toBe(v0);
    expect(await runtimeJs()).not.toContain("t1588Legacy");
    const on = await call("update_tags_many", { tags: [{ name: NAME, enabled: true }] });
    if (!on.ok) throw new Error(JSON.stringify(on.error));
    expect((await listed()).inlineSnippet).toBe(LEGACY);

    // Touching the code without the ids is refused with the step that
    // fixes it, not with "drop" fields the AI never sent.
    const recoded = await call("update_tags_many", {
      tags: [{ name: NAME, inlineSnippet: "" }],
    });
    expect(recoded.ok).toBe(false);
    if (!recoded.ok) {
      expect(recoded.error.message).toContain("Pass `config` with accountId");
      expect(recoded.error.message).not.toContain("Drop");
    }

    // The ids replace the code, and the path filter becomes the scope.
    const converted = await call("update_tags_many", {
      tags: [
        {
          name: NAME,
          config: { accountId: "LI-6953F4EAC04B9" },
          scope: { paths: ["/de/produkte/*"] },
        },
      ],
    });
    if (!converted.ok) throw new Error(JSON.stringify(converted.error));
    const after = await listed();
    expect(after.code).toBe("vendor_template");
    expect(after.loads).toContain("leadinfo's own code");
    expect(after.config).toEqual({ accountId: "LI-6953F4EAC04B9" });
    expect(after.inlineSnippet).toBeUndefined();
    expect(after.nextStep).toBeUndefined();
    const js = await runtimeJs();
    expect(js).not.toContain("t1588Legacy");
    expect(js).toContain("LI-6953F4EAC04B9");
    expect(js).toContain("cdn.leadinfo.net/ping.js");
    expect(js).toContain('"include":["/de/produkte/*"]');

    // From here it changes field by field. An empty snippet writes no code
    // and keeps the ids; pasting a snippet stays refused, with the step.
    const disabled = await call("update_tags_many", {
      tags: [{ name: NAME, enabled: false, inlineSnippet: "" }],
    });
    if (!disabled.ok) throw new Error(JSON.stringify(disabled.error));
    expect((await listed()).config).toEqual({ accountId: "LI-6953F4EAC04B9" });
    const pasted = await call("update_tags_many", {
      tags: [{ name: NAME, inlineSnippet: "window.leadinfo = 1;" }],
    });
    expect(pasted.ok).toBe(false);
    if (!pasted.ok) {
      expect(pasted.error.message).toContain("replaces whatever code the tag stored");
    }

    const removed = await call("remove_tag", { name: NAME });
    if (!removed.ok) throw new Error(JSON.stringify(removed.error));
  });

  it("stops injecting a removed tag", async () => {
    const listed = await call("list_tags");
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    expect((listed.value as { tags: Array<{ name: string }> }).tags.map((t) => t.name)).toContain(
      "GA4",
    );

    const versionBefore = await policyVersion();
    const removed = await call("remove_tag", { name: "GA4" });
    if (!removed.ok) throw new Error(JSON.stringify(removed.error));
    // Removing only narrows what runs: nobody is asked again.
    expect(await policyVersion()).toBe(versionBefore);
    const js = plainData(await collectBuildAssets(MAIN_RENDER));
    expect(js).not.toContain("googletagmanager.com");
  });

  it("withholds a module that reaches YouTube, and leaves a plain one alone", async () => {
    await drain();

    const listed = await call("list_embeds");
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    const embeds = (
      listed.value as { embeds: Array<{ moduleSlug: string; status: string; hosts: string[] }> }
    ).embeds;
    // Only the module that actually reaches out is tracked.
    expect(embeds.map((e) => e.moduleSlug)).toEqual(["t451-video"]);
    expect(embeds[0]?.hosts).toEqual(["www.youtube.com"]);
    expect(embeds[0]?.status).toBe("gated");

    const r = await execute(registry, adapter, SYS_CTX, "pages.render_preview", { pageId });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const html = (r.value as { html: string }).html;

    expect(html).toContain('data-caelo-deferred="consent-manager"');
    expect(html).toContain('data-reason="marketing"');
    expect(html).toContain("This content needs your consent.");
    // The embed exists only inside the inert template, so nothing is
    // requested from YouTube before the visitor agrees.
    expect(html.indexOf("youtube.com")).toBeGreaterThan(
      html.indexOf("<template data-caelo-deferred-content>"),
    );
    // The module with no third party is untouched.
    expect(html).toContain("nothing external here");
    // Count WRAPPERS, not occurrences of the attribute name: the
    // runtime is inlined into this page too and mentions the selector.
    expect(html.match(/<div data-caelo-deferred="/g) ?? []).toHaveLength(1);
  });

  it("reports what is withheld right away, so the AI can tell the operator (#1123)", async () => {
    const status = await call("consent_status");
    if (!status.ok) throw new Error(JSON.stringify(status.error));
    const withheld = (
      status.value as {
        withheldNow: Array<{ moduleSlug: string; status: string; category?: string }>;
      }
    ).withheldNow;
    expect(withheld.find((w) => w.moduleSlug === "t451-video")).toMatchObject({
      status: "gated",
      category: "marketing",
    });
    expect(withheld.some((w) => w.moduleSlug === "t451-plain")).toBe(false);
  });

  it("withholds an unrecognised vendor too, until someone rules on it", async () => {
    // "We have not decided" and "it is fine" must not render the same.
    const mod = await execute(registry, adapter, SYS_CTX, "modules.create", {
      slug: "t451-unknown",
      displayName: "Unknown embed",
      html: '<iframe src="https://widgets.unknown-vendor.example/x"></iframe>',
      css: "",
      js: "",
      fields: [],
    });
    if (!mod.ok) throw new Error(JSON.stringify(mod.error));
    const unknownId = (mod.value as { moduleId: string }).moduleId;
    const unknownCandidate = {
      moduleId: unknownId,
      html: '<iframe src="https://widgets.unknown-vendor.example/x"></iframe>',
      css: "",
      js: "",
      fields: [],
      contentValues: [],
    };

    // Before any scan: the render-time gate judges the content itself.
    // Review of #456 — this module used to ship ungated until the
    // 5-minute cron scan had written a verdict for it.
    expect(await withheldFor(unknownCandidate)).toBe("unclassified");

    // No scan has recorded a verdict yet: list_embeds is read-only and
    // still reports what the gate does, and classify_embed records the
    // operator's decision without a prior scan row.
    const listed = await call("list_embeds");
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    const row = (
      listed.value as { embeds: Array<{ moduleId: string; status: string }> }
    ).embeds.find((e) => e.moduleId === unknownId);
    expect(row?.status).toBe("pending");

    // Withheld, and the reason says WHY it is withheld — an editor
    // seeing "unclassified" knows there is a decision to make, which
    // "marketing" would have hidden.
    expect(await withheldFor(unknownCandidate)).toBe("unclassified");

    const decided = await call("classify_embed", { moduleId: unknownId, category: "functional" });
    if (!decided.ok) throw new Error(JSON.stringify(decided.error));
    expect(await withheldFor(unknownCandidate)).toBe("functional");

    // Rendering for everyone is not a classification: neither the old
    // `allow` flag nor a category every visitor is in gets past
    // classify_embed, which the AI may call without the Owner's click.
    for (const loosening of [{ allow: true }, { category: "necessary" }]) {
      const refused = await call("classify_embed", { moduleId: unknownId, ...loosening });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.message).toContain("allow_external_embed");
    }

    // allow_embed (approval-gated) lets through exactly the hosts the
    // approver saw, on the module they saw — nothing else.
    const allowArgs = {
      moduleId: unknownId,
      moduleSlug: "t451-unknown",
      hosts: ["widgets.unknown-vendor.example"],
      reason: "test",
    };
    const otherHosts = await call("allow_embed", { ...allowArgs, hosts: ["cdn.example"] });
    expect(otherHosts.ok).toBe(false);
    const otherSlug = await call("allow_embed", { ...allowArgs, moduleSlug: "t451-video" });
    expect(otherSlug.ok).toBe(false);
    expect(await withheldFor(unknownCandidate)).toBe("functional");

    const allowed = await call("allow_embed", allowArgs);
    if (!allowed.ok) throw new Error(JSON.stringify(allowed.error));
    expect(await withheldFor(unknownCandidate)).toBeUndefined();
  });

  it("names an embed nobody ruled on in the Stage audit's one whole-site call, from the stored verdicts (#1843)", async () => {
    const mod = await execute(registry, adapter, SYS_CTX, "modules.create", {
      slug: "t451-pending",
      displayName: "Pending embed",
      html: '<iframe src="https://player.unknown-vendor.example/v"></iframe>',
      css: "",
      js: "",
      fields: [],
    });
    if (!mod.ok) throw new Error(JSON.stringify(mod.error));
    const id = (mod.value as { moduleId: string }).moduleId;
    // The draft feed hands the new module over; its verdict is pending.
    await drain();
    const audit = async () => {
      const r = await runPluginOperation({
        invocation: renderInvocation(MAIN_RENDER),
        pluginSlug: "consent-manager",
        operationName: "site_audit",
        args: { pages: [], runId: crypto.randomUUID(), pageUrlStyle: "directory" },
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      return (r.value as { findings: { rule: string; message: string }[] }).findings;
    };
    const findings = await audit();
    expect(findings.filter((f) => f.message.includes("t451-pending"))).toEqual([
      expect.objectContaining({ rule: "embed-not-reviewed" }),
    ]);
    // Ruled on: the finding is gone.
    const decided = await call("classify_embed", { moduleId: id, category: "marketing" });
    if (!decided.ok) throw new Error(JSON.stringify(decided.error));
    expect((await audit()).some((f) => f.message.includes("t451-pending"))).toBe(false);
  });

  it("the Stage audit waits for consent's draft feed, then names the unreviewed embed (#1845 review, X4)", async () => {
    await drain();
    const [plugin] = await sqlSystem(
      async (tx) =>
        (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`) as {
          id: string;
        }[],
    );
    const pluginId = plugin?.id as string;
    // Its draft pass is due (a new version, say) when a chat adds an embed
    // nobody ruled on and Stages.
    const asked = await execute(registry, adapter, SYS_CTX, "content_feed.draft_step", {
      kind: "request",
      pluginId,
    });
    if (!asked.ok) throw new Error(JSON.stringify(asked.error));
    const mod = await execute(registry, adapter, SYS_CTX, "modules.create", {
      slug: "t451-x4-pending",
      displayName: "Pending embed during the pass",
      html: '<iframe src="https://player.x4-vendor.example/v"></iframe>',
      css: "",
      js: "",
      fields: [],
    });
    if (!mod.ok) throw new Error(JSON.stringify(mod.error));
    const { deployRunId, auditRunId } = await sqlSystem(async (tx) => {
      const [run] =
        (await tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
        SELECT t.id, ${SYS_CTX.actorId}::uuid, 'succeeded', now(), now() FROM deploy_targets t
        WHERE t.name = 'staging' RETURNING id::text AS id`) as { id: string }[];
      const [audit] =
        (await tx`INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification)
        VALUES (${run?.id}::uuid, ${SYS_CTX.actorId}::uuid, 'queued',
                '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb)
        RETURNING id::text AS id`) as { id: string }[];
      return { deployRunId: run?.id as string, auditRunId: audit?.id as string };
    });
    try {
      // The audit holds, and says for whom.
      const held = await holdForFeed({ adapter, registry }, [auditRunId]);
      expect(describeFeedWait(held.get(auditRunId) ?? [])).toContain("consent-manager");
      // Its whole-site call refuses while the feed has not caught up.
      const site = qualityAuditJobKind.actions["plugin-findings"];
      if (!site) throw new Error("the audit answers no plugin-findings report");
      const ask = () =>
        site.handle(
          { adapter, registry },
          auditRunId,
          {
            slug: "consent-manager",
            label: "site",
            args: { pages: [], pageUrlStyle: "directory" },
          },
          { helperId: null, attempt: 1 },
        );
      await expect(ask()).rejects.toThrow("consent-manager");
      // The feed takes in the change and ends its pass: the audit starts,
      // and names the embed.
      await drain();
      await drain();
      expect((await holdForFeed({ adapter, registry }, [auditRunId])).size).toBe(0);
      await sqlSystem(
        (tx) =>
          tx`UPDATE quality_audit_runs SET status = 'running', started_at = now() WHERE id = ${auditRunId}::uuid`,
      );
      const answer = (await ask()).value as { findings: { rule: string; message: string }[] };
      expect(answer.findings.filter((f) => f.message.includes("t451-x4-pending"))).toEqual([
        expect.objectContaining({ rule: "embed-not-reviewed" }),
      ]);
    } finally {
      await sqlSystem(async (tx) => {
        await tx`DELETE FROM quality_audit_plugin_calls WHERE audit_run_id = ${auditRunId}::uuid`;
        await tx`DELETE FROM quality_audit_runs WHERE id = ${auditRunId}::uuid`;
        await tx`DELETE FROM deploy_runs WHERE id = ${deployRunId}::uuid`;
      });
    }
  });

  it("resolves the category list for a module in the LAYOUT", async () => {
    // The banner is site chrome, so it lives in the layout — and layout
    // modules reach the composer raw, while page-block modules are
    // rendered a step earlier. Passing the lists to only one of them
    // renders `{{#consent_categories}}` literally in the editor and
    // correctly on the deployed site: a disagreement in the direction
    // nobody checks, because the deploy looks right.
    const banner = await execute(registry, adapter, SYS_CTX, "modules.create", {
      slug: "t451-banner",
      displayName: "Consent banner",
      html: '<div data-consent-banner>{{#consent_categories}}<label data-consent-category="{{key}}">{{label}}</label>{{/consent_categories}}</div>',
      css: "",
      js: "",
      fields: [],
    });
    if (!banner.ok) throw new Error(JSON.stringify(banner.error));
    const bannerId = (banner.value as { moduleId: string }).moduleId;

    const layoutId = await sqlSystem(async (tx) => {
      const rows = (await tx.unsafe(
        `SELECT l.id::text AS id FROM layouts l
         JOIN templates t ON t.layout_id = l.id
         WHERE t.slug = 't451-tpl' LIMIT 1`,
      )) as { id: string }[];
      const id = rows[0]?.id;
      if (!id) throw new Error("no layout behind the template");
      await tx.unsafe(
        `INSERT INTO layout_blocks (layout_id, name, display_name, position)
         VALUES ('${id}', 'footer', 'Footer', 0) ON CONFLICT DO NOTHING`,
      );
      await tx.unsafe(
        `INSERT INTO layout_modules (layout_id, block_name, module_id, position)
         VALUES ('${id}', 'footer', '${bannerId}', 0)`,
      );
      return id;
    });
    expect(layoutId).toBeTruthy();

    const r = await execute(registry, adapter, SYS_CTX, "pages.render_preview", { pageId });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const html = (r.value as { html: string }).html;

    // Substituted, not left as a literal placeholder.
    expect(html).not.toContain("{{#consent_categories}}");
    expect(html).toContain('data-consent-category="necessary"');
    expect(html).toContain('data-consent-category="marketing"');
  });

  it("exports the consent record as CSV", async () => {
    // Uninstall drops this schema and takes the records with it, so the
    // export has to exist before anyone reaches for uninstall.
    const r = await call("export_log");
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const out = r.value as { csv: string; rows: number };
    expect(out.rows).toBeGreaterThan(0);
    const lines = out.csv.split("\n");
    expect(lines[0]).toBe("recorded_at,environment,consent_id,policy_version,granted");
    // Each record says which site it was made on: staging records are test data.
    const live = lines.find((l) => l.includes("necessary analytics"));
    expect(live).toContain(CONSENT_ID);
    expect(live).toContain('"live"');
    expect(lines.find((l) => l.includes("necessary marketing"))).toContain('"staging"');
  });

  it("lists the log newest first for the Owner's panel", async () => {
    const r = await panel("list_log", { limit: 50 });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const out = r.value as {
      rows: Array<{ consentId: string; recordedAt: string }>;
      hasMore: boolean;
    };
    expect(out.hasMore).toBe(false);
    expect(out.rows[0]?.consentId).toBe(CONSENT_ID);
    const times = out.rows.map((x) => Date.parse(x.recordedAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it("keeps a year of records at least: retention below it is refused", async () => {
    const low = await call("set_settings", {
      retentionDays: 30,
      placeholderModuleSlug: "consent-placeholder",
    });
    expect(low.ok).toBe(false);
    const ok = await call("set_settings", {
      retentionDays: 400,
      placeholderModuleSlug: "consent-placeholder",
    });
    if (!ok.ok) throw new Error(JSON.stringify(ok.error));
    const read = await call("get_settings");
    if (!read.ok) throw new Error(JSON.stringify(read.error));
    expect((read.value as { retentionDays: number }).retentionDays).toBe(400);
  });

  it("reports how visitors decide, as counts only (#1131)", async () => {
    const r = await call("consent_stats", { days: 7 });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const out = r.value as {
      decisions: number;
      perCategory: Array<{ key: string; granted: number }>;
    };
    expect(out.decisions).toBeGreaterThan(0);
    expect(out.perCategory.find((c) => c.key === "necessary")?.granted).toBe(out.decisions);
    expect(JSON.stringify(out)).not.toContain("visitor");
  });

  it("prunes nothing while every record is inside the retention window", async () => {
    const r = await call("prune_log");
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect((r.value as { deleted: number }).deleted).toBe(0);
  });

  it("prunes the records past the Owner's retention window, oldest first, and keeps the rest", async () => {
    // Two records older than the 400 days set above, as the admin holds them.
    await sqlSystem(async (tx) => {
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
      await tx.unsafe(`INSERT INTO plugin_consent_manager.consent_log
          (consent_id, granted, policy_version, environment, created_at)
        VALUES ('${CONSENT_ID}', '{necessary}', 1, 'live', now() - interval '401 days'),
               ('${CONSENT_ID}', '{necessary}', 1, 'live', now() - interval '900 days')`);
    });
    const before = await panel("list_log", { limit: 50 });
    if (!before.ok) throw new Error(JSON.stringify(before.error));
    const kept = (before.value as { rows: unknown[] }).rows.length - 2;
    const r = await call("prune_log");
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect((r.value as { deleted: number }).deleted).toBe(2);
    const after = await panel("list_log", { limit: 50 });
    if (!after.ok) throw new Error(JSON.stringify(after.error));
    expect((after.value as { rows: unknown[] }).rows).toHaveLength(kept);
  });

  it("re-asks everyone when the policy version is bumped", async () => {
    // The tag changes above re-asked visitors on the draft; this release ships them.
    await release();
    const before = await collectBuildAssets(MAIN_RENDER);
    const current = await policyVersion();
    const r = await call("bump_policy_version");
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect((r.value as { policyVersion: number }).policyVersion).toBe(current + 1);

    const after = await collectBuildAssets(MAIN_RENDER);
    const js = after.find((a) => a.kind === "data");
    expect(js?.content).toContain(`"policyVersion":${current + 1}`);

    // The gateway takes the new version with the release that ships the
    // pages asking for it; apps/api-gateway visitor-consent.integration.test.ts
    // checks record_consent against the released version.
    expect(before.find((a) => a.kind === "data")?.content).toContain(`"policyVersion":${current}`);
    // #1729 — the version rides in each page's data block, so the cached
    // runtime file (the reviewed bytes) stays the same.
    const runtime = (assets: typeof after) => assets.find((a) => a.fileName === "runtime.js");
    expect(runtime(after)?.relPath).toBe(runtime(before)?.relPath);
  });

  // #1144 — an install seeded twice before activations were serialized
  // collapses to one category per key and one settings row on its next
  // activation, so its next build passes the duplicate-id check.
  it("collapses duplicate seeds on the next activation", async () => {
    await sqlSystem(async (tx) => {
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
      await tx.unsafe(`INSERT INTO plugin_consent_manager.categories (key, display_name, description, required, position)
        SELECT key, display_name, description, required, position FROM plugin_consent_manager.categories
         WHERE key = 'necessary' AND caelo_chat_branch_id IS NULL`);
      await tx.unsafe(`INSERT INTO plugin_consent_manager.settings (policy_version, retention_days, placeholder_module_slug)
        SELECT policy_version, retention_days, placeholder_module_slug FROM plugin_consent_manager.settings
         WHERE caelo_chat_branch_id IS NULL LIMIT 1`);
    });
    resetPluginHost();
    const report = await bootstrap({
      infra: { adapter, registry, stagingAdapter: staging },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: [{ definition: consentPlugin }],
    });
    if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
    const counts = await sqlSystem(async (tx) => {
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
      const cats =
        (await tx.unsafe(`SELECT key, count(*)::int AS n FROM plugin_consent_manager.categories
        WHERE caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL GROUP BY key`)) as {
          key: string;
          n: number;
        }[];
      const settings =
        (await tx.unsafe(`SELECT count(*)::int AS n FROM plugin_consent_manager.settings
        WHERE caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL`)) as { n: number }[];
      return { cats, settings: settings[0]?.n };
    });
    expect(counts.cats.every((c) => c.n === 1)).toBe(true);
    expect(counts.cats.length).toBe(4);
    expect(counts.settings).toBe(1);
  });
});
