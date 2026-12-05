// SPDX-License-Identifier: MPL-2.0

/**
 * #395 — the international-site URL behaviour end to end with the REAL
 * plugin on the REAL engine:
 *
 *   - activation on an existing site is a ZERO-DIFF retrofit (no
 *     Owner click needed — the propose refuses with "no URL changes");
 *   - adding `de` + linking a variant routes the move through the
 *     generic propose_url_migration with redirect fan-out;
 *   - the default locale keeps serving BARE (the "one variant without
 *     prefix" requirement) and the designated home composes to the
 *     prefix root;
 *   - localized slugs stay first-class (linkage is group_id, never
 *     slug-derived);
 *   - deactivation reverses the diff from the MATERIALIZED paths.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  collectContributions,
  decodePagePath,
  MAIN_RENDER,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { structureSourcesFromOps } from "../quality/checks/structure-sources.js";
import { registerAdminOps } from "../register.js";
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";
import { ruleView } from "./fixtures/redirects.js";
import { ensureRoleUser } from "./fixtures/role-user.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS_CTX: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t395",
};
// #589 — approvals run as a real Owner: the executors check the approver's
// role permissions, so the context needs a user row (see beforeAll).
const HUMAN_CTX: ExecutionContext = {
  ...SYS_CTX,
  actorId: "00000000-0000-0000-0000-0000003950e1",
  actorKind: "human",
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let pluginId = "";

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

/** Write into the plugin's OWN schema — its RLS policy keys on
 *  caelo.plugin_id, exactly like ctx.adminQuery does. */
async function sqlAsPlugin<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'plugin'");
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  await sqlSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
    await tx.unsafe("DELETE FROM url_migration_pending_actions");
    // #1550 — page moves and the locale-root redirect write pending changes.
    await tx.unsafe(
      `DELETE FROM pending_redirects WHERE from_path LIKE '/t395-%' OR from_path LIKE '/de/t395-%'
         OR from_path LIKE '/en/t395-%' OR from_path IN ('/de', '/en', '/home-de', '/de/home-de')
         OR actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'international-site'))`,
    );
    await tx.unsafe(
      "DELETE FROM redirects WHERE from_path LIKE '/t395-%' OR from_path LIKE '/de/t395-%' OR from_path = '/de'",
    );
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'international-site')
    )`);
    // create_variant writes through pages.duplicate, so the plugin actor
    // owns snapshots too; children cascade from site_snapshots.
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'international-site')
    )`);
    await tx.unsafe(
      "DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'international-site')",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
    await tx.unsafe(
      "UPDATE site_defaults SET home_page_id = NULL, not_found_page_id = NULL WHERE id = 1",
    );
    await tx.unsafe("DELETE FROM chat_sessions WHERE title LIKE 't395-%'");
    await tx.unsafe("DELETE FROM pages WHERE slug LIKE 't395-%'");
    await tx.unsafe("DELETE FROM templates WHERE slug LIKE 't395-%'");
    await tx.unsafe("DELETE FROM layouts WHERE slug LIKE 't395-%'");
  });
}

