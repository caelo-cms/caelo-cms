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

import { type Cookie, expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, runBunInline } from "./helpers.js";

// One worker for the whole file: one sign-in for its session, one fixture
// list. Every sign-in counts against the per-IP login limit (5 in 5 min)
// that all specs share.
test.describe.configure({ mode: "serial" });

// The process id keeps the slug apart from a rerun's.
const ts = `${Date.now()}-${process.pid}`;
const LIST = `e2e-nojs-${ts}`;

/** Runs one admin operation as the system actor, through the Query API; returns its output. */
function systemOp<T = unknown>(name: string, input: unknown): T {
  const out = runBunInline(
    `
    import { DatabaseAdapter, OperationRegistry, execute } from "@caelo-cms/query-api";
    import { registerAdminOps } from "@caelo-cms/admin-core";
    const adapter = new DatabaseAdapter({ adminDatabaseUrl: process.env.ADMIN_DATABASE_URL, publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL });
    const registry = new OperationRegistry(); registerAdminOps(registry);
    const SYS = { actorId: "00000000-0000-0000-0000-00000000ffff", actorKind: "system", requestId: "e2e-no-js" };
    const r = await execute(registry, adapter, SYS, process.env.OP, JSON.parse(process.env.INPUT));
    await adapter.close();
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    process.stdout.write(JSON.stringify(r.value ?? null));
    `,
    { OP: name, INPUT: JSON.stringify(input) },
  );
  return JSON.parse(out) as T;
}

/** The dev owner's session, signed in once for the file (see `signIn`). */
let session: Cookie[] = [];

test.beforeAll(async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  await signIn(page);
  session = await context.cookies();
  await context.close();
  systemOp("lists.upsert_many", {
    lists: [
      {
        slug: LIST,
        name: "E2E no-JS menu",
        purpose: "Fixture of the no-JavaScript spec.",
        type: "menu",
        items: [],
      },
    ],
  });
});

test.afterAll(() => {
  systemOp("lists.delete_many", { slugs: [LIST] });
});

/**
 * Signs in through the plain form post: no script is needed for it. The
 * other tests reuse the session signed in once in `beforeAll` (`useSession`).
 */
async function signIn(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  const signInButton = page.getByRole("button", { name: /sign in/i });
  await expect(signInButton).toBeEnabled();
  await signInButton.click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

/** Gives the page the session signed in once in `beforeAll`. */
async function useSession(page: Page): Promise<void> {
  await page.context().addCookies(session);
}

/**
 * The email transport select of Settings -> Email. The page also has a key
 * transport select per gateway environment (#1944), so the name alone is
 * ambiguous: this one sits in the transport configuration form, and so do
 * the fields it shows (the gateway cards have their own `apiKey` and `smtpHost`).
 */
const EMAIL_FORM = 'form[action="?/save"]';
const EMAIL_TRANSPORT = `${EMAIL_FORM} select[name="transport"]`;

/**
 * A named select whose value the page sets never waits: the `Select` wrapper
 * takes over an option picked before hydration. It stays usable, posts the
 * option it shows, and stays in the accessibility tree (an `inert` select
 * dropped out of it, PR #1951 review). Checked in Chromium's own tree, not
 * Playwright's aria snapshot.
 */
async function expectUsableSelect(page: Page, selector: string): Promise<void> {
  const select = page.locator(selector);
  await expect(select).toBeEnabled();
  await expect(select).not.toHaveAttribute("inert");
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
    nodes: { role?: { value?: string }; ignored?: boolean }[];
  };
  const comboboxes = nodes.filter((n) => n.role?.value === "combobox");
  expect(comboboxes.length).toBeGreaterThan(0);
  expect(comboboxes.filter((n) => n.ignored)).toEqual([]);
  await cdp.detach();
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

  test("live edit: the chat and the toolbar menus wait for the script", async ({ page }) => {
    await useSession(page);
    await page.goto("/edit");
    await expect(page.getByTestId("chat-composer")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Switch chat" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "More", exact: true })).toBeDisabled();
  });

  test("menu editor: its buttons wait for the script, its list form does not", async ({ page }) => {
    await useSession(page);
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
    await useSession(page);
    await page.goto(`/content/lists/${LIST}/structure`);
    const editor = page.getByTestId("type-editor");
    await expect(editor.getByRole("button", { name: "Add field" }).first()).toBeDisabled();
    // A field whose oninput feeds the editor's state would lose what is typed.
    await expect(editor.locator("#type-name")).toBeDisabled();
  });

  test("MCP settings: the token form and its select bound to the page work", async ({ page }) => {
    await useSession(page);
    await page.goto("/settings/mcp");
    await expect(page.locator("#displayName")).toBeEnabled();
    await expect(page.getByRole("button", { name: "Create token" })).toBeEnabled();
    await expectUsableSelect(page, 'select[name="scope"]');
  });

  test("a required select with nothing chosen keeps the browser's required check", async ({
    page,
  }) => {
    await useSession(page);
    await page.goto("/content/templates");
    const pageType = page.locator('select[name="pageType"]');
    await expect(pageType).toBeEnabled();
    await expect(pageType).toHaveAttribute("required", "");
  });

  test("email settings: the transport select, bound to the page, is usable", async ({ page }) => {
    await useSession(page);
    await page.goto("/settings/email");
    await expectUsableSelect(page, EMAIL_TRANSPORT);
  });

  test("theme editor: reached by links; its tabs wait for the script", async ({ page }) => {
    await useSession(page);
    await page.goto("/design/themes");
    const firstTheme = page.locator('a[href^="/design/themes/"]').first();
    await firstTheme.click();
    await expect(page).toHaveURL(/\/design\/themes\/[^/]+$/);
    await expect(page.getByRole("tab", { name: "Colors" })).toBeDisabled();
  });
});

