// SPDX-License-Identifier: MPL-2.0

/**
 * #400 — international-site plugin arc (mock AI, epic #380):
 *   - the gated `set_locales` call PAUSES the turn on the in-chat
 *     approval card (§11.A / Plan B): the card renders, NOTHING is
 *     written before the click, and Approve resumes the turn
 *   - the ungated `create_variant` plugin tool dispatches through the
 *     real chat-runner: the German counterpart lands under /de/ with a
 *     localized slug as a draft
 *   - published variants cross-link via hreflang (incl. x-default) in
 *     the rendered page head — the #391 contribution path end-to-end
 *
 * Since issue #442 the FixtureProvider replays scripted events through
 * a MockLanguageModelV3 under the REAL SDK multi-step loop — so a
 * plain scripted `tool-call` on the gated `set_locales` exercises the
 * genuine needsApproval pause AND the genuine post-Approve execute.
 * This is the full production approval cycle, mock model only.
 */

import { spawnSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import {
  attachTestProviderHeader,
  clearLoginRateBucket,
  clearTestProvider,
  registerTestProvider,
  runBunInline,
} from "./helpers.js";

test.beforeAll(clearLoginRateBucket);
// Both tests here own the plugin's (site-wide) locale registry.
test.describe.configure({ mode: "serial" });

const ts = Date.now();
const SRC_SLUG = `t400-pricing-${ts}`;
const DE_SLUG = `t400-preise-${ts}`;
const PROVIDER = `international-site-${ts}`;
const BASE = "http://localhost:4173";

interface SeedResult {
  pageId: string;
}

function seedSourcePage(): SeedResult {
  const raw = spawnSync(
    "bun",
    [
      "-e",
      `
      import { SQL } from "bun";
      const sql = new SQL(process.env.ADMIN_DATABASE_URL);
      let out;
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        const lay = await tx\`INSERT INTO layouts (slug, display_name, html, css)
          VALUES (\${process.env.SRC_SLUG + "-lay"}, 'L',
                  '<!doctype html><html><head><title>{{title}}</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
                  '') RETURNING id\`;
        const tpl = await tx\`INSERT INTO templates (slug, display_name, html, css, layout_id)
          VALUES (\${process.env.SRC_SLUG + "-tpl"}, 'T',
                  '<main><caelo-slot name="content">_</caelo-slot></main>',
                  '', \${lay[0].id}) RETURNING id\`;
        await tx\`UPDATE page_types SET definition = jsonb_set(definition, '{templates}', (definition->'templates') || to_jsonb(\${tpl[0].id}::text)) WHERE id = (SELECT id FROM page_types WHERE slug = 'home' AND chat_branch_id IS NULL AND deleted_at IS NULL) AND NOT (definition->'templates' ? \${tpl[0].id}::text)\`;
        await tx\`INSERT INTO layout_blocks (layout_id, name, display_name, position)
          VALUES (\${lay[0].id}, 'content', 'Content', 0)\`;
        await tx\`INSERT INTO template_blocks (template_id, name, display_name, position)
          VALUES (\${tpl[0].id}, 'content', 'Content', 0)\`;
        const pg = await tx\`INSERT INTO pages (slug, short_title, title, template_id, status, page_type_confirmed)
          VALUES (\${process.env.SRC_SLUG}, \${process.env.SRC_SLUG}, 'Pricing', \${tpl[0].id}, 'published', true)
          RETURNING id\`;
        out = { pageId: pg[0].id };
      });
      await sql.end();
      console.log(JSON.stringify(out));
      `,
    ],
    { env: { ...process.env, SRC_SLUG }, encoding: "utf8" },
  );
  if (raw.status !== 0) throw new Error(`seed failed: ${raw.stderr || raw.stdout}`);
  return JSON.parse(raw.stdout.trim().split("\n").at(-1) ?? "{}") as SeedResult;
}

test.afterEach(async () => {
  await clearTestProvider(BASE, PROVIDER);
  runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      // Plugin-schema rows are RLS-scoped to caelo.plugin_id. The
      // schema itself only exists after an Owner activated the plugin
      // (the loader provisions it then), so a run that failed before
      // the Activate click has a plugins ROW but no relations.
      const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
      const provisioned = await tx.unsafe(
        "SELECT to_regclass('plugin_international_site.page_variants') IS NOT NULL AS ok",
      );
      if (plug[0] && provisioned[0]?.ok) {
        await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
        await tx.unsafe("DELETE FROM plugin_international_site.page_variants");
        await tx.unsafe("DELETE FROM plugin_international_site.locales");
      }
      await tx\`DELETE FROM pending_redirects WHERE from_path LIKE \${"/" + process.env.SRC + "%"} OR from_path LIKE \${"/de/" + process.env.SRC + "%"}\`;
      await tx\`DELETE FROM redirects WHERE from_path LIKE \${"/" + process.env.SRC + "%"} OR from_path LIKE \${"/de/" + process.env.SRC + "%"}\`;
      await tx\`DELETE FROM pages WHERE slug LIKE \${process.env.SRC + "%"} OR slug LIKE \${process.env.DE + "%"}\`;
      await tx\`DELETE FROM templates WHERE slug LIKE \${process.env.SRC + "%"}\`;
      await tx\`DELETE FROM layouts WHERE slug LIKE \${process.env.SRC + "%"}\`;
    });
    await sql.end();
    `,
    { SRC: SRC_SLUG, DE: DE_SLUG },
  );
});

