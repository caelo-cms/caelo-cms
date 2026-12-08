// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the generic plugin panel shows what visitors sent the
 * staging site as test data. A table section over a collect or both table
 * (manifest format 2) declares `environments`; the renderer then:
 *   1. marks every row whose `environment` is `staging` "Test data", and
 *   2. adds a Live/Test filter whose choice reaches the plugin's operation.
 *
 * Uses a format-2 plugin installed at runtime. Its own form writes a row
 * of either environment, so the flow needs no staging site to run.
 */

import { expect, type Page, test } from "@playwright/test";
import { acceptConfirm, clearLoginRateBucket, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const SLUG = `e2e-testdata-${ts}`;
const PANEL_URL = `/plugins/${SLUG}/entries`;
const PANEL_TITLE = `E2E entries ${ts}`;
const LIVE_ENTRY = `Live entry ${ts}`;
const TEST_ENTRY = `Test entry ${ts}`;

const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    entries: {
      description: "What visitors sent.",
      columns: { title: "string" },
      direction: { collect: { within: "1h" } },
      visitors: { insert: ["title"] },
      retention: { live: "30d" },
      dailyCap: 100,
    },
  },
  operations: ["list", "add"],
  adminPanels: [
    {
      slug: "entries",
      title: PANEL_TITLE,
      description: "Entries of the e2e test-data plugin.",
      icon: "inbox",
      permission: "settings.write",
      sections: [
        {
          kind: "form",
          id: "add",
          title: "Add an entry",
          operation: "add",
          fields: [
            { arg: "title", label: "Title", input: "text", required: true, maxLength: 120 },
            {
              arg: "environment",
              label: "Site",
              input: "select",
              required: true,
              options: [
                { value: "live", label: "Live site" },
                { value: "staging", label: "Staging site" },
              ],
            },
          ],
          submitLabel: "Add entry",
          successMessage: "Added {title}.",
        },
        {
          kind: "table",
          id: "entries",
          title: "Entries",
          operation: "list",
          rowsKey: "entries",
          rowKey: "id",
          environments: { arg: "environment" },
          emptyMessage: "No entries yet.",
          columns: [{ key: "title", label: "Title", format: "text" }],
        },
      ],
    },
  ],
};

const source = `export default {
  slug: ${JSON.stringify(SLUG)},
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: ${JSON.stringify(manifest.tables)},
  operations: {
    list: async (ctx, args) => ({
      entries: await ctx.adminQuery.list("entries", {
        limit: 100,
        ...(args.environment ? { environment: args.environment } : {}),
      }),
    }),
    add: async (ctx, args) => {
      await ctx.adminQuery.insert("entries", { title: args.title, environment: args.environment });
      return { title: args.title };
    },
  },
};`;

test.beforeAll(() => {
  clearLoginRateBucket();
  runBunInline(
    `
    import { DatabaseAdapter, OperationRegistry, execute } from "@caelo-cms/query-api";
    import { registerAdminOps } from "@caelo-cms/admin-core";
    const adapter = new DatabaseAdapter({ adminDatabaseUrl: process.env.ADMIN_DATABASE_URL, publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL });
    const registry = new OperationRegistry(); registerAdminOps(registry);
    const ctx = { actorKind: "system", actorId: "00000000-0000-0000-0000-00000000ffff", requestId: "e2e-testdata-submit" };
    const r = await execute(registry, adapter, ctx, "plugins.submit", JSON.parse(process.env.PLUGIN_INPUT));
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    await adapter.close();
    `,
    { PLUGIN_INPUT: JSON.stringify({ slug: SLUG, version: "1.0.0", manifest, source }) },
  );
});

async function login(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

async function addEntry(page: Page, title: string, site: string): Promise<void> {
  const form = page.getByTestId("panel-section-add");
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Site").selectOption({ label: site });
  await form.getByRole("button", { name: "Add entry" }).click();
  await expect(page.getByRole("status").filter({ hasText: `Added ${title}.` })).toBeVisible();
}

test("staging rows read as test data, and the filter tells live from test", async ({ page }) => {
  await login(page);
  await page.goto("/settings/plugins");
  const row = page.getByRole("row").filter({ hasText: SLUG });
  await row.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(
    page.getByRole("main").getByText(`Activated ${SLUG}.`, { exact: true }),
  ).toBeVisible();

  await page.goto(PANEL_URL);
  await expect(page.getByRole("heading", { name: PANEL_TITLE })).toBeVisible();
  await addEntry(page, LIVE_ENTRY, "Live site");
  await addEntry(page, TEST_ENTRY, "Staging site");

  const rows = page.getByTestId("panel-row");
  const live = rows.filter({ hasText: LIVE_ENTRY });
  const staged = rows.filter({ hasText: TEST_ENTRY });
  await expect(live).toHaveCount(1);
  await expect(staged).toHaveCount(1);
  await expect(live.getByTestId("panel-row-test-data")).toHaveCount(0);
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");

  const filter = page.getByRole("navigation", { name: "Site" });
  await filter.getByRole("link", { name: "Test data" }).click();
  await expect(page).toHaveURL(/entries\.environment=staging/);
  await expect(rows.filter({ hasText: TEST_ENTRY })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE_ENTRY })).toHaveCount(0);

  await filter.getByRole("link", { name: "Live", exact: true }).click();
  await expect(page).toHaveURL(/entries\.environment=live/);
  await expect(rows.filter({ hasText: LIVE_ENTRY })).toHaveCount(1);
  await expect(rows.filter({ hasText: TEST_ENTRY })).toHaveCount(0);

  await filter.getByRole("link", { name: "Live and test" }).click();
  await expect(rows).toHaveCount(2);
});

test.afterAll(async ({ browser }) => {
  // Disabled again so later specs do not see its nav entry, and so the
  // visitor sites, which release the plugin registry after `main`, do not
  // publish it to their gateway. The confirm dialog closes before the form
  // posts: wait for the answer, or closing the page cuts the request off
  // and the plugin stays active.
  const page = await browser.newPage();
  await login(page);
  await page.goto("/settings/plugins");
  const row = page.getByRole("row").filter({ hasText: SLUG });
  await row.getByRole("button", { name: "Disable", exact: true }).click();
  await acceptConfirm(page);
  await expect(
    page.getByRole("main").getByText(`Disabled ${SLUG}.`, { exact: true }),
  ).toBeVisible();
  await page.close();
});