test("with JavaScript the same controls work once the page is hydrated", async ({ page }) => {
  await useSession(page);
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

/** Holds the page's script until `release()`, so an action lands before hydration. */
async function holdScripts(page: Page): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/_app\/immutable\/.+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  return release;
}

test("an option picked before the script runs is kept when the page hydrates (#1950)", async ({
  page,
}) => {
  // Svelte selects a bound select's value again when it hydrates; the
  // Select wrapper takes the picked option over first.
  await useSession(page);
  const release = await holdScripts(page);
  await page.goto("/settings/email", { waitUntil: "commit" });
  const transport = page.locator(EMAIL_TRANSPORT);
  const target = (await transport.inputValue()) === "resend" ? "smtp" : "resend";
  await transport.selectOption(target);
  await expect(page.locator("html")).not.toHaveAttribute("data-hydrated");

  release();
  await expect(page.locator("html")).toHaveAttribute("data-hydrated", "");
  await expect(transport).toHaveValue(target);
  // The page's state took it too: the fields for that transport show.
  await expect(
    page
      .locator(EMAIL_FORM)
      .locator(target === "smtp" ? 'input[name="smtpHost"]' : 'input[name="apiKey"]'),
  ).toBeVisible();
});

test("a box ticked before the script runs is the one that is saved (#1950)", async ({ page }) => {
  // A one-way `checked={…}` was set back to the server's value at hydration,
  // so the box came out unticked and Save posted the old roles. The roles
  // checkboxes use `defaultChecked` now.
  const email = `e2e-nojs-${ts}@example.com`;
  const { userId } = systemOp<{ userId: string }>("users.create", {
    email,
    displayName: "E2E no-JS user",
    password: "no-js dev password",
    roleNames: ["reviewer"],
  });
  try {
    await useSession(page);
    // Hold the page's script, so the tick lands before hydration.
    const release = await holdScripts(page);
    await page.goto("/settings/users", { waitUntil: "commit" });
    const form = page
      .locator('form[action="?/setRoles"]')
      .filter({ has: page.locator(`input[name="userId"][value="${userId}"]`) });
    const editor = form.getByRole("checkbox", { name: "editor", exact: true });
    await editor.check();
    await expect(page.locator("html")).not.toHaveAttribute("data-hydrated");

    release();
    await expect(page.locator("html")).toHaveAttribute("data-hydrated", "");
    await expect(editor).toBeChecked();
    const saved = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().includes("?/setRoles"),
    );
    await form.getByRole("button", { name: "Update roles" }).click();
    expect((await saved).ok()).toBe(true);

    const { users } = systemOp<{ users: { id: string; roles: string[] }[] }>("users.list", {});
    expect(users.find((u) => u.id === userId)?.roles.sort()).toEqual(["editor", "reviewer"]);
  } finally {
    systemOp("users.delete", { userId });
  }
});
