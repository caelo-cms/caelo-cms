// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the auth plugin's "Accounts" panel (manifest format 2).
 * Visitors' accounts wait in the public databases until the admin
 * collects them; the panel collects when it opens, so:
 *   1. a live and a staging account both show, the staging one marked
 *      "Test data", and the Live/Test filter tells them apart;
 *   2. Block marks an account blocked (after the confirmation), Unblock
 *      lets it in again;
 *   3. Delete removes it.
 *
 * Accounts are seeded straight into the outside tables, as a visitor's
 * sign-up leaves them: the address, its hash and a password hash.
 */

import { expect, type Page, test } from "@playwright/test";
import { acceptConfirm, clearLoginRateBucket, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const LIVE = `live-${ts}@example.com`;
const TEST = `test-${ts}@example.com`;

/** Runs `body` (a script using `tx`) on each named database as the system, scoped to the auth plugin. */
function onPlugin(databases: string, body: string, env: Record<string, string> = {}): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    // RLS shows the plugin rows to an actor only.
    const row = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [found] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'auth'\`;
      return found;
    });
    await admin.end();
    if (!row) throw new Error("the auth plugin has no row");
    for (const url of ${databases}) {
      const sql = new SQL(url);
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx\`SELECT set_config('caelo.plugin_id', \${row.id}, true)\`;
        ${body}
      });
      await sql.end();
    }
    `,
    env,
  );
}

function setEmail(transport: "resend" | "none"): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (process.env.TRANSPORT === "resend")
        await tx\`UPDATE email_config SET transport = 'resend', from_address = 'noreply@example.com',
                 config_json = '{"apiKey":"re_test_e2e"}'::jsonb WHERE id = 1\`;
      else
        await tx\`UPDATE email_config SET transport = 'none', from_address = '', config_json = '{}'::jsonb WHERE id = 1\`;
    });
    await sql.end();
    `,
    { TRANSPORT: transport },
  );
}

/** Turns a shipped plugin on (first activation or re-enable) and waits until it runs. */
async function turnOn(page: Page, slug: string): Promise<void> {
  await page.goto("/settings/plugins");
  for (const id of [`activate-${slug}`, `reenable-${slug}`]) {
    const button = page.getByTestId(id);
    if ((await button.count()) > 0) await button.click();
  }
  await expect(page.getByTestId(`disable-${slug}`)).toBeVisible({ timeout: 30_000 });
}

/** Turns a shipped plugin off again, so later specs do not see its panels. */
async function turnOff(page: Page, slug: string): Promise<void> {
  await page.goto("/settings/plugins");
  const button = page.getByTestId(`disable-${slug}`);
  if ((await button.count()) === 0) return;
  await button.click();
  await acceptConfirm(page);
  await expect(page.getByTestId(`disable-${slug}`)).toHaveCount(0, { timeout: 30_000 });
}

async function login(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  // Password accounts need a mail transport (requires: ["email"]).
  setEmail("resend");
  const page = await browser.newPage();
  await login(page);
  await turnOn(page, "auth");
  await page.close();
  const seed = `
    const hash = (s) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
    const email = url === process.env.PUBLIC_ADMIN_DATABASE_URL ? process.env.LIVE : process.env.TEST;
    await tx\`INSERT INTO plugin_auth.accounts (email, email_hash, password_hash, confirmed_at)
             VALUES (\${email}, \${hash(email)}, \${hash("not a real password hash")}, now())\`;
  `;
  onPlugin(
    "[process.env.PUBLIC_ADMIN_DATABASE_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]",
    seed,
    { LIVE, TEST },
  );
});

test.afterAll(async ({ browser }) => {
  // The mail transport goes back even when a step here fails: later specs
  // (password reset, automatic updates) assert an install without one.
  try {
    const page = await browser.newPage();
    await login(page);
    await turnOff(page, "auth");
    await page.close();
    onPlugin(
      "[process.env.ADMIN_DATABASE_URL]",
      `await tx\`DELETE FROM plugin_auth.accounts WHERE email IN (\${process.env.LIVE}, \${process.env.TEST})\`;`,
      { LIVE, TEST },
    );
  } finally {
    setEmail("none");
  }
});

test("the Accounts panel collects live and test accounts, blocks, unblocks and deletes", async ({
  page,
}) => {
  await login(page);
  await page.goto("/plugins/auth/accounts");
  await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeVisible();
  const rows = page.getByTestId("panel-row");
  const live = rows.filter({ hasText: LIVE });
  const staged = rows.filter({ hasText: TEST });
  await expect(live).toHaveCount(1, { timeout: 15_000 });
  await expect(staged).toHaveCount(1);
  await expect(live.getByTestId("panel-row-test-data")).toHaveCount(0);
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");

  const filter = page.getByRole("navigation", { name: "Site" });
  await filter.getByRole("link", { name: "Test data" }).click();
  await expect(rows.filter({ hasText: TEST })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE })).toHaveCount(0);
  await filter.getByRole("link", { name: "Live", exact: true }).click();
  await expect(rows.filter({ hasText: LIVE })).toHaveCount(1);

  await live.getByRole("button", { name: "Block", exact: true }).click();
  await acceptConfirm(page);
  await expect(page.getByRole("status").filter({ hasText: `Blocked ${LIVE}.` })).toBeVisible();
  await expect(live).toContainText("blocked");

  await live.getByRole("button", { name: "Unblock", exact: true }).click();
  await expect(live).toContainText("confirmed");
  await expect(live.getByRole("button", { name: "Block", exact: true })).toBeVisible();

  await live.getByRole("button", { name: "Delete", exact: true }).click();
  await acceptConfirm(page);
  await expect(rows.filter({ hasText: LIVE })).toHaveCount(0);
});