async function bootPlugin(): Promise<void> {
  resetPluginHost();
  const report = await bootstrap({
    // A chat's variant rows are branch writes, which take a row lock.
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  const loaded = report.loaded[0];
  if (!loaded) throw new Error("plugin did not load");
  const sql = new SQL(ADMIN_URL);
  try {
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return (await tx.unsafe(
        `SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`,
      )) as { id: string }[];
    });
    pluginId = rows[0]?.id ?? "";
  } finally {
    await sql.end();
  }
  if (!pluginId) throw new Error("no plugin row");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await ensureRoleUser(ADMIN_URL, HUMAN_CTX.actorId, "owner");
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

async function seedPage(slug: string): Promise<string> {
  const templateId = await sqlSystem(async (tx) => {
    const lay = (await tx.unsafe(
      `INSERT INTO layouts (slug, display_name, html, css) VALUES ('${slug}-lay', 'L', '<html></html>', '') RETURNING id::text AS id`,
    )) as { id: string }[];
    const tpl = (await tx.unsafe(
      `INSERT INTO templates (slug, display_name, html, css, layout_id) VALUES ('${slug}-tpl', 'T', '<main></main>', '', '${lay[0]?.id}') RETURNING id::text AS id`,
    )) as { id: string }[];
    await adoptTemplateIntoHomePageType(tx, tpl[0]?.id ?? "");
    const id = tpl[0]?.id;
    if (!id) throw new Error("seed failed");
    return id;
  });
  const created = await execute(registry, adapter, SYS_CTX, "pages.create", {
    slug,
    title: slug,
    templateId,
  });
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  return (created.value as { pageId: string }).pageId;
}

describe("#395 — international-site URL contributions on the generic engine", () => {
  it("full arc: zero-diff retrofit → add de → gated move → localized slug → home at prefix root → teardown", async () => {
    // Existing single-language site.
    const pricingId = await seedPage("t395-pricing");
    const homeId = await seedPage("t395-home");
    const setHome = await execute(registry, adapter, SYS_CTX, "pages.set_home_page", {
      pageId: homeId,
    });
    if (!setHome.ok) throw new Error(JSON.stringify(setHome.error));

    // 1. ACTIVATE — zero-diff retrofit: no locales yet ⇒ nothing moves.
    await bootPlugin();
    const retrofit = await execute(
      registry,
      adapter,
      SYS_CTX,
      "url_migrations.propose_migrate",
      {},
    );
    expect(retrofit.ok).toBe(false);
    if (!retrofit.ok) expect(JSON.stringify(retrofit.error)).toContain("no URL changes");

    // 2. Register en (default) + de (subdirectory); still zero-diff —
    // every existing page belongs to the bare default.
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('en', 'English', 'none', true)`,
      );
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('de', 'Deutsch', 'subdirectory', false)`,
      );
    });
    const stillZero = await execute(
      registry,
      adapter,
      SYS_CTX,
      "url_migrations.propose_migrate",
      {},
    );
    expect(stillZero.ok).toBe(false);

    // 3. A German variant with a LOCALIZED slug, linked by group_id.
    const preiseId = await seedPage("t395-preise");
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."page_variants" (group_id, page_id, locale_code, translation_status, label)
         VALUES (gen_random_uuid(), '${pricingId}', 'en', 'source', 'English')`,
      );
    });
    // Link both variants under ONE group id.
    const groupId = await sqlAsPlugin(async (tx) => {
      const g = (await tx.unsafe(
        `SELECT group_id::text AS group_id FROM "plugin_international_site"."page_variants" WHERE page_id = '${pricingId}'`,
      )) as { group_id: string }[];
      const id = g[0]?.group_id;
      if (!id) throw new Error("no group");
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."page_variants" (group_id, page_id, locale_code, translation_status, label)
         VALUES ('${id}', '${preiseId}', 'de', 'up_to_date', 'Deutsch')`,
      );
      return id;
    });
    expect(groupId).toBeTruthy();

    // 4. The de-variant now composes under /de/ — gated move.
    const proposed = await execute(registry, adapter, SYS_CTX, "url_migrations.propose_migrate", {
      reason: "add German",
    });
    if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
    const preview = (proposed.value as { preview: { sample: string[]; pagesMoved: number } })
      .preview;
    expect(preview.pagesMoved).toBe(1);
    expect(preview.sample[0]).toBe("/t395-preise → /de/t395-preise");
    const applied = await execute(registry, adapter, HUMAN_CTX, "url_migrations.execute_proposal", {
      proposalId: (proposed.value as { proposalId: string }).proposalId,
    });
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));

    const paths = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT slug, current_path FROM pages WHERE slug LIKE 't395-%' ORDER BY slug`,
        )) as { slug: string; current_path: string }[],
    );
    expect(paths).toEqual([
      { slug: "t395-home", current_path: "/" },
      { slug: "t395-preise", current_path: "/de/t395-preise" },
      { slug: "t395-pricing", current_path: "/t395-pricing" },
    ]);

    // 5. Decode inverts the prefix (strict: unknown codes pass through).
    expect(decodePagePath("/de/t395-preise")).toEqual({
      slug: "t395-preise",
      ancestorSlugs: [],
      annotations: { locale: "de" },
    });
    expect(decodePagePath("/fr/t395-x").annotations).toEqual({});

    // 6. The German HOME composes to the prefix root "/de", not
    //    "/de/<slug>".
    //
    //    Core designates exactly ONE home; a multilingual site has one
    //    per locale, and core cannot derive the others since it has no
    //    locale concept (epic #380). The variant group is the missing
    //    link, so the plugin annotates its locale roots and the
    //    composer honours it. A live run showed what happens without
    //    this: the AI correctly worked out the German home belongs at
    //    "/de/", reached for the only lever it had — giving the variant
    //    the sentinel slug "home" — and hit the site-wide slug
    //    uniqueness.
    const deHomeId = await seedPage("t395-startseite");
    await sqlAsPlugin(async (tx) => {
      // Grouped WITH the designated home; that grouping is the whole
      // signal. A group of its own would leave it an ordinary page.
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."page_variants" (group_id, page_id, locale_code, translation_status, label)
         VALUES (gen_random_uuid(), '${homeId}', 'en', 'source', 'English')`,
      );
      const grp = (await tx.unsafe(
        `SELECT group_id::text AS group_id FROM "plugin_international_site"."page_variants" WHERE page_id = '${homeId}'`,
      )) as { group_id: string }[];
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."page_variants" (group_id, page_id, locale_code, translation_status, label)
         VALUES ('${grp[0]?.group_id}', '${deHomeId}', 'de', 'up_to_date', 'Deutsch')`,
      );
    });
    const move2 = await execute(registry, adapter, SYS_CTX, "url_migrations.propose_migrate", {});
    if (!move2.ok) throw new Error(JSON.stringify(move2.error));
    await execute(registry, adapter, HUMAN_CTX, "url_migrations.execute_proposal", {
      proposalId: (move2.value as { proposalId: string }).proposalId,
    });

    const deHomePath = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT current_path FROM pages WHERE id = '${deHomeId}'`)) as {
          current_path: string;
        }[],
    );
    expect(deHomePath[0]?.current_path).toBe("/de");
    // The English home keeps "/" — two locale roots, two paths, so the
    // current_path uniqueness the composition rests on still holds.
    const enHomePath = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT current_path FROM pages WHERE id = '${homeId}'`)) as {
          current_path: string;
        }[],
    );
    expect(enHomePath[0]?.current_path).toBe("/");

    // 7. TEARDOWN — disable the plugin; contributions go inert; the
    // reverse diff moves everything back from the materialized paths.
    const disabled = await execute(registry, adapter, HUMAN_CTX, "plugins.disable", {
      slug: "international-site",
    });
    if (!disabled.ok) throw new Error(JSON.stringify(disabled.error));
    const back = await execute(registry, adapter, SYS_CTX, "url_migrations.propose_migrate", {
      reason: "deactivate international-site",
    });
    if (!back.ok) throw new Error(JSON.stringify(back.error));
    const backPreview = (back.value as { preview: { sample: string[] } }).preview;
    expect(backPreview.sample).toContain("/de/t395-preise → /t395-preise");
    const backApplied = await execute(
      registry,
      adapter,
      HUMAN_CTX,
      "url_migrations.execute_proposal",
      { proposalId: (back.value as { proposalId: string }).proposalId },
    );
    if (!backApplied.ok) throw new Error(JSON.stringify(backApplied.error));
    const finalPaths = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT current_path FROM pages WHERE id = '${preiseId}'`)) as {
          current_path: string;
        }[],
    );
    expect(finalPaths[0]?.current_path).toBe("/t395-preise");
    // #1550 — the migration's 301 is Staged: it goes live with the Publish
    // live that ships the moved pages.
    const redirect = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT to_path, state, origin FROM pending_redirects WHERE from_path = '/de/t395-preise'`,
        )) as { to_path: string; state: string; origin: string }[],
    );
    expect(redirect[0]).toEqual({
      to_path: "/t395-preise",
      state: "staged",
      origin: "url_migration",
    });
  });

  it("host strategy without url_host fails LOUDLY at composition", async () => {
    // Full reset — the previous arc deliberately left the plugin
    // DISABLED, and #393's persistence would keep it inert.
    await cleanup();
    await bootPlugin();
    const brokenId = await seedPage("t395-broken");
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('en', 'English', 'none', true)`,
      );
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, url_host, is_default) VALUES ('fr', 'Français', 'subdomain', NULL, false)`,
      );
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."page_variants" (group_id, page_id, locale_code, translation_status, label)
         VALUES (gen_random_uuid(), '${brokenId}', 'fr', 'up_to_date', 'Français')`,
      );
    });
    const proposed = await execute(
      registry,
      adapter,
      SYS_CTX,
      "url_migrations.propose_migrate",
      {},
    );
    expect(proposed.ok).toBe(false);
    if (!proposed.ok) {
      expect(JSON.stringify(proposed.error)).toContain("no url_host configured");
    }
  });
});

