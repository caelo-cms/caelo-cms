// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the site assistant's "Questions to the assistant" panel.
 * The gateway keeps each question visitors ask in the public databases
 * until the admin collects it; the panel collects when it opens, so:
 *   1. a question asked on the live site and one asked on the staging site
 *      both show, the staging one marked "Test data";
 *   2. the Live/Test filter tells them apart;
 *   3. Delete removes a question (after the confirmation).
 *
 * The visitor AI is set up (provider, model, budgets, a live key) so the
 * assistant can be activated; the questions are seeded straight into the
 * outside tables, as the gateway stores them during a turn.
 */

import { expect, type Page, test } from "@playwright/test";
import { acceptConfirm, clearLoginRateBucket, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const LIVE_Q = `Gibt es einen Rabatt für Vereine? ${ts}`;
const TEST_Q = `Wie lange dauert der Versand? ${ts}`;

/** The visitor AI as the Owner sets it up: on, a provider and model, budgets, a live key. */
const VISITOR_AI_ON = `enabled = true, provider = 'anthropic', model = 'claude-haiku-5-5',
  live_key_provider = 'anthropic', daily_budget_microcents = 500000000,
  monthly_budget_microcents = 5000000000, conversation_budget_microcents = 25000000,
  max_concurrent = 20`;

function onAdmin(body: string, env: Record<string, string> = {}): string {
  return runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    let out = "";
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      ${body}
    });
    await sql.end();
    process.stdout.write(out);
    `,
    env,
  );
}

/** Runs `body` (using `tx` and `url`) on each listed database, scoped to the assistant. */
function onPlugin(databases: string, body: string, env: Record<string, string> = {}): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    // RLS shows the plugin rows to an actor only.
    const row = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [found] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'site-assistant'\`;
      return found;
    });
    await admin.end();
    if (!row) throw new Error("the site assistant has no row");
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

let savedVisitorAi = "";

test.beforeAll(async ({ browser }) => {
  savedVisitorAi = onAdmin(
    `const [row] = await tx\`SELECT to_jsonb(v) AS v FROM visitor_ai_settings v WHERE id = 1\`;
     out = JSON.stringify(row?.v ?? null);
     await tx.unsafe(\`UPDATE visitor_ai_settings SET ${VISITOR_AI_ON} WHERE id = 1\`);`,
  );
  const page = await browser.newPage();
  await login(page);
  await turnOn(page, "site-search");
  await turnOn(page, "site-assistant");
  await page.close();
  onPlugin(
    "[process.env.PUBLIC_ADMIN_DATABASE_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]",
    `
    const question = url === process.env.PUBLIC_ADMIN_DATABASE_URL ? process.env.LIVE_Q : process.env.TEST_Q;
    await tx\`INSERT INTO plugin_site_assistant.questions (question, lang) VALUES (\${question}, 'de')\`;
    `,
    { LIVE_Q, TEST_Q },
  );
});

test.afterAll(async ({ browser }) => {
  const page = await browser.newPage();
  await login(page);
  await turnOff(page, "site-assistant");
  await turnOff(page, "site-search");
  await page.close();
  onPlugin(
    "[process.env.ADMIN_DATABASE_URL]",
    `await tx\`DELETE FROM plugin_site_assistant.questions
              WHERE question IN (\${process.env.LIVE_Q}, \${process.env.TEST_Q})\`;`,
    { LIVE_Q, TEST_Q },
  );
  const before = JSON.parse(savedVisitorAi) as Record<string, unknown> | null;
  if (before)
    onAdmin(
      `const v = JSON.parse(process.env.BEFORE);
       await tx\`UPDATE visitor_ai_settings SET enabled = \${v.enabled}, provider = \${v.provider},
         model = \${v.model}, live_key_provider = \${v.live_key_provider},
         daily_budget_microcents = \${v.daily_budget_microcents},
         monthly_budget_microcents = \${v.monthly_budget_microcents},
         conversation_budget_microcents = \${v.conversation_budget_microcents},
         max_concurrent = \${v.max_concurrent} WHERE id = 1\`;`,
      { BEFORE: savedVisitorAi },
    );
});

test("the Questions panel collects what visitors asked, tells live from test, and deletes", async ({
  page,
}) => {
  await login(page);
  await page.goto("/plugins/site-assistant/questions");
  await expect(
    page.getByRole("heading", { level: 1, name: "Questions to the assistant" }),
  ).toBeVisible();
  const rows = page.getByTestId("panel-row");
  const live = rows.filter({ hasText: LIVE_Q });
  const staged = rows.filter({ hasText: TEST_Q });
  await expect(live).toHaveCount(1, { timeout: 15_000 });
  await expect(staged).toHaveCount(1);
  await expect(live.getByTestId("panel-row-test-data")).toHaveCount(0);
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");

  const filter = page.getByRole("navigation", { name: "Site" });
  await filter.getByRole("link", { name: "Test data" }).click();
  await expect(rows.filter({ hasText: TEST_Q })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE_Q })).toHaveCount(0);
  await filter.getByRole("link", { name: "Live and test" }).click();

  await staged.getByRole("button", { name: "Delete", exact: true }).click();
  await acceptConfirm(page);
  await expect(rows.filter({ hasText: TEST_Q })).toHaveCount(0);
  await expect(rows.filter({ hasText: LIVE_Q })).toHaveCount(1);
});
