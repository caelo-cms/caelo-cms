// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — Settings → Email, "Mail your visitors trigger". Pins:
 *   - the card gives the advice (send-only key, own sending subdomain, the
 *     provider's daily limit) and states the risk of a broken-into gateway;
 *   - each environment's sender and caps save, and a cap out of range is
 *     refused by the server with the reason;
 *   - a pasted key goes to the environment's key file, the page then says
 *     which kind is stored and never shows the key; removing it empties the
 *     file;
 *   - an SMTP login without its server is refused, with the next step.
 *
 * The suite's admin writes the keys to files under the system temp folder
 * (playwright.config.ts, `CAELO_GATEWAY_MAIL_KEY_FILE`).
 */

import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, runBunInline } from "./helpers.js";

const LIVE_KEY_FILE = join(tmpdir(), "caelo-e2e-gateway-mail-live.json");
const KEY = "re_e2e_send_only_7f3a9c";

const RESET = `
  import { SQL } from "bun";
  const sql = new SQL(process.env.ADMIN_DATABASE_URL);
  await sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    // The defaults migration 1057 seeds.
    await tx\`UPDATE gateway_mail_config SET from_address = NULL, from_name = NULL,
      smtp_host = NULL, smtp_port = NULL, smtp_secure = NULL, key_transport = NULL,
      key_set_at = NULL, per_recipient_per_day = 5, team_per_hour = 30,
      site_per_hour = CASE environment WHEN 'live' THEN 200 ELSE 50 END\`;
  });
  await sql.end();
`;

/** The page's own message (the layout repeats it as a toast). */
const main = (page: Page) => page.getByRole("main");

async function login(page: Page): Promise<void> {
  // Each test signs in: the bucket allows 5 sign-ins per 5 minutes and IP,
  // which this file and the specs beside it would use up together.
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

test.describe("Settings → Email: the gateways' mail (#1896)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(() => runBunInline(RESET));
  test.afterAll(() => runBunInline(RESET));

  test("gives the advice and states the risk", async ({ page }) => {
    await login(page);
    await page.goto("/settings/email");
    const card = page.getByTestId("gateway-mail");
    await expect(card).toContainText("Use a key that can only send");
    await expect(card).toContainText("send.example.com");
    await expect(card).toContainText("Set a daily limit at the provider");
    await expect(page.getByTestId("gateway-mail-risk")).toContainText(
      "an attacker could send mail with this key",
    );
    await expect(page.getByTestId("gateway-mail-live-key")).toContainText("No key stored");
    await expect(page.getByTestId("gateway-mail-staging")).toContainText(
      "Staging sends only to the addresses of people with an account here",
    );
  });

  test("saves the sender and caps, and refuses a cap out of range", async ({ page }) => {
    await login(page);
    await page.goto("/settings/email");
    const live = page.getByTestId("gateway-mail-live");
    await live.locator('input[name="fromAddress"]').fill("mail@send.example.com");
    await live.locator('input[name="fromName"]').fill("Example Ltd");
    await live.locator('input[name="teamPerHour"]').fill("12");
    await live.getByRole("button", { name: "Save live site settings" }).click();
    await expect(main(page).getByText("The live gateway's mail settings are saved")).toBeVisible();
    await page.reload();
    await expect(live.locator('input[name="fromAddress"]')).toHaveValue("mail@send.example.com");
    await expect(live.locator('input[name="teamPerHour"]')).toHaveValue("12");

    // The browser's own range check is bypassed so the server's answer shows.
    await live.locator('input[name="teamPerHour"]').evaluate((el) => {
      el.removeAttribute("max");
    });
    await live.locator('input[name="teamPerHour"]').fill("5000");
    await live.getByRole("button", { name: "Save live site settings" }).click();
    await expect(main(page).getByText(/teamPerHour/)).toBeVisible();
    await page.reload();
    await expect(live.locator('input[name="teamPerHour"]')).toHaveValue("12");
  });

  test("stores a key without ever showing it, and removes it", async ({ page }) => {
    await login(page);
    await page.goto("/settings/email");
    const live = page.getByTestId("gateway-mail-live");
    await live.getByLabel("Live site Resend API key").fill(KEY);
    await live.getByRole("button", { name: "Store key" }).click();
    await expect(main(page).getByText("Key stored. It is never shown again")).toBeVisible();
    await expect(page.getByTestId("gateway-mail-live-key")).toContainText("Key stored: Resend");
    expect(await page.content()).not.toContain(KEY);
    expect(JSON.parse(readFileSync(LIVE_KEY_FILE, "utf8"))).toEqual({
      transport: "resend",
      apiKey: KEY,
    });

    await live.getByRole("button", { name: "Remove key" }).click();
    await expect(page.getByTestId("gateway-mail-live-key")).toContainText("No key stored");
    expect(readFileSync(LIVE_KEY_FILE, "utf8")).toBe("{}");
  });

  test("refuses an SMTP login before its server is saved", async ({ page }) => {
    await login(page);
    await page.goto("/settings/email");
    const live = page.getByTestId("gateway-mail-live");
    await live.locator('select[name="transport"]').selectOption("smtp");
    await live.getByLabel("Live site SMTP username").fill("mailer");
    await live.getByLabel("Live site SMTP password").fill("secret-pass");
    await live.getByRole("button", { name: "Store key" }).click();
    await expect(main(page).getByText("the live gateway has no SMTP server set")).toBeVisible();
    await expect(page.getByTestId("gateway-mail-live-key")).toContainText("No key stored");
  });
});