/**
 * The counterpart of the composer fix above, one layer earlier. #445
 * taught the URL composer that a variant of the home page is its
 * locale's root ("/de"), but `create_variant` still demanded a slug —
 * and for the home page there is no honest answer to give it. Slugs
 * went site-wide unique with #384, so the AI's natural expression of
 * "this is the German homepage" (reusing "home") collides with the
 * English page, and every rename it then attempts collides too. A live
 * run walked exactly that dead end.
 */
describe("create_variant — the slug the caller cannot invent", () => {
  it("mints the locale root itself and refuses a slug for it", async () => {
    await cleanup();
    const homeId = await seedPage("t395-lr-home");
    const setHome = await execute(registry, adapter, SYS_CTX, "pages.set_home_page", {
      pageId: homeId,
    });
    if (!setHome.ok) throw new Error(JSON.stringify(setHome.error));
    await bootPlugin();
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('en', 'English', 'none', true)`,
      );
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('de', 'Deutsch', 'subdirectory', false)`,
      );
    });

    // Passing one is an error rather than a silent drop: the slug would
    // have no effect on the URL, and pretending otherwise is the
    // fallback CLAUDE.md §2 forbids.
    const withSlug = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: homeId, localeCode: "de", slug: "home" },
    });
    expect(withSlug.ok).toBe(false);
    if (!withSlug.ok) {
      expect(withSlug.error.message).toContain("root of that locale");
      expect(withSlug.error.message).toContain("Omit");
    }

    const minted = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: homeId, localeCode: "de", title: "Startseite" },
    });
    if (!minted.ok) throw new Error(JSON.stringify(minted.error));
    const created = minted.value as { pageId: string; slug: string; isLocaleRoot: boolean };
    expect(created.isLocaleRoot).toBe(true);
    expect(created.slug).toBe("t395-lr-home-de");

    const path = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT current_path FROM pages WHERE id = '${created.pageId}'`)) as {
          current_path: string;
        }[],
    );
    expect(path[0]?.current_path).toBe("/de");
  });

  it("takes over a redirect rule stored with a trailing slash on a main-line variant's URL (#1447)", async () => {
    const sourceId = await seedPage("t395-rule-source");
    await sqlSystem((tx) =>
      tx.unsafe(
        `INSERT INTO redirects (from_path, to_path, status_code, created_by)
         VALUES ('/de/t395-rule/', '/t395-rule-target', 301, '${SYSTEM_ACTOR_ID}')`,
      ),
    );

    const created = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: sourceId, localeCode: "de", slug: "t395-rule" },
    });

    if (!created.ok) throw new Error(JSON.stringify(created.error));
    expect((created.value as { path: string }).path).toBe("/de/t395-rule");
    expect(created.value).not.toHaveProperty("redirectOnThisUrl");
    // #1550 — the take-over is a Staged removal of the address (both
    // spellings): the live rule keeps answering until the Publish live that
    // ships the page there.
    const left = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          "SELECT 1 FROM redirects WHERE from_path = '/de/t395-rule/'",
        )) as unknown[],
    );
    expect(left).toHaveLength(1);
    const removal = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          "SELECT to_path, state, origin FROM pending_redirects WHERE address = '/de/t395-rule'",
        )) as { to_path: string | null; state: string; origin: string }[],
    );
    expect(removal).toEqual([{ to_path: null, state: "staged", origin: "page_move" }]);
  });

  // #1517 — a variant a chat creates exists only on the chat's branch: its
  // URL is not served anywhere yet, so the live rule there must keep
  // answering. No delete, no 301 from the never-public pre-link path; the
  // result names the rule, and the Publish live that first ships the page
  // takes the URL over (deploy-promote-seo.integration.test.ts).
  it("leaves a live rule on a chat-branch variant's URL alone and names it (#1517)", async () => {
    const sourceId = await seedPage("t395-chat-source");
    const kidSource = await execute(registry, adapter, SYS_CTX, "pages.create", {
      slug: "t395-chat-kid",
      title: "t395-chat-kid",
      parentPageId: sourceId,
      pageType: "home",
    });
    if (!kidSource.ok) throw new Error(JSON.stringify(kidSource.error));
    const kidSourceId = (kidSource.value as { pageId: string }).pageId;
    await sqlSystem((tx) =>
      tx.unsafe(
        `INSERT INTO redirects (from_path, to_path, status_code, created_by)
         VALUES ('/de/t395-chat/', '/de/t395-chat-guide/', 301, '${SYSTEM_ACTOR_ID}')`,
      ),
    );
    const session = await execute(registry, adapter, HUMAN_CTX, "chat.create_session", {
      title: "t395-chat",
    });
    if (!session.ok) throw new Error(JSON.stringify(session.error));
    const { chatSessionId, chatBranchId } = session.value as {
      chatSessionId: string;
      chatBranchId: string;
    };

    // A chat call acts for a person who may write content.
    const operator = "5e1d7a3c-1517-4c1e-9a1e-0000000015a7";
    await ensureRoleUser(ADMIN_URL, operator, "owner");
    const invocation = {
      origin: "chat" as const,
      actorId: operator,
      operatorActorId: operator,
      chatBranchId,
      chatTaskId: chatSessionId,
    };
    // Everything the provider sync would push: the rows and their change log.
    const liveState = () =>
      sqlSystem(async (tx) => ({
        rows: await tx.unsafe(
          "SELECT from_path, to_path, status_code, created_at FROM redirects ORDER BY from_path",
        ),
        changes: await tx.unsafe("SELECT count(*)::int AS n FROM redirect_changes"),
      }));
    const before = await liveState();

    const created = await runPluginOperation({
      invocation,
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: sourceId, localeCode: "de", slug: "t395-chat" },
    });
    // The child's variant joins the locale under the new parent: a move from
    // its pre-link path, which was never public either (the #1517 report's
    // /de/empco/detection -> /en/empco/detection 301s).
    const kid = await runPluginOperation({
      invocation,
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: kidSourceId, localeCode: "de", slug: "t395-chat-kid" },
    });
    if (!kid.ok) throw new Error(JSON.stringify(kid.error));
    expect((kid.value as { path: string }).path).toBe("/de/t395-chat/t395-chat-kid");
    expect(await liveState()).toEqual(before);

    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const value = created.value as { pageId: string; path: string; redirectOnThisUrl?: string };
    expect(value.path).toBe("/de/t395-chat");
    expect(value.redirectOnThisUrl).toContain("/de/t395-chat/ -> /de/t395-chat-guide/");
    expect(value.redirectOnThisUrl).toContain("Publish live");
    const rows = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          "SELECT from_path, to_path FROM redirects WHERE from_path LIKE '/t395-chat%' OR from_path LIKE '/de/t395-chat%' ORDER BY from_path",
        )) as { from_path: string; to_path: string }[],
    );
    expect(rows).toEqual([{ from_path: "/de/t395-chat/", to_path: "/de/t395-chat-guide/" }]);
    const page = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT chat_branch_id::text AS branch FROM pages WHERE id = '${value.pageId}'`,
        )) as { branch: string | null }[],
    );
    expect(page[0]?.branch).toBe(chatBranchId);
  });

  it("names a rule a variant lands on without moving: its locale has no prefix (#1447)", async () => {
    const sourceId = await seedPage("t395-rule-plain");
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('fr', 'Francais', 'none', false)`,
      );
    });
    await sqlSystem((tx) =>
      tx.unsafe(
        `INSERT INTO redirects (from_path, to_path, status_code, created_by)
         VALUES ('/t395-rule-fr', '/t395-rule-target', 301, '${SYSTEM_ACTOR_ID}')`,
      ),
    );

    const created = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: sourceId, localeCode: "fr", slug: "t395-rule-fr" },
    });

    if (!created.ok) throw new Error(JSON.stringify(created.error));
    expect((created.value as { redirectOnThisUrl?: string }).redirectOnThisUrl).toContain(
      "/t395-rule-fr -> /t395-rule-target",
    );
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `DELETE FROM "plugin_international_site"."page_variants" WHERE locale_code = 'fr'`,
      );
      await tx.unsafe(`DELETE FROM "plugin_international_site"."locales" WHERE code = 'fr'`);
    });
  });

  it("requires a slug for an ordinary page; the source's own slug works (#690)", async () => {
    const aboutId = await seedPage("t395-lr-about");

    const noSlug = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: aboutId, localeCode: "de" },
    });
    expect(noSlug.ok).toBe(false);
    if (!noSlug.ok) expect(noSlug.error.message).toContain("the slug IS its URL segment");

    // URLs must differ, slugs need not: the source's own slug lands at
    // /de/<slug> (the copy is made provisionally, then renamed once the
    // prefix applies — the never-live provisional URL gets no redirect).
    const same = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: aboutId, localeCode: "de", slug: "t395-lr-about" },
    });
    if (!same.ok) throw new Error(JSON.stringify(same.error));
    const sameId = (same.value as { pageId: string }).pageId;
    const rows = (await sqlSystem((tx) =>
      tx.unsafe(`SELECT slug, current_path FROM pages WHERE id = '${sameId}'`),
    )) as { slug: string; current_path: string }[];
    expect(rows[0]).toEqual({ slug: "t395-lr-about", current_path: "/de/t395-lr-about" });
    // The provisional URL was never public: nothing redirects from it, live
    // or pending (#1550).
    const redirects = (await sqlSystem((tx) =>
      tx.unsafe(`SELECT from_path FROM redirects WHERE to_path LIKE '/de/t395-lr-about%'
                 UNION ALL
                 SELECT from_path FROM pending_redirects WHERE to_path LIKE '/de/t395-lr-about%'`),
    )) as { from_path: string }[];
    expect(redirects).toEqual([]);
  });

  it("places a nested page's variant under the parent's same-locale counterpart (#690)", async () => {
    const sectionId = await seedPage("t395-lr-sec");
    const tpl = (await sqlSystem((tx) =>
      tx.unsafe(`SELECT template_id::text AS id FROM pages WHERE id = '${sectionId}'`),
    )) as { id: string }[];
    const child = await execute(registry, adapter, SYS_CTX, "pages.create", {
      slug: "t395-lr-teams",
      title: "Teams",
      templateId: tpl[0]?.id,
      parentPageId: sectionId,
    });
    if (!child.ok) throw new Error(JSON.stringify(child.error));
    const childId = (child.value as { pageId: string }).pageId;
    const op = (args: Record<string, unknown>) =>
      runPluginOperation({
        invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
        pluginSlug: "international-site",
        operationName: "create_variant",
        args,
      });

    // A nested page cannot become a locale's home (the root has no parent).
    const homeRow = (await sqlSystem((tx) =>
      tx.unsafe("SELECT home_page_id::text AS id FROM site_defaults WHERE id = 1"),
    )) as { id: string | null }[];
    const homeId = homeRow[0]?.id;
    if (!homeId) throw new Error("the first test designates a home page");
    const asLocaleHome = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "link_page_variants",
      args: { groupPageId: homeId, pageId: childId, localeCode: "de" },
    });
    expect(asLocaleHome.ok).toBe(false);
    if (!asLocaleHome.ok) expect(asLocaleHome.error.message).toContain("top level");

    const tooEarly = await op({ sourcePageId: childId, localeCode: "de", slug: "t395-lr-teams" });
    expect(tooEarly.ok).toBe(false);
    if (!tooEarly.ok) {
      expect(tooEarly.error.message).toContain("no de counterpart yet");
      expect(tooEarly.error.message).toContain(sectionId);
    }

    const sec = await op({ sourcePageId: sectionId, localeCode: "de", slug: "t395-lr-sektion" });
    if (!sec.ok) throw new Error(JSON.stringify(sec.error));
    const teams = await op({ sourcePageId: childId, localeCode: "de", slug: "t395-lr-teams" });
    if (!teams.ok) throw new Error(JSON.stringify(teams.error));
    const teamsId = (teams.value as { pageId: string }).pageId;
    const rows = (await sqlSystem((tx) =>
      tx.unsafe(`SELECT current_path FROM pages WHERE id = '${teamsId}'`),
    )) as { current_path: string }[];
    expect(rows[0]?.current_path).toBe("/de/t395-lr-sektion/t395-lr-teams");
  });

  // The live e2e failure (15 reports): a site whose home is the page
  // with the magic slug `home` and NO site_defaults designation. Core
  // serves it at "/", the operator says "Startseite", and the AI omits
  // the slug exactly as the tool description prescribes for the home —
  // but the plugin asked the designation alone and refused with "this
  // page is not the site home". Home is core's verdict (rootPageId).
  it("treats the magic-slug home (no designation) as the home: no slug, locale root /de", async () => {
    await cleanup();
    const anyId = await seedPage("t395-mh-any");
    const tpl = (await sqlSystem((tx) =>
      tx.unsafe(`SELECT template_id::text AS id FROM pages WHERE id = '${anyId}'`),
    )) as { id: string }[];
    const created = await execute(registry, adapter, SYS_CTX, "pages.create", {
      slug: "home",
      title: "Home",
      templateId: tpl[0]?.id,
    });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const homeId = (created.value as { pageId: string }).pageId;
    let variantId: string | null = null;
    try {
      const defaults = await execute(registry, adapter, SYS_CTX, "site_defaults.get", {});
      if (!defaults.ok) throw new Error(JSON.stringify(defaults.error));
      expect(
        (defaults.value as { defaults: { homePageId: string | null; rootPageId: string | null } })
          .defaults,
      ).toMatchObject({ homePageId: null, rootPageId: homeId });

      await bootPlugin();
      await sqlAsPlugin(async (tx) => {
        await tx.unsafe(
          `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('en', 'English', 'none', true)`,
        );
        await tx.unsafe(
          `INSERT INTO "plugin_international_site"."locales" (code, display_name, url_strategy, is_default) VALUES ('de', 'Deutsch', 'subdirectory', false)`,
        );
      });
      const op = (operationName: string, args: Record<string, unknown>) =>
        runPluginOperation({
          invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
          pluginSlug: "international-site",
          operationName,
          args,
        });

      // intl_status tells the AI up front which page takes no slug.
      const status = await op("intl_status", {});
      if (!status.ok) throw new Error(JSON.stringify(status.error));
      const unassigned = (
        status.value as { unassignedPages: { pageId: string; isSiteHome?: boolean }[] }
      ).unassignedPages;
      expect(unassigned.find((p) => p.pageId === homeId)?.isSiteHome).toBe(true);
      expect(unassigned.find((p) => p.pageId === anyId)?.isSiteHome).toBeUndefined();

      // The live run's exact call.
      const minted = await op("create_variant", { sourcePageId: homeId, localeCode: "de" });
      if (!minted.ok) throw new Error(minted.error.message);
      const v = minted.value as { pageId: string; isLocaleRoot: boolean };
      variantId = v.pageId;
      expect(v.isLocaleRoot).toBe(true);
      const path = (await sqlSystem((tx) =>
        tx.unsafe(`SELECT current_path FROM pages WHERE id = '${v.pageId}'`),
      )) as { current_path: string }[];
      expect(path[0]?.current_path).toBe("/de");
    } finally {
      await sqlSystem(async (tx) => {
        const ids = [homeId, variantId].filter((id): id is string => id !== null);
        await tx.unsafe(
          `DELETE FROM pending_redirects WHERE to_path = '/de' OR from_path IN ('/home-de', '/de/home-de')`,
        );
        await tx.unsafe(
          `DELETE FROM redirects WHERE to_path = '/de' OR from_path IN ('/home-de', '/de/home-de')`,
        );
        await tx.unsafe(`DELETE FROM pages WHERE id IN (${ids.map((id) => `'${id}'`).join(", ")})`);
      });
    }
  });
});

/**
 * `prefixDefaultLocale` — a de (default) + en site serving /de/<slug>
 * and /en/<slug>, with the German home answering at "/" itself (no
 * redirect hop for the bare domain) and "/de" 301ing to it. Every
 * surface that reads the materialized path (canonical, sitemap,
 * language links) inherits the shape; hreflang is asserted directly.
 */
const sys = { origin: "system" as const, actorId: "00000000-0000-0000-0000-000000000000" };

async function pluginOp<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: sys,
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.message}`);
  return r.value as T;
}

