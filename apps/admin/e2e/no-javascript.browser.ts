// SPDX-License-Identifier: MPL-2.0

/**
 * #1950 — the admin before (and without) JavaScript.
 *
 * Every page is server-rendered. A control that only works through its
 * JavaScript handler renders disabled until the page is hydrated
 * (`lib/hydration.svelte.ts`), so a click before that waits instead of being
 * lost. Controls that work without JavaScript stay enabled: links, and the
 * fields and submit buttons of forms that post as plain form actions.
 *
 * The pages here are loaded with JavaScript turned off, which shows exactly
 * what the server renders, then once with it on to see the gate lift.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, runBunInline } from "./helpers.js";

const ts = Date.now();
const LIST = `e2e-nojs-${ts}`;

test.beforeAll(() => {
  runBunInline(
    `
    import { DatabaseAdapter, OperationRegistry, execute } from "@caelo-cms/query-api";
    import { registerAdminOps } from "@caelo-cms/admin-core";
    const adapter = new DatabaseAdapter({ adminDatabaseUrl: process.env.ADMIN_DATABASE_URL, publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL });
    const registry = new OperationRegistry(); registerAdminOps(registry);
    const SYS = { actorId: "00000000-0000-0000-0000-00000000ffff", actorKind: "system", requestId: "e2e-no-js" };
    const r = await execute(registry, adapter, SYS, "lists.upsert_many", { lists: [{
      slug: process.env.LIST, name: "E2E no-JS menu", purpose: "Fixture of the no-JavaScript spec.", type: "menu", items: [],
    }] });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    await adapter.close();
    `,
    { LIST },
  );
});

test.afterAll(() => {
  runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx\`DELETE FROM lists WHERE slug = \${process.env.LIST}\`;
    });
    await sql.end();
    `,
    { LIST },
  );
});

/** Signs in through the plain form post: no script is needed for it. */
async function signIn(page: Page): Promise<void> {
  // One sign-in per test would trip the per-IP login limit.
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  const signInButton = page.getByRole("button", { name: /sign in/i });
  await expect(signInButton).toBeEnabled();
  await signInButton.click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("signing in works; the app shell's links work, its group toggles wait for the script", async ({
    page,
  }) => {
    await signIn(page);
    await expect(page).toHaveURL("/edit");
    await expect(page.locator("html")).not.toHaveAttribute("data-hydrated");

    await page.goto("/");
    await expect(page.getByRole("link", { name: "Caelo CMS — Dashboard" })).toHaveAttribute(
      "href",
      "/",
    );
    await expect(page.getByRole("button", { name: "Content", exact: true })).toBeDisabled();
  });

  test("live edit: the page search and the toolbar menu wait for the script", async ({ page }) => {
    await signIn(page);
    await page.goto("/edit");
    await expect(page.getByTestId("page-search-input")).toBeDisabled();
    await expect(page.getByRole("button", { name: "More", exact: true })).toBeDisabled();
  });

  test("menu editor: its buttons wait for the script, its list form does not", async ({ page }) => {
    await signIn(page);
    await page.goto(`/content/lists/${LIST}`);
    // Adding an entry is the editor's own JavaScript.
    await expect(page.getByRole("button", { name: /^Add / }).first()).toBeDisabled();
    // "About this list" posts as a form action.
    await expect(page.locator("#list-purpose")).toBeEnabled();
    // Deleting asks first, and the question is JavaScript: before it
    // exists, the form would post without asking.
    await expect(page.getByRole("button", { name: "Delete list" })).toBeDisabled();
  });

  test("list structure: the type editor waits for the script", async ({ page }) => {
    await signIn(page);
    await page.goto(`/content/lists/${LIST}/structure`);
    const editor = page.getByTestId("type-editor");
    await expect(editor.getByRole("button", { name: "Add field" }).first()).toBeDisabled();
    // A field whose oninput feeds the editor's state would lose what is typed.
    await expect(editor.locator("#type-name")).toBeDisabled();
  });

  test("MCP settings: the token form posts; a select bound to the page waits", async ({ page }) => {
    await signIn(page);
    await page.goto("/settings/mcp");
    await expect(page.locator("#displayName")).toBeEnabled();
    await expect(page.getByRole("button", { name: "Create token" })).toBeEnabled();
    // Bound to the page's state: hydration would select its value again
    // and undo a choice made before.
    await expect(page.locator("#scope")).toBeDisabled();
  });

  test("email settings: the transport select, bound to the page, waits", async ({ page }) => {
    await signIn(page);
    await page.goto("/settings/email");
    await expect(page.locator('select[name="transport"]')).toBeDisabled();
  });

  test("theme editor: reached by links; its tabs wait for the script", async ({ page }) => {
    await signIn(page);
    await page.goto("/design/themes");
    const firstTheme = page.locator('a[href^="/design/themes/"]').first();
    await firstTheme.click();
    await expect(page).toHaveURL(/\/design\/themes\/[^/]+$/);
    await expect(page.getByRole("tab", { name: "Colors" })).toBeDisabled();
  });
});

test("with JavaScript the same controls work once the page is hydrated", async ({ page }) => {
  await signIn(page);
  await page.goto(`/content/lists/${LIST}`);
  await expect(page.locator("html")).toHaveAttribute("data-hydrated", "");
  const add = page.getByRole("button", { name: /^Add / }).first();
  await expect(add).toBeEnabled();
  await add.click();
  await expect(page.getByTestId("entry-form")).toBeVisible();
  // The delete form asks now.
  await page.getByRole("button", { name: "Delete list" }).click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await page.getByTestId("confirm-dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("confirm-dialog")).toBeHidden();

  await page.goto("/design/themes");
  await page.locator('a[href^="/design/themes/"]').first().click();
  await expect(page.getByRole("tab", { name: "Colors" })).toBeEnabled();
});