test("gated set_locales pauses for the in-chat click; create_variant lands /de/; published variants cross-link via hreflang", async ({
  context,
  page,
  request,
}) => {
  const seed = seedSourcePage();

  await registerTestProvider(BASE, PROVIDER, [
    // Turn 1 — the gated locale change: a plain tool-call; the SDK
    // derives the approval pause from the tool's approvalMode.
    [
      {
        kind: "tool-call",
        id: "tu_locales",
        name: "set_locales",
        arguments: {
          locales: [
            { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
            { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
          ],
        },
      },
      { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      { kind: "done", stopReason: "tool_use" },
    ],
    // Resume after Approve.
    [
      { kind: "text-delta", text: "Locale change approved." },
      { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      { kind: "done", stopReason: "end_turn" },
    ],
    // Turn 2 — the ungated variant mint dispatches for real.
    [
      {
        kind: "tool-call",
        id: "tu_variant",
        name: "create_variant",
        arguments: {
          sourcePageId: seed.pageId,
          localeCode: "de",
          slug: DE_SLUG,
          title: "Preise",
        },
      },
      { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      { kind: "done", stopReason: "tool_use" },
    ],
    [
      { kind: "text-delta", text: "The /de/ pricing draft is ready." },
      { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      { kind: "done", stopReason: "end_turn" },
    ],
  ]);
  await attachTestProviderHeader(context, PROVIDER);

  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/edit", { timeout: 15_000 });

  // The plugin is installed but NOT running until an Owner activates
  // it — its tools are absent from the catalogue, so the scripted
  // `set_locales` call below would have nothing to dispatch to. This
  // click is the same one a real install makes, and it exercises
  // activate → loader → tool registration for real.
  await page.goto("/settings/plugins");
  const activate = page.getByTestId("activate-international-site");
  if ((await activate.count()) > 0) {
    await activate.click();
    await expect(page.getByTestId("activate-international-site")).toHaveCount(0, {
      timeout: 30_000,
    });
  }

  await page.goto("/content/chat");
  await page.getByRole("button", { name: /\+ new chat/i }).click();
  await expect(page).toHaveURL(/\/content\/chat\/[0-9a-f-]+$/, { timeout: 15_000 });
  await page.locator("textarea").fill("add German to the site and create the German pricing page");
  await page.getByRole("button", { name: /^send$/i }).click();

  // §11.A: the turn PAUSES on the approval card — before the click the
  // locale registry must be empty (the gate is real, not cosmetic).
  const approveButton = page.getByTestId("chat-approval-approve");
  await expect(approveButton).toBeVisible({ timeout: 15_000 });
  runBunInline(`
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
      if (!plug[0]) throw new Error("international-site plugin not loaded in the e2e admin");
      await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
      return tx.unsafe("SELECT code FROM plugin_international_site.locales");
    });
    await sql.end();
    if (rows.length !== 0) throw new Error("locales written BEFORE the Owner's Approve click: " + JSON.stringify(rows));
  `);

  await approveButton.click();
  await expect(page.getByText(/Locale change approved/i)).toBeVisible({ timeout: 30_000 });

  // The Approve click ran the REAL execute (SDK-owned): the registry
  // now holds exactly the two approved locales.
  runBunInline(`
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
      await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
      return tx.unsafe("SELECT code FROM plugin_international_site.locales ORDER BY code");
    });
    await sql.end();
    const codes = rows.map((r) => r.code).join(",");
    if (codes !== "de,en") throw new Error("approved execute did not apply the locales: " + codes);
  `);

  await page.locator("textarea").fill("now create the German pricing page");
  await page.getByRole("button", { name: /^send$/i }).click();
  await expect(page.getByText(/The \/de\/ pricing draft is ready/i)).toBeVisible({
    timeout: 30_000,
  });

  // The counterpart exists as a draft at /de/<localized slug>, grouped
  // with its source — and the write happened only AFTER the click.
  runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const state = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
      await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
      const page = await tx\`SELECT id, status, current_path FROM pages WHERE slug = \${process.env.DE_SLUG}\`;
      const variants = await tx.unsafe("SELECT page_id, locale_code, translation_status FROM plugin_international_site.page_variants");
      return { page: page[0], variants };
    });
    await sql.end();
    if (!state.page) throw new Error("de counterpart page missing");
    if (state.page.status !== "draft") throw new Error("counterpart must land as a DRAFT, got " + state.page.status);
    if (state.page.current_path !== "/de/" + process.env.DE_SLUG) throw new Error("wrong current_path: " + state.page.current_path);
    if (state.variants.length !== 2) throw new Error("expected a 2-variant group, got " + JSON.stringify(state.variants));
    `,
    { DE_SLUG },
  );

  // The variant rows were written from the chat, so they sit on the
  // chat's branch until it is published (CMS_REQUIREMENTS §14.7): the
  // chat's preview shows the hreflang set, main does not yet.
  const sessionId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  const chatBranchId = runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx\`SELECT chat_branch_id::text AS b FROM chat_sessions WHERE id = \${process.env.SESSION_ID}::uuid\`;
    });
    await sql.end();
    if (!rows[0]) throw new Error("chat session not found");
    process.stdout.write(rows[0].b);
    `,
    { SESSION_ID: sessionId },
  ).trim();

  // Publish both pages IN the chat (pages.update on its branch, as the AI
  // would) → the chat's preview head carries the full hreflang set.
  runBunInline(
    `
    import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
    import { registerAdminOps } from "@caelo-cms/admin-core";
    const registry = new OperationRegistry();
    registerAdminOps(registry);
    const adapter = new DatabaseAdapter({
      adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
      publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
    });
    const ctx = {
      actorId: "00000000-0000-0000-0000-00000000ffff",
      actorKind: "system",
      requestId: "e2e-intl-publish",
      chatBranchId: process.env.CHAT_BRANCH_ID,
      chatTaskId: process.env.SESSION_ID,
    };
    const listed = await execute(registry, adapter, ctx, "pages.list", {});
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    for (const slug of [process.env.SRC_SLUG, process.env.DE_SLUG]) {
      const p = listed.value.pages.find((x) => x.slug === slug);
      if (!p) throw new Error("page not on the chat branch: " + slug);
      const r = await execute(registry, adapter, ctx, "pages.update", { pageId: p.id, status: "published" });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    }
    await adapter.close();
    `,
    { SRC_SLUG, DE_SLUG, CHAT_BRANCH_ID: chatBranchId, SESSION_ID: sessionId },
  );
  const cookies = await page.context().cookies();
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const mainRes = await request.get(`${BASE}/edit/preview/${seed.pageId}`, {
    headers: { cookie: cookieHeader },
  });
  expect(mainRes.status()).toBe(200);
  expect(await mainRes.text()).not.toContain(`hreflang="de"`);
  const res = await request.get(`${BASE}/edit/preview/${seed.pageId}?branch=${chatBranchId}`, {
    headers: { cookie: cookieHeader },
  });
  expect(res.status()).toBe(200);
  const html = await res.text();
  expect(html).toContain(`hreflang="de"`);
  expect(html).toContain(`/de/${DE_SLUG}`);
  expect(html).toContain(`hreflang="x-default"`);
});

// ---------------------------------------------------------------------------
// #592 — menus and footer per language, through the real admin preview
// route (the iframe the editor sees): an English page renders the site
// footer as authored; its German counterpart renders the German footer
// variant, its menu link pointing at the German page. The chrome variant
// is seeded as stored data (what translate_chrome writes); the
// translation call itself is covered by the scripted-AI integration test
// (international-site-chrome.integration.test.ts). Same file, serial:
// both tests own the plugin's locale registry.
// ---------------------------------------------------------------------------

const PFX = `t592e-${ts}`;

interface Seed {
  enPageId: string;
  dePageId: string;
}

function pluginScopedSql(body: string): string {
  return `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const out = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      ${body}
    });
    await sql.end();
    process.stdout.write(JSON.stringify(out ?? null));
  `;
}

function seed(): Seed {
  const raw = runBunInline(
    pluginScopedSql(`
      const P = process.env.PFX;
      const lay = await tx\`INSERT INTO layouts (slug, display_name, html, css)
        VALUES (\${P + "-lay"}, 'L',
                '<!doctype html><html><head><title>t</title></head><body><caelo-slot name="content">_</caelo-slot><caelo-slot name="footer"></caelo-slot></body></html>',
                '') RETURNING id\`;
      await tx\`INSERT INTO layout_blocks (layout_id, name, display_name, position)
        VALUES (\${lay[0].id}, 'content', 'Content', 0), (\${lay[0].id}, 'footer', 'Footer', 1)\`;
      const tpl = await tx\`INSERT INTO templates (slug, display_name, html, css, layout_id)
        VALUES (\${P + "-tpl"}, 'T', '<main><caelo-slot name="content">_</caelo-slot></main>', '', \${lay[0].id})
        RETURNING id\`;
      await tx\`UPDATE page_types SET definition = jsonb_set(definition, '{templates}', (definition->'templates') || to_jsonb(\${tpl[0].id}::text)) WHERE id = (SELECT id FROM page_types WHERE slug = 'home' AND chat_branch_id IS NULL AND deleted_at IS NULL) AND NOT (definition->'templates' ? \${tpl[0].id}::text)\`;
      await tx\`INSERT INTO template_blocks (template_id, name, display_name, position)
        VALUES (\${tpl[0].id}, 'content', 'Content', 0)\`;
      // Internal links are stored as page references (#724), so the
      // pages exist before the footer that links to them.
      const mk = async (slug, path) => (await tx\`INSERT INTO pages (slug, short_title, title, template_id, status, current_path, page_type_confirmed)
        VALUES (\${slug}, \${slug}, \${slug}, \${tpl[0].id}, 'published', \${path}, true) RETURNING id\`)[0].id;
      const enPricing = await mk(P + "-pricing", "/" + P + "-pricing");
      const enAbout = await mk(P + "-about", "/" + P + "-about");
      const dePreise = await mk(P + "-preise", "/de/" + P + "-preise");
      const deUeber = await mk(P + "-ueber", "/de/" + P + "-ueber");
      const fields = JSON.stringify([
        { name: "tagline", kind: "text", label: "Tagline", default: "Made with care" },
        { name: "nav", kind: "list", listType: "links", label: "Menu", default: [{ id: "00000000-0000-4000-9000-000000000001", node: "link", values: { label: "About", link: { href: "caelo:page/" + enAbout } } }] },
      ]);
      const mod = await tx\`INSERT INTO modules (slug, display_name, type, kind, html, fields)
        VALUES (\${P + "-footer"}, 'Site footer', 'footer', 'chrome',
                '<footer><p class="tag">{{tagline}}</p>{{#nav}}<a href="{{link}}">{{label}}</a>{{/nav}}</footer>',
                (\${fields}::text)::jsonb) RETURNING id\`;
      await tx\`INSERT INTO layout_modules (layout_id, block_name, position, module_id)
        VALUES (\${lay[0].id}, 'footer', 0, \${mod[0].id})\`;

      const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
      if (!plug[0]) throw new Error("international-site plugin not loaded in the e2e admin");
      await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
      await tx.unsafe("DELETE FROM plugin_international_site.locales");
      await tx.unsafe(\`INSERT INTO plugin_international_site.locales (code, display_name, url_strategy, is_default)
        VALUES ('en', 'English', 'none', true), ('de', 'Deutsch', 'subdirectory', false)\`);
      for (const [en, de] of [[enPricing, dePreise], [enAbout, deUeber]]) {
        const g = crypto.randomUUID();
        await tx.unsafe(\`INSERT INTO plugin_international_site.page_variants (group_id, page_id, locale_code, translation_status, label)
          VALUES ('\${g}', '\${en}', 'en', 'source', 'English'), ('\${g}', '\${de}', 'de', 'up_to_date', 'Deutsch')\`);
      }
      const values = JSON.stringify({ tagline: "Mit Sorgfalt gemacht", nav: [{ id: "00000000-0000-4000-9000-000000000001", node: "link", values: { label: "Über uns", link: { href: "caelo:page/" + enAbout } } }] });
      await tx\`INSERT INTO plugin_international_site.chrome_variants
        (target_key, locale_code, mode, values, translation_status, source_hash)
        VALUES (\${"layout:" + lay[0].id + ":footer:0"}, 'de', 'translated', (\${values}::text)::jsonb, 'up_to_date', 'seeded')\`;
      return { enPageId: enPricing, dePageId: dePreise };
    `),
    { PFX },
  );
  return JSON.parse(raw) as Seed;
}

function cleanupChrome(): void {
  runBunInline(
    pluginScopedSql(`
      const P = process.env.PFX;
      const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
      const provisioned = await tx.unsafe(
        "SELECT to_regclass('plugin_international_site.chrome_variants') IS NOT NULL AS ok",
      );
      if (plug[0] && provisioned[0]?.ok) {
        await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
        await tx.unsafe("DELETE FROM plugin_international_site.chrome_variants");
        await tx.unsafe("DELETE FROM plugin_international_site.page_variants");
        await tx.unsafe("DELETE FROM plugin_international_site.locales");
      }
      await tx\`DELETE FROM layout_modules WHERE layout_id IN (SELECT id FROM layouts WHERE slug LIKE \${P + "%"})\`;
      await tx\`DELETE FROM pages WHERE slug LIKE \${P + "%"}\`;
      await tx\`DELETE FROM modules WHERE slug LIKE \${P + "%"}\`;
      await tx\`DELETE FROM templates WHERE slug LIKE \${P + "%"}\`;
      await tx\`DELETE FROM layouts WHERE slug LIKE \${P + "%"}\`;
      return null;
    `),
    { PFX },
  );
}

test("an English page shows the English footer, its German counterpart the German one with German links", async ({
  page,
  request,
}) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/edit", { timeout: 15_000 });

  // The plugin only resolves chrome while it runs — same Owner click a
  // real install makes.
  await page.goto("/settings/plugins");
  const activate = page.getByTestId("activate-international-site");
  if ((await activate.count()) > 0) {
    await activate.click();
    await expect(page.getByTestId("activate-international-site")).toHaveCount(0, {
      timeout: 30_000,
    });
  }

  const s = seed();
  try {
    const cookies = await page.context().cookies();
    const headers = { cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") };

    const en = await request.get(`${BASE}/edit/preview/${s.enPageId}`, { headers });
    expect(en.status()).toBe(200);
    // List entries carry their edit marker (epic #1107); the links are what this checks.
    const unstamp = (html: string) => html.replace(/ data-caelo-list-item="[^"]*"/g, "");
    const enHtml = unstamp(await en.text());
    expect(enHtml).toContain('<p class="tag">Made with care</p>');
    // References render in the default deploy target's URL style; the
    // e2e stack keeps the column default (`directory` → trailing slash).
    expect(enHtml).toContain(`<a href="/${PFX}-about/">About</a>`);

    const de = await request.get(`${BASE}/edit/preview/${s.dePageId}`, { headers });
    expect(de.status()).toBe(200);
    const deHtml = unstamp(await de.text());
    expect(deHtml).toContain('<p class="tag">Mit Sorgfalt gemacht</p>');
    expect(deHtml).toMatch(new RegExp(`<a href="/de/${PFX}-ueber/?">Über uns</a>`));
    expect(deHtml).not.toContain("Made with care");
  } finally {
    cleanupChrome();
  }
});

test("the editor toolbar shows the page's language; its popover opens the other version and offers a prompt", async ({
  page,
}) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/edit", { timeout: 15_000 });

  await page.goto("/settings/plugins");
  const activate = page.getByTestId("activate-international-site");
  if ((await activate.count()) > 0) {
    await activate.click();
    await expect(page.getByTestId("activate-international-site")).toHaveCount(0, {
      timeout: 30_000,
    });
  }

  const s = seed();
  try {
    // The German page fell behind its English source.
    runBunInline(
      pluginScopedSql(`
        const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
        await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
        await tx\`UPDATE plugin_international_site.page_variants
          SET translation_status = 'needs_update' WHERE page_id = \${process.env.DE_PAGE}\`;
        return null;
      `),
      { DE_PAGE: s.dePageId },
    );

    await page.goto(`/edit?page=${s.dePageId}`);
    const slot = page.locator(
      '[data-testid="plugin-toolbar-slot"][data-slot="international-site/languages"]',
    );
    await expect(slot).toContainText("DE", { timeout: 15_000 });
    await expect(slot).toContainText("1");
    await expect(slot).toHaveAttribute("data-tone", "attention");

    // The popover: the shown page first, the English source as a link.
    await slot.click();
    const panel = page.locator(
      '[data-testid="plugin-toolbar-panel"][data-slot="international-site/languages"]',
    );
    await expect(panel).toContainText("This page is in Deutsch and out of date with its source.");
    const entries = panel.getByTestId("plugin-toolbar-entry");
    await expect(entries.first()).toContainText("This page · Out of date");

    // A prompt goes into the composer for the operator to send; nothing is sent.
    await panel
      .getByTestId("plugin-toolbar-prompt")
      .filter({ hasText: "Translate this page" })
      .click();
    await expect(page.getByTestId("chat-composer")).toHaveValue(
      `Translate /de/${PFX}-preise into every language it is missing or out of date in.`,
    );

    // The English version opens in the editor.
    await slot.click();
    await panel.getByRole("button", { name: /English/ }).click();
    // Chats share the site draft (#620): when earlier work left changes in
    // it, the editor asks before switching pages, as for any page switch.
    const switchAnyway = page.getByRole("button", { name: "Switch anyway" });
    await switchAnyway
      .waitFor({ state: "visible", timeout: 3_000 })
      .then(() => switchAnyway.click())
      .catch(() => undefined);
    await expect(page).toHaveURL(new RegExp(`page=${s.enPageId}`), { timeout: 15_000 });
    await expect(slot).toContainText("EN", { timeout: 15_000 });
  } finally {
    cleanupChrome();
  }
});

test("#1240 — publishing a language version with an untranslated link target: the click warns, Publish live shows the list, back to draft", async ({
  page,
}) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/edit", { timeout: 15_000 });

  await page.goto("/settings/plugins");
  const activate = page.getByTestId("activate-international-site");
  if ((await activate.count()) > 0) {
    await activate.click();
    await expect(page.getByTestId("activate-international-site")).toHaveCount(0, {
      timeout: 30_000,
    });
  }

  const s = seed();
  let runId = "";
  try {
    // The German footer links a page that exists in English only.
    runBunInline(
      pluginScopedSql(`
        const P = process.env.PFX;
        const tpl = await tx\`SELECT id FROM templates WHERE slug = \${P + "-tpl"}\`;
        const solo = (await tx\`INSERT INTO pages (slug, short_title, title, template_id, status, current_path, page_type_confirmed)
          VALUES (\${P + "-solo"}, 'Solo', 'Solo page', \${tpl[0].id}, 'published', \${"/" + P + "-solo"}, true) RETURNING id\`)[0].id;
        await tx\`UPDATE pages SET status = 'draft' WHERE id = \${process.env.DE_PAGE}::uuid\`;
        const plug = await tx\`SELECT id FROM plugins WHERE slug = 'international-site'\`;
        await tx.unsafe(\`SET LOCAL caelo.plugin_id = '\${plug[0].id}'\`);
        const g = crypto.randomUUID();
        await tx.unsafe(\`INSERT INTO plugin_international_site.page_variants (group_id, page_id, locale_code, translation_status, label)
          VALUES ('\${g}', '\${solo}', 'en', 'source', 'English')\`);
        const values = JSON.stringify({ tagline: "Mit Sorgfalt gemacht", nav: [{ id: "00000000-0000-4000-9000-000000000001", node: "link", values: { label: "Solo", link: { href: "caelo:page/" + solo } } }] });
        await tx\`UPDATE plugin_international_site.chrome_variants SET values = (\${values}::text)::jsonb WHERE locale_code = 'de'\`;
        return null;
      `),
      { PFX, DE_PAGE: s.dePageId },
    );

    await page.goto(`/edit?page=${s.dePageId}`);
    const toggle = page.getByTestId("page-status-toggle").getByRole("button");
    await expect(toggle).toHaveText("Draft", { timeout: 15_000 });
    await toggle.click();

    // The click tells the operator at once, in their words.
    const notice = page.getByTestId("link-notice");
    await expect(notice).toContainText("Solo page", { timeout: 15_000 });
    await expect(notice).toContainText("no German version");
    await expect(notice).toContainText("the footer");
    await expect(notice).not.toContainText("caelo:page");
    await expect(toggle).toHaveText("Published");

    // The list goes into the composer for the operator to send.
    await page.getByTestId("link-notice-fix").click();
    await expect(page.getByTestId("chat-composer")).toHaveValue(/Create German versions/);

    // The Stage of that state (the build runs in the admin-core suite,
    // link-variant-stage.integration.test.ts): Publish live is refused with
    // the same list and the same two actions.
    runId = runBunInline(
      pluginScopedSql(`
        const target = (await tx\`SELECT id FROM deploy_targets WHERE name = 'staging'\`)[0];
        const notice = JSON.stringify({
          targets: [{ pageId: process.env.DE_PAGE, title: "Solo page", path: "/solo", problem: "variant-missing", variant: "de", areas: ["the footer"], linkedFrom: ["/de"] }],
          linkingPages: [{ id: process.env.DE_PAGE, path: "/de" }],
          operatorText: "1 page linked from your German pages has no German version yet: Solo page (/solo), linked from the footer of /de.",
          aiText: "for the AI",
          fixLabel: "Create German versions",
          fixPrompt: "Create German versions of these pages.",
        });
        const owner = (await tx\`SELECT id FROM users WHERE email = 'dev-owner@example.com'\`)[0];
        const run = (await tx\`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at, build_id, link_notice)
          VALUES (\${target.id}, \${owner.id}, 'succeeded', now(), now(), 'e2e-1240', (\${notice}::text)::jsonb)
          RETURNING id::text AS id\`)[0];
        return run.id;
      `),
      { DE_PAGE: s.dePageId },
    ).replace(/"/g, "");
    await page.goto(`/edit?page=${s.dePageId}`);
    const switchAnyway = page.getByRole("button", { name: "Switch anyway" });
    await switchAnyway
      .waitFor({ state: "visible", timeout: 3_000 })
      .then(() => switchAnyway.click())
      .catch(() => undefined);
    await expect(toggle).toHaveText("Published", { timeout: 15_000 });
    await page.getByTestId("staging-menu").click();
    const gate = page.getByTestId("quality-gate-status");
    await expect(gate).toHaveAttribute("data-state", "links", { timeout: 15_000 });
    const refused = gate.getByTestId("link-notice");
    await expect(refused).toContainText("Solo page");
    await expect(refused.getByTestId("link-notice-fix")).toHaveText("Create German versions");

    // Back to draft: the page leaves the next Stage.
    await refused.getByTestId("link-notice-back-to-draft").click();
    await expect(page.getByTestId("page-status-toggle").getByRole("button")).toHaveText("Draft", {
      timeout: 15_000,
    });
  } finally {
    if (runId) {
      runBunInline(
        pluginScopedSql(`
          await tx\`DELETE FROM deploy_runs WHERE id = \${process.env.RUN_ID}::uuid\`;
          return null;
        `),
        { RUN_ID: runId },
      );
    }
    cleanupChrome();
  }
});

test("#690 — a nested page's German variant nests under the German parent, reusing the slug", async ({
  context,
  page,
}) => {
  const SECTION = `${SRC_SLUG}-sec`;
  const CHILD = `${SRC_SLUG}-teams`;
  const DE_SECTION = `${DE_SLUG}-sektion`;
  const seeded = JSON.parse(
    runBunInline(
      `
      import { SQL } from "bun";
      const sql = new SQL(process.env.ADMIN_DATABASE_URL);
      const out = await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        const lay = await tx\`INSERT INTO layouts (slug, display_name, html, css)
          VALUES (\${process.env.SRC + "-nlay"}, 'L',
                  '<!doctype html><html><head><title>t</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
                  '') RETURNING id\`;
        const tpl = await tx\`INSERT INTO templates (slug, display_name, html, css, layout_id)
          VALUES (\${process.env.SRC + "-ntpl"}, 'T',
                  '<main><caelo-slot name="content">_</caelo-slot></main>', '', \${lay[0].id}) RETURNING id\`;
        await tx\`UPDATE page_types SET definition = jsonb_set(definition, '{templates}', (definition->'templates') || to_jsonb(\${tpl[0].id}::text)) WHERE id = (SELECT id FROM page_types WHERE slug = 'home' AND chat_branch_id IS NULL AND deleted_at IS NULL) AND NOT (definition->'templates' ? \${tpl[0].id}::text)\`;
        await tx\`INSERT INTO layout_blocks (layout_id, name, display_name, position)
          VALUES (\${lay[0].id}, 'content', 'Content', 0)\`;
        await tx\`INSERT INTO template_blocks (template_id, name, display_name, position)
          VALUES (\${tpl[0].id}, 'content', 'Content', 0)\`;
        const sec = await tx\`INSERT INTO pages (slug, short_title, title, template_id, status, page_type_confirmed)
          VALUES (\${process.env.SECTION}, 'Section', 'Section', \${tpl[0].id}, 'published', true) RETURNING id::text AS id\`;
        const child = await tx\`INSERT INTO pages (slug, short_title, title, template_id, status, parent_page_id, page_type_confirmed)
          VALUES (\${process.env.CHILD}, 'Teams', 'Teams', \${tpl[0].id}, 'published', \${sec[0].id}::uuid, true)
          RETURNING id::text AS id\`;
        return { sectionId: sec[0].id, childId: child[0].id };
      });
      await sql.end();
      process.stdout.write(JSON.stringify(out));
      `,
      { SRC: SRC_SLUG, SECTION, CHILD },
    ),
  ) as { sectionId: string; childId: string };

  const tool = (id: string, name: string, args: Record<string, unknown>) => [
    { kind: "tool-call", id, name, arguments: args },
    { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
    { kind: "done", stopReason: "tool_use" },
  ];
  const say = (text: string) => [
    { kind: "text-delta", text },
    { kind: "usage", inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
    { kind: "done", stopReason: "end_turn" },
  ];
  await registerTestProvider(BASE, PROVIDER, [
    tool("tu_locales_n", "set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    }),
    say("Locale change approved."),
    tool("tu_sec", "create_variant", {
      sourcePageId: seeded.sectionId,
      localeCode: "de",
      slug: DE_SECTION,
    }),
    tool("tu_child", "create_variant", {
      sourcePageId: seeded.childId,
      localeCode: "de",
      slug: CHILD,
    }),
    say("The German section and its teams page are ready."),
  ] as never);
  await attachTestProviderHeader(context, PROVIDER);

  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/edit", { timeout: 15_000 });
  await page.goto("/settings/plugins");
  const activate = page.getByTestId("activate-international-site");
  if ((await activate.count()) > 0) {
    await activate.click();
    await expect(page.getByTestId("activate-international-site")).toHaveCount(0, {
      timeout: 30_000,
    });
  }

  await page.goto("/content/chat");
  await page.getByRole("button", { name: /\+ new chat/i }).click();
  await expect(page).toHaveURL(/\/content\/chat\/[0-9a-f-]+$/, { timeout: 15_000 });
  await page.locator("textarea").fill("add German and translate the teams section");
  await page.getByRole("button", { name: /^send$/i }).click();
  await page.getByTestId("chat-approval-approve").click({ timeout: 15_000 });
  await expect(page.getByText(/Locale change approved/i)).toBeVisible({ timeout: 30_000 });
  await page.locator("textarea").fill("now create the German pages");
  await page.getByRole("button", { name: /^send$/i }).click();
  await expect(page.getByText(/German section and its teams page are ready/i)).toBeVisible({
    timeout: 30_000,
  });

  const path = runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx\`SELECT p.current_path FROM pages p JOIN pages parent ON parent.id = p.parent_page_id
                 WHERE p.slug = \${process.env.CHILD} AND parent.slug = \${process.env.DE_SECTION}\`;
    });
    await sql.end();
    process.stdout.write(rows[0]?.current_path ?? "<missing>");
    `,
    { CHILD, DE_SECTION },
  ).trim();
  expect(path).toBe(`/de/${DE_SECTION}/${CHILD}`);

  // Leave no open chat with pending changes behind for the dev owner:
  // other suites render /edit for the same user.
  const sessionId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  runBunInline(
    `
    import { DatabaseAdapter, OperationRegistry, execute } from "@caelo-cms/query-api";
    import { registerAdminOps } from "@caelo-cms/admin-core";
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const rows = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx\`SELECT created_by::text AS owner FROM chat_sessions WHERE id = \${process.env.SESSION_ID}::uuid\`;
    });
    await sql.end();
    const adapter = new DatabaseAdapter({
      adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
      publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
    });
    const registry = new OperationRegistry();
    registerAdminOps(registry);
    const r = await execute(
      registry,
      adapter,
      { actorId: rows[0].owner, actorKind: "human", requestId: "e2e690-cleanup" },
      "chat.discard_branch",
      { chatSessionId: process.env.SESSION_ID },
    );
    await adapter.close();
    if (!r.ok) throw new Error("discard: " + JSON.stringify(r.error));
    `,
    { SESSION_ID: sessionId },
  );
});