describe("prefixDefaultLocale — every locale prefixed, default home at '/'", () => {
  async function pathOf(pageId: string): Promise<string | undefined> {
    const rows = (await sqlSystem((tx) =>
      tx.unsafe(`SELECT current_path FROM pages WHERE id = '${pageId}'`),
    )) as { current_path: string }[];
    return rows[0]?.current_path;
  }

  /** #1550 — the rule at `fromPath` once its pending change is live (Staged by the plugin). */
  async function redirectTo(fromPath: string): Promise<string | undefined> {
    const rules = await ruleView(ADMIN_URL as string, fromPath);
    return rules.find((r) => r.fromPath === fromPath)?.toPath;
  }

  async function migrate(): Promise<void> {
    const proposed = await execute(
      registry,
      adapter,
      SYS_CTX,
      "url_migrations.propose_migrate",
      {},
    );
    if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
    const applied = await execute(registry, adapter, HUMAN_CTX, "url_migrations.execute_proposal", {
      proposalId: (proposed.value as { proposalId: string }).proposalId,
    });
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));
  }

  it("refuses the setting for a default locale outside the subdirectory strategy", async () => {
    await cleanup();
    await bootPlugin();
    const r = await runPluginOperation({
      invocation: sys,
      pluginSlug: "international-site",
      operationName: "set_locales",
      args: {
        locales: [
          { code: "de", displayName: "Deutsch", urlStrategy: "none", isDefault: true },
          { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
        ],
        prefixDefaultLocale: true,
      },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("subdirectory");
    // A non-boolean must not read as truthy and move every URL.
    const notBool = await runPluginOperation({
      invocation: sys,
      pluginSlug: "international-site",
      operationName: "set_locales",
      args: {
        locales: [
          { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
        ],
        prefixDefaultLocale: "false",
      },
    });
    expect(notBool.ok).toBe(false);
    if (!notBool.ok) expect(notBool.error.message).toContain("true or false");
  });

  it("composes /, /de/<slug>, /en, /en/<slug>; /de 301s to /; hreflang + x-default agree", async () => {
    await cleanup();
    const homeId = await seedPage("t395-px-startseite");
    const preiseId = await seedPage("t395-px-preise");
    const setHome = await execute(registry, adapter, SYS_CTX, "pages.set_home_page", {
      pageId: homeId,
    });
    if (!setHome.ok) throw new Error(JSON.stringify(setHome.error));
    await bootPlugin();

    // Bare default first: the setting is opt-in and off by default.
    const first = await pluginOp<{ prefixDefaultLocale: boolean }>("set_locales", {
      locales: [
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
        { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    expect(first.prefixDefaultLocale).toBe(false);
    const enHome = await pluginOp<{ pageId: string }>("create_variant", {
      sourcePageId: homeId,
      localeCode: "en",
    });
    const enPricing = await pluginOp<{ pageId: string }>("create_variant", {
      sourcePageId: preiseId,
      localeCode: "en",
      slug: "t395-px-pricing",
    });
    expect(await pathOf(preiseId)).toBe("/t395-px-preise");
    expect(await pathOf(enPricing.pageId)).toBe("/en/t395-px-pricing");

    // Opt in. An omitted flag on a later call keeps the stored value.
    const on = await pluginOp<{
      prefixDefaultLocale: boolean;
      rootRedirect: { fromPath: string; toPath: string };
      nextStep: string;
    }>("set_locales", {
      locales: [
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
        { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
      ],
      prefixDefaultLocale: true,
    });
    expect(on.prefixDefaultLocale).toBe(true);
    expect(on.rootRedirect).toEqual({ fromPath: "/de", toPath: "/" });
    expect(on.nextStep).toContain("propose_url_migration");
    const kept = await pluginOp<{ prefixDefaultLocale: boolean }>("set_locales", {
      locales: [
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
        { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    expect(kept.prefixDefaultLocale).toBe(true);
    const status = await pluginOp<{ prefixDefaultLocale: boolean }>("intl_status", {});
    expect(status.prefixDefaultLocale).toBe(true);

    // The move is the generic, separately approved URL migration.
    await migrate();
    expect(await pathOf(homeId)).toBe("/");
    expect(await pathOf(preiseId)).toBe("/de/t395-px-preise");
    expect(await pathOf(enHome.pageId)).toBe("/en");
    expect(await pathOf(enPricing.pageId)).toBe("/en/t395-px-pricing");
    expect(await redirectTo("/t395-px-preise")).toBe("/de/t395-px-preise");
    expect(await redirectTo("/de")).toBe("/");
    expect(decodePagePath("/de/t395-px-preise")).toEqual({
      slug: "t395-px-preise",
      ancestorSlugs: [],
      annotations: { locale: "de" },
    });

    for (const id of [homeId, preiseId, enHome.pageId, enPricing.pageId]) {
      const pub = await execute(registry, adapter, SYS_CTX, "pages.set_status", {
        pageId: id,
        status: "published",
      });
      if (!pub.ok) throw new Error(JSON.stringify(pub.error));
    }
    // #590 — URLs come from core's builder, which reads the stored base
    // URL; no-extension style keeps the bare-path shape asserted here.
    const base = "https://t395.example";
    const restoreBase = await pinSiteBaseUrl(ADMIN_URL, base);
    // #1729 — the plugin names the versions by page id; core builds the URLs.
    const contributions = await collectContributions([homeId, preiseId], {
      ...MAIN_RENDER,
      siteBaseUrl: base,
      pageUrlStyle: "no-extension",
    }).finally(restoreBase);
    expect(contributions.refused.size).toBe(0);
    const alternates = (pageId: string) =>
      Object.fromEntries(
        (contributions.head.get(pageId) ?? []).map((e) =>
          e.kind === "link" ? ([e.hreflang, e.href] as const) : (["meta", e.content] as const),
        ),
      );
    expect(alternates(homeId)).toEqual({
      de: `${base}/`,
      en: `${base}/en`,
      "x-default": `${base}/`,
    });
    expect(alternates(preiseId)).toEqual({
      de: `${base}/de/t395-px-preise`,
      en: `${base}/en/t395-px-pricing`,
      "x-default": `${base}/de/t395-px-preise`,
    });
    expect(contributions.sitemap.get(homeId)?.alternates).toContainEqual({
      hreflang: "x-default",
      href: `${base}/`,
    });

    // Opting out reverses the move through the same diff engine.
    await pluginOp("set_locales", {
      locales: [
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
        { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
      ],
      prefixDefaultLocale: false,
    });
    await migrate();
    expect(await pathOf(preiseId)).toBe("/t395-px-preise");
    expect(await pathOf(homeId)).toBe("/");
  });
});

describe("#1305 — the 404 page is no language version", () => {
  it("emits no hreflang or sitemap alternates on the 404 page, nor towards it", async () => {
    await cleanup();
    const homeId = await seedPage("t395-nf-start");
    const preiseId = await seedPage("t395-nf-preise");
    const notFoundId = await seedPage("t395-nf-seite-nicht-gefunden");
    const setHome = await execute(registry, adapter, SYS_CTX, "pages.set_home_page", {
      pageId: homeId,
    });
    if (!setHome.ok) throw new Error(JSON.stringify(setHome.error));
    await bootPlugin();
    await pluginOp("set_locales", {
      locales: [
        { code: "de", displayName: "Deutsch", urlStrategy: "none", isDefault: true },
        { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const enHome = await pluginOp<{ pageId: string }>("create_variant", {
      sourcePageId: homeId,
      localeCode: "en",
    });
    const enPricing = await pluginOp<{ pageId: string }>("create_variant", {
      sourcePageId: preiseId,
      localeCode: "en",
      slug: "t395-nf-pricing",
    });
    const enNotFound = await pluginOp<{ pageId: string }>("create_variant", {
      sourcePageId: notFoundId,
      localeCode: "en",
      slug: "t395-nf-page-not-found",
    });
    const ids = [homeId, preiseId, notFoundId, enHome.pageId, enPricing.pageId, enNotFound.pageId];
    for (const id of ids) {
      const pub = await execute(registry, adapter, SYS_CTX, "pages.set_status", {
        pageId: id,
        status: "published",
      });
      if (!pub.ok) throw new Error(JSON.stringify(pub.error));
    }
    const designate = await execute(registry, adapter, SYS_CTX, "pages.set_not_found_page", {
      pageId: notFoundId,
    });
    if (!designate.ok) throw new Error(JSON.stringify(designate.error));

    const base = "https://t1305.example";
    const restoreBase = await pinSiteBaseUrl(ADMIN_URL, base);
    const contributions = await collectContributions(
      [preiseId, notFoundId, enPricing.pageId, enNotFound.pageId],
      { ...MAIN_RENDER, siteBaseUrl: base, pageUrlStyle: "no-extension" },
    ).finally(restoreBase);
    expect(contributions.refused.size).toBe(0);

    // The 404 page (served as /404.html, never at its own URL) and its
    // English version are no alternates of each other.
    for (const id of [notFoundId, enNotFound.pageId]) {
      expect(contributions.head.get(id)).toBeUndefined();
      expect(contributions.sitemap.get(id)).toBeUndefined();
    }
    // Every other group keeps its full hreflang set.
    expect(
      Object.fromEntries(
        (contributions.head.get(preiseId) ?? []).map((e) =>
          e.kind === "link" ? [e.hreflang, e.href] : ["meta", e.content],
        ),
      ),
    ).toEqual({
      de: `${base}/t395-nf-preise`,
      en: `${base}/en/t395-nf-pricing`,
      "x-default": `${base}/t395-nf-preise`,
    });
    expect(contributions.sitemap.get(enPricing.pageId)?.alternates).toHaveLength(3);
  });

  it("the structure check reads the language groups from the link-resolve point", async () => {
    // Runs on the plugin and pages of the previous case.
    const rows = (await sqlSystem((tx) =>
      tx.unsafe(
        "SELECT id::text AS id, slug FROM pages WHERE slug LIKE 't395-nf-%' AND deleted_at IS NULL",
      ),
    )) as { id: string; slug: string }[];
    const idOf = (slug: string) => rows.find((r) => r.slug === slug)?.id ?? "";
    const { variantGroups } = await structureSourcesFromOps(registry, adapter, SYS_CTX).pageIndex();
    const preise = variantGroups.get(idOf("t395-nf-preise"));
    expect(preise).toBeString();
    expect(variantGroups.get(idOf("t395-nf-pricing"))).toBe(preise as string);
    const notFound = variantGroups.get(idOf("t395-nf-seite-nicht-gefunden"));
    expect(notFound).toBeString();
    expect(variantGroups.get(idOf("t395-nf-page-not-found"))).toBe(notFound as string);
    expect(notFound).not.toBe(preise as string);
  });
});
